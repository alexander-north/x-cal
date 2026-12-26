#!/usr/bin/env node
// A local, accelerated seven-day replay. No environment files, production data,
// credentials, or network services are used. D1 itself supplies the row counts.
import assert from 'node:assert/strict';
import { randomBytes, createCipheriv } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, Log, LogLevel, convertV4MiniflareOptions } from 'miniflare';
import { CalendarServer } from '../test/helpers/calendar-server.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
const base = Date.parse('2026-09-23T00:00:00Z');
const day = 86400000;
const freeEvents = 6700;
const days = Number(process.env.XCAL_BUDGET_DAYS ?? 7);
assert.ok(
  Number.isInteger(days) && days >= 1 && days <= 7,
  'XCAL_BUDGET_DAYS must be 1 through 7'
);
const iso = (offset) => new Date(base + offset).toISOString();
const key = randomBytes(32);
function encrypt(text) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  return Buffer.concat([
    iv,
    cipher.update(text),
    cipher.final(),
    cipher.getAuthTag(),
  ]).toString('base64');
}
const server = new CalendarServer();
server.pageSize = 250;
const compiled = await build({
  absWorkingDir: root,
  entryPoints: ['test/helpers/metered-worker.mjs'],
  bundle: true,
  write: false,
  format: 'esm',
  target: 'es2022',
});
const config = await readFile(
  new URL('../wrangler.example.toml', import.meta.url),
  'utf8'
);
const mf = new Miniflare(convertV4MiniflareOptions({
  modules: true,
  script: compiled.outputFiles[0].text,
  compatibilityDate: /compatibility_date\s*=\s*"([^"]+)"/.exec(config)[1],
  d1Databases: ['DB'],
  cf: false,
  log: new Log(LogLevel.ERROR),
  bindings: {
    ENCRYPTION_KEY: key.toString('hex'),
    GOOGLE_CLIENT_ID: 'synthetic',
    GOOGLE_CLIENT_SECRET: 'synthetic',
  },
  outboundService: server.fetch,
}));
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
  await db.prepare("UPDATE sync_control SET mode='active'").run();
  for (const [index, id] of ids.entries()) {
    await db
      .prepare(
        'INSERT INTO accounts(id,email,calendar_id,access_token,refresh_token,token_expiry,added_at) VALUES(?,?,?,?,?,?,?)'
      )
      .bind(
        id,
        `${id}@example.invalid`,
        id,
        encrypt(`expired-${id}`),
        encrypt(`refresh-${id}`),
        0,
        index
      )
      .run();
  }
  // Stress all 30 directions. Each target receives both Busy and Details.
  await db.prepare(`INSERT INTO sync_rules(source_id,target_id,mode)
    SELECT s.id,t.id,CASE WHEN s.id='a' OR (s.added_at+t.added_at)%2=0 THEN 'details' ELSE 'busy' END
    FROM accounts s CROSS JOIN accounts t WHERE s.id<>t.id`).run();
  assert.equal(JSON.parse(await db.prepare('SELECT rule_rows FROM sync_control').first('rule_rows')).length,30);
  // Keep substantial history: historical copies must not cost a verification
  // scan every minute, and must never be deleted simply because they aged out.
  for (let i = 0; i < 540; i++) {
    const source = ids[i % ids.length],
      eventId = `history-${i}`;
    await db.batch([
      db
        .prepare(
          'INSERT INTO events(id,source_account_id,google_event_id,start_time,end_time,last_updated,hash) VALUES(?,?,?,?,?,?,?)'
        )
        .bind(
          eventId,
          source,
          eventId,
          iso(-2 * day),
          iso(-day),
          iso(-2 * day),
          'old'
        ),
      ...ids
        .filter((id) => id !== source)
        .map((target) =>
          db
            .prepare(
              'INSERT INTO copies(id,event_id,target_account_id,google_event_id,last_synced,applied_hash,verified_at) VALUES(?,?,?,?,?,?,?)'
            )
            .bind(
              `${eventId}-${target}`,
              eventId,
              target,
              `${eventId}-${target}`,
              iso(-day),
              'old',
              iso(-day)
            )
        ),
    ]);
  }
  const meeting = {
    summary: 'Synthetic meeting',
    status: 'confirmed',
    start: { dateTime: iso(3 * day) },
    end: { dateTime: iso(3 * day + 3600000) },
  };
  for (let i = 0; i < 60; i++)
    server.put(ids[i % ids.length], { ...meeting, id: `live-${i}` });
  // A migration-style backlog of 450 untracked blocks from 90 cancellations.
  // These must disappear while the 300 current blocks converge and stay current.
  for (let i = 0; i < 90; i++) {
    server.cancel('a', `cancelled-${i}`);
    for (const target of ids.slice(1))
      server.put(target, {
        ...meeting,
        id: `legacy-${i}-${target}`,
        extendedProperties: {
          private: {
            xcal_managed: 'true',
            xcal_source_account: 'a',
            xcal_source_event: `cancelled-${i}`,
          },
        },
      });
  }
  const reports = [];
  for (let phase = 0; phase < days; phase++) {
    const queries = new Map();
    let health;
    // A personal calendar can hold thousands of upcoming events that never block
    // time. They must not use up the allowance that real meetings need. Add them
    // after the first day, whose one-time setup writes every stored event.
    if (phase === 1)
      await db
        .prepare(
          `WITH RECURSIVE n(v) AS (VALUES(1) UNION ALL SELECT v+1 FROM n WHERE v<${freeEvents})
        INSERT INTO events(id,source_account_id,google_event_id,start_time,end_time,last_updated,hash,start_ms,end_ms,desired)
        SELECT 'free-'||v,'a','free-'||v,'','','','free',?+v*1000000,?+v*1000000,0 FROM n`
        )
        .bind(base + 8 * day, base + 8 * day + 3600000)
        .run();
    for (let minute = 0; minute < 1440; minute++) {
      // Exercise normal writes and target drift during the second day.
      if (phase === 1 && minute === 60)
        server.put('a', {
          ...meeting,
          id: 'live-0',
          summary: 'Edited meeting',
        });
      if (phase === 1 && minute === 180) server.cancel('a', 'live-0');
      if (phase === 1 && minute === 240)
        server.put('a', {
          ...meeting,
          id: 'live-0',
          summary: 'Restored meeting',
        });
      if (phase === 1 && minute === 300) {
        const copy = server
          .blocks('b')
          .find(
            (e) => e.extendedProperties.private.xcal_source_event === 'live-0'
          );
        assert.ok(copy);
        // No delta echo: only periodic verification can discover this deletion.
        server.calendar('b').delete(copy.id);
      }
      const response = await mf.dispatchFetch('https://budget.invalid/tick', {
        method: 'POST',
        body: JSON.stringify({
          now: base + (phase * 1440 + minute) * 60000,
          health: minute % 5 === 0 || minute === 1439,
        }),
      });
      assert.equal(response.status, 200, await response.clone().text());
      const result = await response.json();
      if (result.health) health = result.health;
      for (const q of result.queries) {
        const total = queries.get(q.sql) ?? {
          ...q,
          calls: 0,
          rowsRead: 0,
          rowsWritten: 0,
        };
        total.calls += q.calls;
        total.rowsRead += q.rowsRead;
        total.rowsWritten += q.rowsWritten;
        queries.set(q.sql, total);
      }
      if ((minute + 1) % 360 === 0)
        console.log(`Day ${phase + 1}: ${minute + 1}/1440 ticks`);
    }
    const totals = [...queries.values()];
    const rowsRead = totals.reduce((n, q) => n + q.rowsRead, 0);
    const rowsWritten = totals.reduce((n, q) => n + q.rowsWritten, 0);
    const report = {
      day: phase + 1,
      scenario:
        phase === 0
          ? 'catch-up'
          : phase === 1
            ? 'steady with edits and drift'
            : 'quiet',
      rowsRead,
      rowsWritten,
      largestWrites: [...totals]
        .sort((a, b) => b.rowsWritten - a.rowsWritten)
        .slice(0, 5)
        .map((q) => ({ ...q, sql: q.sql.replace(/\s+/g, ' ').slice(0, 160) })),
      largestReads: totals
        .sort((a, b) => b.rowsRead - a.rowsRead)
        .slice(0, 5)
        .map((q) => ({ ...q, sql: q.sql.replace(/\s+/g, ' ').slice(0, 160) })),
      health,
    };
    reports.push(report);
    console.log(JSON.stringify(report, null, 2));
    // Leave room for admin use and other account databases, below free limits
    // of 5M reads / 100k writes. Include a status poll every five minutes.
    // The daily complete listing of a calendar compares each stored event, at
    // most twice in one UTC day. Nothing else may read the non-blocking events.
    const comparisons = phase === 0 ? 0 : 2 * freeEvents;
    assert.ok(
      rowsRead <
        (phase === 0 ? 1000000 : phase === 1 ? 200000 : 100000) + comparisons,
      `Daily reads ${rowsRead} exceed the refactor regression budget`
    );
    assert.ok(
      rowsWritten < (phase === 0 ? 50000 : phase === 1 ? 20000 : 15000),
      `Daily writes ${rowsWritten} exceed the refactor regression budget`
    );
    assert.equal(health.ok, true, JSON.stringify(health));
    for (const target of ids) {
      assert.equal(
        server.blocks(target).length,
        50,
        `${target}: exactly one copy per current foreign original`
      );
      assert.ok(
        server
          .blocks(target)
          .every((e) =>
            e.extendedProperties.private.xcal_source_event.startsWith('live-')
          )
      );
      if (phase === 1 && target !== 'a')
        assert.equal(
          server
            .blocks(target)
            .find(
              (e) => e.extendedProperties.private.xcal_source_event === 'live-0'
            ).summary,
          'X-Cal: Restored meeting'
        );
    }
    assert.equal(
      await db
        .prepare(
          "SELECT COUNT(*) AS n FROM copies WHERE event_id LIKE 'history-%' AND remote_state='present'"
        )
        .first('n'),
      2700
    );
    assert.equal(
      await db.prepare('SELECT COUNT(*) AS n FROM sync_repairs').first('n'),
      0
    );
    assert.equal(
      await db.prepare('SELECT COUNT(*) AS n FROM orphan_copies').first('n'),
      0
    );
  }
  console.log(
    `PASS ${days} complete days stay within the D1 budget and converge without losing history`
  );
} finally {
  await mf.dispose();
}
