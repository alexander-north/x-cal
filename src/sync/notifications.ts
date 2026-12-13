import type { AccountRow, Env } from '../types';
import { CalendarApiError, GOOGLE_TIMEOUT_MS } from '../google/calendar';
import { RunContext, BudgetExhaustedError, SyncLockHeldError } from './runtime';

export const PUSH_FALLBACK_MS = 15 * 60000;
export const POLL_INTERVAL_MS = 3 * 60000;
const RENEW_MARGIN_MS = 60 * 60000;
const CHANNEL_LIFETIME_MS = 24 * 60 * 60000;
export const NOTIFICATION_PATH = '/notifications/google';

export function notificationAddress(env: Env): string | null {
  if (!env.GOOGLE_NOTIFICATION_URL) return null;
  try {
    const u = new URL(env.GOOGLE_NOTIFICATION_URL);
    return u.protocol === 'https:' && !u.username && !u.password &&
      u.pathname === NOTIFICATION_PATH && !u.search && !u.hash ? u.href : null;
  } catch { return null; }
}
export function pollInterval(env: Env, a: AccountRow): number {
  return notificationAddress(env) && a.watch_address === notificationAddress(env) &&
    (a.watch_until ?? 0) > Date.now()
    ? PUSH_FALLBACK_MS : POLL_INTERVAL_MS;
}
async function hash(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), (v) => v.toString(16).padStart(2, '0')).join('');
}

// Runs under the normal sync lease, at most one registration attempt per turn.
// Old channels overlap until their bounded expiration; removed accounts cascade
// local channel deletion, so their callbacks cannot enqueue any calendar work.
export async function maintainChannels(ctx: RunContext, accounts: AccountRow[]) {
  const address = notificationAddress(ctx.env);
  if (!address || !ctx.canWork(12, 2)) return;
  const now = Date.now();
  const a = accounts.find(a => a.mode === 'active' &&
    (a.watch_retry_at ?? 0) <= now &&
    (a.watch_address !== address || (a.watch_until ?? 0) < now + RENEW_MARGIN_MS));
  if (!a) return;
  const id = crypto.randomUUID();
  const token = crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '');
  const expiry = now + CHANNEL_LIFETIME_MS;
  // Reserve the identity before the request: Google may send sync first. An
  // ambiguous registration only leaves a five-minute, untrusted pending row.
  await ctx.write([
    ctx.env.DB.prepare('DELETE FROM calendar_channels WHERE expires_at<=?').bind(now),
    ctx.env.DB.prepare('INSERT INTO calendar_channels(id,account_id,token_hash,address,expires_at) VALUES(?,?,?,?,?)')
      .bind(id, a.id, await hash(token), address, now + 5 * 60000),
    ctx.env.DB.prepare('UPDATE accounts SET watch_retry_at=? WHERE id=?').bind(now + 15 * 60000, a.id),
  ]);
  try {
    const access = await ctx.token(a);
    ctx.trackFetch();
    const response = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(a.calendar_id)}/events/watch`, {
      method: 'POST', signal: AbortSignal.timeout(GOOGLE_TIMEOUT_MS),
      headers: { Authorization: `Bearer ${access}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, type: 'web_hook', address, token, expiration: expiry }),
    });
    if (!response.ok) throw new CalendarApiError(response.status, `Channel registration failed (${response.status})`);
    const result = await response.json() as { id?: string; resourceId?: string; expiration?: string | number };
    const until = Math.min(expiry, Number(result.expiration));
    if (result.id !== id || !result.resourceId || !Number.isFinite(until) || until <= now)
      throw new Error('Invalid channel registration response');
    await ctx.write([
      ctx.env.DB.prepare('UPDATE calendar_channels SET resource_id=?,expires_at=? WHERE id=?')
        .bind(result.resourceId, until, id),
      ctx.env.DB.prepare(`UPDATE accounts SET watch_address=?,watch_error=NULL,next_poll=0,
        watch_until=MAX(CASE WHEN watch_address=? THEN watch_until ELSE 0 END,
          CASE WHEN EXISTS(SELECT 1 FROM calendar_channels WHERE id=? AND confirmed=1) THEN ? ELSE 0 END)
        WHERE id=?`).bind(address, address, id, until, a.id),
    ]);
    // Re-read persisted confirmation on the next turn; never assume delivery.
  } catch (error) {
    if (error instanceof BudgetExhaustedError || error instanceof SyncLockHeldError) throw error;
    if (ctx.dbLeft >= 3) await ctx.write([
      ctx.env.DB.prepare('UPDATE accounts SET watch_error=? WHERE id=?')
        .bind(error instanceof CalendarApiError ? `Channel registration failed (${error.status})` : 'Channel registration failed; polling continues', a.id),
    ]);
  }
}

// This is the only public POST exemption. Provider headers are not authority:
// a random channel secret, resource binding, configured address and expiry are.
export async function receiveNotification(request: Request, env: Env): Promise<Response> {
  const address = notificationAddress(env);
  if (!address) return new Response(null, { status: 404 });
  const id = request.headers.get('X-Goog-Channel-ID') ?? '';
  const token = request.headers.get('X-Goog-Channel-Token') ?? '';
  const resource = request.headers.get('X-Goog-Resource-ID') ?? '';
  const state = request.headers.get('X-Goog-Resource-State');
  if (!/^[a-f0-9-]{36}$/.test(id) || !/^[a-f0-9]{64}$/.test(token) || !resource || resource.length > 1024 ||
    !['sync', 'exists', 'not_exists'].includes(state ?? '')) return new Response(null, { status: 403 });
  const tokenHash = await hash(token);
  const now = Date.now();
  // Each statement repeats authorization; account removal/expiry between the
  // statements cannot grant authority. Duplicate notifications coalesce into
  // the same due source poll; sequence increments preserve in-flight changes.
  await env.DB.batch([
    env.DB.prepare(`UPDATE calendar_channels SET confirmed=1 WHERE id=? AND token_hash=? AND address=? AND expires_at>?
      AND (resource_id=? OR (resource_id IS NULL AND ?='sync'))
      AND account_id IN(SELECT id FROM accounts WHERE mode='active')`)
      .bind(id, tokenHash, address, now, resource, state),
    env.DB.prepare(`UPDATE accounts SET notification_seq=notification_seq+1,
      next_poll=MIN(next_poll,?),watch_address=?,watch_error=NULL,
      watch_until=MAX(CASE WHEN watch_address=? THEN watch_until ELSE 0 END,
        (SELECT expires_at FROM calendar_channels WHERE id=?))
      WHERE mode='active' AND id IN(SELECT account_id FROM calendar_channels
        WHERE id=? AND token_hash=? AND address=? AND resource_id=? AND expires_at>? AND confirmed=1)`)
      .bind(now + 10000, address, address, id, id, tokenHash, address, resource, now),
  ]);
  // Unknown/expired channels reveal no account existence and cause no writes.
  return new Response(null, { status: 204 });
}
