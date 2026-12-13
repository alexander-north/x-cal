import type { Env } from './types';
import { getSyncHealth } from './sync/health';

// Keep failures fresh too; never serve a stale success when recomputation fails.
// Cache is bounded to 15s per binding/isolate and concurrent misses share work.
// Cloudflare response streams belong to the request that created them.
// Share only data and construct a fresh response within each request.
type PublicHealth = { ok: boolean; state: string; checkedAt: string };
const cache = new WeakMap<D1Database, { until: number; value: Promise<PublicHealth> }>();
export async function publicStatus(env: Env): Promise<Response> {
  const now = Date.now();
  let entry = cache.get(env.DB);
  if (!entry || now >= entry.until) {
    const value = (async () => {
      const health = await getSyncHealth(env);
      return { ok: health.ok, state: health.state, checkedAt: new Date(now).toISOString() };
    })();
    entry = { until: now + 15000, value };
    cache.set(env.DB, entry);
    const current = entry;
    void value.catch(() => { if (cache.get(env.DB) === current) cache.delete(env.DB); });
  }
  const health = await entry.value;
  const remaining = Math.max(0, Math.floor((entry.until - Date.now()) / 1000));
  return Response.json(health, {
    status: health.ok ? 200 : 503,
    headers: { 'Cache-Control': `public, max-age=${remaining}, s-maxage=${remaining}` },
  });
}
