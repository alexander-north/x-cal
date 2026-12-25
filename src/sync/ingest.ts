import type {
  AccountRow,
  CopyRow,
  EventRow,
  GoogleCalendarEvent,
} from '../types';
import {
  CalendarApiError,
  listEventsPage,
  SyncTokenInvalidError,
} from '../google/calendar';
import {
  compactEvent,
  eventInterval,
  FULL_SCAN_INTERVAL_MS,
  inWindow,
  normalizeEvent,
  sourceEvent,
  validateTimeRange,
  WINDOW_MS,
} from './model';
import { eventStatements, queueStatements } from './store';
import { auditPage, newAudit, type AuditState } from './audit';
import { nowIso, RunContext } from './runtime';
import { pollInterval } from './notifications';

interface Scan {
  notificationSeq?: number;
  version?: number;
  generation: string;
  full: boolean;
  syncToken: string | null;
  pageToken?: string;
  timeMin: string;
  timeMax: string;
  page?: number;
  maxResults?: number;
  audit?: AuditState;
  force?: boolean;
}
export interface IngestResult {
  found: number;
  tokenAdvanced: boolean;
  complete: boolean;
}
export async function ingest(
  account: AccountRow,
  ctx: RunContext,
  fullResync = false
): Promise<IngestResult> {
  const db = ctx.env.DB;
  if (fullResync) {
    await ctx.write([
      db
        .prepare(
          'UPDATE accounts SET sync_token=NULL,scan_state=NULL,last_full_sync=NULL WHERE id=?'
        )
        .bind(account.id),
    ]);
    account.sync_token = null;
    account.scan_state = null;
    account.last_full_sync = null;
  }
  const token = await ctx.token(account);
  let scan: Scan;
  const saved: Scan | null = account.scan_state
    ? JSON.parse(account.scan_state)
    : null;
  // The previous engine marked each event row instead of writing page receipts.
  // Its incomplete full scan cannot prove absence with this engine's markers.
  // Restart only that snapshot, retaining all original/copy/job identities.
  if (saved && (!saved.full || saved.version === 2)) scan = saved;
  else {
    const full =
      !!saved?.full ||
      !account.sync_token ||
      !account.last_full_sync ||
      !account.covered_until ||
      Date.now() - Date.parse(account.last_full_sync) >=
        FULL_SCAN_INTERVAL_MS - 5 * 60000 ||
      (!!account.covered_until &&
        account.covered_until - Date.now() <= 90 * 86400000 + 5 * 60000);
    scan = {
      notificationSeq: account.notification_seq ?? 0,
      version: 2,
      generation: crypto.randomUUID(),
      full,
      syncToken: full ? null : account.sync_token,
      timeMin: nowIso(),
      timeMax: new Date(Date.now() + WINDOW_MS).toISOString(),
      page: 0,
      maxResults: full ? 500 : (account.listing_size ?? 250),
      force: fullResync || account.force_scan === 1,
      audit: full ? newAudit(WINDOW_MS) : undefined,
    };
  }
  let found = 0;
  // Bound ingestion independently of repairs. Every page commits source state,
  // superseding work, and its cursor in the same fenced transaction.
  for (let pageNumber = 0; pageNumber < 2 && ctx.canWork(10, 2); pageNumber++) {
    await ctx.renew();
    let page;
    try {
      page = await listEventsPage(
        token,
        account.calendar_id,
        scan,
        ctx.trackFetch
      );
    } catch (error) {
      if (
        error instanceof SyncTokenInvalidError ||
        (error instanceof CalendarApiError &&
          error.status === 400 &&
          scan.pageToken)
      ) {
        await ctx.write([
          db
            .prepare(
              'UPDATE accounts SET sync_token=NULL,scan_state=NULL,last_full_sync=NULL WHERE id=?'
            )
            .bind(account.id),
        ]);
        account.sync_token = null;
        account.scan_state = null;
        account.last_full_sync = null;
      }
      throw error;
    }
    if (!page.nextPageToken && !page.nextSyncToken)
      throw new Error(
        'Calendar omitted the final sync token; scan not committed'
      );
    if (page.timeZone && page.timeZone !== account.time_zone) {
      // A zone change moves this calendar's all-day boundaries. Recompute them
      // before a new scan can infer absence. Timed instants, long-past dates and
      // other calendars are unaffected, so their sync continues.
      if (account.last_full_sync) {
        const zone = page.timeZone;
        const dated = (
          await db
            .prepare(
              `SELECT * FROM events INDEXED BY idx_events_source_window
          WHERE source_account_id=? AND end_ms>? AND is_all_day=1`
            )
            .bind(account.id, Date.now() - 2 * 86400000)
            .all<EventRow>()
        ).results.map((e) => ({
          id: e.id,
          ...eventInterval(sourceEvent(e), zone, e),
        }));
        await ctx.write([
          db
            .prepare(
              `UPDATE events SET start_ms=json_extract(j.value,'$.start_ms'),end_ms=json_extract(j.value,'$.end_ms')
          FROM json_each(?) j WHERE events.id=json_extract(j.value,'$.id')`
            )
            .bind(JSON.stringify(dated)),
          db
            .prepare(
              'UPDATE accounts SET time_zone=?,sync_token=NULL,scan_state=NULL,last_full_sync=NULL WHERE id=?'
            )
            .bind(zone, account.id),
        ]);
        account.time_zone = zone;
        account.sync_token = null;
        account.scan_state = null;
        account.last_full_sync = null;
        return { found, complete: false, tokenAdvanced: false };
      }
      account.time_zone = page.timeZone;
    }
    // Validate the timezone before it can affect absence-based cleanup.
    inWindow(
      { id: '', start: { date: '2000-01-01' }, end: { date: '2000-01-02' } },
      account.time_zone ?? 'UTC',
      Date.now()
    );
    const pageIds = JSON.stringify((page.items ?? []).map((e) => e.id));
    // Keep the ordinary delta lookup on the (source_account_id,google_event_id)
    // index. The absence check needs a source scan only on a full scan's last page.
    const tracked = page.items?.length
      ? await db
          .prepare(
            'SELECT * FROM events WHERE source_account_id=? AND google_event_id IN(SELECT value FROM json_each(?))'
          )
          .bind(account.id, pageIds)
          .all<EventRow>()
      : { results: [] };
    const known = new Map(tracked.results.map((e) => [e.google_event_id, e]));
    const targetCopies = page.items?.length
      ? await db
          .prepare(
            'SELECT * FROM copies INDEXED BY idx_copies_remote WHERE target_account_id=? AND google_event_id IN(SELECT value FROM json_each(?))'
          )
          .bind(account.id, pageIds)
          .all<CopyRow>()
      : { results: [] };
    const managedIds = new Map(
      targetCopies.results.map((c) => [c.google_event_id, c])
    );
    const changedCopies: string[] = [],
      restoredCopies: string[] = [];
    const rows: EventRow[] = [],
      changed: string[] = [],
      orphans: Array<{ id: string; source: string; event: string }> = [];
    for (const raw of page.items ?? []) {
      if (!raw.id) throw new Error('Calendar returned an event without an ID');
      const managed = raw.extendedProperties?.private;
      if (managed?.xcal_managed === 'true' || managedIds.has(raw.id)) {
        const copy = managedIds.get(raw.id);
        if (
          copy &&
          !(copy.remote_state === 'deleted' && raw.status === 'cancelled') &&
          (!raw.etag || raw.etag !== copy.remote_etag)
        ) {
          if (copy.remote_state === 'deleted' && ctx.rules.custom(account.id)) {
            restoredCopies.push(copy.event_id);
          } else {
            changedCopies.push(copy.id);
          }
        }
        if (
          managed?.xcal_managed === 'true' &&
          !managedIds.has(raw.id) &&
          managed.xcal_source_account &&
          managed.xcal_source_event
        ) {
          orphans.push({
            id: raw.id,
            source: managed.xcal_source_account,
            event: managed.xcal_source_event,
          });
        }
        continue;
      }
      found++;
      const previous = known.get(raw.id);
      // An unknown tombstone cannot create desired work; orphan recovery reads
      // the authoritative source if a surviving remote block points to it.
      if (raw.status === 'cancelled' && !previous) continue;
      validateTimeRange(raw);
      const row = normalizeEvent(
        account,
        compactEvent(raw),
        previous,
        scan.full ? scan.generation : undefined
      );
      if (
        row.hash !== previous?.hash ||
        row.start_ms !== previous?.start_ms ||
        row.end_ms !== previous?.end_ms
      )
        rows.push(row);
      known.set(raw.id, row);
      if (row.hash !== previous?.hash || scan.force) changed.push(row.id);
    }
    const finished = !page.nextPageToken;
    if (finished && scan.full) {
      const absent = (
        await db
          .prepare(
            `SELECT * FROM events e INDEXED BY idx_events_source_window
        WHERE source_account_id=? AND end_ms>? AND start_ms<? AND desired=1
        AND google_event_id NOT IN(SELECT value FROM json_each(?))
        AND google_event_id NOT IN(SELECT j.value FROM scan_pages p,json_each(p.identities) j
          WHERE p.account_id=? AND p.generation=?)`
          )
          .bind(
            account.id,
            Date.parse(scan.timeMin),
            Date.parse(scan.timeMax),
            pageIds,
            account.id,
            scan.generation
          )
          .all<EventRow>()
      ).results;
      for (const old of absent) {
        if (
          !inWindow(
            sourceEvent(old),
            account.time_zone ?? 'UTC',
            Date.parse(scan.timeMin)
          )
        )
          continue;
        const cancelled: GoogleCalendarEvent = {
          ...sourceEvent(old),
          status: 'cancelled',
          updated: nowIso(),
        };
        const row = normalizeEvent(account, cancelled, old, scan.generation);
        rows.push(row);
        changed.push(row.id);
      }
    }
    scan.pageToken = page.nextPageToken;
    const statements = eventStatements(ctx, rows, changed);
    if (restoredCopies.length)
      statements.push(
        ...queueStatements(ctx, restoredCopies, account.id, true)
      );
    if (changedCopies.length) {
      const ids = targetCopies.results
        .filter((c) => changedCopies.includes(c.id))
        .map((c) => c.event_id);
      statements.push(...queueStatements(ctx, ids, account.id));
    }
    if (scan.full) {
      scan.audit ??= { timeMin: scan.timeMin, timeMax: scan.timeMax, seen: [] };
      // The snapshot also checks destination blocks, sharing the Google request.
      statements.push(
        ...(await auditPage(
          ctx,
          account,
          [
            account,
            ...(
              await db
                .prepare('SELECT * FROM accounts WHERE id<>?')
                .bind(account.id)
                .all<AccountRow>()
            ).results,
          ],
          scan.audit,
          page.items ?? [],
          targetCopies.results
        ))
      );
      if (finished) {
        scan.audit.checking = true;
        statements.push(
          db
            .prepare(
              `INSERT INTO sync_jobs(account_id,kind,state,next_run) VALUES(?,'full',?,0)
          ON CONFLICT(account_id,kind) DO UPDATE SET state=excluded.state,next_run=0`
            )
            .bind(account.id, JSON.stringify(scan.audit))
        );
        statements.push(
          db
            .prepare('DELETE FROM scan_pages WHERE account_id=?')
            .bind(account.id)
        );
      } else {
        statements.push(
          db
            .prepare(
              'INSERT OR REPLACE INTO scan_pages(account_id,generation,page,identities) VALUES(?,?,?,?)'
            )
            .bind(account.id, scan.generation, scan.page ?? 0, pageIds)
        );
      }
      scan.page = (scan.page ?? 0) + 1;
    }
    if (orphans.length)
      statements.push(
        db
          .prepare(
            `INSERT INTO orphan_copies(target_account_id,google_event_id,source_account_id,source_event_id)
      SELECT ?,json_extract(value,'$.id'),json_extract(value,'$.source'),json_extract(value,'$.event') FROM json_each(?) WHERE true
      ON CONFLICT(target_account_id,google_event_id) DO NOTHING`
          )
          .bind(account.id, JSON.stringify(orphans))
      );
    statements.push(
      finished
        ? db
            .prepare(
              `UPDATE accounts SET sync_token=?,scan_state=NULL,force_scan=0,time_zone=?,last_success=?,last_error=NULL,
          last_full_sync=CASE WHEN ? THEN ? ELSE last_full_sync END,
          covered_until=CASE WHEN ? THEN ? ELSE covered_until END,last_attempt=?,next_poll=CASE WHEN notification_seq>? THEN MIN(next_poll,?) ELSE ? END,listing_size=? WHERE id=?`
            )
            .bind(
              page.nextSyncToken!,
              account.time_zone ?? 'UTC',
              nowIso(),
              scan.full ? 1 : 0,
              nowIso(),
              scan.full ? 1 : 0,
              Date.parse(scan.timeMax),
              nowIso(),
              scan.notificationSeq ?? 0,
              Date.now() + 10000,
              Math.min(
                Date.now() +
                  (scan.full ? 60000 : pollInterval(ctx.env, account)),
                (scan.full
                  ? Date.parse(scan.timeMax)
                  : (account.covered_until ?? Infinity)) -
                  90 * 86400000 -
                  5 * 60000,
                (scan.full
                  ? Date.now()
                  : Date.parse(account.last_full_sync ?? '') || Infinity) +
                  FULL_SCAN_INTERVAL_MS -
                  5 * 60000
              ),
              scan.maxResults ?? 250,
              account.id
            )
        : db
            .prepare(
              'UPDATE accounts SET scan_state=?,time_zone=?,last_error=NULL,last_attempt=?,next_poll=? WHERE id=?'
            )
            .bind(
              JSON.stringify(scan),
              account.time_zone ?? 'UTC',
              nowIso(),
              Date.now() + 60000,
              account.id
            )
    );
    if (rows.length || changedCopies.length || orphans.length)
      ctx.changed = true;
    await ctx.write(statements);
    account.last_attempt = nowIso();
    account.next_poll =
      Date.now() +
      (finished && !scan.full ? pollInterval(ctx.env, account) : 60000);
    account.scan_state = finished ? null : JSON.stringify(scan);
    if (finished) {
      account.last_success = nowIso();
      account.listing_size = scan.maxResults ?? 250;
      if (scan.full) {
        account.last_full_sync = nowIso();
        account.covered_until = Date.parse(scan.timeMax);
      }
      account.sync_token = page.nextSyncToken!;
      return { found, complete: true, tokenAdvanced: true };
    }
  }
  return { found, complete: false, tokenAdvanced: false };
}
