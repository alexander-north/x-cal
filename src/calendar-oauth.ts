import type { Env, AccountRow } from './types';
import {
  getAuthUrl,
  exchangeCodeForTokens,
  getEmailFromToken,
} from './google/auth';
import { encrypt, decrypt } from './crypto';
import { getAccount, getAccountByEmail, insertAccount } from './db/queries';
import { ADMIN_PATH, escapeHtml, html, redirect } from './http';
import { OAUTH_STATE_TTL_SECONDS } from './auth-mode';

const OAUTH_STATE_COOKIE = 'xcal_oauth_state';

interface OAuthState {
  origin?: string;
  adminSubject: string;
  nonce: string;
  mode: 'new' | 'reauth';
  accountId: string | null;
  incomingPrivacy?: boolean;
  expiresAt: number;
}

export async function handleOAuthStart(
  request: Request,
  url: URL,
  env: Env,
  adminSubject: string
): Promise<Response> {
  const reauth = url.searchParams.get('reauth');
  let accountId: string | null = null;
  let mode: OAuthState['mode'] = 'new';

  if (reauth) {
    const account = await getAccount(env.DB, reauth);
    if (!account) {
      return html(`<h1>Unknown account</h1><a href="${ADMIN_PATH}">Back</a>`, {
        status: 404,
      });
    }
    mode = 'reauth';
    accountId = account.id;
  }

  const oauthState: OAuthState = {
    origin: url.origin,
    adminSubject,
    nonce: crypto.randomUUID(),
    mode,
    accountId,
    incomingPrivacy: mode === 'new' && url.searchParams.get('privacy') === 'on',
    expiresAt: Date.now() + OAUTH_STATE_TTL_SECONDS * 1000,
  };
  const cookieValue = await encrypt(
    JSON.stringify(oauthState),
    env.ENCRYPTION_KEY
  );
  const authUrl = getAuthUrl(env, oauthState.nonce, request.url);

  return redirect(authUrl, {
    'Set-Cookie': serializeCookie(OAUTH_STATE_COOKIE, cookieValue, request, {
      maxAge: OAUTH_STATE_TTL_SECONDS,
    }),
  });
}

export async function handleOAuthCallback(
  request: Request,
  url: URL,
  env: Env,
  adminSubject: string
): Promise<Response> {
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const error = url.searchParams.get('error');
  const clearStateCookie = serializeCookie(OAUTH_STATE_COOKIE, '', request, {
    maxAge: 0,
  });
  const oauthState = await readOAuthState(request, env);

  if (error) {
    return html(
      `<h1>OAuth Error</h1><p>${escapeHtml(error)}</p><a href="${ADMIN_PATH}">Back</a>`,
      {
        status: 400,
        headers: { 'Set-Cookie': clearStateCookie },
      }
    );
  }
  if (!code) {
    return html(`<h1>Missing code</h1><a href="${ADMIN_PATH}">Back</a>`, {
      status: 400,
      headers: { 'Set-Cookie': clearStateCookie },
    });
  }
  if (
    !state ||
    !oauthState ||
    // In-flight single-host states may finish only at the original origin.
    (oauthState.origin ?? env.X_AUTH_ORIGIN ?? url.origin) !== url.origin ||
    oauthState.adminSubject !== adminSubject ||
    oauthState.expiresAt < Date.now() ||
    oauthState.nonce !== state
  ) {
    return html(
      `<h1>Invalid OAuth state</h1><a href="${ADMIN_PATH}">Back</a>`,
      {
        status: 400,
        headers: { 'Set-Cookie': clearStateCookie },
      }
    );
  }

  const tokens = await exchangeCodeForTokens(code, env, url.toString());
  const email = await getEmailFromToken(tokens.access_token);
  const expiry = Math.floor(Date.now() / 1000) + tokens.expires_in;

  const encryptedAccess = await encrypt(
    tokens.access_token,
    env.ENCRYPTION_KEY
  );
  const reauthTarget =
    oauthState.mode === 'reauth' && oauthState.accountId
      ? await getAccount(env.DB, oauthState.accountId)
      : null;

  if (oauthState.mode === 'reauth' && oauthState.accountId && !reauthTarget) {
    return html(
      `<h1>Unknown re-auth target</h1><a href="${ADMIN_PATH}">Back</a>`,
      {
        status: 400,
        headers: { 'Set-Cookie': clearStateCookie },
      }
    );
  }

  if (reauthTarget && reauthTarget.email !== email) {
    return html(
      `<h1>OAuth account mismatch</h1><a href="${ADMIN_PATH}">Back</a>`,
      {
        status: 400,
        headers: { 'Set-Cookie': clearStateCookie },
      }
    );
  }

  const existing = reauthTarget ?? (await getAccountByEmail(env.DB, email));
  if (!tokens.refresh_token && !existing) {
    return html(
      `<h1>Missing refresh token</h1><p>Google did not return an offline token for this account.</p><a href="${ADMIN_PATH}">Back</a>`,
      {
        status: 400,
        headers: { 'Set-Cookie': clearStateCookie },
      }
    );
  }

  const encryptedRefresh = tokens.refresh_token
    ? await encrypt(tokens.refresh_token, env.ENCRYPTION_KEY)
    : existing!.refresh_token;

  if (existing) {
    // Update tokens
    await env.DB.prepare(
      'UPDATE accounts SET access_token = ?, refresh_token = ?, token_expiry = ? WHERE id = ?'
    )
      .bind(encryptedAccess, encryptedRefresh, expiry, existing.id)
      .run();
  } else {
    const account: AccountRow = {
      id: crypto.randomUUID(),
      email,
      access_token: encryptedAccess,
      refresh_token: encryptedRefresh,
      token_expiry: expiry,
      privacy_mode: Number(!!oauthState.incomingPrivacy),
      calendar_id: email, // primary calendar ID = email
      sync_token: null,
      added_at: Math.floor(Date.now() / 1000),
    };
    await insertAccount(env.DB, account);
  }

  return redirect(url.origin + ADMIN_PATH, {
    'Set-Cookie': clearStateCookie,
  });
}

async function readOAuthState(
  request: Request,
  env: Env
): Promise<OAuthState | null> {
  const cookies = parseCookies(request.headers.get('Cookie'));
  const encrypted = cookies.get(OAUTH_STATE_COOKIE);
  if (!encrypted) return null;

  try {
    return JSON.parse(
      await decrypt(encrypted, env.ENCRYPTION_KEY)
    ) as OAuthState;
  } catch {
    return null;
  }
}

function parseCookies(cookieHeader: string | null): Map<string, string> {
  const cookies = new Map<string, string>();
  if (!cookieHeader) return cookies;

  for (const part of cookieHeader.split(';')) {
    const [rawName, ...rawValue] = part.trim().split('=');
    if (!rawName || rawValue.length === 0) continue;
    cookies.set(rawName, decodeURIComponent(rawValue.join('=')));
  }

  return cookies;
}

function serializeCookie(
  name: string,
  value: string,
  request: Request,
  options: { maxAge: number }
): string {
  const secure = new URL(request.url).protocol === 'https:';
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${options.maxAge}`,
  ];

  if (secure) {
    parts.push('Secure');
  }

  return parts.join('; ');
}
