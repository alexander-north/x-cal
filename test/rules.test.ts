import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { System, BASE, HOUR, DAY, at, event } from './helpers/system';
import {
  getRuleState,
  previewRules,
  applyRules,
} from '../src/sync/rule-changes';
import { requestVerification, verificationStatus } from '../src/sync/verify';
import { setAccountPrivacy } from '../src/sync/privacy';
import {
  removeAccountSafely,
  purgeManagedEventsOnAccount,
} from '../src/sync/engine';

vi.mock('../src/google/auth', () => ({
  getValidAccessToken: async (a: { id: string }) => a.id,
}));
let s: System;
async function ticks(n = 15) {
  while (n--) {
    s.advance();
    await s.tick();
  }
  s.resetBudget();
}
async function preview(overrides: Record<string, string>) {
  s.resetBudget();
  const { stamp, calendars, rules } = await getRuleState(s.env.DB);
  const form = new URLSearchParams({ stamp });
  for (const [i, a] of calendars.entries())
    for (const [j, b] of calendars.entries())
      if (i !== j)
        form.set(
          'pair.' + i + '.' + j,
          overrides[a.id + b.id] ?? rules.mode(a.id, b)
        );
  return previewRules(s.env, 'owner', form);
}
const submit = (plan: string, extra: Record<string, string> = {}) =>
  applyRules(s.env, 'owner', new URLSearchParams({ plan, ...extra }));
async function change(
  o: Record<string, string>,
  extra?: Record<string, string>
) {
  const { plan } = await preview(o);
  await submit(plan, extra);
}
const from = (a: string, b: string) =>
  s
    .blocks(b)
    .filter((e) => e.extendedProperties?.private?.xcal_source_account === a);
beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(BASE);
  s = new System();
  await s.accounts();
  await ticks();
});
afterEach(() => {
  s.close();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('previews without writes, applies asymmetric rules and verifies the resulting Google events', async () => {
  s.set('a', event({ summary: 'Personal' }));
  s.set('b', event({ summary: 'Work' }));
  await ticks();
  const { plan, estimates } = await preview({
    ab: 'busy',
    ba: 'off',
    ac: 'off',
  });
  expect(estimates).toHaveLength(3);
  expect(estimates[0]).toMatchObject({
    from: 'details',
    mode: 'busy',
    live: 1,
    past: 0,
  });
  expect(s.requests).toHaveLength(0);
  expect(s.sql.prepare('SELECT * FROM sync_rules').all()).toHaveLength(0);
  await submit(plan);
  expect(s.requests).toHaveLength(0);
  await ticks();
  expect(from('b', 'a')).toHaveLength(0);
  expect(from('a', 'b')).toMatchObject([{ summary: 'Busy' }]);
  expect(from('a', 'b')[0].description).toBeUndefined();
  expect(from('a', 'c')).toHaveLength(0);
  expect(from('b', 'c')).toMatchObject([{ summary: 'X-Cal: Work' }]);
  expect(s.google('a').get('source-event')?.summary).toBe('Personal');
  await requestVerification(s.env);
  await ticks();
  expect((await verificationStatus(s.env.DB))?.report).toMatchObject({
    expected: 2,
    correct: 2,
    unexpected: 0,
    missing: 0,
    incorrect: 0,
  });
  await expect(setAccountPrivacy(s.env, 'b', true)).rejects.toThrow(
    'custom sync rules'
  );
});

it('honors off across retries, edits, forced scans, rebuild, audits and re-enabling', async () => {
  s.failures.set('POST:b', 503);
  s.set('a', event());
  await ticks(5);
  await change({ ab: 'off' });
  s.failures.clear();
  await ticks(20);
  s.set('a', event({ summary: 'Changed' }));
  await s.sync('a', true);
  await ticks();
  await purgeManagedEventsOnAccount(s.env, 'b');
  await ticks(24);
  s.advance(HOUR);
  await ticks();
  expect(from('a', 'b')).toHaveLength(0);
  expect(from('a', 'c')).toMatchObject([{ summary: 'X-Cal: Changed' }]);
  expect(
    s.sql
      .prepare("SELECT * FROM sync_repairs WHERE target_account_id='b'")
      .all()
  ).toHaveLength(0);
  await change({ ab: 'busy' });
  await ticks();
  expect(from('a', 'b')).toMatchObject([{ summary: 'Busy' }]);
  await change({ ab: 'details' });
  await ticks();
  expect(from('a', 'b')).toMatchObject([{ summary: 'X-Cal: Changed' }]);
  expect(s.sql.prepare('SELECT * FROM sync_rules').all()).toHaveLength(0);
});

it('preserves historical copies unless explicitly selected, then only removes owned history on that route', async () => {
  for (const id of ['a', 'c'])
    s.set(
      id,
      event({
        id: 'old',
        start: { dateTime: at(HOUR) },
        end: { dateTime: at(2 * HOUR) },
      })
    );
  await ticks();
  s.advance(3 * HOUR);
  const past = from('a', 'b')[0];
  const first = await preview({ ab: 'off' });
  expect(first.estimates[0].past).toBe(1);
  await submit(first.plan);
  await ticks();
  expect(from('a', 'b')).toEqual([past]);
  await change({ ab: 'busy' });
  await ticks();
  expect(from('a', 'b')).toMatchObject([{ id: past.id, summary: 'Busy' }]);
  await change({ ab: 'off' }, { 'past.0': 'remove' });
  await ticks();
  expect(from('a', 'b')).toHaveLength(0);
  expect(from('c', 'b')).toHaveLength(1);
  expect(s.google('a').get('old')?.status).not.toBe('cancelled');
});

it('rejects stale, malformed, cross-owner and expired changes and rolls back a failed transaction', async () => {
  await expect(preview({ ab: 'bad' })).rejects.toThrow('valid setting');
  const { plan } = await preview({ ab: 'busy' });
  await expect(submit(plan, { 'past.0': 'remove' })).rejects.toThrow(
    'Invalid or repeated'
  );
  await expect(submit('garbage')).rejects.toThrow('Invalid preview');
  await expect(
    applyRules(s.env, 'another', new URLSearchParams({ plan }))
  ).rejects.toThrow('session');
  s.failSql = (query) => query.includes('UPDATE accounts SET privacy_cursor=');
  await expect(submit(plan)).rejects.toThrow('Injected SQL failure');
  s.failSql = null;
  expect((await getRuleState(s.env.DB)).rules.rows).toEqual([]);
  await submit(plan);
  await expect(submit(plan)).rejects.toThrow('changed');
  const other = await preview({ ba: 'off' });
  s.advance(DAY);
  await expect(submit(other.plan)).rejects.toThrow('session');
});

it('handles rapid reversals, busy defaults and cleanup of both directions on removal', async () => {
  s.sql.exec("UPDATE accounts SET privacy_mode=1 WHERE id='b'");
  for (let i = 0; i < 12; i++) s.set('a', event({ id: 'e' + i }));
  await ticks(24);
  await change({ ab: 'details', ba: 'off' });
  await ticks(1);
  await change({ ab: 'off' });
  await ticks(1);
  await change({ ab: 'busy', ac: 'off' });
  await ticks(45);
  expect(from('a', 'b')).toHaveLength(12);
  expect(from('a', 'b').every((e) => e.summary === 'Busy')).toBe(true);
  expect(from('a', 'c')).toHaveLength(0);
  await removeAccountSafely(s.env, 'a');
  await ticks(22);
  expect((await getRuleState(s.env.DB)).rules.rows).toEqual([]);
  expect(s.sql.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});

it('removes current copies without reading a revoked source and rejects a later restored copy', async () => {
  s.set('a', event());
  await ticks();
  const block = from('a', 'b')[0];
  s.sql.exec(
    "UPDATE accounts SET last_full_sync=NULL,sync_token=NULL,scan_state=NULL WHERE id='a'"
  );
  s.failures.set('GET:a', 403);
  await change({ ab: 'off' });
  await ticks(10);
  expect(from('a', 'b')).toHaveLength(0);
  expect(from('a', 'c')).toHaveLength(1);
  s.set('b', block);
  await ticks(10);
  expect(from('a', 'b')).toHaveLength(0);
  s.failures.clear();
  await ticks();
  expect(from('a', 'b')).toHaveLength(0);
});

it('does not delete a block that lost its ownership proof', async () => {
  s.set('a', event());
  await ticks();
  const block = from('a', 'b')[0];
  s.set('b', { ...block, summary: 'Keep me', extendedProperties: undefined });
  await change({ ab: 'off' });
  await ticks(10);
  expect(s.google('b').get(block.id)?.summary).toBe('Keep me');
  expect(
    s.sql
      .prepare("SELECT last_error FROM sync_repairs WHERE target_account_id='b'")
      .get()?.last_error
  ).toContain('ownership changed');
  expect(s.google('a').get('source-event')?.summary).toBe('Meeting');
});

it('enforces one-time historical removal and rejects removal when it was not offered', async () => {
  s.set(
    'a',
    event({
      id: 'old',
      start: { dateTime: at(HOUR) },
      end: { dateTime: at(2 * HOUR) },
    })
  );
  await ticks();
  const { plan } = await preview({ ab: 'off' });
  await expect(submit(plan, { 'past.0': 'remove' })).rejects.toThrow(
    'Invalid or repeated'
  );
  s.advance(3 * HOUR);
  await change({ ab: 'off' }, { 'past.0': 'remove' });
  expect((await getRuleState(s.env.DB)).rules.removeHistory('a', 'b')).toBe(
    true
  );
  await ticks();
  const { rules } = await getRuleState(s.env.DB);
  expect(rules.removeHistory('a', 'b')).toBe(false);
  expect(rules.mode('a', { id: 'b' })).toBe('off');
  expect(from('a', 'b')).toHaveLength(0);
});

it('invalidates a running verification and rejects an old preview when a calendar joins', async () => {
  await requestVerification(s.env);
  await change({ ac: 'busy' });
  expect((await verificationStatus(s.env.DB))?.error).toContain(
    'rules changed'
  );
  expect(
    s.sql.prepare('SELECT verify_pending FROM sync_control').get()
      ?.verify_pending
  ).toBe(0);
  const { plan } = await preview({ ab: 'off' });
  await s.accounts(['d']);
  await expect(submit(plan)).rejects.toThrow('changed');
  s.set('d', event());
  await ticks(20);
  expect(from('d', 'b')).toMatchObject([{ summary: 'X-Cal: Meeting' }]);
});
