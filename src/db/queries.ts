import type {
  AccountRow,
  SyncLogRow,
  AccountDashboardStats,
  SyncRepairCountRow,
} from '../types';

export async function getAllAccounts(db: D1Database): Promise<AccountRow[]> {
  const result = await db
    .prepare(`SELECT a.*,EXISTS(SELECT 1 FROM sync_rules r WHERE r.target_id=a.id) AS custom_rules
       FROM accounts a ORDER BY added_at`)
    .all<AccountRow>();
  return result.results;
}

export async function getAccount(
  db: D1Database,
  id: string
): Promise<AccountRow | null> {
  return db
    .prepare('SELECT * FROM accounts WHERE id = ?')
    .bind(id)
    .first<AccountRow>();
}

export async function getAccountByEmail(
  db: D1Database,
  email: string
): Promise<AccountRow | null> {
  return db
    .prepare('SELECT * FROM accounts WHERE email = ?')
    .bind(email)
    .first<AccountRow>();
}

// Sync starts before the owner can open Sync rules, so a new calendar must not
// inherit Details from its destinations. It sends Busy until they choose more.
// The account and its rules commit together. The first poll waits a minute: a
// scheduler turn already in progress may have loaded the rules without these.
export async function insertAccount(
  db: D1Database,
  account: AccountRow
): Promise<void> {
  await db.batch([
    db
      .prepare(
        `INSERT INTO accounts (id, email, access_token, refresh_token, token_expiry, calendar_id, sync_token, added_at, privacy_mode, next_poll)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        account.id,
        account.email,
        account.access_token,
        account.refresh_token,
        account.token_expiry,
        account.calendar_id,
        account.sync_token,
        account.added_at,
        account.privacy_mode ?? 0,
        Date.now() + 60000
      ),
    db
      .prepare(
        `INSERT INTO sync_rules(source_id,target_id,mode)
       SELECT ?,id,'busy' FROM accounts WHERE id<>? AND privacy_mode=0`
      )
      .bind(account.id, account.id),
    db.prepare(
      'UPDATE sync_control SET rules_version=rules_version+1 WHERE id=1'
    ),
  ]);
}

// A refresh that began before the owner reconnected must not replace the new
// access token with one from the old grant.
export async function updateAccountTokens(
  db: D1Database,
  account: Pick<AccountRow, 'id' | 'refresh_token'>,
  accessToken: string,
  tokenExpiry: number
): Promise<void> {
  await db
    .prepare(
      'UPDATE accounts SET access_token = ?, token_expiry = ? WHERE id = ? AND refresh_token = ?'
    )
    .bind(accessToken, tokenExpiry, account.id, account.refresh_token)
    .run();
}

export async function getSyncRepairCountsBySource(
  db: D1Database
): Promise<SyncRepairCountRow[]> {
  const result = await db
    .prepare(
      `SELECT a.id AS account_id, coalesce(s.n,0) AS repairs_remaining,
               coalesce(t.n,0) AS incoming, coalesce(t.privacy,0) AS privacy,
               coalesce(t.errors,0) AS incoming_errors
        FROM accounts a
        LEFT JOIN (SELECT source_account_id,COUNT(*) n FROM sync_repairs GROUP BY source_account_id) s
          ON s.source_account_id=a.id
        LEFT JOIN (SELECT target_account_id,COUNT(*) n,SUM(privacy_job) privacy,COUNT(last_error) errors
          FROM sync_repairs GROUP BY target_account_id) t ON t.target_account_id=a.id`
    )
    .all<SyncRepairCountRow>();
  return result.results;
}

export async function getRecentSyncLogs(
  db: D1Database,
  limit = 20
): Promise<SyncLogRow[]> {
  const result = await db
    .prepare('SELECT * FROM sync_log ORDER BY id DESC LIMIT ?')
    .bind(limit)
    .all<SyncLogRow>();
  return result.results;
}

export async function getStats(
  db: D1Database
): Promise<{ accounts: number; events: number; copies: number }> {
  const rows = await getAccountDashboardStats(db);
  return {
    accounts: rows.length,
    events: rows.reduce((n, r) => n + r.events_tracked, 0),
    copies: rows.reduce((n, r) => n + r.busy_blocks, 0),
  };
}

async function computeAccountDashboardStats(
  db: D1Database
): Promise<AccountDashboardStats[]> {
  const result = await db
    .prepare(
      `SELECT
         a.id as account_id,
         COALESCE(ev.events_tracked, 0) as events_tracked,
         COALESCE(cp.busy_blocks, 0) as busy_blocks
       FROM accounts a
       LEFT JOIN (
         SELECT source_account_id as account_id, COUNT(*) as events_tracked
         FROM events
         GROUP BY source_account_id
       ) ev ON ev.account_id = a.id
       LEFT JOIN (
         SELECT target_account_id as account_id, COUNT(*) as busy_blocks
         FROM copies WHERE remote_state='present'
         GROUP BY target_account_id
       ) cp ON cp.account_id = a.id
       ORDER BY a.added_at`
    )
    .all<AccountDashboardStats>();
  return result.results;
}

// One shared persisted snapshot avoids recounting history for every dashboard.
// In-isolate single-flight also shares the global/per-account request work.
const dashboardLoads = new WeakMap<D1Database, Promise<AccountDashboardStats[]>>();
export function getAccountDashboardStats(db: D1Database): Promise<AccountDashboardStats[]> {
  const pending = dashboardLoads.get(db);
  if (pending) return pending;
  const load = (async () => {
    const now = Date.now();
    const cached = await db.prepare('SELECT computed_at,accounts_json FROM dashboard_snapshot WHERE id=1')
      .first<{ computed_at: number; accounts_json: string }>();
    if (cached && cached.computed_at <= now && now - cached.computed_at < 60000)
      return JSON.parse(cached.accounts_json) as AccountDashboardStats[];
    const rows = await computeAccountDashboardStats(db);
    await db.prepare(`INSERT INTO dashboard_snapshot(id,computed_at,accounts_json) VALUES(1,?,?)
      ON CONFLICT(id) DO UPDATE SET computed_at=excluded.computed_at,accounts_json=excluded.accounts_json
      WHERE excluded.computed_at>=dashboard_snapshot.computed_at`)
      .bind(now, JSON.stringify(rows)).run();
    return rows;
  })();
  dashboardLoads.set(db, load);
  void load.finally(() => dashboardLoads.delete(db)).catch(() => {});
  return load;
}
