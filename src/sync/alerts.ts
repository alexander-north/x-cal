import type { Env } from '../types';
import { getSyncHealth } from './health';

const INTERVAL = 5 * 60000;
const GRACE = 10 * 60000;

// Disabled unless an operator supplies a private HTTPS endpoint. The generic
// payload deliberately excludes account names, event data and provider errors.
export async function checkAlerts(env: Env) {
  if (!env.ALERT_WEBHOOK_URL) return;
  const url = new URL(env.ALERT_WEBHOOK_URL);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash)
    throw new Error('Invalid alert configuration');
  const now = Date.now();
  const health = await getSyncHealth(env);
  const db = env.DB;
  const state = await db
    .prepare('SELECT * FROM alert_state WHERE id=1')
    .first<{ since: number; notified: number; retry_at: number }>();
  if (!state) {
    if (!health.ok)
      await db
        .prepare('INSERT OR IGNORE INTO alert_state(id,since) VALUES(1,?)')
        .bind(now)
        .run();
    return;
  }
  if (state.retry_at > now) return;
  if (!state.notified && health.ok) {
    await db
      .prepare(
        'DELETE FROM alert_state WHERE id=1 AND since=? AND notified=0 AND retry_at<=?'
      )
      .bind(state.since, now)
      .run();
    return;
  }
  if (!health.ok && (state.notified || now - state.since < GRACE)) return;
  const claimed = await db
    .prepare(
      `UPDATE alert_state SET retry_at=? WHERE id=1
    AND since=? AND notified=? AND retry_at<=?`
    )
    .bind(now + INTERVAL, state.since, state.notified, now)
    .run();
  if (!claimed.meta.changes) return;
  const kind = health.ok ? 'recovered' : 'degraded';
  const response = await fetch(url.href, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      service: 'x-cal',
      status: kind,
      incident: state.since,
      text: health.ok
        ? 'x-cal is back within its sync targets.'
        : 'x-cal needs attention. Check the calendar dashboard.',
    }),
  });
  if (!response.ok) throw new Error('Alert delivery failed');
  if (health.ok)
    await db
      .prepare('DELETE FROM alert_state WHERE id=1 AND since=?')
      .bind(state.since)
      .run();
  else
    await db
      .prepare(
        'UPDATE alert_state SET notified=1,retry_at=0 WHERE id=1 AND since=?'
      )
      .bind(state.since)
      .run();
}
