import { SyncRules } from './rules';
import type { AccountRow, Env } from '../types';
import { getValidAccessToken } from '../google/auth';

export class SyncLockHeldError extends Error {
  constructor() {
    super('Another sync operation is in progress — try again in a moment');
  }
}
export class AccountSyncNotFoundError extends Error {
  constructor(id: string) {
    super(`Account not found: ${id}`);
  }
}
export class BudgetExhaustedError extends Error {
  constructor() {
    super('Sync work checkpointed for the next invocation');
  }
}
export const nowIso = () => new Date().toISOString();
const LEASE_SECONDS = 120;

// Count SQL statements (including batch members), not just Google requests.
// Reserve five SQL statements and five fetches for checkpoint/error/release work.
export class RunContext {
  changed = false;
  private dirtyMarked = false;
  rowsRead = 0;
  rowsWritten = 0;
  dailyRead = 0;
  dailyWritten = 0;
  enabled = true;
  preparing = false;
  verifyPending = false;
  rules = new SyncRules();
  rulesVersion = 0;
  dbUsed = 0;
  fetchUsed = 0;
  readonly env: Env;
  private tokens = new Map<string, Promise<string>>();
  private until = 0;
  readonly owner = crypto.randomUUID();
  constructor(private rawEnv: Env) {
    const rawStatements = new WeakMap<object, D1PreparedStatement>();
    const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
      const proxy = new Proxy(statement, {
        get: (target, key) => {
          if (key === 'bind')
            return (...args: unknown[]) => wrap(target.bind(...args));
          if (['run', 'first', 'all', 'raw'].includes(String(key)))
            return async (...args: unknown[]) => {
              this.useDb(1);
              if (key === 'first') {
                const result = await target.all();
                this.meter(result);
                return args[0]
                  ? ((result.results[0] as any)?.[String(args[0])] ?? null)
                  : (result.results[0] ?? null);
              }
              const result = await (
                target[key as keyof D1PreparedStatement] as Function
              ).apply(target, args);
              this.meter(result);
              return result;
            };
          return Reflect.get(target, key);
        },
      });
      rawStatements.set(proxy, statement);
      return proxy;
    };
    const DB = new Proxy(rawEnv.DB, {
      get: (target, key) => {
        if (key === 'prepare')
          return (query: string) => wrap(target.prepare(query));
        if (key === 'batch')
          return async (statements: D1PreparedStatement[]) => {
            this.useDb(statements.length);
            const results = await target.batch(
              statements.map((s) => rawStatements.get(s) ?? s)
            );
            results.forEach((r) => this.meter(r));
            return results;
          };
        return Reflect.get(target, key);
      },
    });
    this.env = { ...rawEnv, DB };
  }
  get dbLeft() {
    return 45 - this.dbUsed;
  }
  get fetchLeft() {
    return 45 - this.fetchUsed;
  }
  canWork(sql = 8, fetches = 5) {
    return (
      this.enabled &&
      this.dailyRead + this.rowsRead < 800000 &&
      this.dailyWritten + this.rowsWritten < 45000 &&
      this.dbLeft >= sql &&
      this.fetchLeft >= fetches
    );
  }
  // Stop admitting background privacy pages early to leave room for live sync.
  get canQueuePrivacy() {
    return (
      this.canWork(10, 0) &&
      this.dailyWritten + this.rowsWritten < 22000 &&
      this.dailyRead + this.rowsRead < 400000
    );
  }
  private meter(result: any) {
    this.rowsRead += result?.meta?.rows_read ?? 0;
    this.rowsWritten += result?.meta?.rows_written ?? 0;
  }
  private useDb(n: number) {
    if (this.dbUsed + n > 45) throw new BudgetExhaustedError();
    this.dbUsed += n;
  }
  trackFetch = () => {
    if (this.fetchUsed >= 45) throw new BudgetExhaustedError();
    this.fetchUsed++;
  };
  async acquire(): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    this.until = now + LEASE_SECONDS;
    const result = await this.env.DB.prepare(
      `INSERT INTO sync_lock(name,owner,locked_until) VALUES('global',?,?)
      ON CONFLICT(name) DO UPDATE SET owner=excluded.owner,locked_until=excluded.locked_until
      WHERE sync_lock.locked_until <= ?`
    )
      .bind(this.owner, this.until, now)
      .run();
    if (!result.meta.changes) throw new SyncLockHeldError();
    const control = await this.env.DB.prepare(
      'SELECT * FROM sync_control WHERE id=1'
    ).first<{
      engine_version: number;
      verify_pending: number;
      rules_version: number;
      rule_rows: string;
      mode: string;
      usage_day: string;
      rows_read: number;
      rows_written: number;
    }>();
    this.verifyPending = control?.verify_pending === 1;
    if (control) {
      this.rules = new SyncRules(JSON.parse(control.rule_rows));
      this.rulesVersion = control.rules_version;
    }
    this.preparing =
      control?.engine_version === 2 && control.mode === 'preparing';
    this.enabled =
      control?.engine_version === 2 &&
      (control.mode === 'active' || this.preparing);
    if (control?.usage_day === nowIso().slice(0, 10)) {
      this.dailyRead = control.rows_read;
      this.dailyWritten = control.rows_written;
    }
  }
  async renew(): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    if (now >= this.until) throw new SyncLockHeldError();
    if (this.until - now > 30) return;
    const result = await this.env.DB.prepare(
      `UPDATE sync_lock SET locked_until=? WHERE name='global' AND owner=? AND locked_until>?`
    )
      .bind(now + LEASE_SECONDS, this.owner, now)
      .run();
    if (!result.meta.changes) throw new SyncLockHeldError();
    this.until = now + LEASE_SECONDS;
  }
  async write(statements: D1PreparedStatement[]): Promise<void> {
    await this.renew();
    const guard = this.env.DB.prepare(
      `INSERT OR REPLACE INTO sync_fence(id,valid)
      VALUES(1,CASE WHEN EXISTS(SELECT 1 FROM sync_lock WHERE name='global' AND owner=? AND locked_until>?) THEN 1 ELSE 0 END)`
    ).bind(this.owner, Math.floor(Date.now() / 1000));
    const markDirty = this.changed && !this.dirtyMarked;
    await this.env.DB.batch([
      guard,
      ...statements,
      ...(markDirty
        ? [
            this.env.DB.prepare(
              'UPDATE sync_control SET summary_dirty=1 WHERE id=1'
            ),
          ]
        : []),
    ]);
    if (markDirty) this.dirtyMarked = true;
  }
  async token(account: AccountRow): Promise<string> {
    await this.renew();
    let token = this.tokens.get(account.id);
    if (!token) {
      token = getValidAccessToken(account, this.env, this.trackFetch);
      this.tokens.set(account.id, token);
    }
    return token;
  }
  async release(): Promise<void> {
    // Aggregate measured D1 cost once per invocation, including index writes.
    // Leave wide headroom for release/checkpoint costs and account-wide usage.
    await this.rawEnv.DB.prepare(
      `UPDATE sync_control SET usage_day=?,
      rows_read=CASE WHEN usage_day=? THEN rows_read+? ELSE ? END,
      rows_written=CASE WHEN usage_day=? THEN rows_written+? ELSE ? END
      WHERE id=1 AND EXISTS(SELECT 1 FROM sync_lock WHERE owner=? AND locked_until>?)`
    )
      .bind(
        nowIso().slice(0, 10),
        nowIso().slice(0, 10),
        this.rowsRead,
        this.rowsRead,
        nowIso().slice(0, 10),
        this.rowsWritten + 2,
        this.rowsWritten + 2,
        this.owner,
        Math.floor(Date.now() / 1000)
      )
      .run();
    // Reserved DB capacity, and an owner condition: never release a successor.
    await this.rawEnv.DB.prepare(
      `UPDATE sync_lock SET owner=NULL,locked_until=0 WHERE name='global' AND owner=?`
    )
      .bind(this.owner)
      .run();
  }
}
