import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { System, BASE, event } from './helpers/system';
import { getAccountDashboardStats, getStats } from '../src/db/queries';
import { publicStatus } from '../src/public-status';
import { removeAccountSafely } from '../src/sync/engine';
vi.mock('../src/google/auth', () => ({ getValidAccessToken: async (a: any) => a.id }));
let s: System;
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(BASE); s = new System(); });
afterEach(() => { s.close(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it('shares a persisted dashboard snapshot, bounds its age and recounts on expiry', async () => {
  await s.accounts(['a','b']); s.set('a', event());
  for(let i=0;i<6;i++){s.advance();await s.tick();}
  s.resetBudget();
  const [stats, rows] = await Promise.all([getStats(s.env.DB), getAccountDashboardStats(s.env.DB)]);
  expect(stats).toEqual({ accounts: 2, events: 1, copies: 1 });
  expect(rows.find(r => r.account_id === 'b')?.busy_blocks).toBe(1);
  s.sql.exec("UPDATE copies SET remote_state='deleted'");
  s.resetBudget();
  expect((await getStats(s.env.DB)).copies).toBe(1);
  expect(s.dbCalls).toBe(1); // no historical scans
  s.advance(60000); s.resetBudget();
  expect((await getStats(s.env.DB)).copies).toBe(0);
  expect(s.dbCalls).toBe(3); // one snapshot read, aggregate scan, snapshot write
});

it('caches minimal public status with single-flight, then reports new failures after 15s', async () => {
  await s.accounts(['a','b']);
  for(let i=0;i<6;i++){s.advance();await s.tick();}
  s.resetBudget();
  const [a,b] = await Promise.all([publicStatus(s.env), publicStatus(s.env)]);
  expect(a.status).toBe(200); expect(b.status).toBe(200);
  expect(s.dbCalls).toBe(5);
  const first = await a.json();
  expect(Object.keys(first as object).sort()).toEqual(['checkedAt','ok','state']);
  expect(await b.json()).toEqual(first);
  s.sql.exec("UPDATE accounts SET last_error='private error'");
  s.advance(14000);s.resetBudget();
  // Workers disallow cloning a response from an earlier request.
  const clone = vi.spyOn(Response.prototype, 'clone').mockImplementation(() => {
    throw new Error('Cannot reuse a stream from another request');
  });
  const cached = await publicStatus(s.env).finally(() => clone.mockRestore());
  expect(cached.status).toBe(200);expect(s.dbCalls).toBe(0);
  expect(await cached.json()).toEqual(first);
  expect(cached.headers.get('Cache-Control')).toContain('max-age=1');
  s.advance(1000);
  const stale = await publicStatus(s.env);
  expect(stale.status).toBe(503);
  expect(await stale.text()).not.toContain('private error');
});

it('keeps cleanup pagination on the same target despite source poll reordering', async () => {
  await s.accounts(); s.set('a',event());
  for(let i=0;i<6;i++){s.advance();await s.tick();}
  s.emptyManagedPages=5;
  s.resetBudget(); await removeAccountSafely(s.env,'a');
  const first = JSON.parse(s.sql.prepare("SELECT scan_state FROM accounts WHERE id='a'").get()!.scan_state as string);
  expect(first.targetId).toBe('b');expect(first.pageToken).toBeTruthy();
  for(let i=0;i<4;i++){
    s.sql.exec("UPDATE accounts SET next_poll=0 WHERE id='c'; UPDATE accounts SET next_poll=9999999999999 WHERE id='b'");
    s.advance();await s.tick();
    const progress=JSON.parse(s.sql.prepare("SELECT scan_state FROM accounts WHERE id='a'").get()!.scan_state as string);
    expect(progress.targetId).toBe('b');
    const listing=s.requests.find(r=>r.url.searchParams.has('privateExtendedProperty'));
    expect(listing?.calendar).toBe('b');expect(listing?.url.searchParams.get('pageToken')).toBeTruthy();
  }
  for(let i=0;i<15;i++){s.advance();await s.tick();}
  expect(s.sql.prepare("SELECT id FROM accounts WHERE id='a'").get()).toBeUndefined();
});

it('uses larger cleanup listings without exceeding fifteen conditional deletions per turn', async () => {
  await s.accounts(['a','b']);
  for(let i=0;i<30;i++)s.set('b', event({id:`managed-${i}`, extendedProperties:{private:{xcal_managed:'true',xcal_source_account:'a',xcal_source_event:`e${i}`}}}));
  s.resetBudget();await removeAccountSafely(s.env,'a');
  expect(s.requests.find(r=>r.method==='GET')?.url.searchParams.get('maxResults')).toBe('250');
  expect(s.requests.filter(r=>r.method==='DELETE')).toHaveLength(15);
  expect(s.blocks('b')).toHaveLength(15);
  expect(s.requests.filter(r=>r.method==='DELETE').every(r=>r.url.searchParams.get('sendUpdates')==='none')).toBe(true);
});

it('renders the same source freshness as health for push, fallback and expired channels', async () => {
  const { getSyncHealth } = await import('../src/sync/health');
  const { renderAdminPage } = await import('../src/ui/admin');
  await s.accounts(['a', 'b']);
  const address = 'https://xcal.test/notifications/google';
  const cases = [
    { age: 10, enabled: true, expires: 60, stale: false },
    { age: 17, enabled: true, expires: 60, stale: false },
    { age: 18, enabled: true, expires: 60, stale: true },
    { age: 5, enabled: false, expires: 60, stale: false },
    { age: 6, enabled: false, expires: 60, stale: true },
    { age: 6, enabled: true, expires: -1, stale: true },
    { age: null, enabled: true, expires: 60, stale: true },
  ];
  for (const c of cases) {
    s.env.GOOGLE_NOTIFICATION_URL = c.enabled ? address : undefined;
    s.sql.prepare('UPDATE accounts SET last_success=?').run(new Date().toISOString());
    s.sql.prepare('UPDATE accounts SET last_success=?,watch_address=?,watch_until=? WHERE id=?')
      .run(c.age === null ? null : new Date(Date.now() - c.age * 60000).toISOString(),
        address, Date.now() + c.expires * 60000, 'a');
    s.resetBudget();
    const health = await getSyncHealth(s.env);
    expect(health.sources.find(source => source.accountId === 'a')?.stale).toBe(c.stale);
    const accounts = s.sql.prepare('SELECT * FROM accounts').all() as any;
    const html = renderAdminPage(accounts, [], { accounts: 2, events: 0, copies: 0 }, [], [], health);
    expect(html.includes('>Stale</span>')).toBe(c.stale);
    expect(health.issues.includes('Source synchronization is stale or has never completed')).toBe(c.stale);
  }
});
