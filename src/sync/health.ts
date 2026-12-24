import type { AccountRow, Env } from '../types';
import { RunContext } from './runtime';
import { pollInterval } from './notifications';

export async function refreshSummary(ctx: RunContext) {
  if (!ctx.canWork(5, 0)) return;
  const previous = await ctx.env.DB.prepare(
    'SELECT summary_at,summary_dirty FROM sync_control WHERE id=1'
  ).first<{ summary_at: number | null; summary_dirty: number }>();
  // A large catch-up queue changes every tick. Keep its dirty marker until
  // the next refresh instead of repeatedly scanning it for display totals.
  // Health still checks live queue heads, deadlines and account errors below.
  if (previous?.summary_at) {
    const age = Date.now() - previous.summary_at;
    if (age < 5 * 60000) return;
    if (!ctx.changed && !previous.summary_dirty && age < 3600000) return;
  }
  const summary = await ctx.env.DB.prepare(
    `SELECT * FROM (
      SELECT COUNT(*) AS repairs,COUNT(last_error) AS repair_errors,
        COUNT(CASE WHEN priority=0 THEN 1 END) AS urgent,
        COUNT(CASE WHEN priority=1 THEN 1 END) AS week,
        COUNT(CASE WHEN priority=2 THEN 1 END) AS month,
        COUNT(CASE WHEN priority=3 THEN 1 END) AS distant
      FROM sync_repairs
    ) CROSS JOIN (
      SELECT COUNT(*) AS orphans,COUNT(last_error) AS orphan_errors
      FROM orphan_copies
    )`
  ).first();
  await ctx.write([
    ctx.env.DB.prepare(
      'UPDATE sync_control SET summary=?,summary_at=?,summary_dirty=0 WHERE id=1'
    ).bind(JSON.stringify(summary), Date.now()),
  ]);
}

export async function getSyncHealth(env: Env) {
  const accounts = (
    await env.DB.prepare(
      `SELECT id,mode,last_success,last_error,
    covered_until,backfill_done,target_error,watch_until,watch_address,watch_error,privacy_cursor,private_scan,force_scan,scan_state IS NOT NULL AS scanning FROM accounts`
    ).all<AccountRow & { scanning: number }>()
  ).results;
  const control = await env.DB.prepare(
    'SELECT * FROM sync_control WHERE id=1'
  ).first<{
    mode: string;
    engine_version: number;
    backfill_done: number;
    summary: string | null;
    summary_at: number | null;
    summary_dirty: number;
    verify_pending: number;
    usage_day: string;
    rows_read: number;
    rows_written: number;
  }>();
  const jobs = (
    await env.DB.prepare(
      'SELECT account_id,kind,completed_at,covered_from,covered_until,last_error FROM sync_jobs'
    ).all<{
      account_id: string;
      kind: string;
      completed_at: number | null;
      covered_from: number | null;
      covered_until: number | null;
      last_error: string | null;
    }>()
  ).results;
  const head = await env.DB.prepare(
    'SELECT deadline,created_at,last_error FROM sync_repairs ORDER BY deadline LIMIT 1'
  ).first<{
    deadline: number;
    created_at: string;
    last_error: string | null;
  }>();
  const orphan = await env.DB.prepare(
    'SELECT next_attempt,last_error FROM orphan_copies ORDER BY next_attempt,google_event_id LIMIT 1'
  ).first<{ next_attempt: string; last_error: string | null }>();
  const counts = control?.summary ? JSON.parse(control.summary) : {};
  const issues: string[] = [];
  const now = Date.now();
  if (!control || control.engine_version !== 2 || control.mode !== 'active')
    issues.push(
      'Synchronization is paused or the engine version is incompatible'
    );
  if (!control?.backfill_done || accounts.some((a) => !a.backfill_done))
    issues.push('Scheduling migration or account backfill is incomplete');
  if (accounts.length < 2)
    issues.push('At least two connected accounts are required');
  if (accounts.some((a) => a.mode !== 'active'))
    issues.push('Account maintenance is in progress');
  if (accounts.some((a) => a.last_error))
    issues.push('A source sync has failed');
  const sources = accounts.map((a) => ({
    accountId: a.id,
    privacyChecked: a.privacy_cursor
      ? Number(JSON.parse(a.privacy_cursor).scanned ?? 0)
      : null,
    maintenance: a.mode !== 'active',
    scanning: !!a.scanning || !!a.force_scan,
    stale:
      !a.last_success ||
      now - Date.parse(a.last_success) > pollInterval(env, a) + 2 * 60000,
  }));
  if (sources.some((source) => source.stale))
    issues.push('Source synchronization is stale or has never completed');
  if (
    accounts.some(
      (a) => !a.covered_until || a.covered_until < now + 90 * 86400000
    )
  )
    issues.push('Source horizon coverage is below 90 days');
  if (
    accounts.some(
      (a) =>
        !['near', 'week', 'full'].every((kind) =>
          jobs.some(
            (j) =>
              j.account_id === a.id &&
              (j.kind === kind || j.kind === 'full') &&
              j.completed_at &&
              !j.last_error &&
              now - j.completed_at <=
                (kind === 'near'
                  ? 3600000 + 120000
                  : kind === 'week'
                    ? 21600000 + 120000
                    : 86400000 + 120000) &&
              (j.covered_until ?? 0) >=
                now +
                  (kind === 'near'
                    ? 86400000
                    : kind === 'week'
                      ? 7 * 86400000
                      : 90 * 86400000)
          )
        )
    )
  )
    issues.push('Destination window checks are missing or overdue');
  if (!control?.summary_at || now - control.summary_at > 65 * 60000)
    issues.push('Pending-work summary is stale');
  if (head && head.deadline < now)
    issues.push('A busy-block repair deadline has been missed');
  if (
    (head && counts.repair_errors) ||
    head?.last_error ||
    accounts.some((a) => a.target_error)
  )
    issues.push('A destination update has failed');
  if (jobs.some((job) => job.last_error))
    issues.push('A calendar check failed and will retry');
  if ((orphan && counts.orphan_errors) || orphan?.last_error)
    issues.push('Untracked block cleanup has failed');
  if (
    control?.usage_day === new Date().toISOString().slice(0, 10) &&
    (control.rows_read >= 800000 || control.rows_written >= 45000)
  )
    issues.push('Synchronization is throttled by the daily database budget');
  const converged =
    !head &&
    !orphan &&
    !accounts.some(
      (a) =>
        a.privacy_cursor || a.private_scan || a.force_scan || !a.backfill_done
    );
  return {
    ok: issues.length === 0,
    state: issues.length ? 'degraded' : converged ? 'healthy' : 'catching_up',
    converged,
    accounts: accounts.length,
    lastSync:
      accounts
        .map((a) => a.last_success)
        .filter((v): v is string => !!v)
        .sort()[0] ?? null,
    repairsRemaining: head ? Math.max(1, counts.repairs ?? 0) : 0,
    oldestRepair: head?.created_at ?? null,
    pendingByTier: {
      urgent: head ? (counts.urgent ?? 0) : 0,
      week: head ? (counts.week ?? 0) : 0,
      month: head ? (counts.month ?? 0) : 0,
      distant: head ? (counts.distant ?? 0) : 0,
    },
    horizonCoveredUntil: accounts.length
      ? Math.min(...accounts.map((a) => a.covered_until ?? 0))
      : null,
    sourceFreshnessMs: accounts.length
      ? Math.max(
          ...accounts.map((a) =>
            a.last_success ? now - Date.parse(a.last_success) : now
          )
        )
      : null,
    audits: jobs,
    sources,
    verificationPending: !!control?.verify_pending,
    privacyDeferred:
      control?.usage_day === new Date().toISOString().slice(0, 10) &&
      (control.rows_written >= 22000 || control.rows_read >= 400000),
    notifications: accounts.map((a) => ({
      accountId: a.id,
      active: pollInterval(env, a) > 180000,
      expiresAt: a.watch_until ?? 0,
      error: a.watch_error ?? null,
    })),
    summaryAt: control?.summary_at ?? null,
    usage: {
      day: control?.usage_day,
      rowsRead: control?.rows_read,
      rowsWritten: control?.rows_written,
    },
    issues,
  };
}
