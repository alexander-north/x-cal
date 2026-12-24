import type { EventRow } from '../types';
import { isPrivate, sourceEvent } from './model';
import { RunContext, nowIso } from './runtime';

export function eventStatements(
  ctx: RunContext,
  rows: EventRow[],
  changed: string[]
): D1PreparedStatement[] {
  if (!rows.length) return queueStatements(ctx, changed);
  const db = ctx.env.DB;
  return [
    db
      .prepare(
        `INSERT INTO events(id,source_account_id,google_event_id,title,start_time,end_time,is_all_day,status,recurring_event_id,last_updated,hash,source_json,desired,seen_scan,start_ms,end_ms)
    SELECT json_extract(value,'$.id'),json_extract(value,'$.source_account_id'),json_extract(value,'$.google_event_id'),
      json_extract(value,'$.title'),json_extract(value,'$.start_time'),json_extract(value,'$.end_time'),json_extract(value,'$.is_all_day'),
      json_extract(value,'$.status'),json_extract(value,'$.recurring_event_id'),json_extract(value,'$.last_updated'),json_extract(value,'$.hash'),
      json_extract(value,'$.source_json'),json_extract(value,'$.desired'),json_extract(value,'$.seen_scan'),json_extract(value,'$.start_ms'),json_extract(value,'$.end_ms') FROM json_each(?) WHERE true
    ON CONFLICT(source_account_id,google_event_id) DO UPDATE SET title=excluded.title,start_time=excluded.start_time,end_time=excluded.end_time,
      is_all_day=excluded.is_all_day,status=excluded.status,recurring_event_id=excluded.recurring_event_id,last_updated=excluded.last_updated,
      hash=excluded.hash,source_json=excluded.source_json,desired=excluded.desired,seen_scan=excluded.seen_scan,start_ms=excluded.start_ms,end_ms=excluded.end_ms`
      )
      .bind(JSON.stringify(rows)),
    ...(changed.length
      ? [
          db
            .prepare(
              `UPDATE copies SET needs_repair=1 WHERE event_id IN(SELECT value FROM json_each(?)) AND needs_repair<>1`
            )
            .bind(JSON.stringify(changed)),
        ]
      : []),
    ...queueStatements(ctx, changed),
    ...(changed.length && rows.some((r) => isPrivate(sourceEvent(r)))
      ? [hideTitles(ctx, changed)]
      : []),
  ];
}
// Ordinary work leaves past copies alone. A private event must also lose the
// title on those, so queue every copy that still has one as a privacy update.
function hideTitles(ctx: RunContext, eventIds: string[]): D1PreparedStatement {
  const now = Date.now();
  return ctx.env.DB.prepare(
    `INSERT INTO sync_repairs(id,source_account_id,event_id,target_account_id,action,created_at,updated_at,revision,priority,deadline,privacy_job)
    SELECT lower(hex(randomblob(16))),e.source_account_id,e.id,c.target_account_id,'update',?,?,e.hash,
      CASE WHEN c.applied_end<=? THEN 3 ELSE 1 END,?+CASE WHEN c.applied_end<=? THEN 86400000 ELSE 1800000 END,1
    FROM json_each(?) j CROSS JOIN events e ON e.id=j.value JOIN copies c ON c.event_id=e.id
    WHERE json_extract(e.source_json,'$.visibility')='private' AND c.remote_state<>'deleted'
      AND (c.applied_json IS NULL OR json_extract(c.applied_json,'$.description') IS NOT NULL)
    ON CONFLICT(event_id,target_account_id) DO UPDATE SET privacy_job=1,
      priority=MIN(sync_repairs.priority,excluded.priority),deadline=MIN(sync_repairs.deadline,excluded.deadline),
      attempts=CASE WHEN sync_repairs.revision IS excluded.revision THEN sync_repairs.attempts ELSE 0 END,
      next_attempt=CASE WHEN sync_repairs.revision IS excluded.revision THEN sync_repairs.next_attempt ELSE '' END,
      revision=excluded.revision`
  ).bind(nowIso(), nowIso(), now, now, now, JSON.stringify(eventIds));
}
// The minimum impact includes the last applied interval and all unresolved edits.
// Unknown legacy intervals are urgent. Superseding a job never extends its deadline.
// New content starts with a fresh retry; a destination outage has its own backoff.
export function queueStatements(
  ctx: RunContext,
  eventIds: string[],
  targetId?: string,
  recovery = false
): D1PreparedStatement[] {
  if (!eventIds.length) return [];
  ctx.changed = true;
  const now = Date.now();
  return [
    ctx.env.DB.prepare(
      `
    WITH impacts AS (
      SELECT e.*,a.id AS target,
        CASE WHEN c.remote_state IN ('present','pending') AND c.applied_start IS NULL THEN 0
          ELSE MIN(COALESCE(e.start_ms,0),COALESCE(c.applied_start,e.start_ms,0)) END AS impact
      FROM events e CROSS JOIN accounts a
      LEFT JOIN copies c ON c.event_id=e.id AND c.target_account_id=a.id
      WHERE e.id IN(SELECT value FROM json_each(?)) AND a.id<>e.source_account_id AND a.mode='active'
        AND (? IS NULL OR a.id=?)
        ${ctx.rules.rows.length && !recovery ? `AND (c.remote_state IN ('pending','present') OR NOT EXISTS (
          SELECT 1 FROM sync_rules r WHERE r.source_id=e.source_account_id AND r.target_id=a.id AND r.mode='off'))` : ''}
        AND ((e.desired=1 AND (e.end_ms>? OR e.end_ms IS NULL)) OR
          (c.id IS NOT NULL AND c.remote_state<>'deleted' AND (c.applied_end IS NULL OR c.applied_end>?)) OR ?)
    ), ranked AS (
      SELECT *, CASE WHEN impact<=? THEN 0 WHEN impact<=? THEN 1 WHEN impact<=? THEN 2 ELSE 3 END AS tier FROM impacts
    )
    INSERT INTO sync_repairs(id,source_account_id,event_id,target_account_id,action,created_at,updated_at,
      revision,priority,deadline,impact_start,promote_at,recovery)
    SELECT lower(hex(randomblob(16))),source_account_id,id,target,CASE WHEN desired=1 THEN 'update' ELSE 'delete' END,?,?,
      hash,tier,?+CASE tier WHEN 0 THEN 120000 WHEN 1 THEN 1620000 WHEN 2 THEN 21420000 ELSE 86220000 END,
      impact,CASE tier WHEN 1 THEN impact-86400000 WHEN 2 THEN impact-604800000 WHEN 3 THEN impact-2592000000 END,?
    FROM ranked WHERE true
    ON CONFLICT(event_id,target_account_id) DO UPDATE SET action=excluded.action,revision=excluded.revision,
      updated_at=excluded.updated_at,priority=MIN(sync_repairs.priority,excluded.priority),
      deadline=MIN(sync_repairs.deadline,excluded.deadline),impact_start=MIN(COALESCE(sync_repairs.impact_start,0),excluded.impact_start),
      promote_at=CASE WHEN MIN(sync_repairs.priority,excluded.priority)=0 THEN NULL
        ELSE MIN(COALESCE(sync_repairs.promote_at,excluded.promote_at),excluded.promote_at) END,
      recovery=MAX(sync_repairs.recovery,excluded.recovery),
      attempts=CASE WHEN sync_repairs.revision IS excluded.revision THEN sync_repairs.attempts ELSE 0 END,
      next_attempt=CASE WHEN sync_repairs.revision IS excluded.revision THEN sync_repairs.next_attempt ELSE '' END,
      lookup_page_token=CASE WHEN sync_repairs.revision IS excluded.revision THEN sync_repairs.lookup_page_token ELSE NULL END
  `
    ).bind(
      JSON.stringify(eventIds),
      targetId ?? null,
      targetId ?? null,
      now,
      now,
      recovery ? 1 : 0,
      now + 86400000,
      now + 604800000,
      now + 2592000000,
      nowIso(),
      nowIso(),
      now,
      recovery ? 1 : 0
    ),
  ];
}
export async function repairCount(
  ctx: RunContext,
  source: string
): Promise<number> {
  const result = await ctx.env.DB.prepare(
    'SELECT COUNT(*) AS n FROM sync_repairs WHERE source_account_id=?'
  )
    .bind(source)
    .first<{ n: number }>();
  return result?.n ?? 0;
}
