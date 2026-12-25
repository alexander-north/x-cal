import { randomBytes } from 'node:crypto';
import {
  beforeAll,
  beforeEach,
  afterEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { createAccessFixture } from './helpers/access-fixture.mjs';

const mocks = vi.hoisted(() => ({
  exchangeCodeForTokens: vi.fn(),
  getEmailFromToken: vi.fn(),
  getAuthUrl: vi.fn(),
  getAllAccounts: vi.fn(),
  getAccount: vi.fn(),
  getAccountByEmail: vi.fn(),
  insertAccount: vi.fn(),
  deleteAccount: vi.fn(),
  updateSyncToken: vi.fn(),
  getRecentSyncLogs: vi.fn(),
  getStats: vi.fn(),
  getAccountDashboardStats: vi.fn(),
  getSyncRepairCountsBySource: vi.fn(),
  syncNextAccount: vi.fn(),
  syncAccountById: vi.fn(),
  purgeManagedEventsOnAccount: vi.fn(),
  removeAccountSafely: vi.fn(),
  getSyncHealth: vi.fn(),
  renderAdminPage: vi.fn(() => '<html></html>'),
}));

const MockAccountSyncNotFoundError = vi.hoisted(
  () =>
    class AccountSyncNotFoundError extends Error {
      constructor(accountId: string) {
        super(`Account not found: ${accountId}`);
        this.name = 'AccountSyncNotFoundError';
      }
    }
);

const MockSyncLockHeldError = vi.hoisted(
  () =>
    class SyncLockHeldError extends Error {
      constructor() {
        super(
          'Another sync operation is in progress — try again in a moment'
        );
        this.name = 'SyncLockHeldError';
      }
    }
);

vi.mock('../src/google/auth', () => ({
  getAuthUrl: mocks.getAuthUrl,
  exchangeCodeForTokens: mocks.exchangeCodeForTokens,
  getEmailFromToken: mocks.getEmailFromToken,
}));

vi.mock('../src/db/queries', () => ({
  getAllAccounts: mocks.getAllAccounts,
  getAccount: mocks.getAccount,
  getAccountByEmail: mocks.getAccountByEmail,
  insertAccount: mocks.insertAccount,
  deleteAccount: mocks.deleteAccount,
  updateSyncToken: mocks.updateSyncToken,
  getRecentSyncLogs: mocks.getRecentSyncLogs,
  getStats: mocks.getStats,
  getAccountDashboardStats: mocks.getAccountDashboardStats,
  getSyncRepairCountsBySource: mocks.getSyncRepairCountsBySource,
}));

vi.mock('../src/sync/engine', () => ({
  syncNextAccount: mocks.syncNextAccount,
  syncAccountById: mocks.syncAccountById,
  purgeManagedEventsOnAccount: mocks.purgeManagedEventsOnAccount,
  AccountSyncNotFoundError: MockAccountSyncNotFoundError,
  SyncLockHeldError: MockSyncLockHeldError,
  removeAccountSafely: mocks.removeAccountSafely,
}));

vi.mock('../src/sync/health', () => ({
  getSyncHealth: mocks.getSyncHealth,
}));

vi.mock('../src/ui/admin', () => ({
  renderAdminPage: mocks.renderAdminPage,
}));

import rawWorker from '../src/index';

let access: Awaited<ReturnType<typeof createAccessFixture>>;
beforeAll(async () => {
  access = await createAccessFixture();
});
beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL) => {
      expect(String(input)).toBe(access.certsUrl);
      return Response.json(access.jwks);
    })
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
});
// Existing route tests use actual signed authentication, not a mocked guard.
const worker = {
  async fetch(request: Request, env: any) {
    const headers = new Headers(request.headers);
    headers.set('Cf-Access-Jwt-Assertion', access.token);
    headers.set('Origin', new URL(request.url).origin);
    return rawWorker.fetch(new Request(request, { headers }), env);
  },
};

const ENCRYPTION_KEY = randomBytes(32).toString('hex');

function createEnv() {
  const runs: Array<{ sql: string; args: unknown[] }> = [];
  const db = {
    async batch(statements: Array<{ run(): Promise<unknown> }>) {
      return Promise.all(statements.map((s) => s.run()));
    },
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            async run() {
              runs.push({ sql, args });
              return { meta: { changes: 1 } };
            },
            async first() {
              return null;
            },
            async all() {
              return { results: [] };
            },
          };
        },
        async run() {
          runs.push({ sql, args: [] });
          return { meta: { changes: 1 } };
        },
        async first() {
          return null;
        },
        async all() {
          return { results: [] };
        },
      };
    },
  };

  return {
    env: {
      ...access.env,
      DB: db,
      GOOGLE_CLIENT_ID: 'client-id',
      GOOGLE_CLIENT_SECRET: 'client-secret',
      ENCRYPTION_KEY,
    },
    runs,
  };
}

function extractCookie(setCookie: string): string {
  return setCookie.split(';', 1)[0];
}

describe('worker oauth flow', () => {
  beforeEach(() => {
    mocks.syncAccountById.mockResolvedValue({
      accountId: 'acct-1',
      email: 'person@example.com',
      status: 'complete',
      eventsFound: 0,
      copiesCreated: 0,
      copiesUpdated: 0,
      copiesDeleted: 0,
      errors: [],
      repairsRemaining: 0,
      tokenAdvanced: true,
    });
    mocks.purgeManagedEventsOnAccount.mockResolvedValue({
      accountId: 'acct-1',
      email: 'person@example.com',
      deleted: 0,
      errors: [],
      complete: true,
    });
    mocks.getAccountDashboardStats.mockResolvedValue([]);
    mocks.getSyncRepairCountsBySource.mockResolvedValue([]);
    mocks.getAuthUrl.mockImplementation((_env, state, requestUrl) => {
      const redirect = new URL(requestUrl);
      return `https://accounts.google.com/o/oauth2/v2/auth?state=${state}&redirect_uri=${encodeURIComponent(`${redirect.origin}/auth/callback`)}`;
    });
    mocks.getAccount.mockResolvedValue(null);
    mocks.getAccountByEmail.mockResolvedValue(null);
  });

  it('rejects a callback with a mismatched state cookie', async () => {
    const { env } = createEnv();

    const startResponse = await worker.fetch(
      new Request('https://xcal.test/auth/start'),
      env as any
    );
    const setCookie = startResponse.headers.get('Set-Cookie');
    expect(setCookie).toBeTruthy();

    const callbackResponse = await worker.fetch(
      new Request(
        'https://xcal.test/auth/callback?code=test-code&state=wrong-state',
        {
          headers: {
            Cookie: extractCookie(setCookie!),
          },
        }
      ),
      env as any
    );

    expect(callbackResponse.status).toBe(400);
    expect(await callbackResponse.text()).toContain('Invalid OAuth state');
    expect(mocks.exchangeCodeForTokens).not.toHaveBeenCalled();
  });

  it('preserves an existing refresh token during re-auth when Google omits it', async () => {
    const { env, runs } = createEnv();
    const existing = {
      id: 'acct-1',
      email: 'person@example.com',
      access_token: 'old-access',
      refresh_token: 'persisted-refresh-token',
      token_expiry: 0,
      calendar_id: 'person@example.com',
      sync_token: null,
      added_at: 0,
    };

    mocks.getAccount.mockResolvedValue(existing);
    mocks.exchangeCodeForTokens.mockResolvedValue({
      access_token: 'new-access-token',
      expires_in: 3600,
      token_type: 'Bearer',
    });
    mocks.getEmailFromToken.mockResolvedValue(existing.email);

    const startResponse = await worker.fetch(
      new Request(`https://xcal.test/auth/start?reauth=${existing.id}`),
      env as any
    );
    const setCookie = startResponse.headers.get('Set-Cookie');
    const location = new URL(startResponse.headers.get('Location')!);
    const state = location.searchParams.get('state');

    const callbackResponse = await worker.fetch(
      new Request(
        `https://xcal.test/auth/callback?code=test-code&state=${state}`,
        {
          headers: {
            Cookie: extractCookie(setCookie!),
          },
        }
      ),
      env as any
    );

    expect(callbackResponse.status).toBe(302);
    expect(runs[0].sql).toContain(
      'UPDATE accounts SET access_token = ?, refresh_token = ?, token_expiry = ?'
    );
    expect(runs[0].args[1]).toBe(existing.refresh_token);
    expect(runs[0].args[3]).toBe(existing.id);
  });

  it.each([['', 0], ['?privacy=on', 1]] as const)('adds a different Google identity with the chosen privacy mode %s', async (query, privacy) => {
    const { env } = createEnv();
    mocks.exchangeCodeForTokens.mockResolvedValue({
      access_token: 'new-access',
      refresh_token: 'new-refresh',
      expires_in: 3600,
    });
    mocks.getEmailFromToken.mockResolvedValue(
      'different-google-account@example.com'
    );
    const start = await worker.fetch(
      new Request('https://xcal.test/auth/start' + query),
      env
    );
    const state = new URL(start.headers.get('Location')!).searchParams.get(
      'state'
    );
    const callback = await rawWorker.fetch(
      new Request(
        `https://xcal.test/auth/callback?code=test&state=${state}`,
        {
          headers: {
            Cookie: `__Host-xcal_access=${access.token}; ${extractCookie(start.headers.get('Set-Cookie')!)}`,
          },
        }
      ),
      env as any
    );
    expect(callback.status).toBe(302);
    expect(mocks.insertAccount).toHaveBeenCalledWith(
      env.DB,
      expect.objectContaining({
        email: 'different-google-account@example.com',
        privacy_mode: privacy,
      })
    );
  });

  it('requires the same authenticated operator to finish an OAuth flow', async () => {
    const { env } = createEnv();
    const start = await worker.fetch(
      new Request('https://xcal.test/auth/start'),
      env
    );
    const state = new URL(start.headers.get('Location')!).searchParams.get(
      'state'
    );
    const cookie = extractCookie(start.headers.get('Set-Cookie')!);
    const url = `https://xcal.test/auth/callback?code=test&state=${state}`;
    const anonymous = await rawWorker.fetch(
      new Request(url, { headers: { Cookie: cookie } }),
      env as any
    );
    expect(anonymous.status).toBe(401);
    const switched = await rawWorker.fetch(
      new Request(url, {
        headers: {
          Cookie: cookie,
          'Cf-Access-Jwt-Assertion': await access.sign({
            sub: 'another-operator',
          }),
        },
      }),
      env as any
    );
    expect(switched.status).toBe(400);
    expect(mocks.exchangeCodeForTokens).not.toHaveBeenCalled();
    expect(mocks.insertAccount).not.toHaveBeenCalled();
  });

  it('syncs a specific account from its row action', async () => {
    const { env } = createEnv();

    const response = await worker.fetch(
      new Request('https://xcal.test/accounts/acct-1/sync', {
        method: 'POST',
      }),
      env as any
    );

    expect(response.status).toBe(302);
    expect(mocks.syncAccountById).toHaveBeenCalledWith(env, 'acct-1');
  });

  it('returns JSON for an in-page sync action request', async () => {
    const { env } = createEnv();

    const response = await worker.fetch(
      new Request('https://xcal.test/accounts/acct-1/sync', {
        method: 'POST',
        headers: {
          'X-Requested-With': 'fetch',
        },
      }),
      env as any
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toContain(
      'application/json'
    );
    await expect(response.json()).resolves.toEqual(
      expect.objectContaining({
        title: 'Sync complete',
        tone: 'success',
      })
    );
  });

  it('full re-syncs a specific account from its row action', async () => {
    const { env } = createEnv();

    const response = await worker.fetch(
      new Request('https://xcal.test/accounts/acct-1/full-reset', {
        method: 'POST',
      }),
      env as any
    );

    expect(response.status).toBe(302);
    expect(mocks.syncAccountById).toHaveBeenCalledWith(env, 'acct-1', {
      fullResync: true,
    });
  });

  it('returns 404 for a targeted sync on an unknown account', async () => {
    const { env } = createEnv();
    mocks.syncAccountById.mockRejectedValueOnce(
      new MockAccountSyncNotFoundError('missing')
    );

    const response = await worker.fetch(
      new Request('https://xcal.test/accounts/missing/sync', {
        method: 'POST',
      }),
      env as any
    );

    expect(response.status).toBe(404);
    expect(await response.text()).toContain('Account not found');
  });

  it('purges x-cal events for a specific account', async () => {
    const { env } = createEnv();

    const response = await worker.fetch(
      new Request('https://xcal.test/accounts/acct-1/purge', {
        method: 'POST',
      }),
      env as any
    );

    expect(response.status).toBe(200);
    expect(mocks.purgeManagedEventsOnAccount).toHaveBeenCalledWith(
      env,
      'acct-1'
    );
    expect(await response.text()).toContain('Cleanup complete');
  });

  it('returns 409 when a targeted purge is blocked by the sync lock', async () => {
    const { env } = createEnv();
    mocks.purgeManagedEventsOnAccount.mockRejectedValueOnce(
      new MockSyncLockHeldError()
    );

    const response = await worker.fetch(
      new Request('https://xcal.test/accounts/acct-1/purge', {
        method: 'POST',
      }),
      env as any
    );

    expect(response.status).toBe(409);
    expect(await response.text()).toContain('Sync already in progress');
  });
});

it('returns HTTP 503 for incomplete or failed synchronization health', async () => {
  const { env } = createEnv();
  mocks.getSyncHealth.mockResolvedValue({
    ok: false,
    issues: ['Busy-block repairs are pending'],
  });
  const response = await worker.fetch(
    new Request('https://xcal.test/status'),
    env as any
  );
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({
    ok: false,
    checkedAt: expect.any(String),
  });
});
it('routes account removal through coordinated maintenance and reports lease conflicts', async () => {
  const { env } = createEnv();
  mocks.removeAccountSafely.mockRejectedValueOnce(
    new MockSyncLockHeldError()
  );
  const response = await worker.fetch(
    new Request('https://xcal.test/accounts/acct-1/delete', {
      method: 'POST',
      headers: { 'X-Requested-With': 'fetch' },
    }),
    env as any
  );
  expect(response.status).toBe(409);
  expect(mocks.removeAccountSafely).toHaveBeenCalledWith(env, 'acct-1');
});
it('reports queued cleanup failures as errors without claiming completion', async () => {
  const { env } = createEnv();
  mocks.purgeManagedEventsOnAccount.mockResolvedValueOnce({
    accountId: 'acct-1',
    email: 'a@example.com',
    complete: false,
    deleted: 0,
    errors: ['Google unavailable'],
  });
  const response = await worker.fetch(
    new Request('https://xcal.test/accounts/acct-1/purge', {
      method: 'POST',
      headers: { 'X-Requested-With': 'fetch' },
    }),
    env as any
  );
  expect(response.status).toBe(500);
  expect(await response.json()).toMatchObject({
    tone: 'error',
    title: 'Cleanup had errors',
  });
});

it.each([
  ['GET', '/admin'],
  ['GET', '/auth/start'],
  ['GET', '/auth/start?reauth=acct-1'],
  ['GET', '/auth/callback?code=test&state=test'],
  ['POST', '/sync/trigger'],
  ...['sync', 'full-reset', 'purge', 'delete'].map((action) => [
    'POST',
    `/accounts/acct-1/${action}`,
  ]),
])(
  'blocks anonymous %s %s before any side effects',
  async (method, path) => {
    const { env, runs } = createEnv();
    const response = await rawWorker.fetch(
      new Request(`https://xcal.test${path}`, {
        method,
        headers: {
          Origin: 'https://xcal.test',
          'X-Requested-With': 'fetch',
        },
      }),
      env as any
    );
    expect(response.status).toBe(401);
    expect(runs).toHaveLength(0);
    for (const mock of Object.values(mocks))
      expect(mock).not.toHaveBeenCalled();
  }
);

it('rejects a forged admin identity before triggering a real account action', async () => {
  const { env, runs } = createEnv();
  const response = await rawWorker.fetch(
    new Request('https://xcal.test/accounts/acct-1/purge', {
      method: 'POST',
      headers: {
        Origin: 'https://xcal.test',
        'Cf-Access-Jwt-Assertion': 'forged',
      },
    }),
    env as any
  );
  expect(response.status).toBe(401);
  expect(runs).toHaveLength(0);
  expect(mocks.purgeManagedEventsOnAccount).not.toHaveBeenCalled();
});

it('rejects cross-site actions before account removal', async () => {
  const { env } = createEnv();
  const response = await rawWorker.fetch(
    new Request('https://xcal.test/accounts/acct-1/delete', {
      method: 'POST',
      headers: {
        Origin: 'https://attacker.invalid',
        Cookie: `CF_Authorization=${access.token}`,
      },
    }),
    env as any
  );
  expect(response.status).toBe(403);
  expect(mocks.removeAccountSafely).not.toHaveBeenCalled();
});

it('keeps scheduled sync independent of HTTP authentication configuration', async () => {
  const { env } = createEnv();
  await rawWorker.scheduled(
    {} as ScheduledEvent,
    { ...env, ACCESS_ISSUER: undefined, ACCESS_AUDIENCE: undefined } as any
  );
  expect(mocks.syncNextAccount).toHaveBeenCalledTimes(1);
});

it('provides a verified session for sibling routes even when Access only covers /admin', async () => {
  const { env } = createEnv();
  const admin = await worker.fetch(
    new Request('https://xcal.test/admin'),
    env
  );
  expect(admin.status).toBe(200);
  const cookie = admin.headers.get('Set-Cookie')!;
  expect(cookie).toContain('Path=/; Secure; HttpOnly; SameSite=Lax');
  const next = await rawWorker.fetch(
    new Request('https://xcal.test/accounts/acct-1/sync', {
      method: 'POST',
      headers: {
        Cookie: extractCookie(cookie),
        Origin: 'https://xcal.test',
      },
    }),
    env as any
  );
  expect(next.status).toBe(302);
  expect(mocks.syncAccountById).toHaveBeenCalledWith(env, 'acct-1');
});

it('keeps unexpected maintenance errors out of the browser', async () => {
  const { env } = createEnv();
  mocks.removeAccountSafely.mockRejectedValueOnce(new Error('private detail'));
  const response = await worker.fetch(
    new Request('https://xcal.test/accounts/acct-1/delete', {
      method: 'POST',
      headers: { 'X-Requested-With': 'fetch' },
    }),
    env as any
  );
  expect(response.status).toBe(500);
  const body = await response.text();
  expect(body).toContain('Removal failed');
  expect(body).not.toContain('private detail');
});
