import type { GoogleCalendarEvent } from '../types';

// An exact canonical value avoids both 32-bit collisions and delimiter ambiguity.
// Stored only in D1; not limited by Google's extended-property value size.
export function computeEventHash(event: GoogleCalendarEvent): string {
  return JSON.stringify([
    event.summary ?? '(No title)',
    event.start?.dateTime ?? null,
    event.start?.date ?? null,
    event.start?.timeZone ?? null,
    event.end?.dateTime ?? null,
    event.end?.date ?? null,
    event.end?.timeZone ?? null,
    event.status ?? 'confirmed',
    event.transparency ?? 'opaque',
    event.attendees?.find((a) => a.self)?.responseStatus ?? null,
    event.eventType ?? 'default',
    // Appended only when set, so other events keep their existing revision.
    ...(event.visibility === 'private' ? ['private'] : []),
  ]);
}
export function isAllDay(event: GoogleCalendarEvent): boolean {
  return !!(event.start?.date && !event.start.dateTime);
}
