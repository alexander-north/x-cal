import type { Env, AccountRow } from '../types';
import { getAccount } from '../db/queries';
import { AccountSyncNotFoundError, RunContext, nowIso } from './runtime';

export class CustomPrivacyError extends Error {
  constructor() {
    super(
      'This calendar has custom sync rules. Change incoming privacy in Sync rules.'
    );
  }
}

// Only one batch per destination can be outstanding. Cursor and work commit together.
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
) {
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
}

export async function advancePrivacy(ctx: RunContext, accounts: AccountRow[]) {
  if (!ctx.canQueuePrivacy) return;
  for (const account of accounts) {
    if (
      !account.privacy_cursor ||
      account.mode !== 'active' ||
      !ctx.canWork(15, 3)
    )
      continue;
    if (
      await ctx.env.DB.prepare(
        'SELECT 1 FROM sync_repairs WHERE target_account_id=? AND privacy_job=1 LIMIT 1'
      )
        .bind(account.id)
        .first()
    )
      continue;
    await queuePage(ctx, account.id, JSON.parse(account.privacy_cursor));
    break;
  }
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
