import type { AccountRow, CopyRow, GoogleCalendarEvent } from '../types';
import { CalendarApiError, listEventsPage } from '../google/calendar';
import { matches, owns, WINDOW_MS } from './model';
import { BudgetExhaustedError, RunContext, SyncLockHeldError } from './runtime';
import { queueStatements } from './store';

// Several accounts can become due together, especially after a shared daily
// snapshot. Leave enough turns to finish their checks before coverage expires.
const REFRESH_MARGIN_MS = 5 * 60000;

export interface AuditState {
  timeMin: string;
  timeMax: string;
  seen: Array<[string, string]>;
  pageToken?: string;
  checking?: boolean;
  cursor?: [number, string];
}
export function newAudit(width: number): AuditState {
  return {
    timeMin: new Date().toISOString(),
    timeMax: new Date(Date.now() + width).toISOString(),
    seen: [],
  };
}

// One cursor document per window/page, not a write to every unchanged copy.
// Google listings include full busy-block fields so even silent drift is checked.
export async function auditPage(
  ctx: RunContext,
  target: AccountRow,
  accounts: AccountRow[],
  state: AuditState,
  items: GoogleCalendarEvent[],
  knownCopies?: CopyRow[]
): Promise<D1PreparedStatement[]> {
  items = items.filter((e) => e.status !== 'cancelled');
  if (!items.length) return [];
  const copies =
    knownCopies ??
    (
      await ctx.env.DB.prepare(
        `SELECT c.* FROM json_each(?) j CROSS JOIN copies c INDEXED BY idx_copies_remote
    WHERE c.target_account_id=? AND c.google_event_id=j.value`
      )
        .bind(JSON.stringify(items.map((e) => e.id)), target.id)
        .all<CopyRow>()
    ).results;
  const mapped = new Map(copies.map((c) => [c.google_event_id, c]));
  const appliedTo = (c: CopyRow) =>
    c.applied_json ? JSON.parse(c.applied_json) : null;
  // A Busy copy on a Details route is correct when its original is private.
  const busy = copies.filter((c) => {
    const applied = appliedTo(c);
    const sourceId = applied?.extendedProperties?.private?.xcal_source_account;
    return (
      sourceId &&
      !applied.description &&
      ctx.rules.mode(sourceId, target) === 'details'
    );
  });
  const privateIds = new Set(
    busy.length
      ? (
          await ctx.env.DB.prepare(
            `SELECT e.id FROM json_each(?) j CROSS JOIN events e ON e.id=j.value
      WHERE json_extract(e.source_json,'$.visibility')='private'`
          )
            .bind(JSON.stringify(busy.map((c) => c.event_id)))
            .all<{ id: string }>()
        ).results.map((e) => e.id)
      : []
  );
  const seen = new Map(state.seen),
    changed: string[] = [],
    displacedHistory: string[] = [],
    orphans: object[] = [];
  for (const remote of items) {
    const c = mapped.get(remote.id);
    if (c) {
      const applied = appliedTo(c);
      const sourceId =
        applied?.extendedProperties?.private?.xcal_source_account;
      if (
        sourceId &&
        !accounts.some((a) => a.id === sourceId && a.mode === 'active')
      )
        continue;
      seen.set(c.event_id, c.applied_hash ?? '');
      if (
        (sourceId &&
          (ctx.rules.mode(sourceId, target) === 'off' ||
            (ctx.rules.mode(sourceId, target) === 'busy' ||
              privateIds.has(c.event_id)) !== !applied.description)) ||
        c.needs_repair ||
        !applied ||
        !owns(
          remote,
          sourceId,
          applied?.extendedProperties?.private?.xcal_source_event
        ) ||
        !matches(remote, applied)
      ) {
        if (
          !applied ||
          c.remote_state === 'deleted' ||
          (c.applied_end !== null &&
            c.applied_end !== undefined &&
            c.applied_end <= Date.now())
        )
          displacedHistory.push(c.event_id);
        else changed.push(c.event_id);
      }
    } else if (owns(remote) && remote.status !== 'cancelled') {
      const p = remote.extendedProperties!.private!;
      if (p.xcal_source_account && p.xcal_source_event)
        orphans.push({
          id: remote.id,
          source: p.xcal_source_account,
          event: p.xcal_source_event,
        });
    }
  }
  state.seen = [...seen];
  const statements = [
    ...queueStatements(ctx, changed, target.id),
    ...queueStatements(ctx, displacedHistory, target.id, true),
  ];
  if (orphans.length) {
    ctx.changed = true;
    statements.push(
      ctx.env.DB.prepare(
        `INSERT INTO orphan_copies(target_account_id,google_event_id,source_account_id,source_event_id)
      SELECT ?,json_extract(value,'$.id'),json_extract(value,'$.source'),json_extract(value,'$.event') FROM json_each(?) WHERE true
      ON CONFLICT(target_account_id,google_event_id) DO NOTHING`
      ).bind(target.id, JSON.stringify(orphans))
    );
  }
  return statements;
}

// Only a fully listed window may infer absence. A missing object is reconciled
// by ID; it may still exist outside the listing's bounds.
export async function finishAudit(
  ctx: RunContext,
  account: AccountRow,
  kind: string,
  state: AuditState,
  accounts: AccountRow[]
) {
  const lower = Date.parse(state.timeMin),
    upper = Date.parse(state.timeMax);
  const cursor = state.cursor ?? [lower, ''];
  const expected = (
    await ctx.env.DB.prepare(
      `SELECT e.id,e.end_ms,e.hash FROM events e INDEXED BY idx_events_window
    WHERE e.end_ms>=? AND (e.end_ms>? OR e.id>?)
      AND e.end_ms>? AND e.start_ms<? AND e.desired=1 AND e.source_account_id<>?
      AND e.source_account_id IN (SELECT value FROM json_each(?)) ORDER BY e.end_ms,e.id LIMIT 100`
    )
      .bind(
        cursor[0],
        cursor[0],
        cursor[1],
        lower,
        upper,
        account.id,
        JSON.stringify(
          accounts
            .filter(
              (a) =>
                a.mode === 'active' &&
                a.last_full_sync &&
                ctx.rules.mode(a.id, account) !== 'off'
            )
            .map((a) => a.id)
        )
      )
      .all<{ id: string; end_ms: number; hash: string }>()
  ).results;
  const seen = new Map(state.seen);
  const missing = expected
    .filter((e) => seen.get(e.id) !== e.hash)
    .map((e) => e.id);
  const done = expected.length < 100;
  state.checking = true;
  if (expected.length)
    state.cursor = [expected.at(-1)!.end_ms, expected.at(-1)!.id];
  const interval =
    kind === 'near' ? 3600000 : kind === 'week' ? 21600000 : 86400000;
  const shared: D1PreparedStatement[] = [];
  if (done && kind !== 'near') {
    for (const smaller of kind === 'full' ? ['near', 'week'] : ['near']) {
      const next =
        Date.now() +
        (smaller === 'near' ? 3600000 : 21600000) -
        REFRESH_MARGIN_MS;
      shared.push(
        ctx.env.DB.prepare(
          `INSERT INTO sync_jobs(account_id,kind,next_run,state,completed_at,covered_from,covered_until,last_error)
        VALUES(?,?,?,NULL,?,?,?,NULL) ON CONFLICT(account_id,kind) DO UPDATE SET next_run=excluded.next_run,state=NULL,
        completed_at=excluded.completed_at,covered_from=excluded.covered_from,covered_until=excluded.covered_until,last_error=NULL`
        ).bind(account.id, smaller, next, Date.now(), lower, upper)
      );
    }
  }
  await ctx.write([
    ...shared,
    ...queueStatements(ctx, missing, account.id),
    ctx.env.DB.prepare(
      `INSERT INTO sync_jobs(account_id,kind,next_run,state,completed_at,covered_from,covered_until,last_error)
      VALUES(?,?,?,?,?,?,?,NULL) ON CONFLICT(account_id,kind) DO UPDATE SET next_run=excluded.next_run,state=excluded.state,
      completed_at=COALESCE(excluded.completed_at,sync_jobs.completed_at),covered_from=COALESCE(excluded.covered_from,sync_jobs.covered_from),
      covered_until=COALESCE(excluded.covered_until,sync_jobs.covered_until),last_error=NULL`
    ).bind(
      account.id,
      kind,
      done
        ? Math.min(
            Date.now() + interval - REFRESH_MARGIN_MS,
            upper -
              (kind === 'near'
                ? 86400000
                : kind === 'week'
                  ? 7 * 86400000
                  : 90 * 86400000) -
              REFRESH_MARGIN_MS
          )
        : 0,
      done ? null : JSON.stringify(state),
      done ? Date.now() : null,
      done ? lower : null,
      done ? upper : null
    ),
  ]);
  return done;
}

export async function runAudit(ctx: RunContext, accounts: AccountRow[]) {
  if (!ctx.canWork(12, 2)) return;
  const jobs = (
    await ctx.env.DB.prepare(
      `SELECT * FROM sync_jobs WHERE next_run<=? AND (kind<>'full' OR state IS NOT NULL) ORDER BY next_run LIMIT 12`
    )
      .bind(Date.now())
      .all<{ account_id: string; kind: string; state: string | null }>()
  ).results;
  const job = jobs.find(
    (j) =>
      (j.kind !== 'full' || j.state) &&
      accounts.some((a) => a.id === j.account_id && a.mode === 'active')
  );
  if (!job) return;
  const account = accounts.find((a) => a.id === job.account_id)!;
  // Daily source refresh supplies this receipt; an unfinished comparison resumes here.
  if (job.kind === 'full' && !job.state) return;
  let state: AuditState = job.state
    ? JSON.parse(job.state)
    : newAudit(job.kind === 'near' ? 25 * 3600000 : 7 * 86400000 + 6 * 3600000);
  let readingProvider = false;
  try {
    if (!state.checking) {
      readingProvider = true;
      const page = await listEventsPage(
        await ctx.token(account),
        account.calendar_id,
        state,
        ctx.trackFetch
      );
      readingProvider = false;
      const statements = await auditPage(
        ctx,
        account,
        accounts,
        state,
        page.items ?? []
      );
      state.pageToken = page.nextPageToken;
      state.checking = !page.nextPageToken;
      // Persist listing progress before absence processing so an interruption is safe.
      await ctx.write([
        ...statements,
        ctx.env.DB.prepare(
          'UPDATE sync_jobs SET state=?,last_error=NULL WHERE account_id=? AND kind=?'
        ).bind(JSON.stringify(state), account.id, job.kind),
      ]);
    }
    if (state.checking && ctx.canWork(8, 0))
      await finishAudit(ctx, account, job.kind, state, accounts);
  } catch (error) {
    if (
      !readingProvider ||
      error instanceof SyncLockHeldError ||
      error instanceof BudgetExhaustedError
    )
      throw error;
    // OAuth and network failures also need to yield the queue to other accounts.
    if (
      error instanceof CalendarApiError &&
      (error.status === 400 || error.status === 410)
    )
      state = newAudit(
        job.kind === 'near'
          ? 25 * 3600000
          : job.kind === 'week'
            ? 7 * 86400000 + 6 * 3600000
            : WINDOW_MS
      );
    await ctx.write([
      ctx.env.DB.prepare(
        'UPDATE sync_jobs SET state=?,last_error=?,next_run=? WHERE account_id=? AND kind=?'
      ).bind(
        JSON.stringify(state),
        String(error),
        Date.now() +
          Math.max(
            180000,
            error instanceof CalendarApiError ? error.retryAfterMs : 0
          ),
        account.id,
        job.kind
      ),
    ]);
  }
}
