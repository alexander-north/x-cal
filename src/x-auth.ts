import { createAuthClient, type Session } from '@x-auth/client';
import { checkActionOrigin, publicPage } from './access';
import { PREVIEW, X_AUTH_BASE, OAUTH_STATE_TTL_SECONDS } from './auth-mode';
import type { Env } from './types';

const SESSION_SECONDS = 8 * 60 * 60;

export type LoginIdentity = {
  userId: string;
  issuer: string;
  subject: string;
  email?: string;
} & (
  | { role: 'owner'; accountId: null }
  | { role: 'restricted'; accountId: string }
);

// The SDK authenticates the pair. This database owns the mapping and permissions.
// Do not cache it or take a user ID, account ID or role from the browser.
async function lookup(db: D1Database, session: Session, issuer: string): Promise<LoginIdentity | null> {
  if (session.issuer !== issuer || !session.sub) return null;
  // Managed demo subjects cannot use website sign-in, even with an old cookie or mapping.
  if (session.sub.startsWith('reviewer_')) return null;
  // This pinned SDK sets expiresAt = issuance time + fixed sessionMaxAge.
  const issuedAt = session.expiresAt - SESSION_SECONDS;
  if (issuedAt > Math.floor(Date.now() / 1000)) return null;
  return db.prepare(`
    SELECT i.user_id AS userId, i.issuer, i.subject, i.role, i.account_id AS accountId
    FROM login_identities i JOIN xcal_users u ON u.id = i.user_id
    WHERE i.issuer = ? AND i.subject = ? AND u.id = 'primary' AND i.valid_from <= ?
      AND ((i.role = 'owner' AND i.account_id IS NULL)
        OR (i.role = 'restricted' AND EXISTS (
          SELECT 1 FROM accounts a WHERE a.id = i.account_id AND a.mode = 'active'
        )))`).bind(session.issuer, session.sub, issuedAt).first<LoginIdentity>();
}

function error(status: number, message: string): Response {
  return new Response(message, { status, headers: { 'Cache-Control': 'no-store' } });
}

export async function authorizeXAuth(
  request: Request, url: URL, env: Env
): Promise<LoginIdentity | Response | null> {
  const issuer = env.X_AUTH_ISSUER;
  if (!issuer || !URL.canParse(issuer)) return error(503, 'Sign-in unavailable.');
  const parsed = new URL(issuer);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password ||
      parsed.search || parsed.hash || parsed.href !== issuer) {
    return error(503, 'Sign-in unavailable.');
  }
  const staged = env.X_AUTH_ENABLED === 'staged';
  const dashboard = staged ? PREVIEW : '/admin';
  // Only the configured HTTPS origins are authorized. The SDK binds each
  // encrypted transaction and session to the selected origin.
  const appOrigin = url.origin === env.X_AUTH_ORIGIN
    ? env.X_AUTH_ORIGIN
    : !staged && url.origin === env.X_AUTH_SECONDARY_ORIGIN
      ? env.X_AUTH_SECONDARY_ORIGIN
      : undefined;
  if ((!staged && env.X_AUTH_ENABLED !== 'true') || !env.X_AUTH_ORIGIN ||
      !appOrigin || url.protocol !== 'https:' ||
      !env.X_AUTH_CLIENT_ID || !env.X_AUTH_CLIENT_SECRET || !env.X_AUTH_SESSION_SECRET) {
    return error(503, 'Sign-in unavailable.');
  }
  if (publicPage(request, url)) return null;
  // Retired preview bookmarks must pass through the normal dashboard checks.
  if (!staged && request.method === 'GET' && url.pathname === PREVIEW) {
    return new Response(null, { status: 303, headers: {
      Location: url.origin + dashboard, 'Cache-Control': 'no-store',
    } });
  }
  const originError = checkActionOrigin(request, url);
  if (originError) return originError;

  try {
    const client = createAuthClient({
      ISSUER: issuer,
      APP_ORIGIN: appOrigin,
      CLIENT_ID: env.X_AUTH_CLIENT_ID,
      CLIENT_SECRET: env.X_AUTH_CLIENT_SECRET,
      SESSION_SECRET: env.X_AUTH_SESSION_SECRET,
    }, {
      basePath: X_AUTH_BASE,
      sessionMaxAge: SESSION_SECONDS,
      authorizeSession: async session => !!(await lookup(env.DB, session, issuer)),
    });
    const handled = await client.handle(request);
    if (handled) {
      if (url.pathname === client.paths.callback &&
          (handled.status === 400 || handled.status === 403)) {
        // Keep transaction cleanup and never reflect callback parameters.
        const headers = new Headers(handled.headers);
        headers.set('Content-Type', 'text/html; charset=utf-8');
        headers.set('Referrer-Policy', 'same-origin');
        headers.set('Content-Security-Policy', "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
        return new Response(`<!doctype html><html lang="en"><meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1">
          <title>xcal sign-in</title><main><h1>Sign-in could not be completed</h1>
          <p>No new session was created. Use an account approved for x-cal.</p>
          <form method="post" action="${client.paths.logout}?switch=1">
            <button>Sign out of x-cal and choose an account</button>
          </form></main></html>`, { status: handled.status, headers });
      }
      // Switch only after a successful same-origin logout. The old identity
      // must not remain active if the chooser is cancelled or access denied.
      if (url.pathname === client.paths.logout && handled.status === 303 &&
          url.searchParams.get('switch') === '1') {
        handled.headers.set('Location',
          url.origin + client.paths.login + '?prompt=login&returnTo=' + dashboard);
      }
      return handled;
    }
    const dashboardRequest = request.method === 'GET' && url.pathname === dashboard;
    if (staged && !dashboardRequest) return error(404, 'Not found.');
    const session = await client.getSession(request);
    if (!session) {
      if (dashboardRequest) {
        return new Response(null, { status: 303, headers: {
          Location: url.origin + client.paths.login + '?returnTo=' + dashboard,
          'Cache-Control': 'no-store',
        } });
      }
      return error(401, 'Open /admin to sign in.');
    }
    const identity = await lookup(env.DB, session, issuer);
    if (!identity) return error(403, 'Access denied.');
    // Display only. Authorization always comes from the issuer/subject lookup.
    if (session.emailVerified === true) identity.email = session.email;
    if (identity.role === 'owner') {
      // Give a new Calendar consent transaction its whole lifetime. Renew
      // before issuing state, never during callback or for a write request.
      if (!staged && request.method === 'GET' && url.pathname === '/auth/start' &&
          session.expiresAt - Date.now() / 1000 <= OAUTH_STATE_TTL_SECONDS + 30) {
        const renew = new URL(client.paths.login, url.origin);
        const id = url.searchParams.get('reauth');
        renew.searchParams.set('returnTo', '/auth/start' + (id ? '?reauth=' + encodeURIComponent(id) : url.searchParams.get('privacy') === 'on' ? '?privacy=on' : ''));
        return new Response(null, { status: 303, headers: {
          Location: renew.href, 'Cache-Control': 'no-store',
        } });
      }
      return identity;
    }
    if (identity.role === 'restricted' && dashboardRequest)
      return identity;
    return error(403, 'Access denied.');
  } catch {
    return error(503, 'Sign-in unavailable.');
  }
}
