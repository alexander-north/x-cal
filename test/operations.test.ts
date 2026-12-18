import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BASE, DAY, HOUR, System, event, at } from './helpers/system';
import {
  requestVerification,
  advanceVerification,
  verificationStatus,
} from '../src/sync/verify';
import { checkAlerts } from '../src/sync/alerts';
import { setAccountPrivacy } from '../src/sync/privacy';
import { RunContext } from '../src/sync/runtime';
import { getSyncHealth } from '../src/sync/health';
import { getSyncRepairCountsBySource } from '../src/db/queries';
import { renderAdminPage } from '../src/ui/admin';
import { compactEvent } from '../src/sync/model';
import type { AccountRow } from '../src/types';

const auth = vi.hoisted(() => ({ broken: '' }));
vi.mock('../src/google/auth', () => ({
  getValidAccessToken: async (a: AccountRow) => {
    if (a.id === auth.broken) throw new Error('Token refresh failed');
    return a.id;
  },
}));

let s: System;
const accounts = () =>
  s.sql.prepare('SELECT * FROM accounts').all() as unknown as AccountRow[];
async function ticks(n: number) {
  while (n--) {
    s.advance();
    await s.tick();
  }
}
beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(BASE);
  auth.broken = '';
  s = new System();
  await s.accounts();
  await ticks(12);
  s.resetBudget();
});
afterEach(() => {
  s.close();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('yields failed token refresh audits to other calendars and retries independently', async () => {
  auth.broken = 'a';
  s.sql.exec(
    "UPDATE sync_jobs SET next_run=CASE WHEN account_id='a' THEN 0 ELSE 1 END WHERE kind='near'"
  );
  const before = Date.now();
  await ticks(6);
  const jobs = s.sql
    .prepare("SELECT * FROM sync_jobs WHERE kind='near' ORDER BY account_id")
    .all();
  expect(jobs[0].last_error).toContain('Token refresh failed');
  expect(jobs[1].completed_at).toBeGreaterThan(before);
  expect(jobs[2].completed_at).toBeGreaterThan(before);
  auth.broken = '';
  await ticks(6);
  expect(
    s.sql
      .prepare(
        "SELECT last_error FROM sync_jobs WHERE account_id='a' AND kind='near'"
      )
      .get()?.last_error
  ).toBeNull();
});

it('bounds each privacy page, advances live copies first and resumes after the budget reset', async () => {
  s.sql
    .exec(`WITH RECURSIVE n(v) AS (VALUES(1) UNION ALL SELECT v+1 FROM n WHERE v<5400)
    INSERT INTO events(id,source_account_id,google_event_id,start_time,end_time,last_updated,hash,start_ms,end_ms)
    SELECT 'h'||v,'a','h'||v,'2020-01-01','2020-01-02','','old',1577836800000,1577923200000 FROM n;
    INSERT INTO copies(id,event_id,target_account_id,google_event_id,last_synced,applied_end)
    SELECT id,id,'b',id,'',end_ms FROM events`);
  s.set('a', event({ id: 'today' }));
  await ticks(7);
  s.resetBudget();
  await setAccountPrivacy(s.env, 'b', true);
  const pending = () =>
    s.sql
      .prepare('SELECT COUNT(*) n FROM sync_repairs WHERE privacy_job=1')
      .get()?.n;
  expect(pending()).toBe(1);
  await ticks(2);
  expect(s.blocks('b')[0].summary).toBe('Busy');
  expect(pending()).toBeLessThanOrEqual(8);
  s.sql
    .prepare('UPDATE sync_control SET usage_day=?,rows_written=23000')
    .run(new Date().toISOString().slice(0, 10));
  await ticks(6);
  expect(pending()).toBe(0);
  s.resetBudget();
  const health = await getSyncHealth(s.env);
  expect(health.privacyDeferred).toBe(true);
  expect(health.converged).toBe(false);
  const cursor = () =>
    String(
      s.sql.prepare("SELECT privacy_cursor FROM accounts WHERE id='b'").get()
        ?.privacy_cursor
    );
  const saved = cursor();
  s.advance(DAY);
  await ticks(6);
  expect(cursor()).not.toBe(saved);
  expect(pending()).toBeLessThanOrEqual(8);
});

it('finishes multi-page privacy reversals and handles identical end times', async () => {
  for (let i = 0; i < 20; i++) s.set('a', event({ id: 't' + i }));
  await ticks(35);
  s.resetBudget();
  await setAccountPrivacy(s.env, 'b', true);
  await ticks(5);
  s.resetBudget();
  await setAccountPrivacy(s.env, 'b', false);
  await ticks(35);
  expect(s.blocks('b')).toHaveLength(20);
  expect(s.blocks('b').every((e) => e.summary === 'X-Cal: Meeting')).toBe(true);
  expect(accounts().find((a) => a.id === 'b')?.privacy_cursor).toBeNull();
});

async function verifyStep() {
  s.resetBudget();
  const ctx = new RunContext(s.env);
  await ctx.acquire();
  try {
    await advanceVerification(ctx, accounts());
  } finally {
    await ctx.release();
  }
  expect(s.requests.every((r) => r.method === 'GET')).toBe(true);
  return verificationStatus(s.env.DB);
}

it('checks Google independently across pages and explicitly requests a fresh repair pass', async () => {
  s.set('a', event());
  s.set('a', event({ id: 'second' }));
  await ticks(12);
  const [one, two] = s.blocks('b');
  s.google('b').delete(one.id);
  s.google('b').set(two.id, { ...two, summary: 'Drifted' });
  const block = s.blocks('c')[0];
  s.google('c').set('extra', { ...block, id: 'extra' });
  s.pageSize = 1;
  s.resetBudget();
  await requestVerification(s.env);
  await expect(requestVerification(s.env)).rejects.toThrow('Wait');
  let result = await verifyStep();
  expect(result?.report).toBeNull();
  expect(
    s.sql.prepare('SELECT state FROM verification').get()?.state
  ).not.toContain('Meeting');
  for (let i = 0; i < 10 && !result?.completed_at; i++)
    result = await verifyStep();
  expect(result?.report).toMatchObject({
    originals: 2,
    expected: 4,
    correct: 2,
    incorrect: 1,
    missing: 1,
    duplicates: 1,
    unexpected: 0,
  });
  expect(
    s.sql.prepare('SELECT state FROM verification').get()?.state
  ).toBeNull();
  s.pageSize = 50;
  s.resetBudget();
  await requestVerification(s.env, true);
  expect(accounts().every((a) => a.force_scan === 1)).toBe(true);
  await ticks(30);
  s.resetBudget();
  await requestVerification(s.env);
  await ticks(10);
  s.resetBudget();
  expect((await verificationStatus(s.env.DB))?.report).toMatchObject({
    expected: 4,
    correct: 4,
    duplicates: 0,
    missing: 0,
    incorrect: 0,
  });
});

it('does not certify partial verification after an error or a configuration change', async () => {
  await requestVerification(s.env);
  await verifyStep();
  s.failures.set('GET:b', 403);
  expect(await verifyStep()).toMatchObject({
    report: null,
    error: expect.stringContaining('Could not read'),
  });
  s.failures.clear();
  await requestVerification(s.env);
  s.sql.exec("UPDATE accounts SET privacy_mode=1 WHERE id='b'");
  expect(await verifyStep()).toMatchObject({
    report: null,
    error: expect.stringContaining('settings changed'),
  });
});

it('records actual source and target activity, with incoming failures on the affected row', async () => {
  s.set('b', event());
  s.failures.set('POST:c', 503);
  s.sql.exec("UPDATE accounts SET next_poll=0 WHERE id IN ('a','b')");
  await ticks(1);
  s.resetBudget();
  const logs = s.sql.prepare('SELECT * FROM sync_log').all() as any[];
  const html = renderAdminPage(
    accounts(),
    logs,
    { accounts: 3, events: 1, copies: 1 },
    [],
    await getSyncRepairCountsBySource(s.env.DB),
    await getSyncHealth(s.env)
  );
  expect(html).toContain('b@example.com → c@example.com');
  expect(html).toContain('Incoming · Write failed');
  expect(html).toContain('Outgoing · ');
  expect(html).not.toContain('Injected API failure');
});

it('retains no unrelated extended metadata on source events', () => {
  expect(
    compactEvent(
      event({ extendedProperties: { private: { unrelated: 'private' } } })
    ).extendedProperties
  ).toBeUndefined();
});

it('sends only opted-in persistent incidents and recovery, with retries and no sensitive data', async () => {
  const send = vi
    .fn()
    .mockResolvedValueOnce(new Response('', { status: 503 }))
    .mockResolvedValue(new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', send);
  const check = async () => {
    s.resetBudget();
    await checkAlerts(s.env);
  };
  s.sql.exec(
    "UPDATE accounts SET last_error='secret provider error' WHERE id='a'"
  );
  await check();
  expect(send).not.toHaveBeenCalled();
  s.env.ALERT_WEBHOOK_URL = 'https://alerts.invalid/test';
  await check();
  s.advance(5 * 60000);
  await check();
  expect(send).not.toHaveBeenCalled();
  s.advance(5 * 60000);
  await expect(check()).rejects.toThrow('delivery failed');
  await check();
  expect(send).toHaveBeenCalledTimes(1);
  s.advance(5 * 60000);
  await check();
  await check();
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1][1].body).not.toMatch(
    /secret|example\.com|provider/
  );
  expect(JSON.parse(send.mock.calls[1][1].body).status).toBe('degraded');
  s.sql
    .prepare('UPDATE accounts SET last_error=NULL,last_success=?')
    .run(new Date().toISOString());
  await check();
  await check();
  expect(send).toHaveBeenCalledTimes(3);
  expect(JSON.parse(send.mock.calls[2][1].body).status).toBe('recovered');
});

it('preserves the actual historical interval across a late reschedule and both privacy choices', async () => {
  const original = event({
    id: 'moved',
    start: { dateTime: at(HOUR) },
    end: { dateTime: at(2 * HOUR) },
  });
  s.set('a', original);
  await ticks(10);
  const block = s.blocks('b')[0];
  s.advance(3 * HOUR);
  s.set(
    'a',
    event({
      id: 'moved',
      start: { dateTime: at(120 * DAY) },
      end: { dateTime: at(121 * DAY) },
    })
  );
  await ticks(10);
  expect(
    s.sql
      .prepare("SELECT desired FROM events WHERE google_event_id='moved'")
      .get()?.desired
  ).toBe(0);
  for (const choice of [true, false]) {
    s.resetBudget();
    await setAccountPrivacy(s.env, 'b', choice);
    await ticks(9);
    expect(s.blocks('b')).toMatchObject([
      {
        id: block.id,
        start: block.start,
        end: block.end,
        summary: choice ? 'Busy' : 'X-Cal: Meeting',
      },
    ]);
    expect(
      s.sql
        .prepare('SELECT applied_end FROM copies WHERE google_event_id=?')
        .get(block.id)?.applied_end
    ).toBe(Date.parse(at(2 * HOUR)));
  }
});

it('distinguishes passing scheduler health from a verification mismatch and keeps preview read-only', async () => {
  const report = {
    originals: 1,
    expected: 2,
    correct: 1,
    missing: 1,
    incorrect: 0,
    duplicates: 0,
    unexpected: 0,
    byTarget: { b: 1, c: 0 },
  };
  const result = {
    started_at: Date.now() - 60000,
    completed_at: Date.now(),
    error: null,
    report,
  };
  const page = (mode: 'access' | 'preview') =>
    renderAdminPage(
      accounts(),
      [],
      { accounts: 3, events: 1, copies: 1 },
      [],
      [],
      { state: 'healthy', converged: true, issues: [], repairsRemaining: 0 },
      mode,
      mode === 'access' ? { provider: 'access', email: 'owner@example.invalid' } : undefined,
      result
    );
  const owner = page('access');
  expect(owner).toContain('Cloudflare Access');
  expect(owner).toContain('Review the last verification');
  expect(owner).toContain('Last check · 1 discrepancy');
  expect(owner).toContain('action="/admin/repair"');
  expect(page('preview')).not.toMatch(/action="\/admin\/(repair|verify)"/);
});

it('clears expired verification checkpoints without reporting partial success', async () => {
  await requestVerification(s.env);
  await verifyStep();
  s.advance(2 * HOUR + 60000);
  expect(await verifyStep()).toMatchObject({
    report: null,
    error: expect.stringContaining('expired'),
  });
  expect(
    s.sql.prepare('SELECT state FROM verification').get()?.state
  ).toBeNull();
  expect(
    s.sql.prepare('SELECT verify_pending FROM sync_control').get()
      ?.verify_pending
  ).toBe(0);
});
