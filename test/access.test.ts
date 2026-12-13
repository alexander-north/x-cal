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
import type {
  authorizeRequest as Authorize,
  accessSessionCookie as SessionCookie,
} from '../src/access';

let access: Awaited<ReturnType<typeof createAccessFixture>>;
let authorize: typeof Authorize;
let sessionCookie: typeof SessionCookie;
let fetchKeys: ReturnType<typeof vi.fn>;
beforeAll(async () => {
  access = await createAccessFixture();
});
beforeEach(async () => {
  vi.resetModules();
  ({ authorizeRequest: authorize, accessSessionCookie: sessionCookie } =
    await import('../src/access'));
  fetchKeys = vi.fn(async (input: string | URL) => {
    expect(String(input)).toBe(access.certsUrl);
    return Response.json(access.jwks);
  });
  vi.stubGlobal('fetch', fetchKeys);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

async function check(
  headers: HeadersInit = {},
  path = '/admin',
  method = 'GET',
  env = access.env
) {
  const request = new Request(`https://xcal.test${path}`, {
    method,
    headers,
  });
  return authorize(request, new URL(request.url), env as any);
}
async function rejected(headers: HeadersInit, status = 401) {
  const result = await check(headers);
  expect(result).toBeInstanceOf(Response);
  expect((result as Response).status).toBe(status);
  expect((result as Response).headers.get('Cache-Control')).toBe(
    'no-store'
  );
}

describe('verified Access application identity', () => {
  it.each(['header', 'access cookie', 'dashboard cookie'])(
    'accepts a signed %s and caches verification keys',
    async (transport) => {
      const headers =
        transport === 'header'
          ? { 'Cf-Access-Jwt-Assertion': access.token }
          : {
              Cookie: `${transport === 'access cookie' ? 'CF_Authorization' : '__Host-xcal_access'}=${access.token}`,
            };
      const identity = await check(headers);
      expect(identity).toMatchObject({
        subject: 'test-operator',
        token: access.token,
      });
      expect(await check(headers)).toEqual(identity);
      expect(fetchKeys).toHaveBeenCalledTimes(1);
      const cookie = sessionCookie(identity as any);
      expect(cookie).toContain('__Host-xcal_access=');
      expect(cookie).toContain(
        'Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age='
      );
      expect(Number(cookie.split('Max-Age=')[1])).toBeLessThanOrEqual(3600);
    }
  );

  it.each([
    ['expired', { exp: 1 }],
    ['future validity', { nbf: 4_000_000_000 }],
    ['future issue time', { iat: 4_000_000_000 }],
    ['wrong audience', { aud: ['b'.repeat(64)] }],
    ['wrong issuer', { iss: 'https://attacker.cloudflareaccess.com' }],
    ['global token', { type: 'global' }],
    ['missing expiry', { exp: undefined }],
    ['missing issue time', { iat: undefined }],
    ['missing subject', { sub: undefined }],
    ['empty subject', { sub: '' }],
  ])('rejects %s', async (_label, claims) => {
    await rejected({
      'Cf-Access-Jwt-Assertion': await access.sign(claims),
    });
  });

  it('rejects a forged signature, unsigned JWT, and attacker-selected algorithm/key URL', async () => {
    const other = await createAccessFixture();
    const forged = await other.sign({
      iss: access.issuer,
      aud: access.audience,
    });
    await rejected({ 'Cf-Access-Jwt-Assertion': forged });
    const [header, payload] = access.token.split('.');
    await rejected({
      'Cf-Access-Jwt-Assertion': `${Buffer.from('{"alg":"none"}').toString('base64url')}.${payload}.`,
    });
    await rejected({
      'Cf-Access-Jwt-Assertion': `${header}.${payload}.bad-signature`,
    });
    const injected = await other.sign(
      { iss: access.issuer, aud: access.audience },
      { jku: 'https://attacker.invalid/keys', jwk: other.jwks.keys[0] }
    );
    await rejected({ 'Cf-Access-Jwt-Assertion': injected });
    expect(fetchKeys).toHaveBeenCalledTimes(1);
  });

  it('rejects malformed and ambiguous credentials without falling back from a bad header', async () => {
    for (const headers of [
      {},
      { 'Cf-Access-Authenticated-User-Email': 'owner@example.invalid' },
      { 'Cf-Access-Jwt-Assertion': 'not-a-token' },
      { 'Cf-Access-Jwt-Assertion': 'x'.repeat(16_385) },
      {
        Cookie: `CF_Authorization=${access.token}; CF_Authorization=${access.token}`,
      },
      {
        Cookie: `__Host-xcal_access=${access.token}; __Host-xcal_access=invalid`,
      },
      { Cookie: 'CF_Authorization=%ZZ' },
      {
        'Cf-Access-Jwt-Assertion': 'invalid',
        Cookie: `CF_Authorization=${access.token}`,
      },
    ])
      await rejected(headers);
  });

  it('uses only operator configuration and rejects missing or malformed configuration', async () => {
    for (const env of [
      {},
      { ...access.env, ACCESS_AUDIENCE: '' },
      { ...access.env, ACCESS_ISSUER: 'http://localhost' },
      { ...access.env, ACCESS_ISSUER: 'https://attacker.invalid' },
      { ...access.env, ACCESS_ISSUER: `${access.issuer}/extra` },
    ]) {
      expect(
        (
          (await check(
            { 'Cf-Access-Jwt-Assertion': access.token },
            '/admin',
            'GET',
            env as any
          )) as Response
        ).status
      ).toBe(503);
    }
    expect(fetchKeys).not.toHaveBeenCalled();
  });

  it.each(['network failure', 'non-200', 'bad JSON', 'no matching key'])(
    'fails closed on %s',
    async (kind) => {
      fetchKeys.mockImplementation(async () => {
        if (kind === 'network failure') throw new Error('unavailable');
        if (kind === 'non-200')
          return new Response('unavailable', { status: 503 });
        if (kind === 'bad JSON') return new Response('broken JSON');
        return Response.json({ keys: [] });
      });
      await rejected({ 'Cf-Access-Jwt-Assertion': access.token });
    }
  );

  it('accepts new signing keys after the refresh cooldown', async () => {
    await check({ 'Cf-Access-Jwt-Assertion': access.token });
    const rotated = await createAccessFixture();
    fetchKeys.mockResolvedValue(
      Response.json({ keys: [{ ...rotated.jwks.keys[0], kid: 'rotated' }] })
    );
    const token = await rotated.sign(
      { iss: access.issuer, aud: access.audience },
      { kid: 'rotated' }
    );
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
    expect(await check({ 'Cf-Access-Jwt-Assertion': token })).toMatchObject(
      { subject: 'test-operator' }
    );
    expect(fetchKeys).toHaveBeenCalledTimes(2);
  });
});

it('rejects cross-site and origin-less action requests, even with valid cookies', async () => {
  for (const extra of [
    {},
    { Origin: 'https://attacker.invalid' },
    { Origin: 'null' },
    { Origin: 'https://xcal.test', 'Sec-Fetch-Site': 'cross-site' },
  ]) {
    const result = await check(
      { Cookie: `CF_Authorization=${access.token}`, ...extra },
      '/accounts/a/delete',
      'POST'
    );
    expect((result as Response).status).toBe(403);
  }
  const result = await check(
    {
      Cookie: `CF_Authorization=${access.token}`,
      Origin: 'https://xcal.test',
    },
    '/accounts/a/delete',
    'POST'
  );
  expect(result).toMatchObject({ subject: 'test-operator' });
});

it.each([
  '/',
  '/privacy',
  '/terms',
  '/terms-of-service',
  '/terns',
  '/status',
])(
  'keeps public GET %s working without auth configuration',
  async (path) => {
    expect(await check({}, path, 'GET', {} as any)).toBeNull();
    expect(fetchKeys).not.toHaveBeenCalled();
    expect(((await check({}, path, 'POST')) as Response).status).toBe(401);
  }
);

it.each([
  '/accounts/a/sync?foo=bar',
  '/privacy/../accounts/a/delete',
  '/%61ccounts/a/sync',
  '/privacy/extra',
  '/auth/callback?code=legacy',
  '/new-admin-route',
])('defaults to denial for %s', async (path) => {
  expect(((await check({}, path)) as Response).status).toBe(401);
});
