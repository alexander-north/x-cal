import { decrypt, encrypt } from '../crypto';
import type { AccountRow, Env } from '../types';
import { RunContext } from './runtime';
import { defaultMode, SyncRules, type RuleMode } from './rules';

export type Calendar = Pick<
  AccountRow,
  | 'id'
  | 'email'
  | 'mode'
  | 'privacy_mode'
  | 'privacy_cursor'
  | 'backfill_done'
  | 'backfill_cursor'
>;
export interface RuleState {
  calendars: Calendar[];
  rules: SyncRules;
  stamp: string;
}
export interface Change {
  source_id: string;
  target_id: string;
  from: RuleMode;
  mode: RuleMode;
}
export interface Estimate extends Change {
  live: number;
  past: number;
  missing: number;
  unknown: number;
}
export class RuleError extends Error {
  constructor(
    message: string,
    readonly status = 409
  ) {
    super(message);
  }
}

async function snapshot(db: D1Database, ctx?: RunContext): Promise<RuleState> {
  const calendars = (
    await db
      .prepare(
        `SELECT id,email,mode,privacy_mode,privacy_cursor,backfill_done,backfill_cursor
    FROM accounts ORDER BY added_at,id`
      )
      .all<Calendar>()
  ).results;
  const stored = ctx
    ? null
    : await db
        .prepare('SELECT rules_version,rule_rows FROM sync_control WHERE id=1')
        .first<{ rules_version: number; rule_rows: string }>();
  const rules = ctx?.rules ?? new SyncRules(JSON.parse(stored!.rule_rows));
  const raw = JSON.stringify([
    ctx?.rulesVersion ?? stored!.rules_version,
    calendars.map((c) => [c.id, c.email, c.mode, c.privacy_mode]),
  ]);
  const stamp = btoa(
    String.fromCharCode(
      ...new Uint8Array(
        await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw))
      )
    )
  );
  return { calendars, rules, stamp };
}

export const getRuleState = (db: D1Database) => snapshot(db);

function validate(state: RuleState, stamp: string | null) {
  if (state.stamp !== stamp)
    throw new RuleError(
      'Calendars or rules changed. Review the current settings before applying changes.'
    );
  if (
    state.calendars.length < 2 ||
    state.calendars.some((c) => c.mode !== 'active')
  )
    throw new RuleError(
      'Wait for cleanup to finish and connect at least two calendars.'
    );
}

function parseChanges(state: RuleState, form: URLSearchParams) {
  validate(state, form.get('stamp'));
  const changes: Change[] = [];
  const allowed = new Set(['stamp']);
  for (const [i, source] of state.calendars.entries())
    for (const [j, target] of state.calendars.entries()) {
      if (i === j) continue;
      const key = 'pair.' + i + '.' + j;
      allowed.add(key);
      const mode = form.get(key);
      if (mode !== 'details' && mode !== 'busy' && mode !== 'off')
        throw new RuleError('Choose a valid setting for each direction.', 400);
      const from = state.rules.mode(source.id, target);
      if (from !== mode)
        changes.push({
          source_id: source.id,
          target_id: target.id,
          from,
          mode,
        });
    }
  checkFields(form, allowed);
  if (!changes.length) throw new RuleError('No changes to review.', 400);
  return changes;
}
function checkFields(form: URLSearchParams, allowed: Set<string>) {
  form.forEach((_, key) => {
    if (!allowed.delete(key))
      throw new RuleError(
        'Invalid or repeated field. Reload the rules page.',
        400
      );
  });
}

export async function previewRules(
  env: Env,
  owner: string,
  form: URLSearchParams
) {
  const state = await getRuleState(env.DB);
  const changes = parseChanges(state, form);
  const now = Date.now();
  // Local estimates only. The repair worker rechecks the live remote ID, time
  // and ownership under the current rule before making any calendar change.
  const counts = (
    await env.DB.prepare(
      `
    WITH pairs AS (
      SELECT key AS idx,json_extract(value,'$.source_id') AS src,json_extract(value,'$.target_id') AS dst
      FROM json_each(?)
    )
    SELECT idx,
      count(CASE WHEN c.remote_state='present' AND c.applied_end>? THEN 1 END) live,
      count(CASE WHEN c.remote_state='present' AND c.applied_end<=? THEN 1 END) past,
      count(CASE WHEN c.remote_state='pending' OR (c.remote_state='present' AND c.applied_end IS NULL) THEN 1 END) unknown,
      count(CASE WHEN e.desired=1 AND e.end_ms>? AND (c.id IS NULL OR c.remote_state='deleted') THEN 1 END) missing
    FROM pairs LEFT JOIN events e ON e.source_account_id=pairs.src
    LEFT JOIN copies c ON c.event_id=e.id AND c.target_account_id=pairs.dst
    GROUP BY idx ORDER BY idx`
    )
      .bind(JSON.stringify(changes), now, now, now)
      .all<Pick<Estimate, 'live' | 'past' | 'unknown' | 'missing'>>()
  ).results;
  const estimates = changes.map((change, i) => ({ ...change, ...counts[i] }));
  const plan = await encrypt(
    JSON.stringify({
      kind: 'sync-rules-v1',
      owner,
      stamp: state.stamp,
      until: now + 600000,
      changes,
      history: estimates.map(
        (e) => e.mode === 'off' && !!(e.past || e.unknown)
      ),
    }),
    env.ENCRYPTION_KEY
  );
  return { state, estimates, plan };
}

// Restart any partially applied destination pass without losing its other
// sources. A full incoming-privacy sweep must remain a full sweep.
function transition(target: Calendar, changes: Change[], remove: Set<Change>) {
  const prior = target.privacy_cursor
    ? JSON.parse(target.privacy_cursor)
    : null;
  const sources =
    prior && !prior.sources
      ? undefined
      : [
          ...new Set([
            ...(prior?.sources ?? []),
            ...changes.map((c) => c.source_id),
          ]),
        ];
  const liveOnly =
    (!prior || prior.liveOnly) &&
    changes.every((c) => c.mode === 'off' && !remove.has(c));
  const enabled = changes
    .filter((c) => c.from === 'off')
    .map((c) => c.source_id);
  const previous = target.backfill_cursor
    ? JSON.parse(target.backfill_cursor)
    : null;
  // Respect full onboarding/rebuild scans already running on this destination.
  const existing = target.backfill_done ? [] : previous?.[2];
  const backfill = enabled.length
    ? JSON.stringify([
        Date.now(),
        '',
        existing ? [...new Set([...existing, ...enabled])] : null,
      ])
    : target.backfill_cursor;
  return {
    id: target.id,
    cursor: JSON.stringify({ sources, liveOnly: !!liveOnly }),
    backfill,
    done: enabled.length ? 0 : target.backfill_done,
  };
}

export async function applyRules(
  env: Env,
  owner: string,
  form: URLSearchParams
) {
  let plan: {
    kind: string;
    owner: string;
    stamp: string;
    until: number;
    changes: Change[];
    history: boolean[];
  };
  try {
    plan = JSON.parse(
      await decrypt(form.get('plan') ?? '', env.ENCRYPTION_KEY)
    );
  } catch {
    throw new RuleError('Invalid preview. Review your changes again.', 400);
  }
  if (
    plan?.kind !== 'sync-rules-v1' ||
    plan.owner !== owner ||
    plan.until < Date.now()
  )
    throw new RuleError(
      'This preview is no longer valid for your session. Review your changes again.'
    );
  const remove = new Set<Change>();
  const allowed = new Set(['plan']);
  for (const [i, c] of plan.changes.entries()) {
    if (c.mode !== 'off' || !plan.history[i]) continue;
    const key = 'past.' + i;
    allowed.add(key);
    if (form.has(key) && form.get(key) !== 'remove')
      throw new RuleError('Invalid history selection.', 400);
    if (form.get(key) === 'remove') remove.add(c);
  }
  checkFields(form, allowed);
  const ctx = new RunContext(env);
  await ctx.acquire();
  try {
    const db = ctx.env.DB;
    const state = await snapshot(db, ctx);
    validate(state, plan.stamp);
    if (!ctx.enabled || ctx.preparing)
      throw new RuleError('Wait for synchronization to resume.');
    const targets = state.calendars.flatMap((t) => {
      const incoming = plan.changes.filter((c) => c.target_id === t.id);
      return incoming.length ? [transition(t, incoming, remove)] : [];
    });
    const overrides = plan.changes
      .filter(
        (c) =>
          c.mode !==
          defaultMode(state.calendars.find((t) => t.id === c.target_id)!)
      )
      .map((c) => ({ ...c, delete_history: Number(remove.has(c)) }));
    ctx.changed = true;
    await ctx.write([
      db
        .prepare(
          `DELETE FROM sync_rules WHERE (source_id,target_id) IN
        (SELECT json_extract(value,'$.source_id'),json_extract(value,'$.target_id') FROM json_each(?))`
        )
        .bind(JSON.stringify(plan.changes)),
      db
        .prepare(
          `INSERT INTO sync_rules(source_id,target_id,mode,delete_history)
        SELECT json_extract(value,'$.source_id'),json_extract(value,'$.target_id'),json_extract(value,'$.mode'),json_extract(value,'$.delete_history')
        FROM json_each(?)`
        )
        .bind(JSON.stringify(overrides)),
      db
        .prepare(
          `UPDATE accounts SET privacy_cursor=json_extract(j.value,'$.cursor'),
        backfill_done=json_extract(j.value,'$.done'),backfill_cursor=json_extract(j.value,'$.backfill')
        FROM json_each(?) j WHERE accounts.id=json_extract(j.value,'$.id')`
        )
        .bind(JSON.stringify(targets)),
      db
        .prepare(
          "UPDATE verification SET state=NULL,report=NULL,completed_at=?,error='Sync rules changed. Verify again after sync.' WHERE id=1"
        )
        .bind(Date.now()),
      db.prepare(
        'UPDATE sync_control SET rules_version=rules_version+1,verify_pending=0 WHERE id=1'
      ),
    ]);
  } finally {
    await ctx.release();
  }
}
