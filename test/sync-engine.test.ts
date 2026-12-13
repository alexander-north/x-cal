import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { System, BASE, DAY, HOUR, at, event } from './helpers/system';
import {
  purgeManagedEventsOnAccount,
  removeAccountSafely,
} from '../src/sync/engine';
import { setAccountPrivacy } from '../src/sync/privacy';
import { getSyncHealth } from '../src/sync/health';
import { SyncLockHeldError } from '../src/sync/runtime';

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
async function settle(turns = 6) {
  for (let i = 0; i < turns; i++) {
    s.advance();
    await s.sync();
  }
}

it('creates, updates, and deletes ordinary meetings with exact copy revisions', async () => {
  await s.accounts();
  s.set('a', event());
  await settle();
  expect(s.blocks('b')).toHaveLength(1);
  expect(s.blocks('c')).toHaveLength(1);
  s.set('a', event({ summary: undefined }));
  await settle();
  expect(s.blocks('b')[0].summary).toBe('X-Cal: (No title)');
  s.set(
    'a',
    event({
      start: { dateTime: at(2 * DAY) },
      end: { dateTime: at(2 * DAY + HOUR) },
      updated: new Date().toISOString(),
    })
  );
  await settle();
  expect(s.blocks('b')[0].start?.dateTime).toBe(at(2 * DAY));
  s.cancel('a');
  await settle();
  expect(s.blocks('b')).toHaveLength(0);
  expect(s.blocks('c')).toHaveLength(0);
});
it('never recreates a cancelled meeting after a partial deletion failure', async () => {
  await s.accounts();
  s.set('a', event());
  await settle();
  s.failures.set('DELETE:c', 503);
  s.cancel('a');
  await s.sync();
  expect(s.blocks('b')).toHaveLength(0);
  s.failures.clear();
  await settle();
  expect(s.blocks('b')).toHaveLength(0);
  expect(s.blocks('c')).toHaveLength(0);
});
it('supersedes pending creates when a source is cancelled', async () => {
  await s.accounts();
  s.failures.set('POST:c', 503);
  s.set('a', event());
  await s.sync();
  s.cancel('a');
  s.failures.clear();
  await settle();
  expect(s.blocks('b')).toHaveLength(0);
  expect(s.blocks('c')).toHaveLength(0);
});
it('supersedes pending deletes when an event is restored', async () => {
  await s.accounts(['a', 'b']);
  s.set('a', event());
  await settle();
  s.failures.set('DELETE:b', 503);
  s.cancel('a');
  await s.sync();
  s.set('a', event({ updated: new Date().toISOString() }));
  s.failures.clear();
  await settle();
  expect(s.blocks('b')).toHaveLength(1);
});
it('recovers a lost create response without duplicating a remote event', async () => {
  await s.accounts(['a', 'b']);
  s.loseCreateResponse = true;
  s.set('a', event());
  await settle();
  expect(s.blocks('b')).toHaveLength(1);
  expect(s.sql.prepare('SELECT COUNT(*) AS n FROM copies').get()?.n).toBe(1);
});
it('retains the reserved identity when acknowledgement fails after remote creation', async () => {
  await s.accounts(['a', 'b']);
  await s.sync('a'); await s.sync('b');
  s.set('a', event());
  let failed = false;
  s.failSql = (q) => {
    if (!failed && q.startsWith('UPDATE copies SET applied_hash=')) {
      failed = true;
      return true;
    }
    return false;
  };
  await s.sync();
  s.failSql = null;
  await settle();
  expect(failed).toBe(true);
  expect(s.blocks('b')).toHaveLength(1);
});
it('tracks content versions when a source edit precedes the old copy write', async () => {
  await s.accounts(['a', 'b']);
  s.set('a', event());
  s.afterList = async () => {
    s.advance(1000);
    s.set(
      'a',
      event({
        start: { dateTime: at(2 * DAY) },
        end: { dateTime: at(2 * DAY + HOUR) },
        updated: new Date().toISOString(),
      })
    );
    s.advance(1000);
  };
  await s.sync();
  s.failures.set('PUT:b', 503);
  await s.sync();
  s.failures.clear();
  await settle();
  expect(s.blocks('b')[0].start?.dateTime).toBe(at(2 * DAY));
});
it('full resync repairs a manually deleted target block', async () => {
  await s.accounts(['a', 'b']);
  s.set('a', event());
  await settle();
  const old = s.blocks('b')[0].id;
  s.cancel('b', old);
  await s.sync('a', true);
  await settle();
  expect(s.blocks('b')).toHaveLength(1);
  expect(s.blocks('b')[0].id).not.toBe(old);
});
it('periodic verification repairs missing and edited copies with unchanged sources', async () => {
  await s.accounts(['a', 'b']);
  s.set('a', event());
  await settle();
  s.set('b', {
    ...s.blocks('b')[0],
    summary: 'Wrong',
    transparency: 'transparent',
  });
  s.advance(7 * HOUR);
  await settle();
  expect(s.blocks('b')[0].summary).toBe('X-Cal: Meeting');
  s.cancel('b', s.blocks('b')[0].id);
  s.advance(7 * HOUR);
  await settle();
  expect(s.blocks('b')).toHaveLength(1);
});
it.each([
  ['free', { transparency: 'transparent' }],
  ['declined', { attendees: [{ self: true, responseStatus: 'declined' }] }],
  ['working location', { eventType: 'workingLocation' }],
])('does not block %s events', async (_label, extra) => {
  await s.accounts(['a', 'b']);
  s.set('a', event(extra));
  await settle();
  expect(s.blocks('b')).toHaveLength(0);
});
it('removes a block when the source becomes free, and retains unanswered invitations', async () => {
  await s.accounts(['a', 'b']);
  s.set(
    'a',
    event({ attendees: [{ self: true, responseStatus: 'needsAction' }] })
  );
  await settle();
  expect(s.blocks('b')).toHaveLength(1);
  s.set('a', event({ transparency: 'transparent' }));
  await settle();
  expect(s.blocks('b')).toHaveLength(0);
});
it('refreshes the rolling window for an unchanged future meeting', async () => {
  await s.accounts(['a', 'b']);
  s.set(
    'a',
    event({
      start: { dateTime: at(91 * DAY) },
      end: { dateTime: at(91 * DAY + HOUR) },
    })
  );
  await s.sync();
  s.advance(2 * DAY);
  await settle();
  expect(s.blocks('b')).toHaveLength(1);
});
it('cleans obsolete future blocks when a source moves into the past', async () => {
  await s.accounts(['a', 'b']);
  s.set('a', event());
  await settle();
  s.set(
    'a',
    event({ start: { dateTime: at(-2 * HOUR) }, end: { dateTime: at(-HOUR) } })
  );
  await settle();
  expect(s.blocks('b')).toHaveLength(0);
});
it('uses the calendar-local day for all-day changes and cancellation', async () => {
  await s.accounts(['a', 'b']);
  vi.setSystemTime(new Date('2026-09-23T01:00:00Z'));
  s.set(
    'a',
    event({ start: { date: '2026-09-22' }, end: { date: '2026-09-23' } })
  );
  await settle();
  expect(s.blocks('b')).toHaveLength(1);
  s.cancel('a');
  await settle();
  expect(s.blocks('b')).toHaveLength(0);
});
it('replaces time fields correctly when converting timed events to all-day', async () => {
  await s.accounts(['a', 'b']);
  s.set('a', event());
  await settle();
  s.set(
    'a',
    event({ start: { date: '2026-09-23' }, end: { date: '2026-09-24' } })
  );
  await settle();
  expect(s.blocks('b')[0].start).toEqual({ date: '2026-09-23' });
});
it('continues polling healthy sources while another target has permanent failures', async () => {
  await s.accounts();
  s.failures.set('POST:c', 403);
  s.set('a', event());
  await s.sync();
  const selected = new Set<string>();
  for (let i = 0; i < 9; i++) {
    s.advance();
    await s.tick();
    for (const r of s.requests)
      if (
        r.method === 'GET' &&
        !r.url.searchParams.has('privateExtendedProperty')
      )
        selected.add(r.calendar);
  }
  expect(selected.has('b')).toBe(true);
  expect(selected.has('c')).toBe(true);
});
it('resumes long scans with fixed page bounds and no premature absence deletion', async () => {
  await s.accounts(['a', 'b']);
  s.pageSize = 1;
  for (let i = 0; i < 46; i++) s.set('a', event({ id: `source-${i}` }));
  await s.sync();
  expect(
    s.sql.prepare('SELECT COUNT(*) AS n FROM events').get()?.n
  ).toBeGreaterThan(0);
  for (let i = 0; i < 80; i++) {
    s.advance();
    await s.sync();
  }
  expect(s.blocks('b')).toHaveLength(46);
  expect(s.maxDbCalls).toBeLessThanOrEqual(50);
});
it('fits database and fetch budgets for 11 events across five accounts and eventually converges', async () => {
  await s.accounts(['a', 'b', 'c', 'd', 'e']);
  for (let i = 0; i < 11; i++) s.set('a', event({ id: `source-${i}` }));
  for (let i = 0; i < 30; i++) {
    s.advance();
    await s.sync();
    expect(s.requests.length).toBeLessThanOrEqual(45);
  }
  expect(s.maxDbCalls).toBeLessThanOrEqual(50);
  for (const id of ['b', 'c', 'd', 'e']) expect(s.blocks(id)).toHaveLength(11);
});
it('adopts legacy untracked blocks and removes duplicates after verifying the canonical block', async () => {
  await s.accounts(['a', 'b']);
  s.set('a', event());
  await settle();
  const original = s.blocks('b')[0];
  s.sql.exec('DELETE FROM copies');
  s.set('b', { ...original, id: 'duplicate' });
  await s.sync('b');
  await settle();
  expect(s.blocks('b')).toHaveLength(1);
});
it('never edits an original event if a copy mapping points at it', async () => {
  await s.accounts(['a', 'b']);
  s.set('a', event());
  await settle();
  const id = s.blocks('b')[0].id;
  s.set('b', event({ id, summary: 'Unmanaged original' }));
  await s.sync('a', true);
  await settle();
  expect(s.google('b').get(id)?.summary).toBe('Unmanaged original');
});
it('rejects concurrent account removal while the sync lease is held', async () => {
  await s.accounts(['a', 'b']);
  s.sql
    .prepare("INSERT INTO sync_lock VALUES('global','running',?)")
    .run(Math.floor(Date.now() / 1000) + 120);
  await expect(removeAccountSafely(s.env, 'b')).rejects.toBeInstanceOf(
    SyncLockHeldError
  );
  expect(
    s.sql.prepare("SELECT id FROM accounts WHERE id='b'").get()
  ).toBeDefined();
});
it('fences stale writers if an external request outlives the lease', async () => {
  await s.accounts(['a', 'b']);
  await s.sync('a'); await s.sync('b');
  s.set('a', event());
  s.afterCreate = async () => {
    s.advance(121000);
    await s.sync();
  };
  await expect(s.sync()).rejects.toBeInstanceOf(SyncLockHeldError);
  await settle();
  expect(s.blocks('b')).toHaveLength(1);
});
it('purges safely with outstanding repairs and resumes automatically without losing references', async () => {
  await s.accounts(['a', 'b']);
  s.failures.set('POST:b', 503);
  s.set('a', event());
  await s.sync();
  s.failures.clear();
  s.resetBudget();
  const result = await purgeManagedEventsOnAccount(s.env, 'b');
  expect(result.errors).toEqual([]);
  for (let i = 0; i < 15; i++) {
    s.advance();
    await s.tick();
  }
  expect(
    s.sql.prepare("SELECT mode FROM accounts WHERE id='b'").get()?.mode
  ).toBe('active');
  expect(s.blocks('b')).toHaveLength(1);
});
it('removes an account only after all remote cleanup succeeds', async () => {
  await s.accounts();
  s.set('a', event());
  s.set('b', event({ id: 'b-event' }));
  await settle();
  await s.sync('b');
  s.failures.set('DELETE:c', 503);
  s.resetBudget();
  await removeAccountSafely(s.env, 'a');
  for (let i = 0; i < 8; i++) {
    s.advance();
    await s.tick();
  }
  expect(
    s.sql.prepare("SELECT mode FROM accounts WHERE id='a'").get()?.mode
  ).toBe('removing');
  s.failures.clear();
  for (let i = 0; i < 12; i++) {
    s.advance();
    await s.tick();
  }
  expect(
    s.sql.prepare("SELECT id FROM accounts WHERE id='a'").get()
  ).toBeUndefined();
  expect(
    s
      .blocks('b')
      .filter((e) => e.extendedProperties?.private?.xcal_source_account === 'a')
  ).toHaveLength(0);
  expect(
    s
      .blocks('c')
      .filter((e) => e.extendedProperties?.private?.xcal_source_account === 'a')
  ).toHaveLength(0);
});
it('cleans surviving calendars when the departing calendar is inaccessible', async () => {
  await s.accounts();
  s.set('a', event());
  s.set('b', event({ id: 'b-event' }));
  await settle();
  await s.sync('b');
  s.failures.set('GET:a', 401);
  s.resetBudget();
  await removeAccountSafely(s.env, 'a');
  for (let i = 0; i < 10; i++) {
    s.advance();
    await s.tick();
  }
  for (const target of ['b', 'c']) {
    expect(s.blocks(target).filter((e) =>
      e.extendedProperties?.private?.xcal_source_account === 'a'
    )).toHaveLength(0);
  }
  const pending = s.sql.prepare("SELECT mode,last_error FROM accounts WHERE id='a'").get();
  expect(pending?.mode).toBe('removing');
  expect(pending?.last_error).toContain('401');
  // Retain credentials and tracking until the inaccessible target is resolved.
  expect(s.blocks('a').length).toBeGreaterThan(0);
  s.failures.clear();
  for (let i = 0; i < 6; i++) {
    s.advance();
    await s.tick();
  }
  expect(s.sql.prepare("SELECT id FROM accounts WHERE id='a'").get()).toBeUndefined();
});
it('finishes acknowledged deleted-account removal after surviving calendars are clean', async () => {
  await s.accounts(['a', 'b']);
  s.set('a', event());
  s.set('b', event({ id: 'b-original' }));
  await settle();
  await s.sync('b');
  s.failures.set('GET:a', 401);
  // Progress produced by the explicit, lease-protected operator command.
  s.sql.prepare("UPDATE accounts SET mode='removing',scan_state=? WHERE id='a'")
    .run(JSON.stringify({ cleaned: ['a'], skippedDeletedCalendar: 'a', pageToken: 'legacy-cursor' }));
  for (let i = 0; i < 8; i++) {
    s.advance();
    await s.tick();
  }
  expect(s.sql.prepare("SELECT id FROM accounts WHERE id='a'").get()).toBeUndefined();
  expect(s.blocks('b')).toHaveLength(0);
  expect(s.google('b').get('b-original')?.status).toBe('confirmed');
  expect(s.sql.prepare('SELECT count(*) AS n FROM sync_repairs').get()?.n).toBe(0);
});
it('reports failed or stale sync as unhealthy and fully converged calendars as healthy', async () => {
  await s.accounts(['a', 'b']);
  s.set('a', event());
  await settle();
  await s.sync('b');
  s.resetBudget();
  expect((await getSyncHealth(s.env)).ok).toBe(true);
  s.sql
    .prepare("UPDATE accounts SET last_error='Auth failed' WHERE id='a'")
    .run();
  s.resetBudget();
  expect((await getSyncHealth(s.env)).ok).toBe(false);
  s.sql.prepare('UPDATE accounts SET last_error=NULL').run();
  s.advance(HOUR);
  s.resetBudget();
  expect((await getSyncHealth(s.env)).ok).toBe(false);
});

it('commits a page and its cursor atomically even when a database write fails', async () => {
  await s.accounts(['a', 'b']);
  s.set('a', event());
  let failed = false;
  s.failSql = (q) => {
    if (!failed && q.includes('INSERT INTO sync_repairs')) {
      failed = true;
      return true;
    }
    return false;
  };
  await s.sync();
  expect(s.sql.prepare('SELECT COUNT(*) AS n FROM events').get()?.n).toBe(0);
  expect(
    s.sql.prepare("SELECT sync_token FROM accounts WHERE id='a'").get()
      ?.sync_token
  ).toBeNull();
  s.failSql = null;
  await settle();
  expect(s.blocks('b')).toHaveLength(1);
});
it('does not infer deletion from a partial full scan', async () => {
  await s.accounts(['a', 'b']);
  s.set('a', event());
  await settle();
  for (let i = 0; i < 5; i++) s.set('a', event({ id: `earlier-${i}` }));
  // Place the previously tracked event on the last page of the snapshot.
  const original = s.google('a').get('source-event')!;
  s.google('a').delete('source-event');
  s.google('a').set('source-event', original);
  s.pageSize = 1;
  await s.sync('a', true);
  expect(
    s
      .blocks('b')
      .some(
        (e) =>
          e.extendedProperties?.private?.xcal_source_event === 'source-event'
      )
  ).toBe(true);
  await settle(15);
  expect(s.blocks('b')).toHaveLength(6);
});
it('rebuilds authoritative state after a sync token expires', async () => {
  await s.accounts(['a', 'b']);
  s.set('a', event());
  await settle();
  s.cancel('a');
  s.failures.set('GET:a', 410);
  await s.sync();
  s.failures.clear();
  await settle();
  expect(s.blocks('b')).toHaveLength(0);
});
it('preserves expanded recurring instances across DST and cancels one exception only', async () => {
  await s.accounts(['a', 'b']);
  s.set(
    'a',
    event({
      id: 'series_1',
      recurringEventId: 'series',
      start: { dateTime: '2026-10-31T09:00:00-04:00' },
      end: { dateTime: '2026-10-31T10:00:00-04:00' },
    })
  );
  s.set(
    'a',
    event({
      id: 'series_2',
      recurringEventId: 'series',
      start: { dateTime: '2026-11-02T09:00:00-05:00' },
      end: { dateTime: '2026-11-02T10:00:00-05:00' },
    })
  );
  await settle();
  expect(
    s
      .blocks('b')
      .map((e) => e.start?.dateTime)
      .sort()
  ).toEqual(['2026-10-31T09:00:00-04:00', '2026-11-02T09:00:00-05:00']);
  s.cancel('a', 'series_1');
  await settle();
  expect(s.blocks('b')).toHaveLength(1);
  expect(s.blocks('b')[0].start?.dateTime).toBe('2026-11-02T09:00:00-05:00');
});
it('surfaces conditional-write conflicts and retries against the latest remote version', async () => {
  await s.accounts(['a', 'b']);
  s.set('a', event());
  await settle();
  s.set('a', event({ summary: 'Updated' }));
  s.failures.set('PUT:b', 412);
  await s.sync();
  expect(s.blocks('b')[0].summary).toBe('X-Cal: Meeting');
  s.failures.clear();
  await settle();
  expect(s.blocks('b')[0].summary).toBe('X-Cal: Updated');
});
it('discovers and removes an untracked orphan only after verifying source cancellation', async () => {
  await s.accounts(['a', 'b']);
  s.set('a', event());
  await settle();
  const remote = s.blocks('b')[0];
  s.cancel('a');
  await settle();
  s.set('b', { ...remote, id: 'untracked' });
  await s.sync('b');
  await settle();
  expect(s.blocks('b')).toHaveLength(0);
});

it('resumes managed-event lookup across many empty pages without creating a duplicate', async () => {
  await s.accounts(['a', 'b']);
  s.set('a', event());
  await settle();
  s.sql.exec('DELETE FROM copies');
  s.emptyManagedPages = 46;
  s.advance(HOUR); // Mapping loss is detected by the scheduled window audit.
  for (let i = 0; i < 55; i++) {
    s.advance();
    await s.sync();
  }
  expect(s.blocks('b')).toHaveLength(1);
  expect(s.sql.prepare('SELECT COUNT(*) AS n FROM sync_repairs').get()?.n).toBe(
    0
  );
});
it('resumes maintenance across empty pages before removing account credentials', async () => {
  await s.accounts(['a', 'b']);
  s.set('a', event());
  await settle();
  s.emptyManagedPages = 3;
  s.resetBudget();
  await removeAccountSafely(s.env, 'b');
  expect(
    s.sql.prepare("SELECT mode FROM accounts WHERE id='b'").get()?.mode
  ).toBe('removing');
  for (let i = 0; i < 12; i++) {
    s.advance();
    await s.tick();
  }
  expect(s.blocks('b')).toHaveLength(0);
  expect(
    s.sql.prepare("SELECT id FROM accounts WHERE id='b'").get()
  ).toBeUndefined();
});
it('keeps unready legacy repairs from starving healthy source work', async () => {
  await s.accounts(['a', 'b', 'c']);
  for (let i = 0; i < 40; i++) s.set('a', event({ id: `pending-${i}` }));
  s.failures.set('POST:b', 503);
  s.failures.set('POST:c', 503);
  await s.sync();
  s.sql.exec(
    "UPDATE accounts SET last_full_sync=NULL,scan_state=NULL,sync_token=NULL WHERE id='a'"
  );
  s.failures.clear();
  s.failures.set('GET:a', 403);
  s.set('b', event({ id: 'healthy' }));
  for (let i = 0; i < 5; i++) {
    s.advance();
    await s.sync('b');
  }
  expect(
    s
      .blocks('c')
      .some(
        (e) => e.extendedProperties?.private?.xcal_source_event === 'healthy'
      )
  ).toBe(true);
});
it('rejects malformed source times without deleting the existing valid block or advancing its cursor', async () => {
  await s.accounts(['a', 'b']);
  s.set('a', event());
  await settle();
  const cursor = s.sql
    .prepare("SELECT sync_token FROM accounts WHERE id='a'")
    .get()?.sync_token;
  s.set('a', event({ start: { dateTime: 'not-a-date' } }));
  const result = await s.sync();
  expect(result.status).toBe('error');
  expect(s.blocks('b')).toHaveLength(1);
  expect(
    s.sql.prepare("SELECT sync_token FROM accounts WHERE id='a'").get()
      ?.sync_token
  ).toBe(cursor);
});
it('does not require historical events to be copied to a newly connected account', async () => {
  await s.accounts(['a', 'b']);
  s.set(
    'a',
    event({ start: { dateTime: at(-HOUR) }, end: { dateTime: at(HOUR) } })
  );
  await settle();
  s.advance(2 * HOUR);
  await s.accounts(['c']);
  await s.sync();
  await s.sync('b');
  await s.sync('c');
  s.resetBudget();
  expect((await getSyncHealth(s.env)).ok).toBe(true);
  expect(s.blocks('c')).toHaveLength(0);
});
it('fills a new target on the next source turn even when the source delta is empty', async () => {
  await s.accounts(['a', 'b']);
  s.set('a', event());
  await settle();
  await s.accounts(['c']);
  await s.sync('c');
  // Explicit onboarding backfill can populate the target on its own turn.
  const result = await s.sync('a');
  expect(result.eventsFound).toBe(0);
  expect(s.blocks('c')).toHaveLength(1);
  expect(s.blocks('c')[0].summary).toBe('X-Cal: Meeting');
});
it('verifies copies globally while a different source takes its polling turn', async () => {
  await s.accounts(['a', 'b', 'c']);
  s.set('a', event());
  await settle();
  const block = s.blocks('b')[0];
  // Silent drift is absent from the incremental feed and needs verification.
  s.google('b').set(block.id, { ...block, summary: 'Wrong' });
  s.sql.exec("UPDATE copies SET verified_at=NULL WHERE target_account_id='b'");
  s.advance(7 * HOUR);
  for (let i=0;i<8;i++) { s.advance(); await s.sync('c'); }
  expect(s.blocks('b')[0].summary).toBe('X-Cal: Meeting');
});
it('audits all destination windows without rewriting unchanged copies', async () => {
  await s.accounts(['a','b','c','d','e','f']);
  s.set('a',event());
  await settle(15);
  for (const target of ['b','c','d','e','f']) {
    const block=s.blocks(target)[0];
    s.google(target).set(block.id,{...block,summary:'Wrong'});
  }
  s.advance(7*HOUR);
  await settle(15);
  for (const target of ['b','c','d','e','f']) expect(s.blocks(target)[0].summary).toBe('X-Cal: Meeting');
  const before=s.sql.prepare('SELECT id,last_synced,verified_at FROM copies ORDER BY id').all();
  s.advance(HOUR);
  await settle(15);
  expect(s.sql.prepare('SELECT id,last_synced,verified_at FROM copies ORDER BY id').all()).toEqual(before);
});
it('repairs a target-side change on its next poll and ignores its own write echoes', async () => {
  await s.accounts(['a', 'b']);
  s.set('a', event());
  await settle();
  await s.sync('b');
  expect(s.requests.some((r) => r.method === 'PUT')).toBe(false);
  s.cancel('b', s.blocks('b')[0].id);
  await s.sync('b');
  expect(s.blocks('b')).toHaveLength(1);
  s.set('b', { ...s.blocks('b')[0], transparency: 'transparent' });
  await s.sync('b');
  expect(s.blocks('b')[0].transparency).toBe('opaque');
});
it('cleans an untracked future block after its original moves outside the source window', async () => {
  await s.accounts(['a', 'b']);
  s.set('a', event());
  await settle();
  s.sql.exec('DELETE FROM copies');
  s.set(
    'a',
    event({ start: { dateTime: at(-2 * DAY) }, end: { dateTime: at(-DAY) } })
  );
  await s.sync('b');
  await settle();
  expect(s.blocks('b')).toHaveLength(0);
});
it('adopts an untracked live block using current source data without waiting for an hourly scan', async () => {
  await s.accounts(['a', 'b']);
  s.set('a', event());
  await settle();
  s.sql.exec('DELETE FROM copies');
  s.set('a', event({ summary: 'Latest source' }));
  for (let i = 0; i < 4; i++) {
    s.advance();
    await s.sync('b');
  }
  expect(s.blocks('b')).toHaveLength(1);
  expect(s.blocks('b')[0].summary).toBe('X-Cal: Latest source');
});

it('uses incoming privacy for existing and new copies on each destination', async () => {
  await s.accounts();
  for (const source of ['a', 'b', 'c']) {
    s.set(source, event({ summary: 'From ' + source }));
    await s.sync(source);
  }
  await settle();
  const copy = (target: string, source: string) =>
    s.blocks(target).find(e => e.extendedProperties?.private?.xcal_source_account === source)!;
  const originalId = copy('b', 'a').id;
  async function toggle(id: string, enabled: boolean) {
    s.resetBudget();
    await setAccountPrivacy(s.env, id, enabled);
    const queued = s.sql.prepare('SELECT DISTINCT target_account_id FROM sync_repairs').all();
    expect(queued).toEqual([{ target_account_id: id }]);
    await settle();
  }
  await toggle('a', true);
  expect(copy('b', 'a').summary).toBe('X-Cal: From a');
  await toggle('b', true);
  for (const target of ['a', 'b', 'c']) {
    for (const source of ['a', 'b', 'c'].filter(id => id !== target)) {
      const block = copy(target, source);
      if (target === 'c') {
        expect(block.summary).toBe('X-Cal: From ' + source);
        expect(block.description).toContain(source + '@example.com');
      } else {
        expect(block.summary).toBe('Busy');
        expect(block.description).toBeUndefined();
        expect(block.extendedProperties?.private?.xcal_source_account_email).toBeUndefined();
      }
    }
  }
  s.set('a', event({ id: 'new-event', summary: 'New title' }));
  await settle();
  for (const target of ['b', 'c']) {
    const block = s.blocks(target).find(e => e.extendedProperties?.private?.xcal_source_event === 'new-event');
    expect(block?.summary).toBe(target === 'b' ? 'Busy' : 'X-Cal: New title');
  }
  await toggle('b', false);
  expect(copy('b', 'a').description).toContain('a@example.com');
  expect(copy('b', 'a').id).toBe(originalId);
  expect(copy('a', 'b').summary).toBe('Busy');
});

it('redacts retained historical blocks without recreating missing history', async () => {
  await s.accounts();
  s.set('a', event());
  await settle();
  s.cancel('c', s.blocks('c')[0].id);
  s.advance(2 * DAY);
  s.resetBudget();
  await setAccountPrivacy(s.env, 'b', true);
  await setAccountPrivacy(s.env, 'c', true);
  await settle();
  expect(s.blocks('b')[0].summary).toBe('Busy');
  expect(s.blocks('c')).toHaveLength(0);
});

it('upgrades retained outgoing copies in place and preserves incoming privacy', async () => {
  await s.accounts();
  // Seed the payloads that the old bidirectional rule produced for source A.
  s.sql.exec('UPDATE accounts SET privacy_mode=1');
  s.set('a', event());
  await settle();
  const oldCopy = s.blocks('c')[0];
  expect(oldCopy.summary).toBe('Busy');
  s.sql.exec("UPDATE accounts SET privacy_mode=0 WHERE id='c'");
  s.advance(2 * DAY);
  const migration = readFileSync(new URL('../migrations/0006_incoming_privacy.sql', import.meta.url), 'utf8');
  s.sql.exec(migration);
  s.sql.exec(migration);
  expect(s.sql.prepare('SELECT target_account_id,recovery FROM sync_repairs').all())
    .toEqual([{ target_account_id: 'c', recovery: 1 }]);
  await settle();
  expect(s.blocks('c')[0]).toMatchObject({ id: oldCopy.id, summary: 'X-Cal: Meeting' });
  expect(s.blocks('b')[0].summary).toBe('Busy');
});

it('retires cancelled jobs without mappings before they can block a new same-day meeting', async () => {
  await s.accounts(['a','b','c','d','e','f']);
  const ticks = async (n: number) => { while (n--) { s.advance(); await s.tick(); } };
  await ticks(15);
  for (let i=0;i<8;i++) s.set('a', event({id:'bulk'+i}));
  await ticks(3);
  for (let i=0;i<8;i++) s.cancel('a','bulk'+i);
  await ticks(22);
  s.set('a', event({id:'urgent', start:{dateTime:at(3*HOUR)}, end:{dateTime:at(4*HOUR)}}));
  await ticks(12);
  for (const id of ['b','c','d','e','f']) {
    expect(s.blocks(id).map(e=>e.extendedProperties?.private?.xcal_source_event)).toEqual(['urgent']);
  }
  expect(s.sql.prepare('SELECT COUNT(*) n FROM sync_repairs').get()?.n).toBe(0);
});

it('redacts retained copies after late edits and late cancellations without moving or recreating history', async () => {
  await s.accounts(['a','b']);
  for (const id of ['edited','cancelled']) s.set('a', event({id, start:{dateTime:at(HOUR)}, end:{dateTime:at(2*HOUR)}}));
  await settle();
  const ids = s.blocks('b').map(e=>e.id);
  s.advance(3*HOUR);
  s.set('a',event({id:'edited',summary:'Edited after meeting',start:{dateTime:at(HOUR)},end:{dateTime:at(2*HOUR)}}));
  s.cancel('a','cancelled');
  await settle();
  s.resetBudget();
  await setAccountPrivacy(s.env,'b',true);
  await settle();
  expect(s.blocks('b').map(e=>e.id)).toEqual(ids);
  for(const copy of s.blocks('b')) {
    expect(copy.summary).toBe('Busy');
    expect(copy.description).toBeUndefined();
    expect(copy.extendedProperties?.private?.xcal_source_account_email).toBeUndefined();
  }
});

it('rebuilds only live busy blocks and preserves the IDs and tracking of history', async () => {
  await s.accounts(['a','b']);
  s.set('a', event({id:'past', start:{dateTime:at(HOUR)},end:{dateTime:at(2*HOUR)}}));
  s.set('a', event({id:'live'}));
  await settle();
  const old = s.blocks('b').find(e=>e.extendedProperties?.private?.xcal_source_event==='past')!;
  s.advance(3*HOUR);
  s.resetBudget();
  await purgeManagedEventsOnAccount(s.env,'b');
  for(let i=0;i<18;i++){s.advance();await s.tick();}
  expect(s.blocks('b')).toContainEqual(old);
  expect(s.blocks('b')).toHaveLength(2);
  expect(s.sql.prepare('SELECT remote_state FROM copies WHERE google_event_id=?').get(old.id)?.remote_state).toBe('present');
});
