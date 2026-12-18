import type { Env } from './types';

export const X_AUTH_BASE = '/api/xauth';
export const PREVIEW = X_AUTH_BASE + '/preview';
export const OAUTH_STATE_TTL_SECONDS = 10 * 60;

// In staging the two login methods protect disjoint routes. Never fall
// back to another credential when an assertion or a session fails.
export function authMode(env: Env, path: string): 'access' | 'x-auth' | 'disabled' {
  if (env.X_AUTH_ENABLED === 'true') return 'x-auth';
  if (env.X_AUTH_ENABLED === 'staged') {
    return path.startsWith(X_AUTH_BASE + '/') ? 'x-auth' : 'access';
  }
  if (env.X_AUTH_ISSUER !== undefined || env.X_AUTH_ORIGIN !== undefined || env.X_AUTH_SECONDARY_ORIGIN !== undefined ||
      (env.X_AUTH_ENABLED !== undefined && env.X_AUTH_ENABLED !== 'false')) {
    return 'disabled';
  }
  return 'access';
}
