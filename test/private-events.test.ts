import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { System, BASE, DAY, HOUR, at, event } from './helpers/system';
import { getSyncHealth } from '../src/sync/health';
import { setAccountPrivacy } from '../src/sync/privacy';
import { requestVerification, verificationStatus } from '../src/sync/verify';
import type { GoogleCalendarEvent } from '../src/types';

// An event marked private in Google never shares its title, whatever the rule.
vi.mock('../src/google/auth', () => ({
  getValidAccessToken: async (a: { id: string }) => a.id,
}));
let s: System;
beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(BASE);
  s = new System();
  await s.accounts();
});
afterEach(() => {
  s.close();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
async function ticks(n: number, each?: () => void) {
  while (n--) {
    s.advance();
    await s.tick();
    each?.();
  }
  s.resetBudget();
}
const meeting = (
  id: string,
  offset: number,
  extra: Partial<GoogleCalendarEvent> = {}
) =>
  event({
    id,
    summary: id,
    start: { dateTime: at(offset) },
    end: { dateTime: at(offset + HOUR) },
    ...extra,
  });
const hidden = { visibility: 'private' };
const copy = (calendar: string, id: string) =>
  s
    .blocks(calendar)
    .find((b) => b.extendedProperties?.private?.xcal_source_event === id)!;
const titles = (calendar: string) =>
  s
    .blocks(calendar)
    .map((b) => b.summary)
    .sort();
// Listings are routine. Reading or writing a single event means a repair ran.
const repairs = () =>
  s.requests.filter((r) => !r.url.pathname.endsWith('/events')).length;
const scans = () =>
  s.sql
    .prepare('SELECT COUNT(*) AS n FROM accounts WHERE private_scan IS NOT NULL')
    .get()!.n;
// Change Google without a sync notification, as if an earlier release had
// already read the event and discarded its visibility.
const setSilently = (
  calendar: string,
  id: string,
  extra: Partial<GoogleCalendarEvent>
) => Object.assign(s.google(calendar).get(id)!, extra);
const upgrade = () => s.sql.exec("UPDATE accounts SET private_scan='{}'");

it.each(['private', 'confidential'])(
  'copies %s events as Busy on a Details route from the first write',
  async (visibility) => {
    s.set('a', meeting('Oncology', DAY, { visibility }));
    s.set('a', meeting('Standup', 2 * DAY, { visibility: 'public' }));
    const fields = new Set<string | null>();
    await ticks(10, () => {
      for (const { url } of s.requests)
        if (url.searchParams.has('syncToken') || url.searchParams.has('timeMin'))
          fields.add(url.searchParams.get('fields'));
      expect(JSON.stringify([s.blocks('b'), s.blocks('c')])).not.toMatch(
        /X-Cal: Oncology/
      );
    });
    // Google returns only the requested fields, unlike this fake.
    expect(fields.size).toBe(1);
    expect([...fields][0]).toContain('visibility');
    for (const id of ['b', 'c']) {
      expect(titles(id)).toEqual(['Busy', 'X-Cal: Standup']);
      const block = copy(id, 'Oncology');
      expect(block.description).toBeUndefined();
      expect(JSON.stringify(block)).not.toContain('a@example.com');
      expect(block.start?.dateTime).toBe(at(DAY));
    }
  }
);

it('follows an event as its owner makes it private and public again', async () => {
  s.set('a', meeting('Review', 40 * DAY));
  await ticks(10);
  expect(titles('b')).toEqual(['X-Cal: Review']);
  s.set('a', meeting('Review', 40 * DAY, hidden));
  await ticks(4);
  expect([...titles('b'), ...titles('c')]).toEqual(['Busy', 'Busy']);
  s.set('a', meeting('Review', 40 * DAY));
  await ticks(4);
  expect(titles('b')).toEqual(['X-Cal: Review']);
});

it('stays Busy when incoming privacy is turned off', async () => {
  s.set('a', meeting('Oncology', DAY, hidden));
  s.set('a', meeting('Standup', 2 * DAY));
  await setAccountPrivacy(s.env, 'b', true);
  await ticks(10);
  expect(titles('b')).toEqual(['Busy', 'Busy']);
  await setAccountPrivacy(s.env, 'b', false);
  await ticks(12);
  expect(titles('b')).toEqual(['Busy', 'X-Cal: Standup']);
});

it('is accepted by audits and verification without repeated repairs', async () => {
  s.set('a', meeting('Oncology', DAY + 12 * HOUR, hidden));
  s.set('a', meeting('Standup', 2 * DAY));
  await ticks(20);
  let repaired = 0;
  const version = s.version;
  await ticks(26 * 60, () => (repaired += repairs()));
  expect(repaired).toBe(0);
  expect(s.version).toBe(version);
  expect((await getSyncHealth(s.env)).state).toBe('healthy');
  await requestVerification(s.env);
  await ticks(6);
  expect((await verificationStatus(s.env.DB))?.report).toMatchObject({
    expected: 4,
    correct: 4,
    incorrect: 0,
  });
  // A leaked title must not pass, even though this route allows details.
  const leaked = copy('b', 'Standup');
  const block = copy('b', 'Oncology');
  setSilently('b', block.id, {
    summary: 'X-Cal: Oncology',
    description: leaked.description
      ?.replace('Standup', 'Oncology')
      .replace(
        leaked.extendedProperties!.private!.xcal_tracked_event,
        block.extendedProperties!.private!.xcal_tracked_event
      ),
    extendedProperties: {
      private: {
        ...block.extendedProperties!.private,
        xcal_source_account_email: 'a@example.com',
      },
    },
  });
  await requestVerification(s.env);
  await ticks(4);
  expect((await verificationStatus(s.env.DB))?.report).toMatchObject({
    correct: 3,
    incorrect: 1,
    byTarget: { b: 1 },
  });
});

it('hides titles on a past copy without moving, deleting or restoring it', async () => {
  s.set('a', meeting('Interview', HOUR));
  await ticks(10);
  const before = copy('b', 'Interview');
  s.advance(6 * HOUR);
  await ticks(10);
  expect(copy('b', 'Interview')).toEqual(before);
  s.set('a', meeting('Interview', HOUR, hidden));
  await ticks(8);
  const after = copy('b', 'Interview');
  expect(after).toMatchObject({
    id: before.id,
    summary: 'Busy',
    start: before.start,
    end: before.end,
  });
  // Google's deletion notice omits visibility. The title must stay hidden.
  s.cancel('a', 'Interview');
  await ticks(5);
  await setAccountPrivacy(s.env, 'b', true);
  await ticks(8);
  await setAccountPrivacy(s.env, 'b', false);
  await ticks(12);
  expect(copy('b', 'Interview').summary).toBe('Busy');
});

async function legacy() {
  for (const [id, offset] of [
    ['past private', HOUR],
    ['past ordinary', 2 * HOUR],
    ['next private', 3 * DAY],
    ['next ordinary', 4 * DAY],
    ['distant private', 60 * DAY],
  ] as const)
    s.set('a', meeting(id, offset));
  s.set('c', meeting('other private', 5 * DAY));
  await ticks(15);
  s.advance(12 * HOUR);
  await ticks(15);
  for (const id of ['past private', 'next private', 'distant private'])
    setSilently('a', id, hidden);
  setSilently('c', 'other private', hidden);
  await ticks(5);
  expect(titles('b')).toHaveLength(6);
  expect(titles('b')).not.toContain('Busy');
}

it('redacts titles copied before the upgrade, including past ones, and nothing else', async () => {
  await legacy();
  const ordinary = ['past ordinary', 'next ordinary'].map((id) => copy('b', id));
  const past = copy('b', 'past private');
  s.pageSize = 2;
  upgrade();
  expect((await getSyncHealth(s.env)).converged).toBe(false);
  await ticks(30);
  expect(scans()).toBe(0);
  expect(titles('b')).toEqual([
    'Busy',
    'Busy',
    'Busy',
    'Busy',
    'X-Cal: next ordinary',
    'X-Cal: past ordinary',
  ]);
  expect(titles('c').filter((t) => t === 'Busy')).toHaveLength(3);
  expect(titles('a')).toEqual(['Busy']);
  expect(copy('b', 'past private')).toMatchObject({
    id: past.id,
    start: past.start,
    end: past.end,
  });
  expect(['past ordinary', 'next ordinary'].map((id) => copy('b', id))).toEqual(
    ordinary
  );
  expect((await getSyncHealth(s.env)).converged).toBe(true);
});

it('finishes the upgrade despite an unreadable source and an unavailable destination', async () => {
  await s.accounts(['d']);
  await legacy();
  s.failures.set('GET:d', 503).set('PUT:b', 503);
  upgrade();
  s.set('a', meeting('added', 2 * DAY));
  await ticks(25);
  expect(titles('c').filter((t) => t === 'Busy')).toHaveLength(3);
  expect(titles('c')).toContain('X-Cal: added');
  expect(scans()).toBe(1);
  s.failures.clear();
  await ticks(70);
  expect(scans()).toBe(0);
  for (const id of ['b', 'd'])
    expect(titles(id).filter((t) => t === 'Busy')).toHaveLength(4);
  expect(titles('a')).toEqual(['Busy']);
});
