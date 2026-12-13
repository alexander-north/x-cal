import type { AccountRow, Env } from '../types';
import {
  CalendarApiError,
  deleteEvent,
  listManagedEventsPage,
} from '../google/calendar';
import { eventInterval, owns, validateTimeRange } from './model';
import { AccountSyncNotFoundError, nowIso, RunContext } from './runtime';

export interface MaintenanceResult {
  accountId: string;
  email: string;
  complete: boolean;
  deleted: number;
  errors: string[];
}
interface Progress {
  cleaned: string[];
  cutoff?: string;
  pageToken?: string;
  targetId?: string;
}
// A maintenance job remains on the account until every remote deletion is
// verified. Sync never creates blocks to/from a removing account, or on a
// purging target. Each invocation handles a bounded first page, then resumes.
export async function advanceMaintenance(
  account: AccountRow,
  accounts: AccountRow[],
  ctx: RunContext
): Promise<MaintenanceResult> {
  const result: MaintenanceResult = {
    accountId: account.id,
    email: account.email,
    complete: false,
    deleted: 0,
    errors: [],
  };
  if (!ctx.canWork(10, 3)) return result;
  const db = ctx.env.DB;
  const progress: Progress = account.scan_state
    ? JSON.parse(account.scan_state)
    : { cleaned: [] };
  const targets =
    account.mode === 'removing'
      ? [...accounts.filter((a) => a.id !== account.id), account]
      : [account];
  const unfinished = targets.filter((a) => !progress.cleaned.includes(a.id));
  // Poll order changes every tick. Keep a target's cursor until its scan finishes.
  const target = unfinished.find((a) => a.id === progress.targetId) ?? unfinished[0];
  try {
    if (target) {
      // Clean surviving calendars before attempting the departing account,
      // whose credentials may already be revoked. Cursors belong to a target;
      // restart legacy cursors rather than reuse one after changing the order.
      if (progress.targetId !== target.id) progress.pageToken = undefined;
      progress.targetId = target.id;
      const rebuild = account.mode === 'purging';
      if (rebuild && !progress.cutoff) {
        progress.cutoff = nowIso();
        progress.pageToken = undefined;
      }
      const token = await ctx.token(target);
      const page = await listManagedEventsPage(
        token,
        target.calendar_id,
        {
          sourceAccount: target.id === account.id ? undefined : account.id,
          timeMin: rebuild ? progress.cutoff : undefined,
          maxResults: 250,
          pageToken: progress.pageToken,
        },
        ctx.trackFetch
      );
      // Also enforce the cutoff locally, including all-day calendar dates.
      const events = (page.items ?? []).filter(event => {
        if (!rebuild) return true;
        validateTimeRange(event);
        const end = eventInterval(event, page.timeZone ?? target.time_zone ?? 'UTC').end_ms;
        return end !== null && end > Date.parse(progress.cutoff!);
      });
      const removed: string[] = [];
      for (const event of events.slice(0, 15)) {
        if (!ctx.canWork(8, 1)) return result;
        if (
          !owns(event, target.id === account.id ? undefined : account.id) ||
          !event.id || !event.etag
        )
          throw new Error(
            'Managed event identity, ownership or etag could not be verified'
          );
        await ctx.renew();
        await deleteEvent(
          token,
          target.calendar_id,
          event.id,
          ctx.trackFetch,
          event.etag
        );
        removed.push(event.id);
        result.deleted++;
      }
      // After deleting a nonempty page, query again on the next invocation.
      // This avoids skipping entries when deletion changes pagination.
      if (!events.length && !page.nextPageToken)
        progress.cleaned.push(target.id);
      // Empty pages are legal. Advance past them; after mutations restart the
      // listing so a changing result set cannot make us skip a remaining block.
      progress.pageToken = events.length ? undefined : page.nextPageToken;
      await ctx.write([
        ...(rebuild && removed.length ? [db.prepare(
          `UPDATE copies SET remote_state='deleted',applied_hash='',verified_at=NULL
            WHERE target_account_id=? AND google_event_id IN (SELECT value FROM json_each(?))`
        ).bind(target.id, JSON.stringify(removed))] : []),
        db
          .prepare(
            'UPDATE accounts SET scan_state=?,last_attempt=?,last_error=NULL WHERE id=?'
          )
          .bind(JSON.stringify(progress), nowIso(), account.id),
      ]);
      account.scan_state = JSON.stringify(progress);
    }
    if (targets.some((a) => !progress.cleaned.includes(a.id))) return result;
    if (account.mode === 'removing') {
      await ctx.write([
        db
          .prepare(
            'DELETE FROM orphan_copies WHERE target_account_id=? OR source_account_id=?'
          )
          .bind(account.id, account.id),
        db
          .prepare(
            'DELETE FROM sync_repairs WHERE source_account_id=? OR target_account_id=?'
          )
          .bind(account.id, account.id),
        db
          .prepare(
            'DELETE FROM copies WHERE target_account_id=? OR event_id IN(SELECT id FROM events WHERE source_account_id=?)'
          )
          .bind(account.id, account.id),
        db
          .prepare('DELETE FROM events WHERE source_account_id=?')
          .bind(account.id),
        db.prepare('DELETE FROM accounts WHERE id=?').bind(account.id),
      ]);
    } else {
      await ctx.write([
        // Preserve history and outstanding jobs. Backfill coalesces current work.
        db
          .prepare(
            "UPDATE accounts SET mode='active',scan_state=NULL,sync_token=NULL,last_full_sync=NULL,last_error=NULL,backfill_done=0,backfill_cursor=NULL,next_poll=0 WHERE id=?"
          )
          .bind(account.id),
      ]);
      account.mode = 'active';
      account.scan_state = null;
      account.sync_token = null;
      account.last_full_sync = null;
      account.backfill_done = 0;
      account.backfill_cursor = null;
    }
    result.complete = true;
  } catch (error) {
    if (error instanceof CalendarApiError && error.status === 400)
      progress.pageToken = undefined;
    result.errors.push(error instanceof Error ? error.message : String(error));
    if (ctx.dbLeft >= 2)
      await ctx.write([
        db
          .prepare(
            'UPDATE accounts SET scan_state=?,last_error=?,last_attempt=? WHERE id=?'
          )
          .bind(
            JSON.stringify(progress),
            result.errors[0],
            nowIso(),
            account.id
          ),
      ]);
  }
  return result;
}
export async function startMaintenance(
  env: Env,
  accountId: string,
  mode: 'purging' | 'removing'
): Promise<MaintenanceResult> {
  const ctx = new RunContext(env);
  await ctx.acquire();
  try {
    if (!ctx.enabled || ctx.preparing)
      throw new Error(
        'Synchronization is paused or this engine version is disabled'
      );
    const accounts = (
      await ctx.env.DB.prepare(
        'SELECT * FROM accounts ORDER BY added_at'
      ).all<AccountRow>()
    ).results;
    const account = accounts.find((a) => a.id === accountId);
    if (!account) throw new AccountSyncNotFoundError(accountId);
    if (account.mode !== mode) {
      if (account.mode !== 'active')
        throw new Error(
          'Account already has a different maintenance operation in progress'
        );
      await ctx.write([
        ctx.env.DB.prepare(
          'UPDATE accounts SET mode=?,scan_state=NULL,last_error=NULL WHERE id=?'
        ).bind(mode, account.id),
      ]);
      account.mode = mode;
      account.scan_state = null;
    }
    return await advanceMaintenance(account, accounts, ctx);
  } finally {
    await ctx.release();
  }
}
