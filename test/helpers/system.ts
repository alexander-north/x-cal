import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { vi } from 'vitest';
import { syncAccountById, syncNextAccount } from '../../src/sync/engine';
import type { Env, GoogleCalendarEvent } from '../../src/types';

export const BASE = Date.parse('2026-09-22T12:00:00Z');
export const HOUR = 3600000,
  DAY = 24 * HOUR;
export const at = (offset: number) => new Date(BASE + offset).toISOString();
export const event = (
  extra: Partial<GoogleCalendarEvent> = {}
): GoogleCalendarEvent => ({
  id: 'source-event',
  summary: 'Meeting',
  start: { dateTime: at(DAY) },
  end: { dateTime: at(DAY + HOUR) },
  status: 'confirmed',
  updated: at(-HOUR),
  ...extra,
});

export class System {
  sql = new DatabaseSync(':memory:');
  env: Env;
  dbCalls = 0;
  maxDbCalls = 0;
  failSql: ((query: string) => boolean) | null = null;
  calendars = new Map<string, Map<string, GoogleCalendarEvent>>();
  requests: Array<{ method: string; calendar: string; url: URL; body: any }> =
    [];
  failures = new Map<string, number>();
  loseCreateResponse = false;
  afterCreate: (() => Promise<void>) | null = null;
  afterList: (() => Promise<void>) | null = null;
  pageSize = 50;
  timeZone = 'America/New_York';
  timeZones = new Map<string, string>();
  emptyManagedPages = 0;
  // Google may split a filtered listing anywhere and end it with an empty page.
  shortManagedPages = false;
  // Refuse individual writes with a status, unlike failures for a whole calendar.
  refuse:
    | ((write: { method: string; calendar: string; id: string; body: any }) =>
        | number
        | undefined)
    | null = null;
  version = 0;
  journal: Array<{ v: number; calendar: string; event: GoogleCalendarEvent }> =
    [];
  pages = new Map<
    string,
    { items: GoogleCalendarEvent[]; index: number; v: number; range: string }
  >();
  constructor() {
    this.sql.exec('PRAGMA foreign_keys=ON');
    this.sql.exec(
      readFileSync(new URL('../../schema.sql', import.meta.url), 'utf8')
    );
    // Functional fixtures explicitly opt into the new engine. Production
    // migrations remain paused until the staged cutover is activated.
    this.sql.exec("UPDATE sync_control SET mode='active'");
    const count = (query: string) => {
      this.dbCalls++;
      this.maxDbCalls = Math.max(this.maxDbCalls, this.dbCalls);
      if (this.dbCalls > 50) throw new Error('D1 query limit exceeded');
      if (this.failSql?.(query)) throw new Error('Injected SQL failure');
    };
    const db = {
      prepare: (query: string) => {
        let args: any[] = [];
        return {
          bind(...values: any[]) {
            args = values;
            return this;
          },
          run: async () => {
            count(query);
            const result = this.sql.prepare(query).run(...args);
            return { meta: { changes: Number(result.changes) } };
          },
          first: async () => {
            count(query);
            return this.sql.prepare(query).get(...args) ?? null;
          },
          all: async () => {
            count(query);
            return { results: this.sql.prepare(query).all(...args) };
          },
        };
      },
      batch: async (statements: any[]) => {
        this.sql.exec('BEGIN');
        try {
          const result = [];
          for (const s of statements) result.push(await s.run());
          this.sql.exec('COMMIT');
          return result;
        } catch (e) {
          this.sql.exec('ROLLBACK');
          throw e;
        }
      },
    };
    this.env = {
      DB: db as any,
      ENCRYPTION_KEY: '00'.repeat(32),
      GOOGLE_CLIENT_ID: '',
      GOOGLE_CLIENT_SECRET: '',
    };
    vi.stubGlobal('fetch', this.fetch);
  }
  google(calendar: string) {
    if (!this.calendars.has(calendar)) this.calendars.set(calendar, new Map());
    return this.calendars.get(calendar)!;
  }
  set(calendar: string, e: GoogleCalendarEvent) {
    const saved = structuredClone({ ...e, etag: `"v${++this.version}"` });
    this.google(calendar).set(e.id, saved);
    this.journal.push({ v: this.version, calendar, event: saved });
    return saved;
  }
  cancel(calendar: string, id = 'source-event') {
    this.set(calendar, {
      id,
      status: 'cancelled',
      updated: new Date().toISOString(),
    });
  }
  blocks(calendar: string) {
    return [...this.google(calendar).values()].filter(
      (e) =>
        e.status !== 'cancelled' &&
        e.extendedProperties?.private?.xcal_managed === 'true'
    );
  }
  async accounts(ids = ['a', 'b', 'c']) {
    for (const [i, id] of ids.entries())
      this.sql
        .prepare(
          'INSERT INTO accounts(id,email,calendar_id,access_token,refresh_token,token_expiry,added_at,time_zone) VALUES(?,?,?,?,?,?,?,?)'
        )
        .run(
          id,
          `${id}@example.com`,
          id,
          'unused',
          'unused',
          9999999999,
          i,
          'America/New_York'
        );
  }
  resetBudget() {
    this.dbCalls = 0;
    this.requests = [];
  }
  async sync(id = 'a', fullResync = false) {
    this.resetBudget();
    return syncAccountById(this.env, id, { fullResync });
  }
  async tick() {
    this.resetBudget();
    await syncNextAccount(this.env);
  }
  advance(ms = 60000) {
    vi.setSystemTime(Date.now() + ms);
  }
  close() {
    this.sql.close();
  }
  fetch = async (input: any, init: any = {}) => {
    const url = new URL(String(input));
    if (url.hostname !== 'www.googleapis.com')
      throw new Error('Unexpected network request');
    const path = url.pathname.match(
      /\/calendars\/([^/]+)\/events(?:\/([^/]+))?$/
    );
    if (!path) throw new Error('Unexpected Google API path');
    const calendar = decodeURIComponent(path[1]),
      id = path[2] ? decodeURIComponent(path[2]) : undefined;
    const method = init.method ?? 'GET',
      body = init.body ? JSON.parse(init.body) : undefined;
    this.requests.push({ method, calendar, url, body });
    const json = (data: any, status = 200) =>
      new Response(JSON.stringify(data), { status });
    const failure = this.failures.get(`${method}:${calendar}`);
    if (failure) return json({ error: 'Injected API failure' }, failure);
    const refusal =
      method !== 'GET' &&
      this.refuse?.({ method, calendar, id: id ?? body?.id, body });
    if (refusal) return json({ error: 'Injected refusal' }, refusal);
    if (method === 'GET' && !id) {
      const filters = url.searchParams.getAll('privateExtendedProperty');
      let items: GoogleCalendarEvent[],
        v = this.version,
        index = 0;
      const range = `${url.searchParams.get('timeMin')}:${url.searchParams.get('timeMax')}:${url.searchParams.get('syncToken')}:${filters.join(',')}`;
      const pageToken = url.searchParams.get('pageToken');
      if (pageToken) {
        const page = this.pages.get(pageToken);
        if (!page || page.range !== range)
          return json({ error: 'Page query changed' }, 400);
        ({ items, index, v } = page);
      } else if (filters.length) {
        items = [...this.google(calendar).values()].filter(
          (e) =>
            e.status !== 'cancelled' &&
            filters.every((f) => {
              const [k, val] = f.split('=');
              return e.extendedProperties?.private?.[k] === val;
            })
        );
      } else if (url.searchParams.has('syncToken')) {
        const since = Number(url.searchParams.get('syncToken')!.slice(1));
        items = [
          ...new Map(
            this.journal
              .filter((j) => j.calendar === calendar && j.v > since)
              .map((j) => [j.event.id, j.event])
          ).values(),
        ];
      } else {
        const lower = url.searchParams.get('timeMin')!,
          upper = url.searchParams.get('timeMax')!;
        const calendarDay = (instant: string) =>
          new Intl.DateTimeFormat('en-CA', {
            timeZone: this.timeZone,
          }).format(new Date(instant));
        items = [...this.google(calendar).values()].filter(
          (e) =>
            e.status === 'cancelled' ||
            (e.start?.date
              ? e.end!.date! > calendarDay(lower) &&
                e.start.date <= calendarDay(upper)
              : Date.parse(e.end?.dateTime ?? '') > Date.parse(lower) &&
                Date.parse(e.start?.dateTime ?? '') < Date.parse(upper))
        );
      }
      if (filters.length && this.emptyManagedPages > 0) {
        this.emptyManagedPages--;
        const nextPageToken = crypto.randomUUID();
        this.pages.set(nextPageToken, { items, index, v, range });
        return json({ items: [], nextPageToken });
      }
      const short = this.shortManagedPages && filters.length > 0;
      const limit = short
        ? 1
        : Math.min(
            this.pageSize,
            Number(url.searchParams.get('maxResults')) || 50
          );
      const slice = structuredClone(items.slice(index, index + limit));
      let nextPageToken: string | undefined;
      if (index + limit < items.length || (short && index < items.length)) {
        nextPageToken = crypto.randomUUID();
        this.pages.set(nextPageToken, {
          items,
          index: index + limit,
          v,
          range,
        });
      }
      if (this.afterList) {
        const hook = this.afterList;
        this.afterList = null;
        await hook();
      }
      return json({
        items: slice,
        timeZone: this.timeZones.get(calendar) ?? this.timeZone,
        ...(nextPageToken ? { nextPageToken } : { nextSyncToken: `v${v}` }),
      });
    }
    const existing = id ? this.google(calendar).get(id) : undefined;
    if (method === 'GET')
      return existing ? json(existing) : json({ error: 'Not found' }, 404);
    if (method === 'POST') {
      if (!body.id) throw new Error('Create must supply a persisted ID');
      if (this.google(calendar).has(body.id))
        return json({ error: 'ID already exists' }, 409);
      const created = this.set(calendar, body);
      if (this.loseCreateResponse) {
        this.loseCreateResponse = false;
        throw new Error('Response lost after remote commit');
      }
      if (this.afterCreate) {
        const hook = this.afterCreate;
        this.afterCreate = null;
        await hook();
      }
      return json(created);
    }
    if (!existing) return json({ error: 'Not found' }, 404);
    const etag = init.headers?.['If-Match'];
    if (!etag) throw new Error('Mutation must be conditional on an etag');
    if (existing.etag !== etag)
      return json({ error: 'Concurrent modification' }, 412);
    if (method === 'DELETE') {
      this.cancel(calendar, id);
      return new Response(null, { status: 204 });
    }
    if (method === 'PUT') return json(this.set(calendar, { ...body, id }));
    throw new Error('Unexpected request');
  };
}
