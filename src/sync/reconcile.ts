import type {
  AccountRow,
  Activity,
  CopyRow,
  EventRow,
  GoogleCalendarEvent,
} from '../types';
import {
  type BusyBlockPayload,
  CalendarApiError,
  createEvent,
  deleteEvent,
  getEvent,
  listManagedEventsPage,
  updateEvent,
} from '../google/calendar';
import {
  eventInterval,
  inWindow,
  matches,
  normalizeEvent,
  owns,
  payload,
  remoteId,
  sourceEvent,
  validateTimeRange,
} from './model';
import {
  BudgetExhaustedError,
  nowIso,
  RunContext,
  SyncLockHeldError,
} from './runtime';
import { TARGET_RETRY_MS } from './resume';
import { eventStatements, queueStatements } from './store';

export interface MutationCounts {
  created: number;
  updated: number;
  deleted: number;
  errors: string[];
  activity: Activity[];
}
export const emptyCounts = (): MutationCounts => ({
  created: 0,
  updated: 0,
  deleted: 0,
  errors: [],
  activity: [],
});
interface Work {
  event_id: string;
  target_account_id: string;
  attempts: number;
  repair_id?: string;
  revision: string | null;
  privacy_job: number;
  lookup_page_token?: string;
  recovery?: number;
  priority?: number;
  deadline?: number;
}
function ready(source: AccountRow, event: EventRow): boolean {
  return (
    !!source.last_full_sync ||
    (!!source.scan_state &&
      JSON.parse(source.scan_state).generation === event.seen_scan)
  );
}
// A refusal that concerns one copy says nothing about the rest of its calendar.
// Every other failure (credentials, quota, network) pauses that destination.
class CopyError extends Error {}
const isCopyFailure = (error: unknown) =>
  error instanceof CopyError ||
  (error instanceof CalendarApiError &&
    [400, 409, 412, 413, 422].includes(error.status));

function requireEtag(event: GoogleCalendarEvent): string {
  if (!event.etag)
    throw new CopyError(
      `Google omitted etag for ${event.id}; refusing an unconditional mutation`
    );
  return event.etag;
}

function isHistorical(remote: GoogleCalendarEvent, target: AccountRow) {
  validateTimeRange(remote);
  return (
    (eventInterval(remote, target.time_zone ?? 'UTC').end_ms ?? Infinity) <=
    Date.now()
  );
}

// Off retires queued creates without writing. Always verify a mapped ID,
// including ambiguous creates, before deleting any live block. Unmapped
// duplicates are handled individually by reconcileOrphan.
async function disableCopy(
  ctx: RunContext,
  work: Work,
  source: AccountRow,
  target: AccountRow,
  event: EventRow,
  copy: CopyRow | null,
  counts: MutationCounts
) {
  const selected = { ...work, recovery: 0 };
  if (copy && (copy.remote_state !== 'deleted' || work.recovery)) {
    const token = await ctx.token(target);
    const remote = await getEvent(
      token,
      target.calendar_id,
      copy.google_event_id,
      ctx.trackFetch
    );
    if (remote && remote.status !== 'cancelled') {
      if (
        remote.id !== copy.google_event_id ||
        !owns(remote, source.id, event.google_event_id)
      )
        throw new CopyError(
          'Managed block ownership changed. No event was removed.'
        );
      if (
        isHistorical(remote, target) &&
        !(work.privacy_job && ctx.rules.removeHistory(source.id, target.id))
      ) {
        // Retain the original interval, etag and payload for a later privacy edit.
        await acknowledge(
          ctx,
          event,
          target,
          null,
          event.hash,
          'present',
          selected
        );
        return true;
      }
      await ctx.renew();
      await deleteEvent(
        token,
        target.calendar_id,
        remote.id,
        ctx.trackFetch,
        requireEtag(remote)
      );
      counts.deleted++;
    }
  }
  await acknowledge(ctx, event, target, copy, event.hash, 'deleted', selected);
  return true;
}

async function reconcile(
  work: Work,
  source: AccountRow,
  target: AccountRow,
  event: EventRow,
  ctx: RunContext,
  counts: MutationCounts
): Promise<boolean> {
  const db = ctx.env.DB;
  let copy = await db
    .prepare('SELECT * FROM copies WHERE event_id=? AND target_account_id=?')
    .bind(event.id, target.id)
    .first<CopyRow>();
  const mode = ctx.rules.mode(source.id, target);
  if (mode === 'off')
    return disableCopy(ctx, work, source, target, event, copy, counts);
  target = { ...target, privacy_mode: Number(mode === 'busy') };
  // Natural aging does not delete history. Explicit cancellations or moving a
  // meeting out of the window have desired=0 and do remove the obsolete block.
  if (
    !work.recovery &&
    !work.privacy_job &&
    event.desired === 1 &&
    !inWindow(sourceEvent(event), source.time_zone ?? 'UTC', Date.now())
  ) {
    await acknowledge(
      ctx,
      event,
      target,
      copy,
      copy?.applied_hash ?? '',
      copy?.remote_state ?? 'deleted',
      work
    );
    return true;
  }
  const token = await ctx.token(target);
  let remote =
    copy && copy.remote_state !== 'deleted'
      ? await getEvent(
          token,
          target.calendar_id,
          copy.google_event_id,
          ctx.trackFetch
        )
      : null;
  // Metadata lookup also adopts writes made by older releases without a DB row.
  // Repeated first-page scans converge even if a legacy source has many duplicates.
  const candidates =
    !copy || work.recovery || work.lookup_page_token
      ? await listManagedEventsPage(
          token,
          target.calendar_id,
          {
            sourceAccount: source.id,
            sourceEvent: event.google_event_id,
            pageToken: work.lookup_page_token,
          },
          ctx.trackFetch
        )
      : { items: [], nextPageToken: undefined };
  if (!candidates.items?.length && candidates.nextPageToken) {
    await ctx.write([
      db
        .prepare(
          `INSERT INTO sync_repairs(id,source_account_id,event_id,target_account_id,action,created_at,updated_at,lookup_page_token)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(event_id,target_account_id) DO UPDATE SET lookup_page_token=excluded.lookup_page_token,updated_at=excluded.updated_at`
        )
        .bind(
          work.repair_id ?? crypto.randomUUID(),
          source.id,
          event.id,
          target.id,
          event.desired ? 'update' : 'delete',
          nowIso(),
          nowIso(),
          candidates.nextPageToken
        ),
    ]);
    return false;
  }
  if (work.lookup_page_token && candidates.items?.length) {
    await ctx.write([
      db
        .prepare(
          'UPDATE sync_repairs SET lookup_page_token=NULL WHERE event_id=? AND target_account_id=?'
        )
        .bind(event.id, target.id),
    ]);
  }
  // Google may return a short page while more remain. Continue from there, but
  // list from the start after a deletion because it can shift later pages.
  // Every turn therefore deletes a duplicate or moves on, and always finishes.
  const continueLookup = async (removed: number) => {
    if (!removed)
      await ctx.write([
        db
          .prepare(
            'UPDATE sync_repairs SET lookup_page_token=?,updated_at=? WHERE event_id=? AND target_account_id=?'
          )
          .bind(candidates.nextPageToken!, nowIso(), event.id, target.id),
      ]);
    return false;
  };
  const managed = (candidates.items ?? []).filter(
    (e) => owns(e, source.id, event.google_event_id) && e.status !== 'cancelled'
  );
  if (
    remote &&
    remote.status !== 'cancelled' &&
    !owns(remote, source.id, event.google_event_id)
  )
    throw new CopyError(
      `Copy ${remote.id} lost its ownership metadata; no calendar mutation performed`
    );
  // An audit may discover an old block moved into the live window. Restore its
  // original historical interval, but never recreate history that is absent.
  if (
    (work.recovery || work.privacy_job) &&
    event.desired === 1 &&
    !inWindow(sourceEvent(event), source.time_zone ?? 'UTC', Date.now()) &&
    (!remote || remote.status === 'cancelled')
  ) {
    await acknowledge(ctx, event, target, copy, event.hash, 'deleted', work);
    return true;
  }
  // Late edits and cancellations can leave desired=0 on retained history.
  // Only redact an existing, verified historical copy. Never re-create it.
  if (
    work.privacy_job &&
    event.desired !== 1 &&
    copy &&
    remote &&
    remote.status !== 'cancelled' &&
    remote.start &&
    remote.end &&
    (eventInterval(remote, target.time_zone ?? 'UTC').end_ms ?? Infinity) <=
      Date.now() &&
    (copy.applied_end ?? 0) <= Date.now()
  ) {
    const historical = {
      ...event,
      ...eventInterval(remote, target.time_zone ?? 'UTC'),
      source_json: JSON.stringify({
        start: remote.start,
        end: remote.end,
        visibility: sourceEvent(event).visibility,
      }),
    };
    const desired = payload(source, historical, target);
    if (!matches(remote, desired)) {
      await ctx.renew();
      remote = await updateEvent(
        token,
        target.calendar_id,
        remote.id,
        desired,
        ctx.trackFetch,
        requireEtag(remote)
      );
      counts.updated++;
    }
    await acknowledge(
      ctx,
      historical,
      target,
      copy,
      event.hash,
      'present',
      work,
      remote.etag,
      desired
    );
    return true;
  }
  if (event.desired !== 1) {
    const all = new Map(managed.map((e) => [e.id, e]));
    if (remote && remote.status !== 'cancelled') all.set(remote.id, remote);
    for (const item of all.values()) {
      if (!ctx.canWork(5, 1)) return false;
      await ctx.renew();
      await deleteEvent(
        token,
        target.calendar_id,
        item.id,
        ctx.trackFetch,
        requireEtag(item)
      );
      counts.deleted++;
    }
    if (candidates.nextPageToken) return continueLookup(all.size);
    await acknowledge(ctx, event, target, copy, event.hash, 'deleted', work);
    return true;
  }
  if (!remote || remote.status === 'cancelled') {
    const adopted =
      managed.find((e) => e.id === copy?.google_event_id) ?? managed[0];
    if (adopted) remote = adopted;
    // Reserve an ID before the external write. A cancelled ID gets a new
    // generation, whereas an uncertain pending creation keeps its existing ID.
    const id =
      adopted?.id ??
      (copy && copy.remote_state !== 'deleted' && remote?.status !== 'cancelled'
        ? copy.google_event_id
        : remoteId());
    if (
      !copy ||
      id !== copy.google_event_id ||
      copy.remote_state === 'deleted'
    ) {
      copy = {
        id: copy?.id ?? crypto.randomUUID(),
        event_id: event.id,
        target_account_id: target.id,
        google_event_id: id,
        last_synced: '',
        applied_hash: '',
        verified_at: null,
        remote_state: 'pending',
      };
      await ctx.write([
        db
          .prepare(
            `INSERT INTO copies(id,event_id,target_account_id,google_event_id,last_synced,applied_hash,verified_at,remote_state)
        VALUES(?,?,?,?,?,'',NULL,'pending') ON CONFLICT(event_id,target_account_id) DO UPDATE SET google_event_id=excluded.google_event_id,applied_hash='',verified_at=NULL,applied_json=NULL,remote_state='pending'`
          )
          .bind(copy.id, event.id, target.id, id, ''),
      ]);
    }
  }
  const desired = payload(source, event, target);
  if (!remote || remote.status === 'cancelled') {
    try {
      remote = await createEvent(
        token,
        target.calendar_id,
        { ...desired, id: copy!.google_event_id },
        ctx.trackFetch
      );
      counts.created++;
    } catch (error) {
      if (!(error instanceof CalendarApiError && error.status === 409))
        throw error;
      remote = await getEvent(
        token,
        target.calendar_id,
        copy!.google_event_id,
        ctx.trackFetch
      );
      if (!remote || remote.status === 'cancelled') {
        // A confirmed tombstone cannot reuse its ID. Persist a fresh generation
        // now; creating it is deferred to the next attempt with the same ID.
        if (remote?.status === 'cancelled')
          await ctx.write([
            db
              .prepare(
                "UPDATE copies SET google_event_id=?,remote_state='pending',applied_hash='' WHERE id=?"
              )
              .bind(remoteId(), copy!.id),
          ]);
        throw new CopyError(
          'Conflicting Google ID is not readable yet; retrying safely'
        );
      }
    }
  }
  if (!owns(remote, source.id, event.google_event_id))
    throw new CopyError('Google event ID collision: ownership does not match');
  if (!matches(remote, desired)) {
    await ctx.renew();
    remote = await updateEvent(
      token,
      target.calendar_id,
      remote.id,
      desired,
      ctx.trackFetch,
      requireEtag(remote)
    );
    counts.updated++;
  }
  // Remove duplicates only after the canonical block is successfully present.
  let removed = 0;
  for (const extra of managed) {
    if (extra.id === remote.id) continue;
    if (!ctx.canWork(5, 1)) return false;
    await ctx.renew();
    await deleteEvent(
      token,
      target.calendar_id,
      extra.id,
      ctx.trackFetch,
      requireEtag(extra)
    );
    counts.deleted++;
    removed++;
  }
  if (candidates.nextPageToken) return continueLookup(removed);
  await acknowledge(
    ctx,
    event,
    target,
    copy,
    event.hash,
    'present',
    work,
    remote.etag,
    desired
  );
  return true;
}
async function acknowledge(
  ctx: RunContext,
  event: EventRow,
  target: AccountRow,
  copy: CopyRow | null,
  hash: string,
  state: string,
  work: Work,
  etag?: string,
  applied?: BusyBlockPayload
): Promise<void> {
  const statements = [
    ctx.env.DB.prepare(
      // A cancellation before ID reservation has no copy to requeue. Retire
      // the selected job only while both the job and the source are unchanged.
      `DELETE FROM sync_repairs WHERE event_id=? AND target_account_id=? AND revision IS ?
        AND EXISTS (SELECT 1 FROM events WHERE id=? AND hash=?)`
    ).bind(event.id, target.id, work.revision, event.id, event.hash),
    // An ordinary ID-based repair has not checked for additional remote copies.
    // Only close duplicate recovery after the metadata lookup has completed.
    ...(work.recovery
      ? [
          ctx.env.DB.prepare(
            'DELETE FROM orphan_copies WHERE target_account_id=? AND source_account_id=? AND source_event_id=?'
          ).bind(target.id, event.source_account_id, event.google_event_id),
        ]
      : []),
  ];
  if (copy)
    statements.push(
      ctx.env.DB.prepare(
        'UPDATE copies SET applied_hash=?,remote_state=?,verified_at=?,last_synced=?,remote_etag=?,applied_start=?,applied_end=?,applied_json=?,needs_repair=CASE WHEN (SELECT hash FROM events WHERE id=?)=? THEN 0 ELSE 1 END WHERE id=?'
      ).bind(
        hash,
        state,
        nowIso(),
        nowIso(),
        etag ?? null,
        state === 'present' ? (event.start_ms ?? null) : null,
        state === 'present' ? (event.end_ms ?? null) : null,
        state === 'present'
          ? applied
            ? JSON.stringify(applied)
            : (copy.applied_json ?? null)
          : null,
        event.id,
        hash,
        copy.id
      )
    );
  if (target.target_error) {
    statements.push(
      ctx.env.DB.prepare(
        'UPDATE accounts SET target_error=NULL,target_retry=0 WHERE id=?'
      ).bind(target.id)
    );
    target.target_error = null;
    target.target_retry = 0;
  }
  ctx.changed = true;
  await ctx.write(statements);
}

export async function drainRepairs(
  ctx: RunContext,
  accounts: AccountRow[]
): Promise<MutationCounts> {
  const counts = emptyCounts(),
    db = ctx.env.DB;
  if (!ctx.canWork(12, 3)) return counts;
  if (!(await db.prepare('SELECT id FROM sync_repairs LIMIT 1').first()))
    return counts;
  // One bounded query per eligible destination. Each of its four branches uses
  // the target/tier/retry index; a failed target cannot hide healthy target work.
  const due: Work[] = [];
  for (const target of accounts.filter(
    (a) => a.mode === 'active' && (a.target_retry ?? 0) <= Date.now()
  )) {
    if (!ctx.canWork(10, 3)) break;
    const branches = [],
      args: (string | number)[] = [];
    for (let tier = 0; tier < 4; tier++) {
      branches.push(`SELECT * FROM (SELECT r.id AS repair_id,r.event_id,r.target_account_id,r.attempts,r.lookup_page_token,
        r.revision,r.privacy_job,r.recovery,r.priority,r.deadline FROM sync_repairs r INDEXED BY idx_repairs_target_due
        JOIN events e ON e.id=r.event_id JOIN accounts s ON s.id=e.source_account_id
        WHERE r.target_account_id=? AND r.priority=? AND r.next_attempt<=? AND s.mode='active'
        AND (s.last_full_sync IS NOT NULL OR e.seen_scan=json_extract(s.scan_state,'$.generation')
          ${ctx.rules.custom(target.id) ? "OR EXISTS (SELECT 1 FROM sync_rules rule WHERE rule.source_id=s.id AND rule.target_id=r.target_account_id AND rule.mode='off')" : ''})
        ORDER BY r.next_attempt,r.deadline LIMIT 4)`);
      args.push(target.id, tier, nowIso());
    }
    due.push(
      ...(
        await db
          .prepare(branches.join(' UNION ALL '))
          .bind(...args)
          .all<Work>()
      ).results
    );
  }
  due.sort(
    (a, b) =>
      (a.priority ?? 0) - (b.priority ?? 0) ||
      Number(a.attempts > 0) - Number(b.attempts > 0) ||
      (a.deadline ?? 0) - (b.deadline ?? 0)
  );
  // Reserve a slot every tenth minute, alternating month/distant work. Merely
  // choosing the first non-urgent job would let a continual week backlog starve
  // both lower tiers. Remaining slots follow urgency and then deadlines.
  if (Math.floor(Date.now() / 60000) % 10 === 0) {
    const preferred = Math.floor(Date.now() / 600000) % 2 ? 3 : 2;
    const tier = [preferred, preferred === 3 ? 2 : 3, 1].find((p) =>
      due.some((w) => w.priority === p)
    );
    const distant = due.findIndex((w) => w.priority === tier);
    if (distant > 0) due.unshift(...due.splice(distant, 1));
  }
  const failedTargets = new Set<string>(),
    rejected = new Map<string, number>();
  for (const work of due) {
    if (!ctx.canWork(work.lookup_page_token ? 12 : 8, 4)) break;
    if (failedTargets.has(work.target_account_id)) continue;
    const event = await db
      .prepare('SELECT * FROM events WHERE id=?')
      .bind(work.event_id)
      .first<EventRow>();
    const source = accounts.find((a) => a.id === event?.source_account_id),
      target = accounts.find((a) => a.id === work.target_account_id);
    if (
      !event ||
      !source ||
      !target ||
      source.mode !== 'active' ||
      target.mode !== 'active' ||
      (!ready(source, event) && ctx.rules.mode(source.id, target) !== 'off')
    )
      continue;
    const { created, updated, deleted } = counts;
    let failure: string | undefined;
    try {
      // Unfinished work stays queued. It must not hold up other calendars.
      await reconcile(work, source, target, event, ctx, counts);
    } catch (error) {
      if (
        error instanceof SyncLockHeldError ||
        error instanceof BudgetExhaustedError
      )
        throw error;
      const message = error instanceof Error ? error.message : String(error);
      ctx.changed = true;
      failure = message;
      counts.errors.push(`${target.email}: ${message}`);
      const copyFailure = isCopyFailure(error);
      const rejections = (rejected.get(target.id) ?? 0) + 1;
      rejected.set(target.id, rejections);
      // Several rejected copies must not use up the turn either.
      if (!copyFailure || rejections >= 2) failedTargets.add(target.id);
      if (ctx.dbLeft < 4) break;
      const attempts = (work.attempts ?? 0) + 1;
      const retryAfter =
        error instanceof CalendarApiError ? error.retryAfterMs : 0;
      const delay = Math.min(3600000, 60000 * 2 ** Math.min(attempts - 1, 6));
      const retryAt = new Date(
        Date.now() + Math.max(retryAfter, delay)
      ).toISOString();
      // A failure of credentials that the owner has replaced since this turn
      // began says nothing about the new ones. Leave that work due.
      await ctx.write([
        db
          .prepare(
            `INSERT INTO sync_repairs(id,source_account_id,event_id,target_account_id,action,last_error,created_at,updated_at,attempts,next_attempt)
        VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(event_id,target_account_id) DO UPDATE SET last_error=excluded.last_error,updated_at=excluded.updated_at,attempts=excluded.attempts,next_attempt=excluded.next_attempt,lookup_page_token=NULL
        WHERE (SELECT refresh_token FROM accounts WHERE id=excluded.target_account_id)=?`
          )
          .bind(
            work.repair_id ?? crypto.randomUUID(),
            source.id,
            event.id,
            target.id,
            event.desired ? 'update' : 'delete',
            message,
            nowIso(),
            nowIso(),
            attempts,
            retryAt,
            target.refresh_token
          ),
        // A repeatedly failing copy backs off on its own. Its age must not
        // decide how long the whole destination waits.
        ...(copyFailure
          ? []
          : [
              db
                .prepare(
                  'UPDATE accounts SET target_retry=?,target_error=? WHERE id=? AND refresh_token=?'
                )
                .bind(
                  Date.now() +
                    Math.max(retryAfter, Math.min(delay, TARGET_RETRY_MS)),
                  message,
                  target.id,
                  target.refresh_token
                ),
            ]),
      ]);
    } finally {
      if (
        failure ||
        counts.created !== created ||
        counts.updated !== updated ||
        counts.deleted !== deleted
      ) {
        counts.activity.push({
          source: source.id,
          target: target.id,
          created: counts.created - created,
          updated: counts.updated - updated,
          deleted: counts.deleted - deleted,
          error: failure,
        });
      }
    }
  }
  return counts;
}

export async function reconcileOrphan(
  ctx: RunContext,
  accounts: AccountRow[]
): Promise<void> {
  if (!ctx.canWork(10, 4)) return;
  const db = ctx.env.DB;
  const orphan = await db
    .prepare(
      `SELECT o.* FROM orphan_copies o INDEXED BY idx_orphans_due WHERE o.next_attempt<=?
       AND o.target_account_id IN (SELECT value FROM json_each(?))
       AND o.source_account_id NOT IN (SELECT value FROM json_each(?))
       ORDER BY o.next_attempt,o.google_event_id LIMIT 1`
    )
    .bind(
      nowIso(),
      JSON.stringify(
        accounts.filter((a) => a.mode === 'active').map((a) => a.id)
      ),
      JSON.stringify(
        accounts.filter((a) => a.mode !== 'active').map((a) => a.id)
      )
    )
    .first<{
      target_account_id: string;
      google_event_id: string;
      source_account_id: string;
      source_event_id: string;
    }>();
  if (!orphan) return;
  const source = accounts.find((a) => a.id === orphan.source_account_id),
    target = accounts.find((a) => a.id === orphan.target_account_id);
  if (!target || target.mode !== 'active') return;
  try {
    // A removed source is authoritative; otherwise verify Google's actual source
    // before deleting an untracked block. Never infer deletion from a partial scan.
    const disabled = source && ctx.rules.mode(source.id, target) === 'off';
    const original =
      source && !disabled
        ? await getEvent(
            await ctx.token(source),
            source.calendar_id,
            orphan.source_event_id,
            ctx.trackFetch
          )
        : null;
    if (original && original.status !== 'cancelled') {
      validateTimeRange(original);
      if (owns(original))
        throw new Error('Untracked block points at another managed block');
    }
    if (source && !disabled) {
      const previous = await db
        .prepare(
          'SELECT * FROM events WHERE source_account_id=? AND google_event_id=?'
        )
        .bind(source.id, orphan.source_event_id)
        .first<EventRow>();
      const row = normalizeEvent(
        source,
        original ?? { id: orphan.source_event_id, status: 'cancelled' },
        previous
      );
      await ctx.write([
        ...eventStatements(
          ctx,
          row.hash !== previous?.hash ? [row] : [],
          row.hash !== previous?.hash ? [row.id] : []
        ),
        ...queueStatements(ctx, [row.id], target.id, true),
        db
          .prepare(
            'UPDATE orphan_copies SET next_attempt=?,last_error=NULL WHERE target_account_id=? AND google_event_id=?'
          )
          .bind(
            new Date(Date.now() + 3600000).toISOString(),
            target.id,
            orphan.google_event_id
          ),
      ]);
      return; // Normal reconciliation adopts or deletes from current source data.
    }
    const token = await ctx.token(target);
    const remote = await getEvent(
      token,
      target.calendar_id,
      orphan.google_event_id,
      ctx.trackFetch
    );
    if (remote && remote.status !== 'cancelled') {
      if (!owns(remote, orphan.source_account_id, orphan.source_event_id))
        throw new Error('Untracked event ownership changed; refusing deletion');
      if (!disabled || !isHistorical(remote, target)) {
        await ctx.renew();
        await deleteEvent(
          token,
          target.calendar_id,
          remote.id,
          ctx.trackFetch,
          requireEtag(remote)
        );
      }
    }
    ctx.changed = true;
    await ctx.write([
      db
        .prepare(
          'DELETE FROM orphan_copies WHERE target_account_id=? AND google_event_id=?'
        )
        .bind(target.id, orphan.google_event_id),
    ]);
  } catch (error) {
    if (
      error instanceof SyncLockHeldError ||
      error instanceof BudgetExhaustedError
    )
      throw error;
    await ctx.write([
      db
        .prepare(
          'UPDATE orphan_copies SET next_attempt=?,last_error=? WHERE target_account_id=? AND google_event_id=?'
        )
        .bind(
          new Date(Date.now() + 3600000).toISOString(),
          String(error),
          target.id,
          orphan.google_event_id
        ),
    ]);
  }
}
