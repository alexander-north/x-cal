import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { System, BASE, DAY, HOUR, at, event } from './helpers/system';
import { insertAccount } from '../src/db/queries';
import { getSyncHealth } from '../src/sync/health';
import { setAccountPrivacy } from '../src/sync/privacy';
import {
  applyRules,
  getRuleState,
  previewRules,
} from '../src/sync/rule-changes';
import type { AccountRow } from '../src/types';

// One unusual event, copy or calendar must not stop the others from syncing.
vi.mock('../src/google/auth', () => ({
  getValidAccessToken: async (a: { id: string }) => a.id,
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
async function ticks(n: number) {
  while (n--) {
    s.advance();
    await s.tick();
  }
}
const meeting = (id: string, offset: number, extra = {}) =>
  event({
    id,
    summary: id,
    start: { dateTime: at(offset) },
    end: { dateTime: at(offset + HOUR) },
    ...extra,
  });
const moment = (offset: number, extra = {}) =>
  event({
    id: 'moment',
    summary: 'moment',
    start: { dateTime: at(offset) },
    end: { dateTime: at(offset) },
    ...extra,
  });
const titles = (calendar: string) =>
  s
    .blocks(calendar)
    .map((b) => b.summary)
    .sort();
const row = (query: string) => s.sql.prepare(query).get() as any;
async function change(pairs: Record<string, string>, remove = false) {
  s.resetBudget();
  const { stamp, calendars, rules } = await getRuleState(s.env.DB);
  const form = new URLSearchParams({ stamp });
  for (const [i, a] of calendars.entries())
    for (const [j, b] of calendars.entries())
      if (i !== j)
        form.set(
          `pair.${i}.${j}`,
          pairs[`${a.id}>${b.id}`] ?? rules.mode(a.id, b)
        );
  const { plan } = await previewRules(s.env, 'owner', form);
  await applyRules(
    s.env,
    'owner',
    new URLSearchParams({ plan, ...(remove ? { 'past.0': 'remove' } : {}) })
  );
}

it.each([
  ['ordinary', {}],
  [
    'unanswered invitation',
    { attendees: [{ self: true, responseStatus: 'needsAction' }] },
  ],
  ['declined', { attendees: [{ self: true, responseStatus: 'declined' }] }],
  ['marked Free', { transparency: 'transparent' }],
])('keeps syncing past a zero-duration event: %s', async (_, extra) => {
  await s.accounts(['a', 'b']);
  s.set('a', meeting('cancelled later', 3 * DAY));
  await ticks(8);
  s.set('a', moment(30 * DAY, extra));
  await ticks(4);
  s.set('a', meeting('added later', 2 * DAY));
  s.cancel('a', 'cancelled later');
  await ticks(8);
  expect(titles('b')).toEqual(['X-Cal: added later']);
  expect(row("SELECT last_error FROM accounts WHERE id='a'").last_error).toBe(
    null
  );
  // The daily snapshot must accept it too.
  await ticks(1440);
  expect((await getSyncHealth(s.env)).state).toBe('healthy');
});

it('removes and restores a block as its meeting shrinks to nothing and back', async () => {
  await s.accounts(['a', 'b']);
  s.set('a', moment(DAY, { end: { dateTime: at(DAY + HOUR) } }));
  await ticks(8);
  expect(s.blocks('b')).toHaveLength(1);
  s.set('a', moment(DAY));
  await ticks(6);
  expect(s.blocks('b')).toHaveLength(0);
  s.set('a', moment(DAY, { end: { dateTime: at(DAY + HOUR) } }));
  await ticks(6);
  expect(s.blocks('b')).toHaveLength(1);
});

it.each([400, 403])(
  'delivers other meetings on time while Google refuses one copy with %i',
  async (status) => {
    await s.accounts();
    await ticks(10);
    s.refuse = ({ calendar, body }) =>
      calendar === 'b' && body?.summary === 'X-Cal: refused'
        ? status
        : undefined;
    s.set('a', meeting('refused', 22 * HOUR));
    await ticks(300); // Its own retry interval has reached the one-hour cap.
    for (let i = 0; i < 12; i++) {
      s.set('a', meeting('urgent ' + i, 20 * HOUR));
      await ticks(10);
      expect(titles('b')).toContain('X-Cal: urgent ' + i);
      await ticks(7); // Vary the phase relative to the failing retry.
    }
    expect(titles('c')).toContain('X-Cal: refused');
    // The failure stays visible, and fixing the meeting retries it at once.
    const health = await getSyncHealth(s.env);
    expect(health.issues).toContain('A destination update has failed');
    s.set('a', meeting('accepted', 22 * HOUR, { id: 'refused' }));
    await ticks(5);
    expect(titles('b')).toContain('X-Cal: accepted');
    expect(row('SELECT COUNT(*) AS n FROM sync_repairs').n).toBe(0);
  }
);

it('retries a recovered destination within five minutes after a long outage', async () => {
  await s.accounts(['a', 'b']);
  await ticks(10);
  s.failures.set('POST:b', 503);
  s.set('a', meeting('during outage', 22 * HOUR));
  await ticks(300);
  s.failures.clear();
  s.set('a', meeting('after outage', 20 * HOUR));
  await ticks(10);
  expect(titles('b')).toContain('X-Cal: after outage');
});

it.each([400, 403])(
  'hides every other title when one copy cannot be updated (%i)',
  async (status) => {
    await s.accounts(['a', 'b']);
    for (let i = 0; i < 24; i++)
      s.set('a', meeting('secret ' + i, 2 * DAY + i * HOUR));
    await ticks(30);
    const stuck = s.blocks('b').find((b) => b.summary === 'X-Cal: secret 2')!;
    s.refuse = ({ id }) => (id === stuck.id ? status : undefined);
    s.resetBudget();
    await setAccountPrivacy(s.env, 'b', true);
    await ticks(60);
    expect(titles('b').filter((t) => t !== 'Busy')).toEqual([
      'X-Cal: secret 2',
    ]);
    // Never report the pass as complete while a title is still exposed.
    const cursor = "SELECT privacy_cursor FROM accounts WHERE id='b'";
    expect(row(cursor).privacy_cursor).not.toBeNull();
    s.resetBudget();
    expect((await getSyncHealth(s.env)).converged).toBe(false);
    s.refuse = null;
    await ticks(70);
    expect(new Set(titles('b'))).toEqual(new Set(['Busy']));
    expect(row(cursor).privacy_cursor).toBeNull();
  }
);

it('still deletes requested history after a copy fails during the pass', async () => {
  await s.accounts(['a', 'b']);
  for (let i = 0; i < 10; i++) s.set('a', meeting('past ' + i, i * HOUR / 4));
  await ticks(25);
  vi.setSystemTime(BASE + 6 * HOUR);
  await ticks(10);
  expect(s.blocks('b')).toHaveLength(10);
  const stuck = s.blocks('b')[4].id;
  s.refuse = ({ id }) => (id === stuck ? 400 : undefined);
  await change({ 'a>b': 'off' }, true);
  await ticks(40);
  expect(s.blocks('b').map((b) => b.id)).toEqual([stuck]);
  s.refuse = null;
  await ticks(70);
  expect(s.blocks('b')).toHaveLength(0);
  expect(row('SELECT delete_history FROM sync_rules').delete_history).toBe(0);
});

it.each(['kept', 'cancelled'])(
  'finishes duplicate cleanup across short pages with the original %s',
  async (original) => {
    await s.accounts();
    s.set('a', meeting('original', 22 * HOUR));
    await ticks(10);
    const block = s.blocks('b')[0];
    for (let i = 0; i < 3; i++) s.set('b', { ...block, id: 'duplicate' + i });
    s.shortManagedPages = true;
    await ticks(3);
    if (original === 'cancelled') s.cancel('a', 'original');
    // Unrelated calendars continue while the cleanup is still running.
    s.set('c', meeting('unrelated', 20 * HOUR));
    await ticks(6);
    expect(titles('a')).toContain('X-Cal: unrelated');
    await ticks(120);
    expect(titles('b').filter((t) => t === 'X-Cal: original')).toHaveLength(
      original === 'kept' ? 1 : 0
    );
    expect(row('SELECT COUNT(*) AS n FROM sync_repairs').n).toBe(0);
    expect(row('SELECT COUNT(*) AS n FROM orphan_copies').n).toBe(0);
  }
);

it('keeps other calendars syncing while one changes its time zone', async () => {
  await s.accounts();
  await ticks(10);
  const insert = s.sql.prepare(
    `INSERT INTO events(id,source_account_id,google_event_id,title,start_time,end_time,last_updated,hash,start_ms,end_ms)
      VALUES(?,'a',?,'old',?,?,'','h',?,?)`
  );
  for (let i = 0; i < 1000; i++) {
    const start = BASE - (i + 5) * HOUR;
    insert.run(
      'old' + i,
      'old' + i,
      new Date(start).toISOString(),
      new Date(start + HOUR).toISOString(),
      start,
      start + HOUR
    );
  }
  s.timeZones.set('a', 'Europe/London');
  await ticks(4);
  s.set('b', meeting('unrelated', 20 * HOUR));
  s.set('a', meeting('same calendar', 21 * HOUR));
  await ticks(6);
  expect(titles('c')).toEqual(['X-Cal: same calendar', 'X-Cal: unrelated']);
  expect(row("SELECT time_zone FROM accounts WHERE id='a'").time_zone).toBe(
    'Europe/London'
  );
});

const joining = (extra: Partial<AccountRow> = {}): AccountRow => ({
  id: 'n',
  email: 'n@example.com',
  calendar_id: 'n',
  access_token: 'unused',
  refresh_token: 'unused',
  token_expiry: 9999999999,
  sync_token: null,
  added_at: 9,
  privacy_mode: 1,
  ...extra,
});

it('sends only Busy from a new calendar until the owner chooses Details', async () => {
  await s.accounts();
  s.sql.exec("UPDATE accounts SET privacy_mode=1 WHERE id='c'");
  s.set('a', meeting('existing', DAY));
  await ticks(10);
  s.set('n', meeting('n1', 2 * DAY, { summary: 'new employer' }));
  await insertAccount(s.env.DB, joining());
  // Destinations already defaulting to Busy keep their simple privacy switch.
  expect(
    s.sql
      .prepare('SELECT source_id,target_id,mode FROM sync_rules ORDER BY 2')
      .all()
      .map((r) => ({ ...r }))
  ).toEqual([
    { source_id: 'n', target_id: 'a', mode: 'busy' },
    { source_id: 'n', target_id: 'b', mode: 'busy' },
  ]);
  for (let i = 0; i < 20; i++) {
    await ticks(1);
    for (const id of ['a', 'b', 'c'])
      expect(JSON.stringify(s.blocks(id))).not.toMatch(
        /new employer|n@example/
      );
  }
  // Time is still blocked everywhere, and existing directions are unchanged.
  expect(titles('a')).toEqual(['Busy']);
  expect(titles('b')).toEqual(['Busy', 'X-Cal: existing']);
  expect(titles('n')).toEqual(['Busy']);
  await change({ 'n>b': 'details' });
  await ticks(20);
  expect(titles('b')).toEqual(['X-Cal: existing', 'X-Cal: new employer']);
  expect(titles('a')).toEqual(['Busy']);
});

it('does not expose titles when a calendar joins during a scheduler turn', async () => {
  await s.accounts(['a', 'b']);
  await ticks(10);
  s.set('n', meeting('n1', 2 * DAY, { summary: 'new employer' }));
  const db = s.env.DB as any;
  const prepare = db.prepare;
  let joined = false;
  // The turn has read its rules but not yet its accounts.
  db.prepare = (query: string) => {
    const statement = prepare(query);
    if (query !== 'SELECT * FROM accounts' || joined) return statement;
    const all = statement.all;
    statement.all = async () => {
      joined = true;
      await insertAccount({ ...db, prepare } as any, joining());
      return all();
    };
    return statement;
  };
  await ticks(1);
  expect(joined).toBe(true);
  expect(JSON.stringify([s.blocks('a'), s.blocks('b')])).not.toContain(
    'new employer'
  );
  await ticks(12);
  expect(titles('a')).toEqual(['Busy']);
  expect(titles('b')).toEqual(['Busy']);
});
