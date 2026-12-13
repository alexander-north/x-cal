// Shared synthetic Google service. Unexpected origins and real credentials fail closed.
import assert from 'node:assert/strict';
import { Response } from 'miniflare';

export const json = (value, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
export class CalendarServer {
  pageSize = 3;
  calendars = new Map();
  journal = [];
  revision = 0;
  pages = new Map();
  refreshes = 0;
  requests = 0;
  loseNextCreate = false;
  rejectUpdates = false;
  afterCreate = null;
  calendar(id) {
    if (!this.calendars.has(id)) this.calendars.set(id, new Map());
    return this.calendars.get(id);
  }
  put(calendar, event) {
    const saved = structuredClone({
      ...event,
      etag: `"${++this.revision}"`,
      updated: new Date().toISOString(),
    });
    this.calendar(calendar).set(saved.id, saved);
    this.journal.push({ calendar, revision: this.revision, event: saved });
    return saved;
  }
  cancel(calendar, id) {
    this.put(calendar, { id, status: 'cancelled' });
  }
  blocks(calendar) {
    return [...this.calendar(calendar).values()].filter(
      (e) =>
        e.status !== 'cancelled' &&
        e.extendedProperties?.private?.xcal_managed === 'true'
    );
  }
  fetch = async (request) => {
    this.requests++;
    const url = new URL(request.url);
    if (
      url.origin === 'https://oauth2.googleapis.com' &&
      url.pathname === '/token' &&
      request.method === 'POST'
    ) {
      const form = new URLSearchParams(await request.text());
      assert.equal(form.get('grant_type'), 'refresh_token');
      const account = /^refresh-([a-f])$/.exec(
        form.get('refresh_token')
      )?.[1];
      assert.ok(account, 'Only synthetic credentials may be used');
      this.refreshes++;
      return json({
        access_token: `access-${account}`,
        expires_in: 3600,
        token_type: 'Bearer',
      });
    }
    assert.equal(
      url.origin,
      'https://www.googleapis.com',
      'Unexpected outbound origin is forbidden'
    );
    const match =
      /^\/calendar\/v3\/calendars\/([^/]+)\/events(?:\/([^/]+))?$/.exec(
        url.pathname
      );
    assert.ok(match, 'Unexpected outbound API');
    const calendar = decodeURIComponent(match[1]),
      id = match[2] && decodeURIComponent(match[2]);
    assert.equal(
      request.headers.get('Authorization'),
      `Bearer access-${calendar}`,
      'Real OAuth refresh/decryption must produce the correct token'
    );
    if (request.method === 'GET' && !id) {
      const filters = url.searchParams.getAll('privateExtendedProperty'),
        cursor = url.searchParams.get('pageToken');
      const range = JSON.stringify(
        [...url.searchParams].filter(([k]) => k !== 'pageToken')
      );
      let items,
        index = 0,
        revision = this.revision;
      if (cursor) {
        const page = this.pages.get(cursor);
        assert.ok(page);
        assert.equal(page.range, range);
        ({ items, index, revision } = page);
      } else if (filters.length)
        items = [...this.calendar(calendar).values()].filter(
          (e) =>
            e.status !== 'cancelled' &&
            filters.every((f) => {
              const split = f.indexOf('=');
              return (
                e.extendedProperties?.private?.[f.slice(0, split)] ===
                f.slice(split + 1)
              );
            })
        );
      else if (url.searchParams.has('syncToken'))
        items = [
          ...new Map(
            this.journal
              .filter(
                (j) =>
                  j.calendar === calendar &&
                  j.revision >
                    Number(url.searchParams.get('syncToken').slice(1))
              )
              .map((j) => [j.event.id, j.event])
          ).values(),
        ];
      else {
        const lower = Date.parse(url.searchParams.get('timeMin')),
          upper = Date.parse(url.searchParams.get('timeMax'));
        assert.ok(Number.isFinite(lower) && Number.isFinite(upper));
        items = [...this.calendar(calendar).values()].filter(
          (e) =>
            e.status === 'cancelled' ||
            (Date.parse(e.end?.dateTime ?? e.end?.date) > lower &&
              Date.parse(e.start?.dateTime ?? e.start?.date) < upper)
        );
      }
      const limit = filters.length
        ? Number(url.searchParams.get('maxResults'))
        : this.pageSize;
      const slice = items.slice(index, index + limit);
      let nextPageToken;
      if (index + limit < items.length) {
        nextPageToken = crypto.randomUUID();
        this.pages.set(nextPageToken, {
          range,
          items,
          index: index + limit,
          revision,
        });
      }
      return json({
        items: slice,
        timeZone: 'UTC',
        ...(nextPageToken
          ? { nextPageToken }
          : { nextSyncToken: `v${revision}` }),
      });
    }
    const existing = id && this.calendar(calendar).get(id);
    if (request.method === 'GET')
      return existing ? json(existing) : json({ error: 'Not found' }, 404);
    if (request.method === 'POST') {
      const body = await request.json();
      assert.match(body.id, /^[a-v0-9]{5,1024}$/);
      if (this.calendar(calendar).has(body.id))
        return json({ error: 'Already exists' }, 409);
      const saved = this.put(calendar, body);
      if (this.afterCreate) {
        const hook = this.afterCreate;
        this.afterCreate = null;
        await hook();
      }
      if (this.loseNextCreate) {
        this.loseNextCreate = false;
        return json({ error: 'Response lost after commit' }, 503);
      }
      return json(saved);
    }
    if (!existing) return json({ error: 'Not found' }, 404);
    if (request.headers.get('If-Match') !== existing.etag)
      return json({ error: 'Precondition failed' }, 412);
    if (request.method === 'DELETE') {
      this.cancel(calendar, id);
      return new Response(null, { status: 204 });
    }
    assert.equal(request.method, 'PUT');
    if (this.rejectUpdates)
      return json({ error: 'Temporarily unavailable' }, 503);
    return json(this.put(calendar, { ...(await request.json()), id }));
  };
}
