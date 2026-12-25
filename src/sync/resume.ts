import type { AccountRow } from '../types';
import { RunContext, nowIso } from './runtime';

// The longest x-cal pauses a destination on its own. Anything later is a wait
// that Google asked for, which neither action below may cut short.
export const TARGET_RETRY_MS = 5 * 60000;

// New credentials make every earlier failure of this calendar obsolete. Save
// them and drop the waits those failures caused in one transaction, so queued
// updates start on the next turn instead of after up to an hour.
export async function reconnectAccount(
  db: D1Database,
  id: string,
  accessToken: string,
  refreshToken: string,
  expiry: number
): Promise<void> {
  await db.batch([
    db
      .prepare(
        'UPDATE accounts SET access_token = ?, refresh_token = ?, token_expiry = ? WHERE id = ?'
      )
      .bind(accessToken, refreshToken, expiry, id),
    db
      .prepare(
        `UPDATE accounts SET next_poll=0,last_error=NULL,target_error=NULL,
        target_retry=CASE WHEN target_retry>? THEN target_retry ELSE 0 END,
        watch_retry_at=0,watch_error=NULL,private_scan=json_remove(private_scan,'$.retry') WHERE id=?`
      )
      .bind(Date.now() + TARGET_RETRY_MS, id),
    db
      .prepare(
        `UPDATE sync_repairs SET attempts=0,next_attempt='',last_error=NULL
        WHERE target_account_id=? AND attempts>0`
      )
      .bind(id),
    db
      .prepare(
        'UPDATE sync_jobs SET next_run=0,last_error=NULL WHERE account_id=? AND last_error IS NOT NULL'
      )
      .bind(id),
    db
      .prepare(
        `UPDATE orphan_copies SET next_attempt='',last_error=NULL
        WHERE (target_account_id=? OR source_account_id=?) AND last_error IS NOT NULL`
      )
      .bind(id, id),
    db.prepare('UPDATE sync_control SET summary_dirty=1 WHERE id=1'),
  ]);
}

// The owner asked for this calendar now. Try its waiting updates in both
// directions. Failure counts stay, so a copy that Google keeps refusing goes
// after new work and returns to its long wait if it fails again.
export async function retryNow(
  ctx: RunContext,
  account: AccountRow,
  accounts: AccountRow[]
): Promise<void> {
  const now = Date.now();
  await ctx.write([
    ctx.env.DB.prepare(
      `UPDATE sync_repairs SET next_attempt=?
      WHERE (target_account_id=? OR source_account_id=?) AND next_attempt>?`
    ).bind(nowIso(), account.id, account.id, nowIso()),
    ctx.env.DB.prepare(
      'UPDATE accounts SET target_retry=0 WHERE target_retry>? AND target_retry<=?'
    ).bind(now, now + TARGET_RETRY_MS),
  ]);
  for (const a of accounts)
    if ((a.target_retry ?? 0) <= now + TARGET_RETRY_MS) a.target_retry = 0;
}
