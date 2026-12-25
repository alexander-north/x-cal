import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import {
  queueFullScan,
  queuePurge,
  acknowledgeDeletedAccount,
  deletedAccountRemovalProgress,
} from '../scripts/lib/xcal-sync-maintenance.mjs';

const read = (name: string) =>
  readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
it('acknowledges only confirmed deleted accounts under the lease without dropping tracking', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(read('schema.sql'));
  const error = 'Token refresh failed for a: 400 {"error":"invalid_grant","error_description":"Account has been deleted"}';
  db.prepare("INSERT INTO accounts(id,email,access_token,refresh_token,token_expiry,calendar_id,added_at,mode,last_error,scan_state) VALUES('a','a','token','refresh',0,'a',0,'removing',?,?)")
    .run(error, JSON.stringify({ cleaned: ['b'], pageToken: 'old-cursor' }));
  const account = db.prepare('SELECT * FROM accounts').get()!;
  const execute = async (query: string) => ({ meta: { changes: Number(db.prepare(query).run().changes) } });
  try {
    expect(() => deletedAccountRemovalProgress({ ...account, mode: 'active' })).toThrow('Requires');
    expect(() => deletedAccountRemovalProgress({ ...account, last_error: error.replace('Account has been deleted', 'Token has been revoked') })).toThrow('Requires');
    db.exec("INSERT INTO sync_lock VALUES('global','worker',unixepoch()+120)");
    await expect(acknowledgeDeletedAccount(execute, account)).rejects.toThrow('holds the lease');
    db.exec('UPDATE sync_lock SET locked_until=0');
    await acknowledgeDeletedAccount(execute, account);
    const after = db.prepare('SELECT * FROM accounts').get()!;
    expect(after).toMatchObject({ mode: 'removing', refresh_token: 'refresh', last_error: error });
    expect(JSON.parse(after.scan_state as string)).toEqual({ cleaned: ['b', 'a'], skippedDeletedCalendar: 'a' });
    await expect(acknowledgeDeletedAccount(execute, account)).rejects.toThrow('progress changed');
    expect(db.prepare('SELECT owner FROM sync_lock').get()?.owner).toBeNull();
  } finally {
    db.close();
  }
});
it('upgrades the legacy database without losing credentials, copies, or outstanding repairs', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA foreign_keys=ON');
    db.exec(read('migrations/0001_initial.sql'));
    db.exec(`INSERT INTO accounts VALUES('a','a@example.com','encrypted-access','encrypted-refresh',0,'a','old-token',0);
      INSERT INTO accounts VALUES('b','b@example.com','encrypted-access','encrypted-refresh',0,'b',NULL,1);
      INSERT INTO events VALUES('e','a','g','Meeting','2026-09-23','2026-09-24',1,'confirmed',NULL,'2026-09-21','old-hash');
      INSERT INTO copies VALUES('c','e','b','existing-google-id','2026-09-21');
      INSERT INTO sync_repairs VALUES('r','a','e','b','delete','old error','2026-09-21','2026-09-21');`);
    // The idempotent baseline can run when an existing deployment has no D1 migration history.
    db.exec(read('migrations/0001_initial.sql'));
    db.exec(read('migrations/0002_reliable_sync.sql'));
    db.exec(read('migrations/0003_scheduled_sync.sql'));
    db.exec(read('migrations/0004_efficiency.sql'));
    db.exec(read('migrations/0005_account_privacy.sql'));
    db.exec(read('migrations/0006_incoming_privacy.sql'));
    db.exec(read('migrations/0007_login_identities.sql'));
    db.exec("UPDATE accounts SET privacy_mode=1 WHERE id='b'");
    db.exec(read('migrations/0008_reliability.sql'));
    db.exec(read('migrations/0009_sync_rules.sql'));
    db.exec(read('migrations/0010_private_events.sql'));
    db.exec(read('migrations/0011_blocking_events_index.sql'));
    expect(
      db.prepare('SELECT DISTINCT private_scan FROM accounts').all()
    ).toEqual([{ private_scan: '{}' }]);
    expect(db.prepare('SELECT * FROM sync_rules').all()).toEqual([]);
    expect(db.prepare('SELECT id,privacy_cursor FROM accounts ORDER BY id').all()).toEqual([
      {id:'a',privacy_cursor:null}, {id:'b',privacy_cursor:'{}'},
    ]);
    expect(db.prepare('SELECT * FROM login_identities').all()).toEqual([]);
    expect(
      db
        .prepare('SELECT engine_version,mode,backfill_done FROM sync_control')
        .get()
    ).toMatchObject({ engine_version: 2, mode: 'paused', backfill_done: 0 });
    expect(
      db
        .prepare("SELECT refresh_token,sync_token FROM accounts WHERE id='a'")
        .get()
    ).toMatchObject({ refresh_token: 'encrypted-refresh', sync_token: null });
    expect(
      db.prepare('SELECT google_event_id,applied_hash FROM copies').get()
    ).toMatchObject({
      google_event_id: 'existing-google-id',
      applied_hash: '',
    });
    expect(db.prepare('SELECT action FROM sync_repairs').get()?.action).toBe(
      'delete'
    );
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    const fresh = new DatabaseSync(':memory:');
    fresh.exec(read('schema.sql'));
    for (const table of [
      'accounts',
      'events',
      'copies',
      'sync_repairs',
      'orphan_copies',
      'sync_lock',
      'sync_fence',
      'sync_jobs',
      'scan_pages',
      'sync_control',
      'dashboard_snapshot',
      'calendar_channels',
      'xcal_users',
      'login_identities',
      'verification',
      'alert_state',
      'sync_rules',
    ]) {
      expect(
        db
          .prepare(`PRAGMA table_info(${table})`)
          .all()
          .map((x: any) => [x.name, x.type, x.dflt_value])
      ).toEqual(
        fresh
          .prepare(`PRAGMA table_info(${table})`)
          .all()
          .map((x: any) => [x.name, x.type, x.dflt_value])
      );
    }
    const indexes = (database: DatabaseSync) =>
      database
        .prepare("SELECT name,sql FROM sqlite_master WHERE type='index' AND sql IS NOT NULL ORDER BY name")
        .all()
        .map((x: any) => [x.name, x.sql.replace(/\s+/g, '')]);
    expect(indexes(db)).toEqual(indexes(fresh));
    fresh.close();
  } finally {
    db.close();
  }
});
it('local maintenance queues work under the Worker lease and retains identities', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(read('schema.sql'));
  db.exec(
    "INSERT INTO accounts(id,email,access_token,refresh_token,token_expiry,calendar_id,added_at) VALUES('a','a','a','r',0,'a',0)"
  );
  const execute = async (query: string) => {
    const r = db.prepare(query).run();
    return { meta: { changes: Number(r.changes) } };
  };
  try {
    db.exec("INSERT INTO sync_lock VALUES('global','worker',unixepoch()+120)");
    await expect(queuePurge(execute, 'a')).rejects.toThrow('holds the lease');
    db.exec('UPDATE sync_lock SET locked_until=0');
    await queueFullScan(execute, 'a');
    await queuePurge(execute, 'a');
    expect(
      db.prepare('SELECT mode,refresh_token FROM accounts').get()
    ).toMatchObject({ mode: 'purging', refresh_token: 'r' });
    expect(db.prepare('SELECT owner FROM sync_lock').get()?.owner).toBeNull();
    await expect(queuePurge(execute, 'a')).rejects.toThrow(
      'already undergoing maintenance'
    );
  } finally {
    db.close();
  }
});

it('gates activation on completed backfill and refuses a return to the old engine after work begins', async () => {
  const { setEngineMode } = await import('../scripts/lib/xcal-engine-mode.mjs');
  const db = new DatabaseSync(':memory:');
  db.exec(read('schema.sql'));
  const execute = async (query: string) => {
    const r = db.prepare(query).run();
    return { meta: { changes: Number(r.changes) } };
  };
  try {
    await setEngineMode(execute, 'legacy');
    await setEngineMode(execute, 'prepare');
    await expect(setEngineMode(execute, 'activate')).rejects.toThrow(
      'prerequisite'
    );
    db.exec('UPDATE sync_control SET backfill_done=1');
    await setEngineMode(execute, 'activate');
    await expect(setEngineMode(execute, 'legacy')).rejects.toThrow(
      'prerequisite'
    );
    await setEngineMode(execute, 'pause');
    expect(
      db.prepare('SELECT engine_version,mode FROM sync_control').get()
    ).toMatchObject({ engine_version: 2, mode: 'paused' });
  } finally {
    db.close();
  }
});
