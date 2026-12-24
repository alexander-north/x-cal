import type { Env, AccountRow, EventRow } from '../types';
import { getAccount } from '../db/queries';
import { CalendarApiError, listEventsPage } from '../google/calendar';
import { isPrivate, markPrivate, sourceEvent, WINDOW_MS } from './model';
import {
  AccountSyncNotFoundError,
  BudgetExhaustedError,
  RunContext,
  SyncLockHeldError,
  nowIso,
} from './runtime';
import { eventStatements } from './store';

export class CustomPrivacyError extends Error {
  constructor() {
    super(
      'This calendar has custom sync rules. Change incoming privacy in Sync rules.'
    );
  }
}

// One untried batch per destination can be outstanding. Cursor and work commit together.
// Freeze the boundary so copies that age out during a long run cannot fall in a gap.
const PAGE = 8;
interface Cursor {
  boundary?: number;
  history?: boolean;
  after?: [number, string];
  scanned?: number;
  sources?: string[];
  liveOnly?: boolean;
}

async function queuePage(
  ctx: RunContext,
  id: string,
  cursor: Cursor,
  enable?: boolean
): Promise<boolean> {
  const db = ctx.env.DB;
  const now = Date.now();
  const boundary = cursor.boundary ?? now;
  let history = Boolean(cursor.history);
  // D1 scans the full tie group with a tuple comparison on the expression
  // index. Seek within that group by ID first, then fill from later times.
  type CopyKey = { id: string; until_ms: number };
  const pastEnd = cursor.liveOnly ? 0 : boundary;
  const upper = history ? pastEnd : Number.MAX_SAFE_INTEGER;
  const rows: CopyKey[] = [];
  if (cursor.after) {
    const [until, lastId] = cursor.after;
    rows.push(
      ...(
        await db
          .prepare(
            `
      SELECT id,coalesce(applied_end,0) AS until_ms FROM copies INDEXED BY idx_privacy_page
      WHERE target_account_id=? AND coalesce(applied_end,0)=? AND id>?
      ORDER BY id LIMIT ?`
          )
          .bind(id, until, lastId, PAGE)
          .all<CopyKey>()
      ).results
    );
  }
  const later = async (from: number, to: number) =>
    (
      await db
        .prepare(
          `
    SELECT id,coalesce(applied_end,0) AS until_ms FROM copies INDEXED BY idx_privacy_page
    WHERE target_account_id=? AND coalesce(applied_end,0)>? AND coalesce(applied_end,0)<=?
    ORDER BY coalesce(applied_end,0),id LIMIT ?`
        )
        .bind(id, from, to, PAGE - rows.length)
        .all<CopyKey>()
    ).results;
  if (rows.length < PAGE) {
    rows.push(
      ...(await later(
        cursor.after?.[0] ?? (history ? Number.MIN_SAFE_INTEGER : boundary),
        upper
      ))
    );
  }
  if (!rows.length && !history) {
    history = true;
    rows.push(...(await later(Number.MIN_SAFE_INTEGER, pastEnd)));
  }
  // Every copy has been queued, but the pass is not complete until each one is
  // done. Finishing early would also drop a requested deletion of history.
  if (
    !rows.length &&
    enable === undefined &&
    (await db
      .prepare(
        'SELECT 1 FROM sync_repairs WHERE target_account_id=? AND privacy_job=1 LIMIT 1'
      )
      .bind(id)
      .first())
  )
    return false;
  const last = rows.at(-1);
  const next = !last
    ? null
    : JSON.stringify({
        ...cursor,
        boundary,
        history,
        after: [last.until_ms, last.id],
        scanned: (cursor.scanned ?? 0) + rows.length,
      });
  ctx.changed = true;
  const statements = [
    db
      .prepare(
        `UPDATE accounts SET privacy_mode=COALESCE(?,privacy_mode),
    privacy_cursor=? WHERE id=?`
      )
      .bind(enable === undefined ? null : Number(enable), next, id),
  ];
  if (rows.length) {
    const timestamp = nowIso();
    statements.push(
      db
        .prepare(
          `INSERT INTO sync_repairs
      (id,source_account_id,event_id,target_account_id,action,created_at,updated_at,revision,priority,deadline,privacy_job)
      SELECT lower(hex(randomblob(16))),e.source_account_id,e.id,c.target_account_id,'update',?,?,e.hash,?,?,1
      FROM json_each(?) j CROSS JOIN copies c JOIN events e ON e.id=c.event_id
      WHERE c.id=j.value AND c.target_account_id=? AND c.remote_state<>'deleted'
        ${cursor.sources ? 'AND e.source_account_id IN (SELECT value FROM json_each(?))' : ''}
      ON CONFLICT(event_id,target_account_id) DO UPDATE SET
        privacy_job=1, priority=MIN(sync_repairs.priority,excluded.priority),
        deadline=MIN(sync_repairs.deadline,excluded.deadline)`
        )
        .bind(
          timestamp,
          timestamp,
          history ? 3 : 1,
          now + (history ? 86400000 : 30 * 60000),
          JSON.stringify(rows.map((r) => r.id)),
          id,
          ...(cursor.sources ? [JSON.stringify(cursor.sources)] : [])
        )
    );
  }
  // Explicit historical deletion is a one-time choice for this pass.
  if (
    !next &&
    ctx.rules.rows.some((r) => r.target_id === id && r.delete_history)
  ) {
    statements.push(
      db
        .prepare(
          'UPDATE sync_rules SET delete_history=0 WHERE target_id=? AND delete_history=1'
        )
        .bind(id)
    );
  }
  await ctx.write(statements);
  return true;
}

export async function advancePrivacy(ctx: RunContext, accounts: AccountRow[]) {
  if (!ctx.canQueuePrivacy) return;
  const readable = JSON.stringify(
    accounts
      .filter((a) => a.mode === 'active' && a.last_full_sync)
      .map((a) => a.id)
  );
  for (const account of accounts) {
    if (
      !account.privacy_cursor ||
      account.mode !== 'active' ||
      !ctx.canWork(15, 3)
    )
      continue;
    // Wait for the current page, except copies that already failed or whose
    // source cannot be read. They keep retrying while the rest are updated.
    if (
      await ctx.env.DB.prepare(
        `SELECT 1 FROM sync_repairs WHERE target_account_id=? AND privacy_job=1 AND attempts=0
          AND source_account_id IN (SELECT value FROM json_each(?)) LIMIT 1`
      )
        .bind(account.id, readable)
        .first()
    )
      continue;
    if (await queuePage(ctx, account.id, JSON.parse(account.privacy_cursor)))
      break;
  }
}

// Earlier releases did not record which originals are private, so their copies
// can still show titles. Read each source once, from its oldest tracked event,
// and queue those copies for redaction. Migration 0010 requests this pass.
interface PrivateScan {
  timeMin?: string;
  timeMax?: string;
  pageToken?: string;
  retry?: number;
}
export async function findPrivateEvents(
  ctx: RunContext,
  accounts: AccountRow[]
) {
  const db = ctx.env.DB;
  const account = accounts.find(
    (a) =>
      a.private_scan &&
      a.mode === 'active' &&
      a.last_full_sync &&
      ((JSON.parse(a.private_scan) as PrivateScan).retry ?? 0) <= Date.now()
  );
  if (!account || !ctx.canQueuePrivacy || !ctx.canWork(10, 1)) return;
  // Finish the previous page first. An unavailable destination cannot hold up
  // redaction on the others.
  if (
    await db
      .prepare(
        `SELECT 1 FROM sync_repairs WHERE source_account_id=? AND privacy_job=1 AND attempts=0
        AND target_account_id IN (SELECT value FROM json_each(?)) LIMIT 1`
      )
      .bind(
        account.id,
        JSON.stringify(
          accounts
            .filter((a) => a.mode === 'active' && !a.target_error)
            .map((a) => a.id)
        )
      )
      .first()
  )
    return;
  const scan: PrivateScan = JSON.parse(account.private_scan!);
  if (!scan.timeMin) {
    const oldest = await db
      .prepare('SELECT MIN(end_ms) AS ms FROM events WHERE source_account_id=?')
      .bind(account.id)
      .first<{ ms: number | null }>();
    const now = Date.now();
    scan.timeMin = new Date(
      Math.min(oldest?.ms ?? now, now) - 86400000
    ).toISOString();
    scan.timeMax = new Date(now + WINDOW_MS).toISOString();
  }
  const save = (state: PrivateScan | null) =>
    db
      .prepare('UPDATE accounts SET private_scan=? WHERE id=?')
      .bind(state && JSON.stringify(state), account.id);
  let page;
  try {
    page = await listEventsPage(
      await ctx.token(account),
      account.calendar_id,
      { timeMin: scan.timeMin, timeMax: scan.timeMax, pageToken: scan.pageToken },
      ctx.trackFetch
    );
  } catch (error) {
    if (
      error instanceof SyncLockHeldError ||
      error instanceof BudgetExhaustedError
    )
      throw error;
    const failed = error instanceof CalendarApiError ? error : null;
    await ctx.write([
      save({
        ...scan,
        // An expired page token restarts the listing. Repeated pages are harmless.
        pageToken:
          failed?.status === 400 || failed?.status === 410
            ? undefined
            : scan.pageToken,
        retry: Date.now() + Math.max(180000, failed?.retryAfterMs ?? 0),
      }),
    ]);
    return;
  }
  const ids = (page.items ?? []).filter(isPrivate).map((e) => e.id);
  const rows = ids.length
    ? (
        await db
          .prepare(
            'SELECT * FROM events WHERE source_account_id=? AND google_event_id IN (SELECT value FROM json_each(?))'
          )
          .bind(account.id, JSON.stringify(ids))
          .all<EventRow>()
      ).results
        .filter((row) => !isPrivate(sourceEvent(row)))
        .map(markPrivate)
    : [];
  await ctx.write([
    ...eventStatements(
      ctx,
      rows,
      rows.map((row) => row.id)
    ),
    save(
      page.nextPageToken
        ? {
            timeMin: scan.timeMin,
            timeMax: scan.timeMax,
            pageToken: page.nextPageToken,
          }
        : null
    ),
  ]);
}

export async function setAccountPrivacy(
  env: Env,
  id: string,
  enabled: boolean
) {
  const ctx = new RunContext(env);
  await ctx.acquire();
  try {
    const account = await getAccount(ctx.env.DB, id);
    if (!account) throw new AccountSyncNotFoundError(id);
    if (ctx.rules.custom(id)) throw new CustomPrivacyError();
    if (Boolean(account.privacy_mode) === enabled) return;
    // Existing jobs always read the latest setting. Restart the cursor on reversal.
    if (!ctx.canQueuePrivacy || account.privacy_cursor) {
      await ctx.write([
        ctx.env.DB.prepare(
          "UPDATE accounts SET privacy_mode=?,privacy_cursor='{}' WHERE id=?"
        ).bind(Number(enabled), id),
      ]);
    } else await queuePage(ctx, id, {}, enabled);
  } finally {
    await ctx.release();
  }
}
