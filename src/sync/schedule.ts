import type { AccountRow, EventRow } from '../types';
import { eventInterval, sourceEvent } from './model';
import { RunContext } from './runtime';
import { queueStatements } from './store';

// Each legacy event is visited once, in primary-key order. The cursor and its
// derived boundaries commit together; interruptions cannot skip an event.
export async function migrateSchedule(ctx: RunContext, accounts: AccountRow[]) {
  const state = await ctx.env.DB.prepare(
    'SELECT backfill_done,backfill_cursor FROM sync_control WHERE id=1'
  ).first<{ backfill_done: number; backfill_cursor: string | null }>();
  if (state?.backfill_done) return true;
  if (!ctx.canWork(8, 0)) return false;
  const rows = (
    await ctx.env.DB.prepare(
      'SELECT * FROM events WHERE id>? ORDER BY id LIMIT 50'
    )
      .bind(state?.backfill_cursor ?? '')
      .all<EventRow>()
  ).results;
  const data = rows.map((e) => ({
    id: e.id,
    ...eventInterval(
      sourceEvent(e),
      accounts.find((a) => a.id === e.source_account_id)?.time_zone ?? 'UTC',
      e
    ),
  }));
  await ctx.write([
    ctx.env.DB.prepare(
      `UPDATE events SET start_ms=json_extract(j.value,'$.start_ms'),end_ms=json_extract(j.value,'$.end_ms')
      FROM json_each(?) j WHERE events.id=json_extract(j.value,'$.id')`
    ).bind(JSON.stringify(data)),
    ctx.env.DB.prepare(
      `UPDATE copies SET applied_start=e.start_ms,applied_end=e.end_ms FROM events e
      WHERE copies.event_id=e.id AND e.id IN(SELECT json_extract(value,'$.id') FROM json_each(?))
      AND copies.applied_hash=e.hash AND copies.remote_state='present' AND copies.applied_start IS NULL`
    ).bind(JSON.stringify(data)),
    ctx.env.DB.prepare(
      'UPDATE sync_control SET backfill_cursor=?,backfill_done=? WHERE id=1'
    ).bind(
      rows.at(-1)?.id ?? state?.backfill_cursor ?? '',
      rows.length < 50 ? 1 : 0
    ),
  ]);
  return rows.length < 50;
}

// A new/purged target explicitly walks only live originals. No source token is
// invalidated. Audits provide the independent fallback for damaged mappings.
export async function backfillTarget(ctx: RunContext, accounts: AccountRow[]) {
  const target = accounts.find((a) => a.mode === 'active' && !a.backfill_done);
  if (!target || !ctx.canWork(6, 0)) return;
  const cursor: [number, string, string[]?] = target.backfill_cursor
    ? JSON.parse(target.backfill_cursor)
    : [Date.now(), ''];
  const events = (
    await ctx.env.DB.prepare(
      `SELECT e.id,e.end_ms FROM events e INDEXED BY idx_events_window
    WHERE e.end_ms>=? AND (e.end_ms>? OR e.id>?) AND e.desired=1 AND e.source_account_id<>?
      AND e.source_account_id IN(SELECT value FROM json_each(?))
    ORDER BY e.end_ms,e.id LIMIT 50`
    )
      .bind(
        cursor[0],
        cursor[0],
        cursor[1],
        target.id,
        JSON.stringify(
          accounts
            .filter(
              (a) =>
                a.mode === 'active' &&
                a.last_full_sync &&
                ctx.rules.mode(a.id, target) !== 'off' &&
                (!cursor[2] || cursor[2].includes(a.id))
            )
            .map((a) => a.id)
        )
      )
      .all<{ id: string; end_ms: number }>()
  ).results;
  // End time plus the unique ID forms a stable keyset, including tied ends.
  await ctx.write([
    ...queueStatements(
      ctx,
      events.map((e) => e.id),
      target.id
    ),
    ctx.env.DB.prepare(
      'UPDATE accounts SET backfill_cursor=?,backfill_done=? WHERE id=?'
    ).bind(
      events.length
        ? JSON.stringify([events.at(-1)!.end_ms, events.at(-1)!.id, cursor[2]])
        : (target.backfill_cursor ?? null),
      events.length < 50 ? 1 : 0,
      target.id
    ),
  ]);
  target.backfill_done = events.length < 50 ? 1 : 0;
}

export async function promoteRepairs(ctx: RunContext) {
  if (!ctx.canWork(4, 0)) return;
  const due = (
    await ctx.env.DB.prepare(
      `SELECT id,impact_start,deadline FROM sync_repairs
    WHERE promote_at IS NOT NULL AND promote_at<=? ORDER BY promote_at LIMIT 30`
    )
      .bind(Date.now())
      .all<{ id: string; impact_start: number; deadline: number }>()
  ).results;
  if (!due.length) return;
  const now = Date.now();
  const rows = due.map((r) => {
    const offset = r.impact_start - now;
    const priority =
      offset <= 86400000
        ? 0
        : offset <= 604800000
          ? 1
          : offset <= 2592000000
            ? 2
            : 3;
    return {
      id: r.id,
      priority,
      deadline: Math.min(
        r.deadline,
        now + [120000, 1620000, 21420000, 86220000][priority]
      ),
      promote_at: priority
        ? r.impact_start - [0, 86400000, 604800000, 2592000000][priority]
        : null,
    };
  });
  ctx.changed = true;
  await ctx.write([
    ctx.env.DB.prepare(
      `UPDATE sync_repairs SET priority=json_extract(j.value,'$.priority'),
    deadline=json_extract(j.value,'$.deadline'),promote_at=json_extract(j.value,'$.promote_at')
    FROM json_each(?) j WHERE sync_repairs.id=json_extract(j.value,'$.id')`
    ).bind(JSON.stringify(rows)),
  ]);
}
