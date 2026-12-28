import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createAuthClient } from '@x-auth/client';
import worker from '../src/index';
import { System } from './helpers/system';
import { createAccessFixture } from './helpers/access-fixture.mjs';

const origin = 'https://xcal-pilot.test';
const issuer = 'https://auth.example.test/api/auth';
const clientId = 'xcal-test';
let sys: System;
let keys: Awaited<ReturnType<typeof generateKeyPair>>;
let access: Awaited<ReturnType<typeof createAccessFixture>>;
let subject: string;
let nonce: string;
let calendarRedirects: string[];
let issuerDenied: boolean;
let profile: { email: string; email_verified: boolean };

beforeAll(async () => {
  keys = await generateKeyPair('RS256');
  access = await createAccessFixture();
});

function enroll(sub: string, account: string | null = null) {
  sys.sql.prepare(`INSERT INTO login_identities
    (issuer,subject,user_id,role,account_id,valid_from) VALUES (?,?,'primary',?,?,0)`)
    .run(issuer, sub, account ? 'restricted' : 'owner', account);
}

beforeEach(async () => {
  sys = new System();
  await sys.accounts(['home', 'business', 'work']);
  Object.assign(sys.env, access.env, {
    X_AUTH_ISSUER: issuer,
    X_AUTH_ENABLED: 'true',
    X_AUTH_ORIGIN: origin,
    X_AUTH_CLIENT_ID: clientId,
    X_AUTH_CLIENT_SECRET: 'synthetic',
    X_AUTH_SESSION_SECRET: Buffer.alloc(32, 7).toString('base64url'),
    GOOGLE_CLIENT_ID: 'calendar-only',
  });
  enroll('personal-login');
  enroll('business-login');
  enroll('work-login', 'work');
  calendarRedirects = [];
  issuerDenied = false;
  profile = { email: 'login@example.test', email_verified: true };
  vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit) => {
    const r = new Request(input, init);
    switch (r.url) {
      case access.certsUrl: return Response.json(access.jwks);
      case issuer + '/.well-known/openid-configuration':
        return Response.json({
          issuer, authorization_endpoint: issuer + '/authorize',
          token_endpoint: issuer + '/token', jwks_uri: issuer + '/jwks',
          id_token_signing_alg_values_supported: ['RS256'],
        });
      case issuer + '/jwks':
        return Response.json({ keys: [{ ...await exportJWK(keys.publicKey), kid: 'fixture', alg: 'RS256' }] });
      case issuer + '/token': {
        if (issuerDenied) return Response.json({ error: 'invalid_grant' }, { status: 400 });
        // All fixtures deliberately share a verified email.
        const token = await new SignJWT({ nonce, ...profile })
          .setProtectedHeader({ alg: 'RS256', kid: 'fixture' })
          .setIssuer(issuer).setAudience(clientId).setSubject(subject)
          .setIssuedAt().setExpirationTime('5m').sign(keys.privateKey);
        return Response.json({ access_token: 'fixture', token_type: 'Bearer', id_token: token });
      }
      case 'https://oauth2.googleapis.com/token':
        calendarRedirects.push(new URLSearchParams(await r.text()).get('redirect_uri')!);
        return Response.json({ access_token: 'new', expires_in: 3600 });
      case 'https://www.googleapis.com/calendar/v3/calendars/primary':
        return Response.json({ id: 'home@example.com' });
      default: throw new Error('Unexpected outbound request');
    }
  }));
});

afterEach(() => {
  sys.sql.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function visit(path: string, cookie = '', method = 'GET', headers = {}) {
  sys.resetBudget();
  return worker.fetch(new Request(new URL(path, origin), {
    method, headers: { Cookie: cookie, Origin: origin, ...headers },
  }), sys.env);
}

async function beginCallback(sub: string, wrongState = false, switchUrl?: string) {
  subject = sub;
  const start = await visit(switchUrl ?? '/api/xauth/login?returnTo=/admin');
  expect(start.status).toBe(303);
  const auth = new URL(start.headers.get('Location')!);
  expect(auth.searchParams.get('prompt')).toBe(switchUrl ? 'login' : null);
  expect(auth.searchParams.get('redirect_uri')).toBe(origin + '/api/xauth/callback');
  nonce = auth.searchParams.get('nonce')!;
  const state = wrongState ? 'wrong' : auth.searchParams.get('state');
  return {
    path: '/api/xauth/callback?code=fixture&state=' + state,
    cookie: start.headers.getSetCookie()[0].split(';')[0],
  };
}

async function callback(sub: string, wrongState = false, switchUrl?: string) {
  const { path, cookie } = await beginCallback(sub, wrongState, switchUrl);
  return visit(path, cookie);
}

async function login(sub: string) {
  const response = await callback(sub);
  expect(response.status).toBe(303);
  expect(response.headers.get('Location')).toBe(origin + '/admin');
  const cookie = response.headers.getSetCookie().find(c => c.startsWith('__Host-x-auth-session='))!;
  expect(cookie).toContain('Max-Age=28800');
  return cookie.split(';')[0];
}

it('sends old preview bookmarks to the protected dashboard after cutover', async () => {
  const legacy = 'CF_Authorization=' + access.token;
  const page = await visit('/api/xauth/preview?returnTo=https://other.test', legacy);
  expect(page.status).toBe(303);
  expect(page.headers.get('Location')).toBe(origin + '/admin');
  expect(page.headers.has('Set-Cookie')).toBe(false);
  expect((await visit('/admin', legacy)).headers.get('Location')).toBe(origin + '/api/xauth/login?returnTo=/admin');
  expect((await visit('/api/xauth/preview', legacy, 'POST')).status).toBe(401);
});

it('isolates staged read-only sign-in from Access and all calendar operations', async () => {
  sys.env.X_AUTH_ENABLED = 'staged';
  const preview = '/api/xauth/preview';
  const legacy = 'CF_Authorization=' + access.token;
  const start = await visit(preview, legacy);
  expect(start.headers.get('Location')).toBe(origin + '/api/xauth/login?returnTo=' + preview);
  const owner = await login('personal-login');
  const page = await visit(preview, owner);
  expect(page.status).toBe(200);
  const html = await page.text();
  expect(html).toContain('Owner · Read-only preview');
  expect(html).toContain('home@example.com');
  expect(html).toContain('Incoming privacy');
  expect(html).toContain('role="tooltip"');
  expect(html).toContain('href="/admin"');
  expect(html).toContain('Sign-in identities');
  expect(html).not.toContain('<button class="privacy"');
  expect(html).not.toMatch(/action="\/accounts|href="\/auth\/start/);
  expect(page.headers.get('Referrer-Policy')).toBe('same-origin');
  for (const path of ['/admin', '/admin/status', '/auth/start', '/auth/callback']) {
    expect((await visit(path, owner)).status).toBe(401);
  }
  for (const path of ['/accounts/home/delete', '/accounts/home/privacy/on', '/sync/trigger']) {
    expect((await visit(path, owner, 'POST')).status).toBe(401);
    expect((await visit('/api/xauth' + path, owner, 'POST')).status).toBe(404);
  }
  const admin = await (await visit('/admin', legacy)).text();
  expect(admin).toContain('/accounts/home/privacy/on');
  expect(admin).not.toContain('Switch account');
  const restricted = await visit(preview, await login('work-login'));
  expect(await restricted.text()).not.toMatch(/home@example\.com|Sign-in identities|Manage calendars|id="login-email"/);
  const google = await visit('/auth/start', legacy);
  expect(new URL(google.headers.get('Location')!).searchParams.get('redirect_uri')).toBe(origin + '/auth/callback');
});

it('shows only the active signed identity, even when both providers have sessions', async () => {
  sys.env.X_AUTH_ENABLED = 'staged';
  const both = 'CF_Authorization=' + access.token + '; ' + await login('business-login');
  const preview = await (await visit('/api/xauth/preview', both)).text();
  expect(preview).toContain('login@example.test');
  expect(preview).toContain('XAuth · Primary x-cal user · Owner');
  expect(preview).not.toMatch(/operator@example\.invalid|business-login/);
  const admin = await (await visit('/admin', both)).text();
  expect(admin).toContain('operator@example.invalid');
  expect(admin).toContain('Cloudflare Access');
  expect(admin).not.toMatch(/login@example\.test|Primary x-cal user|test-operator/);
  const other = await access.sign({ sub: 'second-subject', email: 'other@example.invalid' });
  const second = await (await visit('/admin', both, 'GET', {
    'Cf-Access-Jwt-Assertion': other,
  })).text();
  expect(second).toContain('other@example.invalid');
  expect(second).not.toContain('operator@example.invalid');
});

it('warns a restricted owner when Google refuses a copy on their calendar', async () => {
  const session = await login('work-login');
  const page = async () => (await visit('/admin', session)).text();
  sys.sql.exec(`INSERT INTO events(id,source_account_id,google_event_id,title,start_time,end_time,last_updated,hash)
      VALUES('e','home','g','Private title','','','','h');
    INSERT INTO sync_repairs(id,source_account_id,event_id,target_account_id,action,created_at,updated_at)
      VALUES('r','home','e','work','upsert','','')`);
  expect(await page()).not.toContain('reported a problem');
  sys.sql.exec("UPDATE sync_repairs SET last_error='Refused: Private title'");
  expect(await page()).toContain('reported a problem');
  expect(await page()).not.toContain('Private title');
});

it('escapes display claims and never fills an absent email from a calendar', async () => {
  profile = { email: '<img src=x>@example.test', email_verified: true };
  const page = await (await visit('/admin', await login('work-login'))).text();
  expect(page).toContain('&lt;img src=x&gt;@example.test');
  expect(page).not.toContain('<img src=x>');
  expect(page).toContain('XAuth · Primary x-cal user · Restricted');
  profile = { email: 'untrusted@example.test', email_verified: false };
  const restricted = await (await visit('/admin', await login('work-login'))).text();
  expect(restricted).toContain('Email unavailable');
  expect(restricted).not.toContain('untrusted@example.test');
  expect(restricted.split('</header>')[0]).not.toContain('work@example.com');
  sys.env.X_AUTH_ENABLED = 'staged';
  const missing = await access.sign({ email: undefined });
  const legacy = await (await visit('/admin', 'CF_Authorization=' + missing)).text();
  expect(legacy).toContain('Email unavailable');
  expect(legacy).not.toContain('test-operator');
});

it('requires unambiguous enrollment and prevents in-place privilege changes', () => {
  expect(() => enroll('personal-login', 'work')).toThrow(/UNIQUE/);
  expect(() => enroll('other', 'missing')).toThrow(/FOREIGN KEY/);
  expect(() => sys.sql.exec("UPDATE login_identities SET role='owner',account_id=NULL WHERE subject='work-login'"))
    .toThrow(/Revoke and enroll/);
  expect(() => sys.sql.prepare(`INSERT INTO login_identities(issuer,subject,user_id,role)
    VALUES (?, 'other', 'primary', 'restricted')`).run(issuer)).toThrow(/CHECK/);
});

it('maps distinct subjects to the same workspace while retaining the active identity', async () => {
  const start = await visit('/admin');
  expect(start.headers.get('location')).toBe(origin + '/api/xauth/login?returnTo=/admin');
  for (const sub of ['personal-login', 'business-login']) {
    const page = await visit('/admin', await login(sub));
    expect(page.status).toBe(200);
    expect(page.headers.get('Referrer-Policy')).toBe('same-origin');
    expect(page.headers.has('Set-Cookie')).toBe(false);
    const body = await page.text();
    expect(body).toContain('home@example.com');
    expect(body).toContain('work@example.com');
    expect(body).toContain('/api/xauth/logout');
    expect(body).toContain('Switch account');
  }
});

it('clears the previous session before choosing another login and reapplies its permissions', async () => {
  const owner = await login('personal-login');
  const path = '/api/xauth/logout?switch=1';
  expect((await visit(path, owner)).status).toBe(405);
  const crossSite = await visit(path, owner, 'POST', { Origin: 'https://other.test' });
  expect(crossSite.status).toBe(403);
  expect(crossSite.headers.has('Set-Cookie')).toBe(false);

  async function switchTo(cookie: string, next: string) {
    const clear = await visit(path, cookie, 'POST');
    expect(clear.status).toBe(303);
    expect(clear.headers.getSetCookie()).toHaveLength(2);
    expect(clear.headers.getSetCookie().every(c => c.includes('Max-Age=0'))).toBe(true);
    expect(clear.headers.get('Location')).toBe(origin + '/api/xauth/login?prompt=login&returnTo=/admin');
    return callback(next, false, clear.headers.get('Location')!);
  }
  const switched = await switchTo(owner, 'work-login');
  expect(switched.status).toBe(303);
  const work = switched.headers.getSetCookie().find(c => c.startsWith('__Host-x-auth-session='))!.split(';')[0];
  expect((await visit('/admin/status', work)).status).toBe(403);
  const body = await (await visit('/admin', work)).text();
  expect(body).toContain('Switch account');
  expect(body).not.toContain('home@example.com');
  const denied = await switchTo(work, 'unrelated');
  expect(denied.status).toBe(403);
  expect(denied.headers.get('Set-Cookie')).not.toContain('__Host-x-auth-session=');
});

it('returns only the assigned calendar status and rejects direct privileged requests', async () => {
  sys.sql.exec("UPDATE accounts SET last_error='sensitive log information' WHERE id='work'");
  const cookie = await login('work-login');
  const page = await visit('/admin?account=home', cookie);
  expect(page.status).toBe(200);
  expect(page.headers.get('Cache-Control')).toBe('no-store');
  expect(page.headers.get('Referrer-Policy')).toBe('same-origin');
  const html = await page.text();
  expect(html).toContain('work@example.com');
  expect(html).toContain('/api/xauth/logout');
  expect(html).not.toMatch(/home@example|business@example|sensitive log|Sync Log|auth\/start|\/accounts\//);
  for (const path of ['/admin/rules', '/admin/status', '/auth/start?reauth=work', '/auth/callback', '/future-route']) {
    expect((await visit(path, cookie)).status).toBe(403);
  }
  for (const path of ['/admin/rules/preview', '/admin/rules/apply', '/admin/verify', '/admin/repair', '/sync/trigger', '/accounts/work/sync', '/accounts/work/full-reset',
    '/accounts/home/delete', '/accounts/home/purge', '/accounts/work/privacy/off']) {
    expect((await visit(path, cookie, 'POST', { 'Cf-Access-Jwt-Assertion': access.token })).status).toBe(403);
  }
  sys.sql.exec("DELETE FROM accounts WHERE id='work'");
  expect((await visit('/admin', cookie)).status).toBe(403);
  expect(sys.sql.prepare('SELECT COUNT(*) n FROM login_identities').get()?.n).toBe(2);
});

it('issues no session for unrelated, denied or unverifiable identities', async () => {
  sys.sql.exec("INSERT INTO login_identities VALUES ('https://other.test','stranger','primary','owner',NULL,0)");
  const unrelated = await callback('stranger');
  expect(unrelated.status).toBe(403);
  expect(await unrelated.text()).toContain('/api/xauth/logout?switch=1');
  const invalid = await callback('personal-login', true);
  issuerDenied = true;
  const denied = await callback('personal-login');
  issuerDenied = false;
  sys.failSql = sql => sql.includes('login_identities');
  const unavailable = await callback('personal-login');
  for (const response of [unrelated, invalid, denied, unavailable]) {
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.headers.get('Set-Cookie') ?? '').not.toContain('__Host-x-auth-session=');
  }
});

it.each(['reviewer_', 'reviewer_demo', 'reviewer_arbitrary.suffix-42'])(
  'denies reserved XAuth subject %s before consulting a local owner mapping',
  async sub => {
    enroll(sub);
    const response = await callback(sub);
    expect(response.status).toBe(403);
    expect(sys.dbCalls).toBe(0);
    expect(response.headers.getSetCookie().some(c => c.startsWith('__Host-x-auth-session='))).toBe(false);
  }
);

it('denies an existing reserved XAuth session before loading restricted permissions', async () => {
  const sub = 'reviewer_previous';
  enroll(sub, 'work');
  // Model a session issued before the app enforced the reserved namespace.
  const previousClient = createAuthClient({
    ISSUER: issuer, APP_ORIGIN: origin, CLIENT_ID: clientId,
    CLIENT_SECRET: sys.env.X_AUTH_CLIENT_SECRET!,
    SESSION_SECRET: sys.env.X_AUTH_SESSION_SECRET!,
  }, { basePath: '/api/xauth', sessionMaxAge: 8 * 60 * 60 });
  const { path, cookie } = await beginCallback(sub);
  const issued = await previousClient.handle(new Request(origin + path, { headers: { Cookie: cookie } }));
  expect(issued?.status).toBe(303);
  const session = issued!.headers.getSetCookie().find(c => c.startsWith('__Host-x-auth-session='))!.split(';')[0];
  const response = await visit('/admin', session);
  expect(response.status).toBe(403);
  expect(sys.dbCalls).toBe(0);
});

it('preserves subjects outside the exact reserved XAuth prefix', async () => {
  for (const sub of ['reviewer', 'reviewer-name', 'member_reviewer_demo']) {
    enroll(sub);
    expect((await visit('/admin', await login(sub))).status).toBe(200);
  }
});

it('denies revoked sessions, including after re-enrollment with different permissions', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const cookie = await login('work-login');
  sys.sql.exec("DELETE FROM login_identities WHERE subject='work-login'");
  expect((await visit('/admin', cookie)).status).toBe(403);
  sys.sql.prepare(`INSERT INTO login_identities(issuer,subject,user_id,role)
    VALUES (?,'work-login','primary','owner')`).run(issuer);
  vi.setSystemTime(Date.now() + 5000);
  expect((await visit('/admin', cookie)).status).toBe(403);
  expect((await visit('/admin', await login('work-login'))).status).toBe(200);
});

it('bounds central revocation lag, verifies logout origin and expires copied cookies', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const cookie = await login('personal-login');
  issuerDenied = true;
  expect((await callback('personal-login')).status).toBe(400);
  expect((await visit('/admin', cookie)).status).toBe(200);
  for (const path of ['/api/xauth/logout', '/accounts/home/delete']) {
    expect((await visit(path, cookie, 'POST', { Origin: 'https://other.test' })).status).toBe(403);
  }
  expect((await visit('/api/xauth/logout', cookie)).status).toBe(405);
  const logout = await visit('/api/xauth/logout', cookie, 'POST');
  expect(logout.status).toBe(303);
  expect(logout.headers.get('Location')).toBe(origin + '/');
  expect(logout.headers.getSetCookie().some(c => c.startsWith('__Host-x-auth-session=;') && c.includes('Max-Age=0'))).toBe(true);
  vi.setSystemTime(Date.now() + 28_799_000);
  const beforeExpiry = await visit('/admin', cookie);
  expect(beforeExpiry.status).toBe(200);
  expect(beforeExpiry.headers.has('Set-Cookie')).toBe(false);
  vi.setSystemTime(Date.now() + 1000);
  expect((await visit('/admin/status', cookie)).status).toBe(401);
});

it('keeps Access isolated and fails closed on rollback, wrong origin or incomplete configuration', async () => {
  const cookie = await login('personal-login');
  expect((await visit('/admin/status', 'CF_Authorization=' + access.token)).status).toBe(401);
  expect((await visit('https://wrong.test/admin', cookie)).status).toBe(503);
  sys.env.X_AUTH_SESSION_SECRET = Buffer.alloc(32, 9).toString('base64url');
  expect((await visit('/admin/status', cookie)).status).toBe(401);
  delete sys.env.X_AUTH_CLIENT_SECRET;
  expect((await visit('/admin', cookie)).status).toBe(503);
  sys.env.X_AUTH_ENABLED = 'false';
  expect((await visit('/admin', 'CF_Authorization=' + access.token)).status).toBe(503);
  delete sys.env.X_AUTH_ORIGIN;
  delete sys.env.X_AUTH_ISSUER;
  expect((await visit('/admin', cookie)).status).toBe(401);
  expect((await visit('/admin', 'CF_Authorization=' + access.token)).status).toBe(200);
});

it('keeps Calendar consent separate and binds reauthorization to the initiating subject', async () => {
  const owner = await login('personal-login');
  const other = await login('business-login');
  const start = await visit('/auth/start?reauth=home', owner);
  const google = new URL(start.headers.get('Location')!);
  expect(google.searchParams.get('client_id')).toBe('calendar-only');
  expect(google.searchParams.get('redirect_uri')).toBe(origin + '/auth/callback');
  const state = start.headers.getSetCookie()[0].split(';')[0];
  const query = '?code=fixture&state=' + google.searchParams.get('state');
  expect((await visit('/api/xauth/callback' + query, owner + '; ' + state)).status).toBe(400);
  const path = '/auth/callback' + query;
  expect((await visit(path, other + '; ' + state)).status).toBe(400);
  expect(calendarRedirects).toEqual([]);
  // The real callback also ends the waits left by the revoked sign-in.
  sys.sql.exec(`UPDATE accounts SET last_error='invalid_grant',target_error='401',target_retry=${Date.now() + 200000},
    next_poll=9999999999999`);
  expect((await visit(path, owner + '; ' + state)).status).toBe(302);
  const waiting = (id: string) => ({ ...sys.sql.prepare(
    'SELECT last_error,target_error,target_retry>0 AS paused,next_poll>0 AS idle FROM accounts WHERE id=?').get(id) });
  expect(waiting('home')).toEqual({ last_error: null, target_error: null, paused: 0, idle: 0 });
  expect(waiting('work')).toEqual({ last_error: 'invalid_grant', target_error: '401', paused: 1, idle: 1 });
  expect(calendarRedirects).toEqual([origin + '/auth/callback']);
  expect(sys.sql.prepare("SELECT refresh_token FROM accounts WHERE id='home'").get()?.refresh_token).toBe('unused');
});

it('signs out of Access only on a verified same-origin POST and clears the sibling cookie', async () => {
  sys.env.X_AUTH_ENABLED = 'staged';
  const accessCookie = '__Host-xcal_access=' + access.token;
  const path = '/auth/access-logout';
  const html = await (await visit('/admin', accessCookie)).text();
  expect(html).toContain('action="/auth/access-logout"');
  expect(html).toContain('all your Access applications');
  expect((await visit(path, accessCookie)).status).toBe(404);
  expect((await visit(path, '', 'POST')).status).toBe(401);
  expect((await visit(path, accessCookie, 'POST', { Origin: 'https://other.test' })).status).toBe(403);
  const logout = await visit(path, accessCookie, 'POST');
  expect(logout.status).toBe(303);
  expect(logout.headers.get('Location')).toBe('/cdn-cgi/access/logout');
  expect(logout.headers.getSetCookie()).toEqual([
    '__Host-xcal_access=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0',
  ]);
  sys.env.X_AUTH_ENABLED = 'true';
  expect((await visit(path, await login('personal-login'), 'POST')).status).toBe(404);
});

it('renews a short XAuth session before Calendar consent without extending ordinary requests', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const cookie = await login('personal-login');
  const restricted = await login('work-login');
  vi.setSystemTime(Date.now() + (8 * 60 - 10) * 60_000);
  expect((await visit('/admin', cookie)).headers.has('Set-Cookie')).toBe(false);
  expect((await visit('/auth/start', restricted)).status).toBe(403);
  for (const path of ['/auth/start', '/auth/start?privacy=on', '/auth/start?reauth=home']) {
    const result = await visit(path + (path.includes('?') ? '&' : '?') + 'returnTo=https://other.test', cookie);
    expect(result.status).toBe(303);
    expect(result.headers.has('Set-Cookie')).toBe(false);
    const renew = new URL(result.headers.get('Location')!);
    expect(renew.origin + renew.pathname).toBe(origin + '/api/xauth/login');
    expect(renew.searchParams.get('returnTo')).toBe(path);
  }
  const renewed = await login('personal-login');
  expect((await visit('/auth/start?reauth=home', renewed)).status).toBe(302);
  vi.setSystemTime(Date.now() + 10 * 60_000);
  expect((await visit('/auth/callback?code=stale', cookie)).status).toBe(401);
  expect(calendarRedirects).toEqual([]);
});

it('isolates both dashboard sessions and Calendar consent while sharing owner enrollment', async () => {
  const alternate = 'https://second.test';
  const owner = await login('personal-login');
  const at = (path: string, cookie = '') =>
    visit(alternate + path, cookie, 'GET', { Origin: alternate });
  expect((await at('/admin')).status).toBe(503);
  sys.env.X_AUTH_SECONDARY_ORIGIN = alternate;
  expect((await visit('/admin', owner)).status).toBe(200);
  expect((await at('/admin/status', owner)).status).toBe(401);
  expect((await visit('https://second.test.invalid/admin')).status).toBe(503);
  const start = await at('/api/xauth/login?returnTo=/admin');
  const auth = new URL(start.headers.get('Location')!);
  expect(auth.searchParams.get('redirect_uri')).toBe(alternate + '/api/xauth/callback');
  nonce = auth.searchParams.get('nonce')!;
  const tx = start.headers.getSetCookie()[0].split(';')[0];
  const path = '/api/xauth/callback?code=fixture&state=' + auth.searchParams.get('state');
  expect((await visit(path, tx)).status).toBe(400);
  const result = await at(path, tx);
  expect(result.headers.get('Location')).toBe(alternate + '/admin');
  const second = result.headers.getSetCookie()
    .find(c => c.startsWith('__Host-x-auth-session='))!.split(';')[0];
  expect((await visit('/admin/status', second)).status).toBe(401);
  expect((await at('/admin', second)).status).toBe(200);
  expect((await visit(alternate + '/api/xauth/logout', second, 'POST')).status).toBe(403);
  const google = await at('/auth/start?reauth=home', second);
  const target = new URL(google.headers.get('Location')!);
  expect(target.searchParams.get('redirect_uri')).toBe(alternate + '/auth/callback');
  const state = google.headers.getSetCookie()[0].split(';')[0];
  const reply = '/auth/callback?code=fixture&state=' + target.searchParams.get('state');
  expect((await visit(reply, owner + '; ' + state)).status).toBe(400);
  expect(calendarRedirects).toEqual([]);
  expect((await at(reply, second + '; ' + state)).status).toBe(302);
  expect(calendarRedirects).toEqual([alternate + '/auth/callback']);
  sys.sql.exec("DELETE FROM login_identities WHERE subject='personal-login'");
  expect((await at('/admin', second)).status).toBe(403);
  expect((await visit('/admin', owner)).status).toBe(403);
  delete sys.env.X_AUTH_ORIGIN;
  expect((await at('/admin')).status).toBe(503);
  sys.env.X_AUTH_ENABLED = 'false';
  expect((await at('/admin', 'CF_Authorization=' + access.token)).status).toBe(503);
});

it('rejects missing, insecure or ambiguous issuer configuration', async () => {
  for (const value of [undefined, 'http://auth.test/', 'invalid', issuer + '?foo=1', issuer + '#foo']) {
    sys.env.X_AUTH_ISSUER = value;
    expect((await visit('/admin')).status).toBe(503);
  }
});

it('escapes provider branding and ties the login link to the configured issuer', async () => {
  sys.env.X_AUTH_DISPLAY_NAME = 'Example <Accounts>';
  const cookie = await login('personal-login');
  const page = await (await visit('/admin', cookie)).text();
  expect(page).toContain('Example &lt;Accounts&gt;');
  expect(page).toContain('href="https://auth.example.test/login"');
  expect(page).not.toContain('Example <Accounts>');
  sys.env.X_AUTH_ISSUER = 'https://other.test/api/auth';
  expect((await visit('/admin/status', cookie)).status).toBe(401);
});
