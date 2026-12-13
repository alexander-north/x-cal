import { createRemoteJWKSet, jwtVerify } from 'jose';
import type { Env } from './types';

// Every other application route requires authentication, including future routes.
const PUBLIC_GET_PATHS = new Set([
  '/',
  '/privacy',
  '/terms',
  '/terms-of-service',
  '/terns',
  '/status',
]);
const SESSION_COOKIE = '__Host-xcal_access';

// The host-only sibling-route JWT must be cleared before leaving the Worker.
// Cloudflare then ends the wider Access session on its own logout endpoint.
export function signOutOfAccess(): Response {
  return new Response(null, {
    status: 303,
    headers: {
      Location: '/cdn-cgi/access/logout',
      'Cache-Control': 'no-store',
      'Set-Cookie': `${SESSION_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`,
    },
  });
}

export function publicPage(request: Request, url: URL): boolean {
  return request.method === 'GET' && PUBLIC_GET_PATHS.has(url.pathname);
}

export function checkActionOrigin(request: Request, url: URL): Response | null {
  if (
    !['GET', 'HEAD', 'OPTIONS'].includes(request.method) &&
    (request.headers.get('Origin') !== url.origin ||
      request.headers.get('Sec-Fetch-Site') === 'cross-site')
  ) {
    return denied(403, 'This action must be submitted from the x-cal dashboard.');
  }
  return null;
}
const MAX_TOKEN_LENGTH = 16_384;
let keySource:
  | {
      issuer: string;
      keys: ReturnType<typeof createRemoteJWKSet>;
    }
  | undefined;

export interface AccessIdentity {
  token: string;
  subject: string;
  expiresAt: number;
  email?: string;
}

function denied(status: number, message: string): Response {
  return Response.json(
    {
      title:
        status === 503 ? 'Sign-in unavailable' : 'Authorization required',
      message,
      tone: 'error',
      actions: [{ label: 'Sign in again', action: 'refresh' }],
    },
    { status, headers: { 'Cache-Control': 'no-store' } }
  );
}

function requestToken(request: Request): string | null {
  // An explicit assertion takes precedence; a bad assertion cannot fall back to a cookie.
  if (request.headers.has('Cf-Access-Jwt-Assertion')) {
    return request.headers.get('Cf-Access-Jwt-Assertion');
  }
  const cookies = new Map<string, string>();
  for (const part of (request.headers.get('Cookie') ?? '').split(';')) {
    const split = part.indexOf('=');
    if (split < 0) continue;
    const name = part.slice(0, split).trim();
    if (name !== SESSION_COOKIE && name !== 'CF_Authorization') continue;
    if (cookies.has(name)) return null;
    cookies.set(name, part.slice(split + 1).trim());
  }
  return (
    cookies.get(SESSION_COOKIE) ?? cookies.get('CF_Authorization') ?? null
  );
}

/** Authenticate before any route can read credentials, issue OAuth state, or sync. */
export async function authorizeRequest(
  request: Request,
  url: URL,
  env: Env
): Promise<AccessIdentity | Response | null> {
  if (publicPage(request, url)) return null;

  // Trust only operator configuration, never a JWT's issuer or a request hostname.
  const issuer = env.ACCESS_ISSUER;
  const audience = env.ACCESS_AUDIENCE;
  if (
    !issuer ||
    !/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(issuer) ||
    !audience ||
    !/^[a-f0-9]{64}$/.test(audience)
  ) {
    return denied(503, 'Access authentication is not configured.');
  }
  const token = requestToken(request);
  if (!token || token.length > MAX_TOKEN_LENGTH) {
    return denied(401, 'Open /admin to sign in, then retry the action.');
  }

  let identity: AccessIdentity;
  try {
    if (keySource?.issuer !== issuer) {
      keySource = {
        issuer,
        keys: createRemoteJWKSet(
          new URL(`${issuer}/cdn-cgi/access/certs`),
          {
            timeoutDuration: 5_000,
            cooldownDuration: 30_000,
            cacheMaxAge: 5 * 60_000,
          }
        ),
      };
    }
    const { payload } = await jwtVerify(token, keySource.keys, {
      algorithms: ['RS256'],
      issuer,
      audience,
      requiredClaims: ['exp', 'iat', 'sub'],
    });
    if (
      payload.type !== 'app' ||
      typeof payload.sub !== 'string' ||
      !payload.sub ||
      typeof payload.iat !== 'number' ||
      payload.iat > Date.now() / 1000
    ) {
      return denied(401, 'Open /admin to sign in, then retry the action.');
    }
    identity = {
      token, subject: payload.sub, expiresAt: payload.exp!,
      email: typeof payload.email === 'string' ? payload.email : undefined,
    };
  } catch {
    // Invalid tokens and unavailable verification keys both fail closed.
    return denied(
      401,
      'Your sign-in could not be verified. Open /admin and retry.'
    );
  }

  // Access cookies may be sent cross-site. Browser actions must originate here;
  // scripted callers must also explicitly supply this origin with their valid JWT.
  return checkActionOrigin(request, url) ?? identity;
}

export function accessSessionCookie(identity: AccessIdentity): string {
  // The edge application's cookie can be scoped to /admin. Carry the same signed
  // JWT to sibling routes; it is verified again on every request, never extended.
  const maxAge = Math.max(
    0,
    Math.floor(identity.expiresAt - Date.now() / 1000)
  );
  return `${SESSION_COOKIE}=${identity.token}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;
}
