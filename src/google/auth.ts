import type { Env, AccountRow, GoogleTokenResponse } from '../types';
import { encrypt, decrypt } from '../crypto';
import { GOOGLE_TIMEOUT_MS } from './calendar';
import { updateAccountTokens } from '../db/queries';

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPES = 'https://www.googleapis.com/auth/calendar';
const LIMITED_SCOPES = [
  'https://www.googleapis.com/auth/calendar.events.owned',
  'https://www.googleapis.com/auth/calendar.calendars.readonly',
].join(' ');

export function getAuthUrl(
  env: Env,
  state: string,
  requestUrl: string
): string {
  const redirectUri = getRedirectUri(requestUrl);
  const params = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: env.GOOGLE_LIMITED_SCOPES === 'true' ? LIMITED_SCOPES : SCOPES,
    access_type: 'offline',
    prompt: 'consent',
    state,
  });
  return `${GOOGLE_AUTH_URL}?${params}`;
}

function getRedirectUri(requestUrl: string): string {
  const url = new URL(requestUrl);
  return `${url.origin}/auth/callback`;
}

export async function exchangeCodeForTokens(
  code: string,
  env: Env,
  requestUrl: string,
  onRequest?: () => void
): Promise<GoogleTokenResponse> {
  const redirectUri = getRedirectUri(requestUrl);
  onRequest?.();
  const resp = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    signal: AbortSignal.timeout(GOOGLE_TIMEOUT_MS),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    }),
  });
  if (!resp.ok) {
    throw new Error(
      `Token exchange failed: ${resp.status}. Please reconnect Google.`
    );
  }
  return resp.json();
}

export async function refreshAccessToken(
  account: AccountRow,
  env: Env,
  onRequest?: () => void
): Promise<{ accessToken: string; expiry: number }> {
  const refreshToken = await decrypt(account.refresh_token, env.ENCRYPTION_KEY);
  onRequest?.();
  const resp = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    signal: AbortSignal.timeout(GOOGLE_TIMEOUT_MS),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }),
  });
  if (!resp.ok) {
    const body = (await resp.json().catch(() => null)) as {
      error?: string;
      error_description?: string;
    } | null;
    // Preserve only the exact signal needed by the operator's deleted-account runbook.
    const reason =
      body?.error === 'invalid_grant'
        ? body.error_description === 'Account has been deleted'
          ? '{"error":"invalid_grant","error_description":"Account has been deleted"}'
          : 'invalid_grant. Reconnect Google.'
        : 'Google authorization unavailable.';
    throw new Error(
      `Token refresh failed for ${account.email}: ${resp.status} ${reason}`
    );
  }
  const data: GoogleTokenResponse = await resp.json();
  const expiry = Math.floor(Date.now() / 1000) + data.expires_in;
  const encryptedAccess = await encrypt(data.access_token, env.ENCRYPTION_KEY);

  await updateAccountTokens(env.DB, account.id, encryptedAccess, expiry);

  return { accessToken: data.access_token, expiry };
}

export async function getValidAccessToken(
  account: AccountRow,
  env: Env,
  onRequest?: () => void
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  // Refresh if within 5 minutes of expiry
  if (account.token_expiry > now + 300) {
    return decrypt(account.access_token, env.ENCRYPTION_KEY);
  }
  const { accessToken } = await refreshAccessToken(account, env, onRequest);
  return accessToken;
}

export async function getEmailFromToken(
  accessToken: string,
  onRequest?: () => void
): Promise<string> {
  onRequest?.();
  const resp = await fetch(
    'https://www.googleapis.com/calendar/v3/calendars/primary',
    {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(GOOGLE_TIMEOUT_MS),
    }
  );
  if (!resp.ok) {
    throw new Error(`Failed to get calendar info: ${resp.status}`);
  }
  const data: { id: string; summary: string } = await resp.json();
  return data.id; // primary calendar ID is the email
}
