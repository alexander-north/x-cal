#!/usr/bin/env node
// Local D1 query-plan/row-metering regression. No credentials or remote APIs.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { Miniflare, Log, LogLevel, convertV4MiniflareOptions } from 'miniflare';
const built = await build({
  entryPoints: ['test/helpers/metered-worker.mjs'],
  bundle: true,
  write: false,
  format: 'esm',
  target: 'es2022',
});
const mf = new Miniflare(convertV4MiniflareOptions({
  modules: true,
  script: built.outputFiles[0].text,
  compatibilityDate: '2026-04-10',
  d1Databases: ['DB'],
  cf: false,
  log: new Log(LogLevel.ERROR),
}));
const now = Date.parse('2026-09-23T00:00:00Z');
try {
  const db = await mf.getD1Database('DB');
  const schema = (
    await readFile(new URL('../schema.sql', import.meta.url), 'utf8')
  )
    .replace(/--[^\n]*/g, '')
    .trim()
    .split(/;\s*(?=CREATE |ALTER |UPDATE |INSERT |$)/)
    .map((s) => s.trim())
    .filter(Boolean);
  await db.batch(schema.map((s) => db.prepare(s)));
  for (const id of ['a', 'b', 'c', 'd', 'e', 'f'])
    await db
      .prepare(
        `INSERT INTO accounts(id,email,access_token,refresh_token,token_expiry,calendar_id,added_at,
    last_full_sync,last_success,covered_until,backfill_done) VALUES(?,?,'unused','unused',0,?,0,?,?,?,1)`
      )
      .bind(
        id,
        id,
        id,
        new Date(now).toISOString(),
        new Date(now).toISOString(),
        now + 91 * 86400000
      )
      .run();
  await db
    .prepare(
      "UPDATE sync_control SET mode='active',backfill_done=1,summary='{}',summary_at=?"
    )
    .bind(now)
    .run();
  await db
    .prepare(
      `WITH RECURSIVE n(v) AS (VALUES(1) UNION ALL SELECT v+1 FROM n WHERE v<60)
    INSERT INTO events(id,source_account_id,google_event_id,start_time,end_time,last_updated,hash,start_ms,end_ms)
    SELECT 'live-'||v,'a','live-'||v,'2026-09-23T01:00:00Z','2026-09-23T02:00:00Z','','h',?,? FROM n`
    )
    .bind(now + 3600000, now + 7200000)
    .run();
  const probes = [
    {
      sql: 'SELECT * FROM events WHERE source_account_id=? AND google_event_id IN(SELECT value FROM json_each(?))',
      args: ['a', '["live-1"]'],
    },
    {
      sql: `SELECT e.id FROM events e INDEXED BY idx_events_window WHERE e.end_ms>? AND e.start_ms<? AND e.desired=1 ORDER BY e.end_ms,e.id LIMIT 100`,
      args: [now, now + 86400000],
    },
    {
      sql: 'SELECT id FROM sync_repairs INDEXED BY idx_repairs_target_due WHERE target_account_id=? AND priority=? AND next_attempt<=? ORDER BY next_attempt,deadline LIMIT 4',
      args: ['b', 0, new Date(now).toISOString()],
    },
    {
      sql: 'SELECT id FROM sync_repairs WHERE promote_at IS NOT NULL AND promote_at<=? ORDER BY promote_at LIMIT 30',
      args: [now],
    },
    {
      sql: 'SELECT google_event_id FROM orphan_copies INDEXED BY idx_orphans_due WHERE next_attempt<=? ORDER BY next_attempt,google_event_id LIMIT 1',
      args: [new Date(now).toISOString()],
    },
  ];
  // Events that do not block time (free, declined, all-day reminders) can far
  // outnumber real meetings. Audits and backfills must not read through them.
  const windowScans = [
    {
      sql: `SELECT e.id,e.end_ms,e.hash FROM events e INDEXED BY idx_events_window
    WHERE e.end_ms>=? AND (e.end_ms>? OR e.id>?)
      AND e.end_ms>? AND e.start_ms<? AND e.desired=1 AND e.source_account_id<>?
      AND e.source_account_id IN (SELECT value FROM json_each(?)) ORDER BY e.end_ms,e.id LIMIT 100`,
      file: 'audit.ts',
      args: [now, now, '', now, now + 86400000, 'b', '["a"]'],
    },
    {
      sql: `SELECT e.id,e.end_ms FROM events e INDEXED BY idx_events_window
    WHERE e.end_ms>=? AND (e.end_ms>? OR e.id>?) AND e.desired=1 AND e.source_account_id<>?
      AND e.source_account_id IN(SELECT value FROM json_each(?))
    ORDER BY e.end_ms,e.id LIMIT 50`,
      file: 'schedule.ts',
      // Resume after the last meeting, where only non-blocking events remain.
      args: [now + 7200000, now + 7200000, 'live-9', 'b', '["a"]'],
    },
  ];
  for (const { sql, file } of windowScans) {
    const source = await readFile(new URL(`../src/sync/${file}`, import.meta.url), 'utf8');
    assert.ok(source.replace(/\s+/g, ' ').includes(sql.replace(/\s+/g, ' ')), `${file} no longer runs the measured query`);
  }
  const scanReads = async () => {
    const response = await mf.dispatchFetch('https://local.invalid/probe', {
      method: 'POST',
      body: JSON.stringify({ now, probes: windowScans }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json()).queries.reduce((n, q) => n + q.rowsRead, 0);
  };
  const meetingsOnly = await scanReads();
  await db
    .prepare(
      `WITH RECURSIVE n(v) AS (VALUES(1) UNION ALL SELECT v+1 FROM n WHERE v<6700)
    INSERT INTO events(id,source_account_id,google_event_id,start_time,end_time,last_updated,hash,start_ms,end_ms,desired)
    SELECT 'free-'||v,'a','free-'||v,'','','','h',?+v*1000000,?+v*1000000,0 FROM n`
    )
    .bind(now + 3600000, now + 7200000)
    .run();
  const withFree = await scanReads();
  assert.ok(
    withFree <= meetingsOnly + 10,
    `6,700 non-blocking events changed audit and backfill reads: ${meetingsOnly} -> ${withFree}`
  );
  console.log(`PASS 6,700 non-blocking events leave audit and backfill reads at ${withFree} rows`);
  let baseline;
  for (const scale of [1, 10, 100]) {
    await db
      .prepare(
        `WITH RECURSIVE n(v) AS (VALUES(1) UNION ALL SELECT v+1 FROM n WHERE v<?)
      INSERT OR IGNORE INTO events(id,source_account_id,google_event_id,start_time,end_time,last_updated,hash,start_ms,end_ms)
      SELECT 'history-'||v,'a','history-'||v,'2020-01-01','2020-01-02','','old',1577836800000,1577923200000 FROM n`
      )
      .bind(540 * scale)
      .run();
    await db
      .prepare(
        `INSERT OR IGNORE INTO copies(id,event_id,target_account_id,google_event_id,last_synced)
      SELECT e.id||a.id,e.id,a.id,e.id||a.id,'' FROM events e CROSS JOIN accounts a WHERE e.id LIKE 'history-%' AND a.id<>'a'`
      )
      .run();
    const response = await mf.dispatchFetch('https://local.invalid/probe', {
      method: 'POST',
      body: JSON.stringify({ now, probes, health: true }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    const result = await response.json();
    const reads = result.queries.reduce((n, q) => n + q.rowsRead, 0);
    baseline ??= reads;
    assert.ok(
      reads <= baseline + 10,
      `history growth changed hot reads: ${baseline} -> ${reads}`
    );
    console.log(
      JSON.stringify({ historyCopies: 2700 * scale, hotRowsRead: reads })
    );
  }
  await db
    .prepare(
      `INSERT INTO sync_repairs(id,source_account_id,event_id,target_account_id,action,created_at,updated_at,next_attempt,priority,deadline,promote_at)
    SELECT 'r-'||id,'a',id,'b','update','','','2030-01-01',0,2000000000000,2000000000000 FROM events WHERE id LIKE 'history-%' LIMIT 20000`
    )
    .run();
  const r = await mf.dispatchFetch('https://local.invalid/probe', {
    method: 'POST',
    body: JSON.stringify({ now, probes: probes.slice(2) }),
  });
  const delayed = await r.json();
  assert.ok(
    delayed.queries.reduce((n, q) => n + q.rowsRead, 0) < 10,
    'Delayed work must not be scanned to select due jobs'
  );
  for (const probe of [...probes, ...windowScans]) {
    const plan = (
      await db
        .prepare('EXPLAIN QUERY PLAN ' + probe.sql)
        .bind(...probe.args)
        .all()
    ).results;
    assert.ok(
      plan.every((p) => !String(p.detail).includes('USE TEMP B-TREE')),
      'Hot selection must not sort the population'
    );
    console.log(
      JSON.stringify({ sql: probe.sql, plan: plan.map((p) => p.detail) })
    );
  }
  console.log(
    'PASS 100x history and 20,000 delayed jobs leave hot queries bounded'
  );
  // Real D1 accounting for a continuously changing legacy backlog. Display
  // totals must not repeatedly scan all jobs while the scheduler drains them.
  await db.prepare(`UPDATE sync_repairs SET priority=rowid%4,
    last_error=CASE WHEN rowid%200=0 THEN 'retry' ELSE NULL END`).run();
  await db.prepare(`WITH RECURSIVE n(v) AS (VALUES(1) UNION ALL SELECT v+1 FROM n WHERE v<1000)
    INSERT INTO orphan_copies(target_account_id,google_event_id,source_account_id,source_event_id,last_error)
    SELECT 'b','orphan-'||v,'a','missing-'||v,CASE WHEN v%100=0 THEN 'retry' ELSE NULL END FROM n`).run();
  await db.prepare('UPDATE sync_control SET summary_at=NULL').run();
  let summaryReads = 0;
  for (let minute = 0; minute < 10; minute++) {
    await db.prepare('UPDATE sync_control SET summary_dirty=1').run();
    const response = await mf.dispatchFetch('https://local.invalid/summary', {
      method: 'POST',
      body: JSON.stringify({ now: now + minute * 60000, summary: true }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    const result = await response.json();
    const reads = result.queries.reduce((n, q) => n + q.rowsRead, 0);
    summaryReads += reads;
    assert.ok(reads < (minute % 5 === 0 ? 21200 : 20), `Backlog summary read ${reads} rows at minute ${minute}`);
    const state = await db.prepare('SELECT summary,summary_at,summary_dirty FROM sync_control').first();
    assert.equal(state.summary_dirty, minute % 5 === 0 ? 0 : 1);
    assert.equal(state.summary_at, now + Math.floor(minute / 5) * 5 * 60000);
    assert.deepEqual(JSON.parse(state.summary), {
      repairs: 20000, repair_errors: 100, urgent: 5000, week: 5000,
      month: 5000, distant: 5000, orphans: 1000, orphan_errors: 10,
    });
  }
  console.log(JSON.stringify({ backlogJobs: 21000, minutes: 10, summaryRowsRead: summaryReads }));
  console.log('PASS changing backlog totals scan each queue once every five minutes');

  // All legacy end times are NULL. Resuming close to the end of this group
  // must seek directly to the last ID, even with 54,000 identical timestamps.
  const cursor = { boundary: now, history: true, after: [0, 'history-9000c'] };
  await db.prepare("UPDATE accounts SET privacy_mode=1,privacy_cursor=? WHERE id='c'")
    .bind(JSON.stringify(cursor)).run();
  const privacy = await mf.dispatchFetch('https://local.invalid/privacy', {
    method: 'POST', body: JSON.stringify({now,privacy:true}),
  });
  assert.equal(privacy.status, 200, await privacy.clone().text());
  const measured = (await privacy.json()).queries;
  const privacyReads = measured.reduce((n,q)=>n+q.rowsRead,0);
  const privacyWrites = measured.reduce((n,q)=>n+q.rowsWritten,0);
  assert.equal(await db.prepare('SELECT COUNT(*) n FROM sync_repairs WHERE privacy_job=1').first('n'),8);
  assert.ok(privacyReads < 100 && privacyWrites < 120,
    `Privacy page used ${privacyReads} reads and ${privacyWrites} writes`);
  console.log(`PASS privacy page with tied end times used ${privacyReads} reads and ${privacyWrites} writes`);
} finally {
  await mf.dispose();
}
