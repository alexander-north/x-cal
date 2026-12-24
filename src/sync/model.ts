import type { AccountRow, EventRow, GoogleCalendarEvent } from '../types';
import type { BusyBlockPayload } from '../google/calendar';
import { computeEventHash, isAllDay } from './hash';

export const WINDOW_MS = 91 * 86400000;
export const FULL_SCAN_INTERVAL_MS = 24 * 60 * 60000;
const dateFormats = new Map<string, Intl.DateTimeFormat>();
const midnightFormats = new Map<string, Intl.DateTimeFormat>();
const midnights = new Map<string, number>();
export function localDate(ms: number, timeZone: string): string {
  let format = dateFormats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    dateFormats.set(timeZone, format);
  }
  const parts = format.formatToParts(new Date(ms));
  return ['year', 'month', 'day']
    .map((p) => parts.find((v) => v.type === p)!.value)
    .join('-');
}
export function inWindow(
  event: GoogleCalendarEvent,
  zone: string,
  now: number
): boolean {
  if (!event.start || !event.end) return false;
  if (isAllDay(event))
    return (
      event.end.date! > localDate(now, zone) &&
      event.start.date! <= localDate(now + WINDOW_MS, zone)
    );
  return (
    Date.parse(event.end.dateTime ?? '') > now &&
    Date.parse(event.start.dateTime ?? '') < now + WINDOW_MS
  );
}
// Calendars can contain timed events that end the instant they start, such as
// an invitation without an end time. They are valid but occupy no time.
function isMoment({ start, end }: GoogleCalendarEvent): boolean {
  return (
    !!start?.dateTime &&
    !!end?.dateTime &&
    Date.parse(start.dateTime) === Date.parse(end.dateTime)
  );
}
export function blocksTime(event: GoogleCalendarEvent): boolean {
  return (
    event.status !== 'cancelled' &&
    !isMoment(event) &&
    event.transparency !== 'transparent' &&
    event.eventType !== 'workingLocation' &&
    event.attendees?.find((a) => a.self)?.responseStatus !== 'declined'
  );
}
export function validateTimeRange(event: GoogleCalendarEvent): void {
  if (event.status === 'cancelled') return;
  const { start, end } = event;
  const validDate = (value?: string) =>
    !!value &&
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 10) === value;
  const validInstant = (value?: string) =>
    !!value &&
    /T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value) &&
    Number.isFinite(Date.parse(value));
  const valid =
    start?.date || end?.date
      ? validDate(start?.date) &&
        validDate(end?.date) &&
        !start?.dateTime &&
        !end?.dateTime &&
        end!.date! > start!.date!
      : validInstant(start?.dateTime) &&
        validInstant(end?.dateTime) &&
        Date.parse(end!.dateTime!) >= Date.parse(start!.dateTime!);
  if (!valid)
    throw new Error(
      `Event ${event.id} has an invalid or ambiguous time range; source scan stopped`
    );
}
export function sourceEvent(row: EventRow): GoogleCalendarEvent {
  return row.source_json
    ? JSON.parse(row.source_json)
    : {
        id: row.google_event_id,
        summary: row.title,
        status: row.status,
        start: row.is_all_day
          ? { date: row.start_time }
          : { dateTime: row.start_time },
        end: row.is_all_day
          ? { date: row.end_time }
          : { dateTime: row.end_time },
        recurringEventId: row.recurring_event_id ?? undefined,
      };
}
// Google treats "confidential" as an older name for "private".
export function isPrivate(event: GoogleCalendarEvent): boolean {
  return event.visibility === 'private' || event.visibility === 'confidential';
}
// Store only fields needed for mirroring, not descriptions or attendees' identities.
export function compactEvent(e: GoogleCalendarEvent): GoogleCalendarEvent {
  return {
    id: e.id,
    summary: e.summary,
    start: e.start,
    end: e.end,
    status: e.status,
    updated: e.updated,
    recurringEventId: e.recurringEventId,
    transparency: e.transparency,
    eventType: e.eventType,
    visibility: isPrivate(e) ? 'private' : undefined,
    attendees: e.attendees
      ?.filter((a) => a.self)
      .map((a) => ({ self: true, responseStatus: a.responseStatus })),
  };
}
const revision = (desired: number, source: GoogleCalendarEvent) =>
  `3:${desired}:${computeEventHash(source)}`;
// Record the visibility of an event stored before it was tracked. Its time and
// desired state are unchanged, so a past block keeps its original interval.
export function markPrivate(row: EventRow): EventRow {
  const source = compactEvent({ ...sourceEvent(row), visibility: 'private' });
  return {
    ...row,
    source_json: JSON.stringify(source),
    hash: revision(row.desired ?? 0, source),
  };
}
export function normalizeEvent(
  account: AccountRow,
  event: GoogleCalendarEvent,
  existing?: EventRow | null,
  generation?: string
): EventRow {
  const compact = compactEvent(event);
  // A deleted original no longer reports its visibility. Its title stays private.
  if (
    event.status === 'cancelled' &&
    existing &&
    isPrivate(sourceEvent(existing))
  )
    compact.visibility = 'private';
  const desired =
    blocksTime(event) && inWindow(event, account.time_zone ?? 'UTC', Date.now())
      ? 1
      : 0;
  return {
    id: existing?.id ?? crypto.randomUUID(),
    source_account_id: account.id,
    google_event_id: event.id,
    title:
      event.summary ??
      (event.status === 'cancelled' ? existing?.title : undefined) ??
      '(No title)',
    start_time:
      event.start?.dateTime ?? event.start?.date ?? existing?.start_time ?? '',
    end_time:
      event.end?.dateTime ?? event.end?.date ?? existing?.end_time ?? '',
    is_all_day: event.start
      ? isAllDay(event)
        ? 1
        : 0
      : (existing?.is_all_day ?? 0),
    ...eventInterval(event, account.time_zone ?? 'UTC', existing),
    status: event.status ?? 'confirmed',
    recurring_event_id: event.recurringEventId ?? null,
    last_updated: event.updated ?? new Date().toISOString(),
    hash: revision(desired, compact),
    source_json: JSON.stringify(compact),
    desired,
    seen_scan: generation ?? existing?.seen_scan ?? null,
  };
}
export function payload(source: AccountRow, event: EventRow, target: AccountRow): BusyBlockPayload {
  const original = sourceEvent(event);
  // The owner's choice on the event itself takes precedence over any rule.
  const privateCopy = Boolean(target.privacy_mode) || isPrivate(original);
  if (!original.start || !original.end)
    throw new Error('Source event has no time range');
  return {
    summary: privateCopy ? 'Busy' : `X-Cal: ${event.title}`,
    start: original.start,
    end: original.end,
    status: 'confirmed',
    visibility: 'private',
    transparency: 'opaque',
    description: privateCopy ? undefined : `Managed by x-cal\nSource account: ${source.email}\nSource event ID: ${event.google_event_id}\nTracked event ID: ${event.id}`,
    reminders: { useDefault: false, overrides: [] },
    extendedProperties: {
      private: {
        xcal_managed: 'true',
        xcal_copy_version: '3',
        xcal_source_account: source.id,
        ...(privateCopy ? {} : { xcal_source_account_email: source.email }),
        xcal_source_event: event.google_event_id,
        xcal_tracked_event: event.id,
      },
    },
  };
}
export function owns(
  remote: GoogleCalendarEvent,
  sourceId?: string,
  eventId?: string
): boolean {
  const p = remote.extendedProperties?.private;
  return (
    p?.xcal_managed === 'true' &&
    (!sourceId || p.xcal_source_account === sourceId) &&
    (!eventId || p.xcal_source_event === eventId)
  );
}
function sameTime(
  a: GoogleCalendarEvent['start'],
  b: GoogleCalendarEvent['start']
): boolean {
  if (a?.date || b?.date)
    return a?.date === b?.date && !a?.dateTime && !b?.dateTime;
  return (
    !!a?.dateTime &&
    !!b?.dateTime &&
    Date.parse(a.dateTime) === Date.parse(b.dateTime)
  );
}
export function matches(
  remote: GoogleCalendarEvent,
  desired: BusyBlockPayload
): boolean {
  return (
    remote.status !== 'cancelled' &&
    remote.summary === desired.summary &&
    sameTime(remote.start, desired.start) &&
    sameTime(remote.end, desired.end) &&
    remote.visibility === 'private' &&
    (remote.transparency ?? 'opaque') === 'opaque' &&
    remote.reminders?.useDefault === false &&
    !remote.reminders.overrides?.length &&
    (remote.description ?? '') === (desired.description ?? '') &&
    remote.extendedProperties?.private?.xcal_source_account_email ===
      desired.extendedProperties?.private?.xcal_source_account_email
  );
}
export const remoteId = () => `ca1${crypto.randomUUID().replaceAll('-', '')}`;

// Use the offsets on both sides of a civil day. At a repeated midnight choose
// the first occurrence; at a skipped midnight choose the first valid instant
// after the gap. A fixed 24-hour subtraction is incorrect across these changes.
export function midnight(date: string, zone: string): number {
  const key = zone + ':' + date;
  const cached = midnights.get(key);
  if (cached !== undefined) return cached;
  if (midnights.size > 1024) midnights.clear();
  const civil = Date.parse(`${date}T00:00:00Z`);
  let format = midnightFormats.get(zone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    midnightFormats.set(zone, format);
  }
  const wall = (instant: number) => {
    const parts = Object.fromEntries(
      format!.formatToParts(instant).map((p) => [p.type, p.value])
    );
    return Date.parse(
      `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}Z`
    );
  };
  const offsets = new Set(
    [-36, 0, 36].map((hours) => {
      const sample = civil + hours * 3600000;
      return wall(sample) - sample;
    })
  );
  const candidates = [...offsets].map((offset) => civil - offset);
  const exact = candidates.filter((value) => wall(value) === civil);
  const instant = exact.length
    ? Math.min(...exact)
    : Math.min(...candidates.filter((value) => wall(value) > civil));
  if (!Number.isFinite(instant))
    throw new Error(`Cannot resolve civil date ${date} in ${zone}`);
  midnights.set(key, instant);
  return instant;
}
export function eventInterval(
  e: GoogleCalendarEvent,
  zone: string,
  old?: EventRow | null
) {
  return {
    start_ms: e.start?.date
      ? midnight(e.start.date, zone)
      : e.start?.dateTime
        ? Date.parse(e.start.dateTime)
        : (old?.start_ms ?? null),
    end_ms: e.end?.date
      ? midnight(e.end.date, zone)
      : e.end?.dateTime
        ? Date.parse(e.end.dateTime)
        : (old?.end_ms ?? null),
  };
}
