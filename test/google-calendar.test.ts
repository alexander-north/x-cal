import { afterEach, describe, expect, it, vi } from 'vitest';

import { listEventsPage } from '../src/google/calendar';
import { getAuthUrl, refreshAccessToken } from '../src/google/auth';
import { encrypt } from '../src/crypto';
import type { AccountRow, Env } from '../src/types';
import { WINDOW_MS } from '../src/sync/model';
const bounds = () => ({
  timeMin: new Date().toISOString(),
  timeMax: new Date(Date.now() + WINDOW_MS).toISOString(),
});

describe('google calendar client', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('includes hidden invitations during a full sync', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ items: [], nextSyncToken: 'next-token' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    await listEventsPage('token', 'primary', bounds());

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = new URL(fetchMock.mock.calls[0][0] as string);
    expect(url.searchParams.get('showHiddenInvitations')).toBe('true');
    expect(url.searchParams.get('singleEvents')).toBe('true');
  });

  it('keeps recurring events expanded during incremental sync', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ items: [], nextSyncToken: 'next-token' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    await listEventsPage('token', 'primary', { syncToken: 'sync-token' });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = new URL(fetchMock.mock.calls[0][0] as string);
    expect(url.searchParams.get('showHiddenInvitations')).toBe('true');
    expect(url.searchParams.get('syncToken')).toBe('sync-token');
    expect(url.searchParams.get('singleEvents')).toBe('true');
  });

  it('caps full sync queries at the production 91-day horizon', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-16T12:00:00Z'));

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ items: [], nextSyncToken: 'next-token' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    await listEventsPage('token', 'primary', bounds());

    const url = new URL(fetchMock.mock.calls[0][0] as string);
    expect(url.searchParams.get('timeMin')).toBe('2026-04-16T12:00:00.000Z');
    expect(url.searchParams.get('timeMax')).toBe('2026-07-16T12:00:00.000Z');
  });
});

it('uses the narrower scope pair only when explicitly enabled', () => {
  const requested = (enabled?: string) =>
    new URL(
      getAuthUrl(
        {
          GOOGLE_CLIENT_ID: 'test',
          GOOGLE_LIMITED_SCOPES: enabled,
        } as Env,
        'state',
        'https://test.invalid/auth/start'
      )
    ).searchParams.get('scope');
  const base = 'https://www.googleapis.com/auth/calendar';
  expect(requested()).toBe(base);
  expect(requested('true')).toBe(
    base + '.events.owned ' + base + '.calendars.readonly'
  );
});

it('gives reconnect guidance without copying provider error details', async () => {
  const ENCRYPTION_KEY = 'ab'.repeat(32);
  const refresh_token = await encrypt('fake', ENCRYPTION_KEY);
  const mock = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(
      Response.json(
        {
          error: 'invalid_grant',
          error_description: 'private provider detail',
        },
        { status: 400 }
      )
    );
  try {
    await expect(
      refreshAccessToken(
        { refresh_token, email: 'example@test.invalid' } as AccountRow,
        { ENCRYPTION_KEY } as Env
      )
    ).rejects.toThrow(
      /^Token refresh failed for example@test.invalid: 400 invalid_grant\. Reconnect Google\.$/
    );
  } finally {
    mock.mockRestore();
  }
});
