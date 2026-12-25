import type { Env } from './types';
import { ADMIN_PATH, redirect, html } from './http';
import { accountAction } from './account-actions';
import { rulePage } from './ui/rule-page';
import { handleOAuthStart, handleOAuthCallback } from './calendar-oauth';
import { renderHomePage, renderPrivacyPage, renderLegalPage } from './ui/pages';
import { syncNextAccount } from './sync/engine';
import { verificationStatus } from './sync/verify';
import { checkAlerts } from './sync/alerts';
import {
  getAllAccounts,
  getRecentSyncLogs,
  getStats,
  getAccountDashboardStats,
  getSyncRepairCountsBySource,
} from './db/queries';
import {
  renderAdminPage,
  renderRestrictedPage,
  type DashboardIdentity,
} from './ui/admin';
import { getSyncHealth } from './sync/health';
import { publicStatus } from './public-status';
import { NOTIFICATION_PATH, receiveNotification } from './sync/notifications';
import {
  authorizeRequest,
  accessSessionCookie,
  signOutOfAccess,
} from './access';
import { authorizeXAuth } from './x-auth';
import { authMode, PREVIEW } from './auth-mode';

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    try {
      if (url.pathname === NOTIFICATION_PATH && request.method === 'POST')
        return await receiveNotification(request, env);
      const mode = authMode(env, url.pathname);
      if (mode === 'disabled') {
        return new Response('Sign-in unavailable.', {
          status: 503,
          headers: { 'Cache-Control': 'no-store' },
        });
      }
      const identity =
        mode === 'x-auth'
          ? await authorizeXAuth(request, url, env)
          : await authorizeRequest(request, url, env);
      if (identity instanceof Response) return identity;
      if (
        mode === 'access' &&
        url.pathname === '/auth/access-logout' &&
        request.method === 'POST'
      ) {
        return signOutOfAccess();
      }
      // Bind Calendar consent to this specific login, even for two owners.
      const subject =
        identity && 'issuer' in identity
          ? JSON.stringify([identity.issuer, identity.subject, identity.userId])
          : (identity?.subject ?? '');
      // Only pass the active provider's display fields into UI templates.
      const display: DashboardIdentity | undefined = !identity
        ? undefined
        : 'role' in identity
          ? {
              provider: 'x-auth',
              label: env.X_AUTH_DISPLAY_NAME || 'XAuth',
              loginUrl: new URL('/login', identity.issuer).href,
              email: identity.email,
              role: identity.role,
            }
          : { provider: 'access', email: identity.email };
      const routed =
        identity && 'role' in identity && identity.role === 'restricted'
          ? await restrictedDashboard(env.DB, identity.accountId, display!)
          : await route(request, url, env, subject, display);
      const response = new Response(routed.body, routed);
      if (identity) {
        response.headers.set('Cache-Control', 'no-store');
        response.headers.set('Referrer-Policy', 'same-origin');
        if (
          'token' in identity &&
          url.pathname === ADMIN_PATH &&
          request.method === 'GET' &&
          response.ok
        ) {
          response.headers.append('Set-Cookie', accessSessionCookie(identity));
        }
      }
      return response;
    } catch (err) {
      console.error('Unhandled error:', err);
      return new Response('Internal server error', { status: 500 });
    }
  },

  async scheduled(event: ScheduledEvent, env: Env): Promise<void> {
    console.log(`Cron sync triggered at ${new Date().toISOString()}`);
    try {
      await syncNextAccount(env);
    } catch (err) {
      console.error('Scheduled sync failed:', err);
      throw err;
    } finally {
      if (
        env.ALERT_WEBHOOK_URL &&
        Math.floor(event.scheduledTime / 60000) % 5 === 0
      ) {
        try {
          await checkAlerts(env);
        } catch {
          console.error(
            'Sync alert check failed. Check the webhook configuration.'
          );
        }
      }
    }
  },
};

// Restricted requests never enter the administrator router or fetch its data.
async function restrictedDashboard(
  db: D1Database,
  accountId: string,
  display: DashboardIdentity
): Promise<Response> {
  const account = await db
    .prepare(
      `
    SELECT email, last_success, (last_error IS NOT NULL OR target_error IS NOT NULL OR EXISTS (
      SELECT 1 FROM sync_repairs WHERE target_account_id = accounts.id AND last_error IS NOT NULL
    )) AS failed
    FROM accounts WHERE id = ? AND mode = 'active'
  `
    )
    .bind(accountId)
    .first<{ email: string; last_success: string | null; failed: number }>();
  if (!account) return new Response('Access denied.', { status: 403 });
  return html(
    renderRestrictedPage(
      account.email,
      account.last_success,
      !!account.failed,
      display
    )
  );
}

async function route(
  request: Request,
  url: URL,
  env: Env,
  adminSubject: string,
  display?: DashboardIdentity
): Promise<Response> {
  const path = url.pathname;
  const method = request.method;

  if (path === '/' && method === 'GET') {
    return html(renderHomePage(url.origin));
  }

  if (path === '/privacy' && method === 'GET') {
    return html(
      renderPrivacyPage(
        url.origin,
        env.X_AUTH_ENABLED === 'true' || env.X_AUTH_ENABLED === 'staged'
          ? env.X_AUTH_DISPLAY_NAME || 'XAuth'
          : undefined
      )
    );
  }

  if ((path === '/terms' || path === '/terms-of-service') && method === 'GET') {
    return html(
      renderLegalPage(
        'Terms of Service',
        [
          'xcal is a private calendar synchronization tool provided as-is, without warranties of uptime, accuracy, or fitness for a particular purpose.',
          'You may use xcal only with Google accounts and calendars that you own or are authorized to manage.',
          'You are responsible for reviewing calendar changes made through xcal and for disconnecting any account you no longer want synchronized.',
          'The operator may modify, suspend, or discontinue the service at any time.',
          'Your continued use of xcal means you accept these terms.',
        ],
        url.origin
      )
    );
  }

  if (path === '/terns' && method === 'GET') {
    return redirect(url.origin + '/terms');
  }

  if (path === '/admin/rules' || path.startsWith('/admin/rules/'))
    return rulePage(request, url, env, adminSubject, display);

  // Admin UI
  const preview = env.X_AUTH_ENABLED === 'staged' && path === PREVIEW;
  if ((path === ADMIN_PATH || preview) && method === 'GET') {
    const [
      accounts,
      logs,
      stats,
      accountStats,
      repairCounts,
      health,
      verification,
    ] = await Promise.all([
      getAllAccounts(env.DB),
      getRecentSyncLogs(env.DB),
      getStats(env.DB),
      getAccountDashboardStats(env.DB),
      getSyncRepairCountsBySource(env.DB),
      getSyncHealth(env),
      verificationStatus(env.DB),
    ]);
    return html(
      renderAdminPage(
        accounts,
        logs,
        stats,
        accountStats,
        repairCounts,
        health,
        preview
          ? 'preview'
          : env.X_AUTH_ENABLED === 'true'
            ? 'x-auth'
            : 'access',
        display,
        verification
      )
    );
  }

  // OAuth: start
  if (path === '/auth/start' && method === 'GET') {
    return handleOAuthStart(request, url, env, adminSubject);
  }

  // OAuth: callback
  if (path === '/auth/callback' && method === 'GET') {
    return handleOAuthCallback(request, url, env, adminSubject);
  }

  if (method === 'POST') return accountAction(request, url, env);

  // Health check
  if (path === '/status' && method === 'GET') return publicStatus(env);
  if (path === '/admin/status' && method === 'GET') {
    const health = await getSyncHealth(env);
    return Response.json(health, { status: health.ok ? 200 : 503 });
  }

  return new Response('Not found', { status: 404 });
}
