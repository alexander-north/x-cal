import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { System, BASE, DAY, HOUR, at, event } from './helpers/system';
import { updateAccountTokens } from '../src/db/queries';
import { getSyncHealth } from '../src/sync/health';
import { reconnectAccount } from '../src/sync/resume';
import type { AccountRow } from '../src/types';

// Reconnecting a calendar must put waiting updates through at once.
const auth = vi.hoisted(() => ({
  revoked: '',
  during: null as null | (() => Promise<void>),
}));
vi.mock('../src/google/auth', () => ({
  getValidAccessToken: async (a: AccountRow) => {
    if (a.id === auth.revoked && a.refresh_token === 'unused') {
      const during = auth.during;
      auth.during = null;
      await during?.();
      throw new Error('Token refresh failed: 400 invalid_grant');
    }
    return a.id;
  },
}));
let s: System;
beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(BASE);
  auth.revoked = '';
  auth.during = null;
  s = new System();
  await s.accounts();
  await ticks(12);
});
afterEach(() => {
  s.close();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
async function ticks(n: number) {
  while (n--) {
    s.advance();
    await s.tick();
  }
  s.resetBudget();
}
const meeting = (id: string, offset: number) =>
  event({
    id,
    summary: id,
    start: { dateTime: at(offset) },
    end: { dateTime: at(offset + HOUR) },
  });
const titles = (calendar: string) =>
  s
    .blocks(calendar)
    .map((b) => b.summary)
    .sort();
const reconnect = (id = 'b') =>
  reconnectAccount(s.env.DB, id, 'new', 'new', 9999999999);
const row = (query: string) => s.sql.prepare(query).get() as any;
// The next automatic attempt for a waiting copy, in minutes from now.
const wait = () =>
  (Date.parse(row('SELECT MIN(next_attempt) AS at FROM sync_repairs').at) -
    Date.now()) /
  60000;

it('delivers waiting updates in both directions within two minutes of reconnecting', async () => {
  auth.revoked = 'b';
  s.set('a', meeting('incoming', 20 * HOUR));
  await ticks(200);
  s.set('b', meeting('outgoing', 21 * HOUR));
  expect(titles('b')).toEqual([]);
  expect(wait()).toBeGreaterThan(20);
  await reconnect();
  await ticks(2);
  expect(titles('b')).toEqual(['X-Cal: incoming']);
  for (const id of ['a', 'c']) expect(titles(id)).toContain('X-Cal: outgoing');
  await ticks(6);
  const health = await getSyncHealth(s.env);
  expect(health.issues).toEqual([]);
  expect(health.converged).toBe(true);
});

it.each(['reading', 'writing'])(
  'ignores a failure of the old sign-in while already %s the calendar',
  async (step) => {
    auth.revoked = 'b';
    s.set('a', meeting('incoming', 20 * HOUR));
    await ticks(200);
    // The next turn does only this step with the old token. The owner finishes
    // reconnecting before Google rejects it.
    const reading = step === 'reading';
    const later = Date.now() + DAY;
    s.sql.exec(`UPDATE accounts SET next_poll=${reading ? 0 : later},target_retry=0 WHERE id='b';
      UPDATE sync_jobs SET next_run=${later} WHERE account_id='b';
      UPDATE sync_repairs SET next_attempt='${reading ? new Date(later).toISOString() : ''}'`);
    auth.during = reconnect;
    await ticks(1);
    expect(auth.during).toBeNull();
    expect(
      row(
        "SELECT last_error,target_error,target_retry,next_poll FROM accounts WHERE id='b'"
      )
    ).toMatchObject({
      last_error: null,
      target_error: null,
      target_retry: 0,
      next_poll: 0,
    });
    expect(
      row('SELECT attempts,next_attempt,last_error FROM sync_repairs')
    ).toMatchObject({ attempts: 0, next_attempt: '', last_error: null });
    await ticks(1);
    expect(titles('b')).toEqual(['X-Cal: incoming']);
  }
);

it('does not let an earlier token refresh replace the new sign-in', async () => {
  const before = row("SELECT * FROM accounts WHERE id='b'");
  await reconnect();
  await updateAccountTokens(s.env.DB, before, 'stale', 1);
  expect(
    row("SELECT access_token,token_expiry FROM accounts WHERE id='b'")
  ).toMatchObject({ access_token: 'new', token_expiry: 9999999999 });
});

it.each(['a', 'b'])(
  'tries waiting updates at once when Sync is pressed on %s',
  async (id) => {
    s.failures.set('POST:b', 503);
    s.set('a', meeting('incoming', 20 * HOUR));
    await ticks(200);
    s.failures.clear();
    expect(wait()).toBeGreaterThan(20);
    await s.sync(id);
    expect(titles('b')).toEqual(['X-Cal: incoming']);
  }
);

it('honors a longer wait that Google asked for', async () => {
  s.set('a', meeting('incoming', 20 * HOUR));
  s.sql.exec(
    `UPDATE accounts SET target_retry=${Date.now() + 30 * 60000},target_error='Google Calendar: 429' WHERE id='b'`
  );
  await reconnect();
  await s.sync('a');
  await ticks(25);
  expect(titles('b')).toEqual([]);
  expect(titles('c')).toEqual(['X-Cal: incoming']);
  await ticks(8);
  expect(titles('b')).toEqual(['X-Cal: incoming']);
});

it('keeps a copy that Google refuses behind new work after Sync is pressed', async () => {
  s.refuse = ({ body }) =>
    body?.summary === 'X-Cal: refused' ? 400 : undefined;
  s.set('a', meeting('refused', 20 * HOUR));
  await ticks(200);
  const attempts = row(
    "SELECT attempts FROM sync_repairs WHERE target_account_id='b'"
  ).attempts;
  s.set('a', meeting('accepted', 2 * DAY));
  await s.sync('a');
  expect(titles('b')).toEqual(['X-Cal: accepted']);
  expect(
    row("SELECT attempts FROM sync_repairs WHERE target_account_id='b'").attempts
  ).toBe(attempts + 1);
  expect(wait()).toBeGreaterThan(30);
});
