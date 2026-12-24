import type { AccountRow, Activity, Env } from '../types';
import { ingest } from './ingest';
import {
  advanceMaintenance,
  startMaintenance,
  type MaintenanceResult,
} from './maintenance';
import { drainRepairs, emptyCounts, reconcileOrphan } from './reconcile';
import {
  AccountSyncNotFoundError,
  BudgetExhaustedError,
  nowIso,
  RunContext,
  SyncLockHeldError,
} from './runtime';
import { advanceVerification } from './verify';
import { advancePrivacy, findPrivateEvents } from './privacy';
import { retryNow } from './resume';
import { repairCount } from './store';
import { migrateSchedule, backfillTarget, promoteRepairs } from './schedule';
import { runAudit } from './audit';
import { refreshSummary } from './health';
import { maintainChannels, notificationAddress } from './notifications';
export { AccountSyncNotFoundError, SyncLockHeldError } from './runtime';
export interface SyncRunResult {
  accountId: string;
  email: string;
  status: 'complete' | 'partial' | 'error';
  eventsFound: number;
  copiesCreated: number;
  copiesUpdated: number;
  copiesDeleted: number;
  errors: string[];
  repairsRemaining: number;
  tokenAdvanced: boolean;
}

async function run(
  ctx: RunContext,
  account: AccountRow,
  accounts: AccountRow[],
  fullResync = false
): Promise<SyncRunResult> {
  let input = { found: 0, complete: false, tokenAdvanced: false },
    counts = emptyCounts();
  const errors: string[] = [];
  try {
    input = await ingest(account, ctx, fullResync);
  } catch (error) {
    if (error instanceof SyncLockHeldError) throw error;
    if (!(error instanceof BudgetExhaustedError)) {
      errors.push(error instanceof Error ? error.message : String(error));
      if (ctx.dbLeft >= 2)
        await ctx.write([
          ctx.env.DB.prepare(
            // Not if the owner has reconnected since this turn read the account.
            'UPDATE accounts SET last_error=?,last_attempt=?,next_poll=? WHERE id=? AND refresh_token=?'
          ).bind(
            errors[0],
            nowIso(),
            Date.now() + 180000,
            account.id,
            account.refresh_token
          ),
        ]);
    }
  }
  try {
    // Target failures do not prevent healthy sources being read next minute.
    await runAudit(ctx, accounts);
    await reconcileOrphan(ctx, accounts);
    await advancePrivacy(ctx, accounts);
    counts = await drainRepairs(ctx, accounts);
  } catch (error) {
    if (error instanceof SyncLockHeldError) throw error;
    if (!(error instanceof BudgetExhaustedError)) errors.push(String(error));
  }
  errors.push(...counts.errors);
  const remaining = ctx.dbLeft >= 1 ? await repairCount(ctx, account.id) : 1;
  const result: SyncRunResult = {
    accountId: account.id,
    email: account.email,
    status: errors.length
      ? 'error'
      : !input.complete || remaining
        ? 'partial'
        : 'complete',
    eventsFound: input.found,
    copiesCreated: counts.created,
    copiesUpdated: counts.updated,
    copiesDeleted: counts.deleted,
    errors,
    repairsRemaining: remaining,
    tokenAdvanced: input.tokenAdvanced,
  };
  if (
    ctx.dbLeft >= 2 &&
    (input.found ||
      counts.created ||
      counts.updated ||
      counts.deleted ||
      errors.length)
  )
    await ctx.write([
      ctx.env.DB.prepare(
        `INSERT INTO sync_log(timestamp,account_id,events_found,copies_created,copies_updated,copies_deleted,errors,activity) VALUES(?,?,?,?,?,?,?,?)`
      ).bind(
        nowIso(),
        account.id,
        input.found,
        counts.created,
        counts.updated,
        counts.deleted,
        errors.length
          ? errors.join('; ')
          : input.complete && !remaining
            ? null
            : 'Work remains queued',
        JSON.stringify([{source:account.id, found:input.found, error:errors[0] && !counts.errors.includes(errors[0]) ? errors[0] : undefined}, ...counts.activity])
      ),
    ]);
  return result;
}

export async function syncNextAccount(env: Env): Promise<void> {
  const ctx = new RunContext(env);
  try {
    await ctx.acquire();
  } catch (e) {
    if (e instanceof SyncLockHeldError) return;
    throw e;
  }
  try {
    const accounts = (
      await ctx.env.DB.prepare('SELECT * FROM accounts').all<AccountRow>()
    ).results;
    accounts.sort(
      (a, b) =>
        (a.next_poll ?? 0) - (b.next_poll ?? 0) ||
        a.added_at - b.added_at ||
        a.id.localeCompare(b.id)
    );
    if (!ctx.enabled || !ctx.canWork()) return;
    if (ctx.preparing) {
      // Preparation has no Google work to reserve capacity for. Reuse the
      // resumable batches while still honoring statement and daily row limits.
      for (let page = 0; page < 5 && ctx.canWork(8, 0); page++)
        if (await migrateSchedule(ctx, accounts)) break;
      return;
    }
    if (!(await migrateSchedule(ctx, accounts))) return;
    const maintenance = accounts.find((a) => a.mode !== 'active');
    if (maintenance) await advanceMaintenance(maintenance, accounts, ctx);
    const active = accounts.filter((a) => a.mode === 'active');
    if (active.length < 2) {
      await advanceVerification(ctx, accounts);
      return;
    }
    await initializeJobs(ctx, accounts);
    let found = 0;
    const activity: Activity[] = [];
    const errors: string[] = [];
    // Poll two due feeds before spending the remaining capacity on target work.
    for (const account of active
      .filter((a) => (a.next_poll ?? 0) <= Date.now() ||
        ((a.watch_until ?? 0) > 0 &&
          ((a.watch_until ?? 0) <= Date.now() || a.watch_address !== notificationAddress(env)) &&
          Date.now() - Date.parse(a.last_success ?? '') >= 180000))
      .slice(0, 2)) {
      if (!ctx.canWork(12, 2)) break;
      try {
        const result = await ingest(account, ctx);
        found += result.found;
        if (result.found) activity.push({source:account.id, found:result.found});
      } catch (error) {
        if (error instanceof SyncLockHeldError) throw error;
        if (!(error instanceof BudgetExhaustedError)) {
          errors.push(`${account.email}: ${String(error)}`);
          activity.push({ source: account.id, error: String(error) });
        }
        if (!(error instanceof BudgetExhaustedError) && ctx.dbLeft >= 2)
          await ctx.write([
            ctx.env.DB.prepare(
              'UPDATE accounts SET last_error=?,last_attempt=?,next_poll=? WHERE id=? AND refresh_token=?'
            ).bind(
              String(error),
              nowIso(),
              Date.now() + 180000,
              account.id,
              account.refresh_token
            ),
          ]);
      }
    }
    await backfillTarget(ctx, accounts);
    await promoteRepairs(ctx);
    // Background checks run first every fifth tick; otherwise urgent repairs
    // use the remaining budget first. Neither class can starve indefinitely.
    if (Math.floor(Date.now() / 60000) % 5 === 0) {
      await runAudit(ctx, accounts);
      await reconcileOrphan(ctx, accounts);
    }
    await findPrivateEvents(ctx, accounts);
    await advancePrivacy(ctx, accounts);
    const counts = await drainRepairs(ctx, accounts);
    errors.push(...counts.errors);
    await reconcileOrphan(ctx, accounts);
    await runAudit(ctx, accounts);
    if (
      ctx.canWork(3, 0) &&
      (found ||
        counts.created ||
        counts.updated ||
        counts.deleted ||
        errors.length)
    )
      await ctx.write([
        ctx.env.DB.prepare(
          `INSERT INTO sync_log(timestamp,account_id,events_found,copies_created,copies_updated,copies_deleted,errors,activity) VALUES(?,?,?,?,?,?,?,?)`
        ).bind(
          nowIso(),
          activity[0]?.source ?? counts.activity[0]?.source ?? '',
          found,
          counts.created,
          counts.updated,
          counts.deleted,
          errors.length ? errors.join('; ') : null,
          JSON.stringify([...activity, ...counts.activity])
        ),
      ]);
    await advanceVerification(ctx, accounts);
    await maintainChannels(ctx, accounts);
    await refreshSummary(ctx);
  } catch (error) {
    if (!(error instanceof BudgetExhaustedError)) throw error;
    // Source pages and remote identities have already been checkpointed. The
    // next invocation resumes work when the bounded statement budget runs out.
  } finally {
    await ctx.release();
  }
}
export async function syncAccountById(
  env: Env,
  id: string,
  options: { fullResync?: boolean } = {}
): Promise<SyncRunResult> {
  const ctx = new RunContext(env);
  await ctx.acquire();
  try {
    const accounts = (
      await ctx.env.DB.prepare(
        'SELECT * FROM accounts ORDER BY added_at'
      ).all<AccountRow>()
    ).results;
    const account = accounts.find((a) => a.id === id);
    if (!account) throw new AccountSyncNotFoundError(id);
    if (account.mode !== 'active')
      throw new Error('Account maintenance is still in progress');
    if (accounts.filter((a) => a.mode === 'active').length < 2)
      throw new Error('At least two active accounts are required to run sync');
    if (!ctx.enabled || ctx.preparing)
      throw new Error(
        'Synchronization is paused or this engine version is disabled'
      );
    if (!(await migrateSchedule(ctx, accounts)))
      return {
        accountId: id,
        email: account.email,
        status: 'partial',
        eventsFound: 0,
        copiesCreated: 0,
        copiesUpdated: 0,
        copiesDeleted: 0,
        errors: [],
        repairsRemaining: 1,
        tokenAdvanced: false,
      };
    await retryNow(ctx, account, accounts);
    await initializeJobs(ctx, accounts);
    await backfillTarget(ctx, accounts);
    await promoteRepairs(ctx);
    const result = await run(ctx, account, accounts, options.fullResync);
    await refreshSummary(ctx);
    return result;
  } finally {
    await ctx.release();
  }
}
export type AccountPurgeResult = MaintenanceResult;
export async function purgeManagedEventsOnAccount(
  env: Env,
  id: string
): Promise<AccountPurgeResult> {
  return startMaintenance(env, id, 'purging');
}
export async function removeAccountSafely(env: Env, id: string) {
  return startMaintenance(env, id, 'removing');
}

async function initializeJobs(ctx: RunContext, accounts: AccountRow[]) {
  const fresh = accounts.filter((a) => a.mode === 'active' && !a.backfill_done);
  if (!fresh.length || !ctx.canWork(3, 0)) return;
  await ctx.write([
    ctx.env.DB.prepare(
      `INSERT INTO sync_jobs(account_id,kind,next_run)
    SELECT a.value,k.value,? FROM json_each(?) a CROSS JOIN json_each('["near","week"]') k WHERE true
    ON CONFLICT(account_id,kind) DO NOTHING`
    ).bind(Date.now(), JSON.stringify(fresh.map((a) => a.id))),
  ]);
}
