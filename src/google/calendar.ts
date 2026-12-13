import type { GoogleCalendarEvent, GoogleEventsListResponse } from '../types';

const BASE_URL = 'https://www.googleapis.com/calendar/v3';
export const GOOGLE_TIMEOUT_MS = 10_000;
export type OnRequest = () => void | Promise<void>;
export class CalendarApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly retryAfterMs = 0
  ) {
    super(message);
  }
}
export class SyncTokenInvalidError extends CalendarApiError {
  constructor() {
    super(410, 'Sync token invalidated (410 Gone)');
  }
}

async function request<T>(
  url: string,
  token: string,
  init: RequestInit = {},
  onRequest?: OnRequest
): Promise<T> {
  await onRequest?.();
  const response = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(GOOGLE_TIMEOUT_MS),
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...init.headers,
    },
  });
  if (!response.ok) {
    const retry = response.headers.get('Retry-After');
    const retryAfterMs = retry
      ? /^\d+$/.test(retry)
        ? Number(retry) * 1000
        : Math.max(0, Date.parse(retry) - Date.now())
      : 0;
    throw new CalendarApiError(
      response.status,
      `Google Calendar: ${response.status}`,
      Number.isFinite(retryAfterMs) ? retryAfterMs : 0
    );
  }
  return response.status === 204 ? (undefined as T) : response.json();
}
function collection(calendar: string): string {
  return `${BASE_URL}/calendars/${encodeURIComponent(calendar)}/events`;
}

export interface ListOptions {
  syncToken?: string | null;
  pageToken?: string | null;
  timeMin?: string;
  timeMax?: string;
  maxResults?: number;
}
export async function listEventsPage(
  token: string,
  calendar: string,
  options: ListOptions,
  onRequest?: OnRequest
): Promise<GoogleEventsListResponse> {
  const params = new URLSearchParams({
    singleEvents: 'true',
    showDeleted: 'true',
    showHiddenInvitations: 'true',
    maxResults: String(options.maxResults ?? 250),
    maxAttendees: '1',
    fields:
      'items(id,etag,summary,start,end,status,updated,transparency,eventType,recurringEventId,attendees(self,responseStatus),extendedProperties,visibility,description,reminders),nextPageToken,nextSyncToken,timeZone',
  });
  if (options.syncToken) params.set('syncToken', options.syncToken);
  else {
    if (!options.timeMin || !options.timeMax)
      throw new Error('Full scans require fixed time bounds');
    params.set('timeMin', options.timeMin);
    params.set('timeMax', options.timeMax);
  }
  if (options.pageToken) params.set('pageToken', options.pageToken);
  try {
    return await request(
      `${collection(calendar)}?${params}`,
      token,
      {},
      onRequest
    );
  } catch (error) {
    if (error instanceof CalendarApiError && error.status === 410)
      throw new SyncTokenInvalidError();
    throw error;
  }
}

export type BusyBlockPayload = Omit<GoogleCalendarEvent, 'id'> & {
  id?: string;
  summary: string;
  start: NonNullable<GoogleCalendarEvent['start']>;
  end: NonNullable<GoogleCalendarEvent['end']>;
};
export async function createEvent(
  token: string,
  calendar: string,
  event: BusyBlockPayload,
  onRequest?: OnRequest
): Promise<GoogleCalendarEvent> {
  return request(
    `${collection(calendar)}?sendUpdates=none`,
    token,
    { method: 'POST', body: JSON.stringify(event) },
    onRequest
  );
}
export async function getEvent(
  token: string,
  calendar: string,
  id: string,
  onRequest?: OnRequest
): Promise<GoogleCalendarEvent | null> {
  try {
    return await request(
      `${collection(calendar)}/${encodeURIComponent(id)}`,
      token,
      {},
      onRequest
    );
  } catch (error) {
    if (error instanceof CalendarApiError && error.status === 404) return null;
    if (error instanceof CalendarApiError && error.status === 410)
      return { id, status: 'cancelled' };
    throw error;
  }
}
// PUT avoids retaining dateTime/timeZone fields when converting to all-day.
// Callers must verify ownership and pass the etag they just read.
export async function updateEvent(
  token: string,
  calendar: string,
  id: string,
  event: BusyBlockPayload,
  onRequest?: OnRequest,
  etag?: string
): Promise<GoogleCalendarEvent> {
  return request(
    `${collection(calendar)}/${encodeURIComponent(id)}?sendUpdates=none`,
    token,
    {
      method: 'PUT',
      body: JSON.stringify(event),
      headers: etag ? { 'If-Match': etag } : {},
    },
    onRequest
  );
}
export async function deleteEvent(
  token: string,
  calendar: string,
  id: string,
  onRequest?: OnRequest,
  etag?: string
): Promise<void> {
  try {
    await request(
      `${collection(calendar)}/${encodeURIComponent(id)}?sendUpdates=none`,
      token,
      { method: 'DELETE', headers: etag ? { 'If-Match': etag } : {} },
      onRequest
    );
  } catch (error) {
    if (!(
      error instanceof CalendarApiError && [404, 410].includes(error.status)
    ))
      throw error;
  }
}
export async function listManagedEventsPage(
  token: string,
  calendar: string,
  options: {
    pageToken?: string;
    timeMin?: string;
    sourceAccount?: string;
    sourceEvent?: string;
    maxResults?: number;
  } = {},
  onRequest?: OnRequest
): Promise<GoogleEventsListResponse> {
  const params = new URLSearchParams({
    privateExtendedProperty: 'xcal_managed=true',
    showDeleted: 'false',
    maxResults: String(options.maxResults ?? 50),
  });
  if (options.timeMin) params.set('timeMin', options.timeMin);
  if (options.sourceAccount)
    params.append(
      'privateExtendedProperty',
      `xcal_source_account=${options.sourceAccount}`
    );
  if (options.sourceEvent)
    params.append(
      'privateExtendedProperty',
      `xcal_source_event=${options.sourceEvent}`
    );
  if (options.pageToken) params.set('pageToken', options.pageToken);
  return request(`${collection(calendar)}?${params}`, token, {}, onRequest);
}
