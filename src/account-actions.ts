import type { Env } from './types';
import { ADMIN_PATH, html, escapeHtml } from './http';
import { requestVerification, VerificationConflict } from './sync/verify';
import { CustomPrivacyError, setAccountPrivacy } from './sync/privacy';
import {
  syncNextAccount,
  syncAccountById,
  type SyncRunResult,
  AccountSyncNotFoundError,
  SyncLockHeldError,
  removeAccountSafely,
  purgeManagedEventsOnAccount,
} from './sync/engine';

interface ActionModalResponse {
  title: string;
  message: string;
  tone: 'success' | 'warning' | 'error' | 'info';
  details?: string[];
  actions?: Array<{
    label: string;
    action: 'close' | 'refresh';
  }>;
}

// Only authenticated, same-origin POSTs from the owner router reach this function.
export async function accountAction(
  request: Request,
  url: URL,
  env: Env
): Promise<Response> {
  const path = url.pathname;
  if (path === '/admin/verify' || path === '/admin/repair') {
    try {
      await requestVerification(env, path === '/admin/repair');
      return Response.redirect(url.origin + ADMIN_PATH, 303);
    } catch (e) {
      if (e instanceof VerificationConflict || e instanceof SyncLockHeldError)
        return html(
          `<p>${escapeHtml(e.message)}</p><a href="/admin">Back to calendars</a>`,
          { status: 409 }
        );
      throw e;
    }
  }

  // Manual scheduler turn
  if (path === '/sync/trigger') {
    await syncNextAccount(env);
    return Response.redirect(url.origin + ADMIN_PATH, 302);
  }

  const accountSyncMatch = path.match(
    /^\/accounts\/([^/]+)\/(sync|full-reset)$/
  );
  if (accountSyncMatch) {
    const fullResync = accountSyncMatch[2] === 'full-reset';
    try {
      const result = fullResync
        ? await syncAccountById(env, accountSyncMatch[1], { fullResync })
        : await syncAccountById(env, accountSyncMatch[1]);
      if (prefersJson(request)) {
        const payload = buildSyncActionResponse(result, { fullResync });
        return json(payload, {
          status: result.status === 'error' ? 500 : 200,
        });
      }
      return Response.redirect(url.origin + ADMIN_PATH, 302);
    } catch (err) {
      if (err instanceof AccountSyncNotFoundError) {
        if (prefersJson(request)) {
          return json(
            actionError(
              'Account not found',
              'The selected account no longer exists.'
            ),
            {
              status: 404,
            }
          );
        }
        return html(
          `<h1>Account not found</h1><a href="${ADMIN_PATH}">Back</a>`,
          {
            status: 404,
          }
        );
      }
      if (err instanceof SyncLockHeldError) {
        if (prefersJson(request)) {
          return json(actionError('Sync already in progress', 'Try again shortly.'), {
            status: 409,
          });
        }
        return html(
          `<h1>Sync already in progress</h1><p>Try again shortly.</p><a href="${ADMIN_PATH}">Back</a>`,
          {
            status: 409,
          }
        );
      }
      const msg = 'The operation failed. Check the dashboard before retrying.';
      if (prefersJson(request)) {
        return json(
          actionError(fullResync ? 'Full re-sync failed' : 'Sync failed', msg),
          {
            status: 500,
          }
        );
      }
      throw err;
    }
  }

  const accountPurgeMatch = path.match(/^\/accounts\/([^/]+)\/purge$/);
  if (accountPurgeMatch) {
    try {
      const result = await purgeManagedEventsOnAccount(
        env,
        accountPurgeMatch[1]
      );
      if (prefersJson(request)) {
        return json(buildPurgeModalResponse(result), {
          status: result.errors.length ? 500 : 200,
        });
      }
      return html(renderAccountPurgeResult(result, url.origin));
    } catch (err) {
      if (err instanceof AccountSyncNotFoundError) {
        if (prefersJson(request)) {
          return json(
            actionError(
              'Account not found',
              'The selected account no longer exists.'
            ),
            {
              status: 404,
            }
          );
        }
        return html(
          `<h1>Account not found</h1><a href="${ADMIN_PATH}">Back</a>`,
          {
            status: 404,
          }
        );
      }
      if (err instanceof SyncLockHeldError) {
        if (prefersJson(request)) {
          return json(actionError('Sync already in progress', 'Try again shortly.'), {
            status: 409,
          });
        }
        return html(
          `<h1>Sync already in progress</h1><p>Try again shortly.</p><a href="${ADMIN_PATH}">Back</a>`,
          {
            status: 409,
          }
        );
      }
      const msg = 'The operation failed. Check the dashboard before retrying.';
      if (prefersJson(request)) {
        return json(actionError('Purge failed', msg), {
          status: 500,
        });
      }
      return html(
        `<h1>Purge failed</h1><p>${escapeHtml(msg)}</p><a href="${ADMIN_PATH}">Back</a>`,
        { status: 500 }
      );
    }
  }

  const privacy = path.match(/^\/accounts\/([^/]+)\/privacy\/(on|off)$/);
  if (privacy) {
    try {
      await setAccountPrivacy(env, privacy[1], privacy[2] === 'on');
      return Response.redirect(url.origin + ADMIN_PATH, 303);
    } catch (error) {
      if (
        error instanceof SyncLockHeldError ||
        error instanceof AccountSyncNotFoundError ||
        error instanceof CustomPrivacyError
      )
        return html(
          `<p>${escapeHtml(error.message)}</p><a href="/admin">Back to accounts</a>`,
          {
            status: error instanceof AccountSyncNotFoundError ? 404 : 409,
          }
        );
      throw error;
    }
  }

  // Delete account
  const deleteMatch = path.match(/^\/accounts\/([^/]+)\/delete$/);
  if (deleteMatch) {
    try {
      const accountId = deleteMatch[1];
      const removal = await removeAccountSafely(env, accountId);
      if (prefersJson(request)) {
        return json({
          title: removal.complete
            ? 'Account removed'
            : 'Account removal queued',
          message: removal.complete
            ? 'The account and its associated x-cal busy blocks were removed.'
            : 'Background cleanup will finish removing this account. Its credentials and tracking are retained until cleanup succeeds.',
          tone: removal.errors.length
            ? 'error'
            : removal.complete
              ? 'success'
              : 'warning',
          details: removal.errors,
          actions: [
            { label: 'Refresh Dashboard', action: 'refresh' },
            { label: 'Close', action: 'close' },
          ],
        } satisfies ActionModalResponse);
      }
      return Response.redirect(url.origin + ADMIN_PATH, 302);
    } catch (err) {
      const msg = err instanceof SyncLockHeldError
        ? 'Another sync is in progress. Try again shortly.'
        : err instanceof AccountSyncNotFoundError
          ? 'Account not found.'
          : 'Removal failed. Check the dashboard before retrying.';
      if (prefersJson(request)) {
        return json(actionError('Remove failed', msg), {
          status:
            err instanceof SyncLockHeldError
              ? 409
              : err instanceof AccountSyncNotFoundError
                ? 404
                : 500,
        });
      }
      throw err;
    }
  }

  return new Response('Not found', { status: 404 });
}

function renderAccountPurgeResult(
  result: import('./sync/engine').AccountPurgeResult,
  origin: string
): string {
  const status = result.complete
    ? `<p style="color:#16a34a"><strong>Cleanup complete.</strong> Current and upcoming managed events were removed from ${escapeHtml(result.email)}. Background sync will rebuild the calendar.</p>`
    : result.errors.length
      ? `<p style="color:#dc2626"><strong>Cleanup had errors.</strong> ${escapeHtml(result.email)} remains queued. Review the errors below; background cleanup will retry.</p>`
      : `<p style="color:#ca8a04"><strong>Partial cleanup.</strong> Cleanup for ${escapeHtml(result.email)} will continue automatically in the background.</p>`;

  const errorList =
    result.errors.length > 0
      ? `<h3>Errors</h3><ul>${result.errors
          .map((e) => `<li>${escapeHtml(e)}</li>`)
          .join('')}</ul>`
      : '';

  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Purge result</title>
<style>body{font-family:system-ui,sans-serif;max-width:800px;margin:40px auto;padding:20px}</style>
</head><body>
<h1>Purge result</h1>
${status}
<ul>
  <li>Account: ${escapeHtml(result.email)}</li>
  <li>Managed events deleted in this request: ${result.deleted}</li>
</ul>
${errorList}
<p><a href="${origin}/admin">Back to dashboard</a></p>
</body></html>`;
}

function buildPurgeModalResponse(
  result: import('./sync/engine').AccountPurgeResult
): ActionModalResponse {
  const details = [
    `Account: ${result.email}`,
    `Managed events deleted in this request: ${result.deleted}`,
  ];

  if (result.errors.length > 0) {
    details.push(...result.errors.map((error) => `Error: ${error}`));
  }

  if (result.complete && result.errors.length === 0) {
    return {
      title: 'Cleanup complete',
      message: `Current and upcoming managed events were removed from ${result.email}. Background sync will rebuild them.`,
      tone: 'success',
      details,
      actions: [
        { label: 'Refresh Dashboard', action: 'refresh' },
        { label: 'Close', action: 'close' },
      ],
    };
  }

  if (!result.errors.length) {
    return {
      title: 'Partial cleanup',
      message: `Cleanup for ${result.email} is queued and will continue automatically in the background.`,
      tone: 'warning',
      details,
      actions: [
        { label: 'Refresh Dashboard', action: 'refresh' },
        { label: 'Close', action: 'close' },
      ],
    };
  }

  return {
    title: 'Cleanup had errors',
    message: `${result.email} remains queued for cleanup. Background cleanup will retry automatically.`,
    tone: 'error',
    details,
    actions: [
      { label: 'Refresh Dashboard', action: 'refresh' },
      { label: 'Close', action: 'close' },
    ],
  };
}

function buildSyncActionResponse(
  result: SyncRunResult,
  options: { fullResync?: boolean } = {}
): ActionModalResponse {
  const syncLabel = options.fullResync ? 'full re-sync' : 'sync';
  const details = [
    `Account: ${result.email}`,
    `Events found: ${result.eventsFound}`,
    `Busy blocks created across accounts: ${result.copiesCreated}`,
    `Busy blocks updated across accounts: ${result.copiesUpdated}`,
    `Busy blocks deleted across accounts: ${result.copiesDeleted}`,
    `Sync token advanced: ${result.tokenAdvanced ? 'yes' : 'no'}`,
    `Repairs remaining: ${result.repairsRemaining}`,
  ];

  if (result.errors.length > 0) {
    details.push(...result.errors.map((error) => `Error: ${error}`));
  }

  if (result.status === 'partial') {
    return {
      title: options.fullResync
        ? 'Full re-sync partially complete'
        : 'Sync partially complete',
      message: `The selected account has more scan or repair work queued. Pending repairs: ${result.repairsRemaining}.`,
      tone: 'warning',
      details,
      actions: [
        { label: 'Refresh Dashboard', action: 'refresh' },
        { label: 'Close', action: 'close' },
      ],
    };
  }

  if (result.status === 'error') {
    return {
      title: options.fullResync ? 'Full re-sync had errors' : 'Sync had errors',
      message: `The selected account did not finish its ${syncLabel}. Review the details and retry if needed.`,
      tone: 'error',
      details,
      actions: [
        { label: 'Refresh Dashboard', action: 'refresh' },
        { label: 'Close', action: 'close' },
      ],
    };
  }

  return {
    title: options.fullResync ? 'Full re-sync complete' : 'Sync complete',
    message: options.fullResync
      ? 'The selected account was reset and re-synced from Google.'
      : 'The selected account finished syncing.',
    tone: 'success',
    details,
    actions: [
      { label: 'Refresh Dashboard', action: 'refresh' },
      { label: 'Close', action: 'close' },
    ],
  };
}

function json(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    ...init,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...(init.headers ?? {}),
    },
  });
}

function prefersJson(request: Request): boolean {
  return request.headers.get('X-Requested-With') === 'fetch';
}

function actionError(title: string, message: string): ActionModalResponse {
  return {
    title,
    message,
    tone: 'error',
    actions: [
      { label: 'Refresh Dashboard', action: 'refresh' },
      { label: 'Close', action: 'close' },
    ],
  };
}
