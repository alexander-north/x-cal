import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { System, BASE, DAY, HOUR, at, event } from './helpers/system';
import { RunContext } from '../src/sync/runtime';
import { queueStatements, eventStatements } from '../src/sync/store';
import { promoteRepairs, migrateSchedule } from '../src/sync/schedule';
import { getSyncHealth, refreshSummary } from '../src/sync/health';
import { midnight, normalizeEvent } from '../src/sync/model';
import { finishAudit, newAudit } from '../src/sync/audit';
import type { AccountRow } from '../src/types';
import { drainRepairs } from '../src/sync/reconcile';

vi.mock('../src/google/auth', () => ({
  getValidAccessToken: async (a: any) => a.id,
}));
let s: System;
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(BASE);
  s = new System();
});
afterEach(() => {
  s.close();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
async function ticks(n = 18) {
  for (let i = 0; i < n; i++) {
    s.advance();
    await s.tick();
  }
}
async function setup(offset = DAY) {
  await s.accounts(['a', 'b', 'c', 'd', 'e', 'f']);
  s.set(
    'a',
    event({
      start: { dateTime: at(offset) },
      end: { dateTime: at(offset + HOUR) },
    })
  );
  await ticks();
}
async function locked(work: (ctx: RunContext) => Promise<void>) {
  s.resetBudget();
  const ctx = new RunContext(s.env);
  await ctx.acquire();
  try {
    await work(ctx);
  } finally {
    await ctx.release();
  }
}

it('renews six simultaneous week audits before their rolling coverage expires', async () => {
  await s.accounts(['a', 'b', 'c', 'd', 'e', 'f']);
  await ticks(18);
  const accounts = s.sql
    .prepare('SELECT * FROM accounts')
    .all() as unknown as AccountRow[];
  for (const account of accounts)
    await locked(async (ctx) => {
      await finishAudit(
        ctx,
        account,
        'week',
        newAudit(7 * DAY + 6 * HOUR),
        accounts
      );
    });
  s.sql
    .prepare("UPDATE sync_jobs SET completed_at=? WHERE kind='full'")
    .run(Date.now() - 12 * HOUR);
  const next = Number(
    s.sql
      .prepare("SELECT MIN(next_run) AS n FROM sync_jobs WHERE kind='week'")
      .get()!.n
  );
  s.advance(next - Date.now());
  // Keep independent source/near checks current while exercising the week
  // boundary: all six week receipts have the same expiration time.
  s.sql
    .prepare('UPDATE accounts SET last_success=?')
    .run(new Date().toISOString());
  s.sql
    .prepare(
      "UPDATE sync_jobs SET completed_at=?,covered_until=?,next_run=? WHERE kind='near'"
    )
    .run(Date.now(), Date.now() + 25 * HOUR, Date.now() + 50 * 60000);
  for (let i = 0; i < 12; i++) {
    await ticks(1);
    s.resetBudget();
    expect(
      (await getSyncHealth(s.env)).issues,
      new Date().toISOString()
    ).toEqual([]);
  }
});

it('renews audit coverage before it expires through repeated daily refreshes and natural aging', async () => {
  const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
  await s.accounts(ids);
  s.pageSize = 500;
  for (let i = 0; i < 60; i++)
    s.set(
      ids[i % ids.length],
      event({
        id: `aging-${i}`,
        start: { dateTime: at(3 * DAY) },
        end: { dateTime: at(3 * DAY + HOUR) },
      })
    );
  await ticks(180);
  for (let minute = 0; minute < 7 * 1440; minute++) {
    await ticks(1);
    if (minute % 5 === 0) {
      s.resetBudget();
      const health = await getSyncHealth(s.env);
      expect(health.issues, new Date().toISOString()).toEqual([]);
      expect(health.converged).toBe(true);
    }
  }
  for (const id of ids) expect(s.blocks(id)).toHaveLength(50);
}, 120000);

it('discovers and propagates a same-day change to all five targets within five minutes', async () => {
  await setup(HOUR);
  s.set(
    'a',
    event({
      summary: 'Urgent change',
      start: { dateTime: at(HOUR) },
      end: { dateTime: at(2 * HOUR) },
    })
  );
  await ticks(5);
  for (const id of ['b', 'c', 'd', 'e', 'f'])
    expect(s.blocks(id)[0].summary).toBe('X-Cal: Urgent change');
});
it('retains today’s applied interval and earliest deadline through successive distant moves', async () => {
  await setup(HOUR);
  s.failures.set('PUT:b', 503);
  s.set(
    'a',
    event({
      start: { dateTime: at(80 * DAY) },
      end: { dateTime: at(80 * DAY + HOUR) },
    })
  );
  await s.sync('a');
  const first = s.sql
    .prepare("SELECT * FROM sync_repairs WHERE target_account_id='b'")
    .get()!;
  expect(first.priority).toBe(0);
  expect(first.impact_start).toBe(BASE + HOUR);
  s.advance();
  s.set(
    'a',
    event({
      start: { dateTime: at(85 * DAY) },
      end: { dateTime: at(85 * DAY + HOUR) },
    })
  );
  await s.sync('a');
  const next = s.sql
    .prepare("SELECT * FROM sync_repairs WHERE target_account_id='b'")
    .get()!;
  expect(next.deadline).toBe(first.deadline);
  expect(next.created_at).toBe(first.created_at);
  expect(next.impact_start).toBe(first.impact_start);
  expect(
    s.sql
      .prepare("SELECT applied_start FROM copies WHERE target_account_id='b'")
      .get()?.applied_start
  ).toBe(BASE + HOUR);
  s.failures.clear();
  await ticks(10);
  expect(s.blocks('b')[0].start?.dateTime).toBe(at(85 * DAY));
});
it('promotes future jobs as the clock advances without any source edit', async () => {
  await setup(8 * DAY);
  const id = String(s.sql.prepare('SELECT id FROM events').get()!.id);
  await locked(async (ctx) => {
    await ctx.write(queueStatements(ctx, [id], 'b'));
  });
  const first = s.sql
    .prepare('SELECT priority,deadline FROM sync_repairs')
    .get()!;
  expect(first.priority).toBe(2);
  s.advance(2 * DAY);
  await locked(promoteRepairs);
  const next = s.sql
    .prepare('SELECT priority,deadline FROM sync_repairs')
    .get()!;
  expect(next.priority).toBe(1);
  expect(Number(next.deadline)).toBeLessThanOrEqual(Number(first.deadline));
});
it('gives month and distant work reserved turns despite a higher-priority week backlog', async () => {
  await s.accounts(['a', 'b']);
  for (const [id, days] of [
    ['week', 3],
    ['month', 14],
    ['distant', 80],
  ] as const)
    s.set(
      'a',
      event({
        id,
        start: { dateTime: at(days * DAY) },
        end: { dateTime: at(days * DAY + HOUR) },
      })
    );
  await ticks(30);
  const accounts = s.sql
    .prepare('SELECT * FROM accounts')
    .all() as unknown as AccountRow[];
  const originals = s.sql
    .prepare('SELECT id FROM events')
    .all()
    .map((e) => String(e.id));
  for (const [offset, selected] of [
    [0, 'month'],
    [600000, 'distant'],
  ] as const) {
    vi.setSystemTime(Math.ceil(Date.now() / 1200000) * 1200000 + offset);
    await locked(async (ctx) => {
      await ctx.write(queueStatements(ctx, originals, 'b'));
    });
    const remote = s
      .blocks('b')
      .find(
        (e) => e.extendedProperties!.private!.xcal_source_event === selected
      )!;
    await locked(async (ctx) => {
      await drainRepairs(ctx, accounts);
    });
    const first = s.requests.find(
      (r) => r.method === 'GET' && /\/events\//.test(r.url.pathname)
    );
    expect(first?.url.pathname.endsWith('/' + remote.id)).toBe(true);
  }
});
it('records semantic no-ops without rewriting the original or copy rows', async () => {
  await setup(3 * DAY);
  const before = s.sql.prepare('SELECT * FROM events').get();
  const copies = s.sql.prepare('SELECT * FROM copies ORDER BY id').all();
  s.set(
    'a',
    event({
      start: { dateTime: at(3 * DAY) },
      end: { dateTime: at(3 * DAY + HOUR) },
      updated: at(HOUR),
    })
  );
  await ticks(5);
  expect(s.sql.prepare('SELECT * FROM events').get()).toEqual(before);
  expect(s.sql.prepare('SELECT * FROM copies ORDER BY id').all()).toEqual(
    copies
  );
});
it('checks a moved-out-of-window copy by its existing ID instead of creating another block', async () => {
  await setup(HOUR);
  const block = s.blocks('b')[0];
  s.google('b').set(block.id, {
    ...block,
    start: { dateTime: at(200 * DAY) },
    end: { dateTime: at(200 * DAY + HOUR) },
  });
  s.sql.exec(
    "UPDATE sync_jobs SET next_run=0 WHERE account_id='b' AND kind='near'"
  );
  await ticks(12);
  expect(s.blocks('b')).toHaveLength(1);
  expect(s.blocks('b')[0].id).toBe(block.id);
  expect(s.blocks('b')[0].start?.dateTime).toBe(at(HOUR));
});
it('does not acknowledge a superseding revision after a remote write', async () => {
  await s.accounts(['a', 'b']);
  s.set('a', event());
  s.afterCreate = async () => {
    s.sql.exec(
      "UPDATE events SET hash='new-revision'; UPDATE sync_repairs SET revision='new-revision'"
    );
  };
  await s.sync('a');
  await s.sync('a');
  const saved = s.sql.prepare('SELECT applied_hash FROM copies').get();
  const pending = s.sql.prepare('SELECT revision FROM sync_repairs').get();
  // If the next invocation already applied the replacement, the hashes must
  // agree. Otherwise the new job must still exist after the old acknowledgement.
  expect(pending?.revision ?? saved?.applied_hash).toBe('new-revision');
});
it('resumes onboarding across a page of originals sharing identical end times', async () => {
  await s.accounts(['a', 'b']);
  for (let i = 0; i < 61; i++)
    s.set('a', event({ id: `meeting-${String(i).padStart(3, '0')}` }));
  await ticks(130);
  await s.accounts(['c']);
  await ticks(90);
  expect(s.blocks('c')).toHaveLength(61);
  expect(
    s.sql.prepare("SELECT backfill_done FROM accounts WHERE id='c'").get()
      ?.backfill_done
  ).toBe(1);
});
it('keeps legacy applied intervals unknown when a pending revision differs from the copy', async () => {
  await setup(HOUR);
  s.sql.exec(
    "UPDATE events SET hash='new'; UPDATE copies SET applied_start=NULL,applied_end=NULL; UPDATE sync_control SET backfill_done=0,backfill_cursor=NULL"
  );
  await locked(async (ctx) => {
    await migrateSchedule(
      ctx,
      (await ctx.env.DB.prepare('SELECT * FROM accounts').all<any>()).results
    );
  });
  expect(
    s.sql.prepare('SELECT applied_start FROM copies LIMIT 1').get()
      ?.applied_start
  ).toBeNull();
});
it('evaluates all-day midnight across both DST transitions and half-hour offsets', () => {
  expect(
    midnight('2026-03-09', 'America/New_York') -
      midnight('2026-03-08', 'America/New_York')
  ).toBe(23 * HOUR);
  expect(
    midnight('2026-11-02', 'America/New_York') -
      midnight('2026-11-01', 'America/New_York')
  ).toBe(25 * HOUR);
  expect(new Date(midnight('2026-09-23', 'Asia/Kolkata')).toISOString()).toBe(
    '2026-09-22T18:30:00.000Z'
  );
});
it('reports within-policy distant backlog separately from convergence and overdue work', async () => {
  await setup(80 * DAY);
  const id = String(s.sql.prepare('SELECT id FROM events').get()!.id);
  await locked(async (ctx) => {
    await ctx.write(queueStatements(ctx, [id], 'b'));
    await refreshSummary(ctx);
  });
  s.resetBudget();
  let health = await getSyncHealth(s.env);
  expect(health.state).toBe('catching_up');
  expect(health.ok).toBe(true);
  expect(health.converged).toBe(false);
  s.sql.exec('UPDATE sync_repairs SET deadline=0');
  s.resetBudget();
  health = await getSyncHealth(s.env);
  expect(health.state).toBe('degraded');
  expect(health.issues).toContain(
    'A busy-block repair deadline has been missed'
  );
});
it('checks current queue heads even if the cached summary was corrupted to zero', async () => {
  await setup();
  await locked(async (ctx) => {
    await ctx.write(
      queueStatements(
        ctx,
        [String(s.sql.prepare('SELECT id FROM events').get()!.id)],
        'b'
      )
    );
  });
  s.sql.exec(`UPDATE sync_control SET summary='{"repairs":0,"urgent":0}'`);
  s.resetBudget();
  expect((await getSyncHealth(s.env)).converged).toBe(false);
  s.advance(HOUR);
  await locked(refreshSummary);
  const summary = JSON.parse(
    String(s.sql.prepare('SELECT summary FROM sync_control').get()!.summary)
  );
  expect(summary.repairs).toBe(1);
});
it('defers changing backlog totals without losing dirtiness or hiding overdue work', async () => {
  await setup(80 * DAY);
  s.sql.exec('UPDATE sync_control SET summary_at=NULL');
  await locked(refreshSummary);
  const refreshedAt = Date.now();
  await locked(async (ctx) => {
    await ctx.write(
      queueStatements(ctx, [String(s.sql.prepare('SELECT id FROM events').get()!.id)], 'b')
    );
  });
  s.sql.exec('UPDATE sync_repairs SET deadline=0');
  for (let minute = 1; minute < 5; minute++) {
    s.advance();
    await locked(refreshSummary);
    const state = s.sql.prepare('SELECT summary_at,summary_dirty FROM sync_control').get()!;
    expect(state.summary_at).toBe(refreshedAt);
    expect(state.summary_dirty).toBe(1);
    s.resetBudget();
    const health = await getSyncHealth(s.env);
    expect(health.converged).toBe(false);
    expect(health.issues).toContain('A busy-block repair deadline has been missed');
  }
  s.advance();
  await locked(refreshSummary);
  const state = s.sql.prepare('SELECT summary,summary_at,summary_dirty FROM sync_control').get()!;
  expect(state.summary_at).toBe(Date.now());
  expect(state.summary_dirty).toBe(0);
  expect(JSON.parse(String(state.summary))).toMatchObject({ repairs: 1, distant: 1 });
});
it('reports recovery immediately when both queues empty before totals refresh', async () => {
  await setup();
  s.sql.exec(`UPDATE sync_control SET summary_dirty=1,
    summary='{"repairs":4,"urgent":4,"repair_errors":1,"orphans":2,"orphan_errors":1}'`);
  s.resetBudget();
  const health = await getSyncHealth(s.env);
  expect(health.ok).toBe(true);
  expect(health.converged).toBe(true);
  expect(health.repairsRemaining).toBe(0);
  expect(health.pendingByTier).toEqual({ urgent: 0, week: 0, month: 0, distant: 0 });
});
it('stops all scheduled calendar calls when the persisted engine mode is paused', async () => {
  await setup();
  s.sql.exec("UPDATE sync_control SET mode='paused'");
  await s.tick();
  expect(s.requests).toHaveLength(0);
  s.resetBudget();
  expect((await getSyncHealth(s.env)).ok).toBe(false);
});
it('throttles before the free-tier allowance and resumes after the UTC day changes', async () => {
  await setup();
  s.sql
    .prepare('UPDATE sync_control SET usage_day=?,rows_written=45000')
    .run(new Date().toISOString().slice(0, 10));
  await s.tick();
  expect(s.requests).toHaveLength(0);
  s.advance(DAY);
  await s.tick();
  expect(s.requests.length).toBeGreaterThan(0);
});

it('restores a historical block that was silently moved into the future', async () => {
  await setup(HOUR);
  const block = s.blocks('b')[0];
  s.advance(3 * HOUR);
  s.google('b').set(block.id, {
    ...block,
    start: { dateTime: at(DAY) },
    end: { dateTime: at(DAY + HOUR) },
  });
  s.sql.exec(
    "UPDATE sync_jobs SET next_run=0 WHERE account_id='b' AND kind='near'"
  );
  await ticks(15);
  expect(s.blocks('b')).toHaveLength(1);
  expect(s.blocks('b')[0].id).toBe(block.id);
  expect(s.blocks('b')[0].start?.dateTime).toBe(at(HOUR));
});
it('recomputes all-day boundaries after a calendar timezone changes', async () => {
  await s.accounts(['a', 'b']);
  s.set(
    'a',
    event({ start: { date: '2026-09-23' }, end: { date: '2026-09-24' } })
  );
  await ticks();
  expect(s.sql.prepare('SELECT start_ms FROM events').get()?.start_ms).toBe(
    midnight('2026-09-23', 'America/New_York')
  );
  s.timeZone = 'Asia/Tokyo';
  await ticks(15);
  expect(s.sql.prepare('SELECT start_ms FROM events').get()?.start_ms).toBe(
    midnight('2026-09-23', 'Asia/Tokyo')
  );
  expect(s.blocks('b')).toHaveLength(1);
});
it('runs a preparation backfill without calling Google and keeps the engine unactivated', async () => {
  await setup();
  s.sql.exec(
    "UPDATE sync_control SET mode='preparing',backfill_done=0,backfill_cursor=NULL"
  );
  await s.tick();
  expect(s.requests).toHaveLength(0);
  expect(
    s.sql.prepare('SELECT mode,backfill_done FROM sync_control').get()
  ).toMatchObject({ mode: 'preparing', backfill_done: 1 });
});

it('establishes the new horizon for migrated accounts even when their legacy delta token is valid', async () => {
  await s.accounts(['a', 'b']);
  await ticks(12);
  const token = s.sql
    .prepare("SELECT sync_token FROM accounts WHERE id='a'")
    .get()?.sync_token;
  expect(token).toBeTruthy();
  // This unchanged original was outside the prior 90-day snapshot and is not
  // in the old delta feed. The first new baseline must discover it.
  s.google('a').set(
    'entering-horizon',
    event({
      id: 'entering-horizon',
      start: { dateTime: at(90 * DAY + 12 * HOUR) },
      end: { dateTime: at(90 * DAY + 13 * HOUR) },
    })
  );
  s.sql.exec("UPDATE accounts SET covered_until=NULL WHERE id='a'");
  await s.sync('a');
  expect(
    s.requests.some(
      (r) =>
        r.url.searchParams.has('timeMin') &&
        !r.url.searchParams.has('syncToken')
    )
  ).toBe(true);
  expect(
    Number(
      s.sql.prepare("SELECT covered_until FROM accounts WHERE id='a'").get()
        ?.covered_until
    )
  ).toBeGreaterThanOrEqual(Date.now() + 90 * DAY);
  await ticks(6);
  expect(
    s
      .blocks('b')
      .some(
        (e) =>
          e.extendedProperties?.private?.xcal_source_event ===
          'entering-horizon'
      )
  ).toBe(true);
});

it('prepares multiple bounded metadata batches per turn and resumes without calendar calls', async () => {
  await s.accounts(['a', 'b']);
  s.sql
    .exec(`WITH RECURSIVE n(v) AS (VALUES(1) UNION ALL SELECT v+1 FROM n WHERE v<300)
    INSERT INTO events(id,source_account_id,google_event_id,start_time,end_time,last_updated,hash)
    SELECT printf('event-%04d',v),'a',printf('remote-%04d',v),'2026-09-23T12:00:00Z','2026-09-23T13:00:00Z','','legacy' FROM n;
    UPDATE sync_control SET mode='preparing'`);
  await s.tick();
  expect(s.requests).toHaveLength(0);
  expect(
    s.sql
      .prepare('SELECT COUNT(*) AS n FROM events WHERE start_ms IS NOT NULL')
      .get()?.n
  ).toBe(250);
  expect(
    s.sql.prepare('SELECT backfill_done FROM sync_control').get()?.backfill_done
  ).toBe(0);
  expect(s.maxDbCalls).toBeLessThanOrEqual(50);
  await s.tick();
  expect(s.requests).toHaveLength(0);
  expect(
    s.sql
      .prepare('SELECT COUNT(*) AS n FROM events WHERE start_ms IS NOT NULL')
      .get()?.n
  ).toBe(300);
  expect(
    s.sql.prepare('SELECT mode,backfill_done FROM sync_control').get()
  ).toMatchObject({ mode: 'preparing', backfill_done: 1 });
});

it('finishes a 1,000-instance source snapshot in one source turn with fixed pagination options', async () => {
  await s.accounts(['a', 'b']);
  s.pageSize = 500;
  // Establish migration and account jobs before the large daily snapshot.
  await ticks(8);
  for (let i = 0; i < 1000; i++)
    s.set(
      'a',
      event({
        id: `instance-${i}`,
        recurringEventId: `series-${Math.floor(i / 10)}`,
      })
    );
  const result = await s.sync('a', true);
  expect(result.tokenAdvanced).toBe(true);
  expect(
    s.sql
      .prepare("SELECT scan_state,listing_size FROM accounts WHERE id='a'")
      .get()
  ).toMatchObject({ scan_state: null, listing_size: 500 });
  const pages = s.requests.filter(
    (r) =>
      r.calendar === 'a' &&
      r.method === 'GET' &&
      !r.url.searchParams.has('privateExtendedProperty')
  );
  expect(pages.length).toBe(2);
  expect(pages[0].url.searchParams.get('timeMin')).toBe(
    pages[1].url.searchParams.get('timeMin')
  );
  expect(pages[1].url.searchParams.get('maxResults')).toBe('500');
  expect(s.maxDbCalls).toBeLessThanOrEqual(50);
});

it('backs off a failed destination without withholding other destinations’ urgent changes', async () => {
  await setup(HOUR);
  s.failures.set('PUT:b', 503);
  s.set(
    'a',
    event({
      summary: 'First edit',
      start: { dateTime: at(HOUR) },
      end: { dateTime: at(2 * HOUR) },
    })
  );
  await ticks(5);
  const retry = Number(
    s.sql.prepare("SELECT target_retry FROM accounts WHERE id='b'").get()!
      .target_retry
  );
  expect(retry).toBeGreaterThan(0);
  s.set(
    'a',
    event({
      summary: 'Second edit',
      start: { dateTime: at(HOUR) },
      end: { dateTime: at(2 * HOUR) },
    })
  );
  await ticks(5);
  for (const id of ['c', 'd', 'e', 'f'])
    expect(s.blocks(id)[0].summary).toBe('X-Cal: Second edit');
  s.failures.clear();
  await ticks(15);
  expect(s.blocks('b')[0].summary).toBe('X-Cal: Second edit');
  expect(
    s.sql.prepare("SELECT target_error FROM accounts WHERE id='b'").get()
      ?.target_error
  ).toBeNull();
});

it('restarts a legacy partial snapshot rather than inferring absence from missing new-format page receipts', async () => {
  await s.accounts(['a', 'b']);
  s.pageSize = 1;
  for (let i = 0; i < 3; i++) s.set('a', event({ id: `legacy-page-${i}` }));
  await s.sync('a');
  const raw = s.sql
    .prepare("SELECT scan_state FROM accounts WHERE id='a'")
    .get()!.scan_state;
  const scan = JSON.parse(String(raw));
  delete scan.version;
  delete scan.audit;
  s.sql
    .prepare("UPDATE accounts SET scan_state=? WHERE id='a'")
    .run(JSON.stringify(scan));
  s.sql.exec('DELETE FROM scan_pages');
  await ticks(20);
  expect(
    s.sql
      .prepare("SELECT COUNT(*) AS n FROM events WHERE status='cancelled'")
      .get()?.n
  ).toBe(0);
  expect(s.blocks('b')).toHaveLength(3);
});

it('an audit recreates lost cancellation work from the durable copy repair marker', async () => {
  await setup(HOUR);
  s.failures.set('DELETE:b', 503);
  s.cancel('a');
  await ticks(5);
  expect(s.blocks('b')).toHaveLength(1);
  s.sql.exec(
    "DELETE FROM sync_repairs WHERE target_account_id='b'; UPDATE accounts SET target_retry=0; UPDATE sync_jobs SET next_run=0 WHERE account_id='b' AND kind='near'"
  );
  s.failures.clear();
  await ticks(12);
  expect(s.blocks('b')).toHaveLength(0);
});

it('does not restart paginated recovery when an audit queues the same revision again', async () => {
  await setup();
  const id = String(s.sql.prepare('SELECT id FROM events').get()!.id);
  await locked(async (ctx) => {
    await ctx.write(queueStatements(ctx, [id], 'b', true));
  });
  s.sql.exec("UPDATE sync_repairs SET lookup_page_token='saved-page'");
  await locked(async (ctx) => {
    await ctx.write(queueStatements(ctx, [id], 'b', true));
  });
  expect(
    s.sql.prepare('SELECT lookup_page_token FROM sync_repairs').get()
      ?.lookup_page_token
  ).toBe('saved-page');
  s.sql.exec("UPDATE events SET hash='replacement-revision'");
  await locked(async (ctx) => {
    await ctx.write(queueStatements(ctx, [id], 'b', true));
  });
  expect(
    s.sql.prepare('SELECT lookup_page_token FROM sync_repairs').get()
      ?.lookup_page_token
  ).toBeNull();
});

it('chooses the first instant of a civil day when midnight is skipped or repeated', async () => {
  const { localDate } = await import('../src/sync/model');
  for (const [date, zone] of [
    ['2026-04-24', 'Africa/Cairo'],
    ['2026-10-30', 'Africa/Cairo'],
    ['2026-10-25', 'Asia/Beirut'],
    ['2026-11-01', 'America/Havana'],
    ['2010-10-29', 'Asia/Amman'],
    ['2018-11-04', 'America/Sao_Paulo'],
  ]) {
    const instant = midnight(date, zone);
    expect(localDate(instant, zone), `${date} ${zone}`).toBe(date);
    expect(
      localDate(instant - 1, zone),
      `${date} ${zone} must use the first midnight`
    ).not.toBe(date);
  }
});

it('checks 300 near-term copies with at most 140 Google requests in a quiet hour', async () => {
  await s.accounts(['a', 'b', 'c', 'd', 'e', 'f']);
  s.pageSize = 500;
  const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
  for (let i = 0; i < 60; i++) s.set(ids[i % 6], event({ id: `quiet-${i}` }));
  await ticks(180);
  expect(s.sql.prepare('SELECT COUNT(*) AS n FROM sync_repairs').get()?.n).toBe(
    0
  );
  let requests = 0;
  for (let i = 0; i < 60; i++) {
    s.advance();
    await s.tick();
    requests += s.requests.length;
  }
  expect(requests).toBeGreaterThanOrEqual(120);
  expect(requests).toBeLessThanOrEqual(140);
  for (const id of ids) expect(s.blocks(id)).toHaveLength(50);
});

it('places new same-day work ahead of an overdue far-future backlog', async () => {
  await setup(80 * DAY);
  const oldId = String(s.sql.prepare('SELECT id FROM events').get()!.id);
  const accounts = s.sql.prepare('SELECT * FROM accounts').all() as any[];
  const urgent = normalizeEvent(
    accounts.find((a) => a.id === 'a'),
    event({
      id: 'urgent',
      start: { dateTime: at(HOUR) },
      end: { dateTime: at(2 * HOUR) },
    })
  );
  await locked(async (ctx) => {
    await ctx.write(queueStatements(ctx, [oldId]));
  });
  s.sql.exec('UPDATE sync_repairs SET deadline=0');
  await locked(async (ctx) => {
    await ctx.write(eventStatements(ctx, [urgent], [urgent.id]));
  });
  const { drainRepairs } = await import('../src/sync/reconcile');
  await locked(async (ctx) => {
    await drainRepairs(ctx, accounts);
  });
  expect(
    ['b', 'c', 'd', 'e', 'f'].some((id) =>
      s
        .blocks(id)
        .some(
          (e) => e.extendedProperties?.private?.xcal_source_event === 'urgent'
        )
    )
  ).toBe(true);
});
