// Test-only entry point. Never deployed: measures the real sync engine against
// Miniflare D1, including batches, lease operations, and health requests.
import { syncNextAccount } from '../../src/sync/engine.ts';
import { getSyncHealth, refreshSummary } from '../../src/sync/health.ts';
import { advancePrivacy } from '../../src/sync/privacy.ts';
import { RunContext } from '../../src/sync/runtime.ts';

const RealDate = Date;
let now = RealDate.now();
globalThis.Date = class extends RealDate {
  constructor(...args) {
    super(...(args.length ? args : [now]));
  }
  static now() {
    return now;
  }
};

export default {
  async fetch(request, env) {
    const input = await request.json();
    now = input.now;
    const queries = new Map();
    const statements = new WeakMap();
    function record(sql, result) {
      if (
        !Number.isFinite(result.meta.rows_read) ||
        !Number.isFinite(result.meta.rows_written)
      )
        throw new Error('D1 row accounting unavailable');
      const entry = queries.get(sql) ?? {
        sql,
        calls: 0,
        rowsRead: 0,
        rowsWritten: 0,
      };
      entry.calls++;
      entry.rowsRead += result.meta.rows_read;
      entry.rowsWritten += result.meta.rows_written;
      queries.set(sql, entry);
      return result;
    }
    function wrap(statement, sql) {
      const proxy = new Proxy(statement, {
        get(target, key) {
          if (key === 'bind')
            return (...args) => wrap(target.bind(...args), sql);
          if (key === 'first')
            return async (column) => {
              const result = record(sql, await target.all());
              return column
                ? (result.results[0]?.[column] ?? null)
                : (result.results[0] ?? null);
            };
          if (key === 'run' || key === 'all')
            return async () => record(sql, await target[key]());
          return Reflect.get(target, key);
        },
      });
      statements.set(proxy, { statement, sql });
      return proxy;
    }
    const DB = new Proxy(env.DB, {
      get(target, key) {
        if (key === 'prepare') return (sql) => wrap(target.prepare(sql), sql);
        if (key === 'batch')
          return async (batch) => {
            const raw = batch.map((s) => statements.get(s));
            const results = await target.batch(raw.map((s) => s.statement));
            return results.map((r, i) => record(raw[i].sql, r));
          };
        return Reflect.get(target, key);
      },
    });
    const metered = { ...env, DB };
    if (input.privacy) {
      const ctx = new RunContext(metered);
      await ctx.acquire();
      try {
        const accounts = await ctx.env.DB.prepare('SELECT * FROM accounts').all();
        await advancePrivacy(ctx, accounts.results);
      } finally {
        await ctx.release();
      }
      return Response.json({ queries: [...queries.values()] });
    }
    if (input.summary) {
      const ctx = new RunContext(metered);
      await ctx.acquire();
      try {
        await refreshSummary(ctx);
      } finally {
        await ctx.release();
      }
      return Response.json({ queries: [...queries.values()] });
    }
    if (input.probes) {
      const results = [];
      for (const q of input.probes)
        results.push(
          await DB.prepare(q.sql)
            .bind(...(q.args ?? []))
            .all()
        );
      if (input.health) await getSyncHealth(metered);
      return Response.json({ queries: [...queries.values()], results });
    }
    await syncNextAccount(metered);
    const health = input.health ? await getSyncHealth(metered) : undefined;
    return Response.json({ queries: [...queries.values()], health });
  },
};
