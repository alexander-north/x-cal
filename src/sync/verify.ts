import type { AccountRow, Env, GoogleCalendarEvent } from '../types';
import { listEventsPage } from '../google/calendar';
import {
  blocksTime,
  inWindow,
  isPrivate,
  owns,
  validateTimeRange,
  WINDOW_MS,
} from './model';
import { BudgetExhaustedError, RunContext, SyncLockHeldError } from './runtime';

type Original = {
  key: string;
  source: string;
  time: string;
  title: string;
  private: boolean;
};
type Block = {
  key: string;
  target: string;
  time: string;
  title: string;
  valid: boolean;
  busy: boolean;
};
interface Scan {
  scope: string;
  index: number;
  page?: string;
  originals: Original[];
  blocks: Block[];
}
export interface Report {
  originals: number;
  expected: number;
  correct: number;
  missing: number;
  incorrect: number;
  duplicates: number;
  unexpected: number;
  byTarget: Record<string, number>;
}
export interface Verification {
  started_at: number;
  completed_at: number | null;
  error: string | null;
  report: Report | null;
}

export async function verificationStatus(
  db: D1Database
): Promise<Verification | null> {
  const row = await db
    .prepare(
      'SELECT started_at, completed_at, error, report FROM verification WHERE id=1'
    )
    .first<{
      started_at: number;
      completed_at: number | null;
      error: string | null;
      report: string | null;
    }>();
  return row && { ...row, report: row.report ? JSON.parse(row.report) : null };
}

const ordered = (accounts: AccountRow[]) =>
  [...accounts].sort((a, b) => a.id.localeCompare(b.id));
const scope = (accounts: AccountRow[], ctx: RunContext) =>
  JSON.stringify([
    2, // Checkpoint format. An unfinished check from another release restarts.
    ctx.rulesVersion,
    accounts.map((a) => [a.id, a.mode, a.privacy_mode]),
  ]);
export class VerificationConflict extends Error {}

export async function requestVerification(env: Env, repair = false) {
  const ctx = new RunContext(env);
  await ctx.acquire();
  try {
    const db = ctx.env.DB;
    const accounts = ordered(
      (await db.prepare('SELECT * FROM accounts').all<AccountRow>()).results
    );
    if (
      !ctx.enabled ||
      ctx.preparing ||
      ctx.verifyPending ||
      accounts.length < 2 ||
      accounts.some((a) => a.mode !== 'active')
    )
      throw new VerificationConflict(
        'Wait for active sync, verification or maintenance to finish.'
      );
    if (repair) {
      const result = (await verificationStatus(db))?.report;
      if (
        !result ||
        !Object.values(result.byTarget).some(Boolean) ||
        accounts.some((a) => a.scan_state)
      )
        throw new VerificationConflict(
          'Finish pending scans and verify the calendars before requesting repairs.'
        );
      // Request fresh baselines. Normal reconciliation rechecks the current desired
      // state and ownership. The report is never a list of instructions to mutate.
      await ctx.write([
        db.prepare(`UPDATE accounts SET sync_token=NULL,
        last_full_sync=NULL,force_scan=1,next_poll=0 WHERE mode='active'`),
        db.prepare(
          "UPDATE verification SET report=NULL,error='Reconciliation requested. Verify again after sync.' WHERE id=1"
        ),
      ]);
      return;
    }
    const scan: Scan = {
      scope: scope(accounts, ctx),
      index: 0,
      originals: [],
      blocks: [],
    };
    await ctx.write([
      db
        .prepare(
          'INSERT OR REPLACE INTO verification(id,started_at,state) VALUES(1,?,?)'
        )
        .bind(Date.now(), JSON.stringify(scan)),
      db.prepare('UPDATE sync_control SET verify_pending=1 WHERE id=1'),
    ]);
  } finally {
    await ctx.release();
  }
}

// The temporary scan keeps digests instead of event names and descriptions.
async function digest(title: string) {
  const bytes = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(title)
  );
  return btoa(String.fromCharCode(...new Uint8Array(bytes)));
}
const time = (e: GoogleCalendarEvent) =>
  JSON.stringify(
    [e.start, e.end].map(
      (t) => t?.date ?? (t?.dateTime ? Date.parse(t.dateTime) : null)
    )
  );

function compare(scan: Scan, accounts: AccountRow[], ctx: RunContext): Report {
  const report: Report = {
    originals: scan.originals.length,
    expected: 0,
    correct: 0,
    missing: 0,
    incorrect: 0,
    duplicates: 0,
    unexpected: 0,
    byTarget: Object.create(null),
  };
  const originals = new Map(scan.originals.map((e) => [e.key, e]));
  for (const target of accounts) {
    const found = new Map<string, boolean>();
    let issues = 0;
    for (const block of scan.blocks) {
      if (block.target !== target.id) continue;
      const original = originals.get(block.key);
      if (!original || ctx.rules.mode(original.source, target) === 'off') {
        report.unexpected++;
        issues++;
        continue;
      }
      if (found.has(block.key)) {
        report.duplicates++;
        issues++;
      }
      found.set(
        block.key,
        !!found.get(block.key) ||
          (block.valid &&
            block.time === original.time &&
            (original.private ||
            ctx.rules.mode(original.source, target) === 'busy'
              ? block.busy
              : !block.busy && block.title === original.title))
      );
    }
    for (const event of originals.values()) {
      if (ctx.rules.mode(event.source, target) === 'off') continue;
      report.expected++;
      if (found.get(event.key)) report.correct++;
      else if (!found.has(event.key)) {
        report.missing++;
        issues++;
      } else {
        report.incorrect++;
        issues++;
      }
    }
    report.byTarget[target.id] = issues;
  }
  return report;
}

async function inspect(
  ctx: RunContext,
  accounts: AccountRow[],
  scan: Scan,
  start: number
) {
  const account = accounts[scan.index];
  const response = await listEventsPage(
    await ctx.token(account),
    account.calendar_id,
    {
      timeMin: new Date(start).toISOString(),
      timeMax: new Date(start + WINDOW_MS).toISOString(),
      maxResults: 100,
      pageToken: scan.page,
    },
    ctx.trackFetch
  );
  const items = (response.items ?? []).filter((e) => e.status !== 'cancelled');
  const mapped = new Set(
    (
      await ctx.env.DB.prepare(
        `SELECT google_event_id FROM copies
    WHERE target_account_id=? AND google_event_id IN (SELECT value FROM json_each(?))`
      )
        .bind(account.id, JSON.stringify(items.map((e) => e.id)))
        .all<{ google_event_id: string }>()
    ).results.map((c) => c.google_event_id)
  );
  for (const event of items) {
    if (!event.id) throw new Error('Missing event identity');
    validateTimeRange(event);
    if (
      !inWindow(event, response.timeZone ?? account.time_zone ?? 'UTC', start)
    )
      continue;
    if (!owns(event) && !mapped.has(event.id)) {
      if (blocksTime(event))
        scan.originals.push({
          key: JSON.stringify([account.id, event.id]),
          source: account.id,
          time: time(event),
          title: await digest('X-Cal: ' + (event.summary ?? '(No title)')),
          private: isPrivate(event),
        });
      continue;
    }
    const p = event.extendedProperties?.private ?? {};
    const source = accounts.find((a) => a.id === p.xcal_source_account);
    // The original decides which form is correct once every calendar is read.
    const busy =
      event.summary === 'Busy' &&
      !event.description &&
      p.xcal_source_account_email === undefined;
    const details =
      busy ||
      (p.xcal_source_account_email === source?.email &&
          event.description ===
            `Managed by x-cal\nSource account: ${source?.email}\nSource event ID: ${p.xcal_source_event}\nTracked event ID: ${p.xcal_tracked_event}`);
    scan.blocks.push({
      busy,
      key: JSON.stringify([p.xcal_source_account, p.xcal_source_event]),
      target: account.id,
      title: await digest(event.summary ?? ''),
      time: time(event),
      valid:
        !!source &&
        owns(event) &&
        !!p.xcal_tracked_event &&
        details &&
        event.visibility === 'private' &&
        (event.transparency ?? 'opaque') === 'opaque' &&
        event.reminders?.useDefault === false &&
        !event.reminders.overrides?.length,
    });
  }
  scan.page = response.nextPageToken;
  if (!scan.page) scan.index++;
}

export async function advanceVerification(ctx: RunContext, all: AccountRow[]) {
  if (!ctx.verifyPending || !ctx.canWork(9, 2)) return;
  const db = ctx.env.DB;
  const row = await db
    .prepare('SELECT started_at,state FROM verification WHERE id=1')
    .first<{ started_at: number; state: string }>();
  const accounts = ordered(all);
  let report: Report | null = null;
  let error: string | null = null;
  if (!row?.state || Date.now() - row.started_at > 2 * 3600000)
    error = 'Verification expired. Run it again.';
  else {
    const scan: Scan = JSON.parse(row.state);
    if (scope(accounts, ctx) !== scan.scope)
      error = 'Calendar settings changed. Run verification again.';
    else {
      try {
        await inspect(ctx, accounts, scan, row.started_at);
      } catch (e) {
        if (e instanceof SyncLockHeldError || e instanceof BudgetExhaustedError)
          throw e;
        error =
          'Could not read a calendar. Check Google access and retry verification.';
      }
      if (!error && scan.index === accounts.length)
        report = compare(scan, accounts, ctx);
      else if (!error) {
        const state = JSON.stringify(scan);
        if (new TextEncoder().encode(state).length < 1200000) {
          await ctx.write([
            db
              .prepare('UPDATE verification SET state=? WHERE id=1')
              .bind(state),
          ]);
          return;
        }
        error =
          'Calendar volume exceeded the verification limit. No partial report was issued.';
      }
    }
  }
  await ctx.write([
    db
      .prepare(
        'UPDATE verification SET state=NULL,completed_at=?,report=?,error=? WHERE id=1'
      )
      .bind(Date.now(), report ? JSON.stringify(report) : null, error),
    db.prepare('UPDATE sync_control SET verify_pending=0 WHERE id=1'),
  ]);
}
