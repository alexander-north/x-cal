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
import { renderAdminPage, type DashboardIdentity } from './ui/admin';
import { getSyncHealth } from './sync/health';
import { publicStatus } from './public-status';
import { NOTIFICATION_PATH, receiveNotification } from './sync/notifications';
import {
  authorizeRequest,
  accessSessionCookie,
  signOutOfAccess,
} from './access';

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    try {
      if (url.pathname === NOTIFICATION_PATH && request.method === 'POST')
        return await receiveNotification(request, env);
      const identity = await authorizeRequest(request, url, env);
      if (identity instanceof Response) return identity;
      if (
        url.pathname === '/auth/access-logout' &&
        request.method === 'POST'
      ) {
        return signOutOfAccess();
      }
      const display: DashboardIdentity | undefined = identity
        ? { email: identity.email }
        : undefined;
      const routed = await route(
        request, url, env, identity?.subject ?? '', display
      );
      const response = new Response(routed.body, routed);
      if (identity) {
        response.headers.set('Cache-Control', 'no-store');
        response.headers.set('Referrer-Policy', 'same-origin');
        if (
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
    return html(renderPrivacyPage(url.origin));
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
  if (path === ADMIN_PATH && method === 'GET') {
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
