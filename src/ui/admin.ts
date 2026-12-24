import { displayScript, actionScript } from './dashboard-scripts';
import { escapeHtml } from '../http';
import type {
  AccountRow,
  SyncLogRow,
  Activity,
  AccountDashboardStats,
  SyncRepairCountRow,
} from '../types';

import type { Verification } from '../sync/verify';
import { dashboardStyles } from './dashboard-styles';

export type DashboardIdentity =
  | { provider: 'access'; email?: string }
  | { provider: 'x-auth'; label: string; loginUrl: string; email?: string; role: 'owner' | 'restricted' };

const paths = {
  calendar:
    'M5 5h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2M7 3v4m10-4v4M3 10h18M7 14h2m3 0h2m-7 3h2',
  check: 'M4 12l5 5L20 6',
  sync: 'M20 11a8 8 0 0 0-14-4L3 10m0-6v6h6m-5 3a8 8 0 0 0 14 4l3-3m0 6v-6h-6',
  add: 'M12 4v16M4 12h16',
  logout: 'M10 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h5m6-14 5 5-5 5M9 12h12',
  switch: 'M4 8h16l-4-4m4 12H4l4 4',
  down: 'M6 9l6 6 6-6',
  person:
    'M12 3a4 4 0 1 0 0 8 4 4 0 1 0 0-8M4 21v-2a5 5 0 0 1 5-5h6a5 5 0 0 1 5 5v2',
  light:
    'M12 8a4 4 0 1 0 0 8 4 4 0 1 0 0-8M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5',
  dark: 'M20 15A9 9 0 0 1 9 4a9 9 0 1 0 11 11Z',
  auto: 'M3 4h18v13H3zM12 17v3m-4 0h8',
  info: 'M12 2a10 10 0 1 0 0 20 10 10 0 1 0 0-20M12 11v5m0-9v.25',
  link: 'M10 13a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1 1m2 7a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1-1',
  trash: 'M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7',
  remove: 'M5 5l14 14M5 19 19 5',
  clock: 'M12 3a9 9 0 1 0 0 18 9 9 0 1 0 0-18M12 7v5l3 2',
};

function icon(name: keyof typeof paths, size = 16): string {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${paths[name]}"/></svg>`;
}

function identityBar(identity: DashboardIdentity): string {
  const access = identity.provider === 'access';
  const source = access
    ? 'Cloudflare Access'
    : `${escapeHtml(identity.label)} · Primary x-cal user · ${identity.role === 'owner' ? 'Owner' : 'Restricted'}`;
  return `<div class="identity" aria-label="Signed-in identity">
    <div><strong><bdi>${escapeHtml(identity.email || 'Email unavailable')}</bdi></strong>
    <small>${source}</small></div>
    ${
      access
        ? `<form method="post" action="/auth/access-logout"
      onsubmit="return confirm('Sign out of Cloudflare Access across all your Access applications? Calendar sync will continue.')">
      <button class="btn" title="Sign out of all Cloudflare Access applications">${icon('logout')} Sign out</button>
    </form>`
        : `<form method="post" action="/api/xauth/logout">
      <button class="btn icon-only" formaction="/api/xauth/logout?switch=1" aria-label="Switch account" title="Switch account">${icon('switch')}</button>
      <button class="btn" title="Sign out of x-cal on this browser">${icon('logout')} Sign out</button>
    </form>`
    }
  </div>`;
}

export function pageHeader(
  identity?: DashboardIdentity,
  title = 'Calendar sync'
): string {
  return `<!doctype html><html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="same-origin">
  <title>${escapeHtml(title)} · xcal</title>
  <style>${dashboardStyles}</style>
  <script>
    (() => {
      let mode = 'auto';
      try { mode = localStorage.getItem('xcal-theme-mode') || 'auto'; } catch {}
      const root = document.documentElement;
      root.dataset.themeMode = mode;
      root.dataset.theme = mode === 'auto' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : mode;
    })();
  </script>
</head><body>
<header class="top"><div class="wrap">
  <div class="brand" title="Cross-account Google Calendar sync">
    <svg viewBox="0 0 36 36" fill="none" aria-hidden="true">
      <rect x="1" y="2" width="34" height="33" rx="10" fill="#2858dc"/>
      <path d="M8 13h20M12 7v4m12-4v4" stroke="white" stroke-width="2.4" stroke-linecap="round"/>
      <path d="M10 18h4l8 10h4M10 28h4l8-10h4" stroke="white" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>xcal
  </div>
  <div class="tools">
    <div class="theme" id="theme-toggle" role="radiogroup" aria-label="Appearance">
      ${(['light', 'auto', 'dark'] as const)
        .map((mode) => {
          const label =
            mode === 'auto'
              ? 'Use system theme'
              : mode === 'light'
                ? 'Light theme'
                : 'Dark theme';
          return `<label title="${label}"><input aria-label="${label}" type="radio" name="theme-mode" value="${mode}">${icon(mode)}</label>`;
        })
        .join('')}
    </div>
    ${identity ? identityBar(identity) : ''}
  </div>
</div></header>
<main class="wrap">`;
}

function incomingPrivacy(
  account: AccountRow,
  index: number,
  preview: boolean
): string {
  if (account.custom_rules)
    return preview
      ? '<strong>Custom</strong>'
      : `<a class="btn" href="/admin/rules" aria-label="Edit incoming rules for ${escapeHtml(account.email)}">Custom rules</a>`;
  const on = Boolean(account.privacy_mode);
  const state = on
    ? '<span class="privacy-on">On</span>'
    : '<strong class="privacy-off">Off</strong>';
  const tip = `privacy-tip-${index}`;
  return `<div class="privacy-control">
    ${
      preview
        ? state
        : `<form method="POST" action="/accounts/${encodeURIComponent(account.id)}/privacy/${on ? 'off' : 'on'}">
      <button class="privacy" type="submit" aria-pressed="${on}" aria-label="Incoming privacy for ${escapeHtml(account.email)}" aria-describedby="${tip}">
        <span class="track" aria-hidden="true"></span>${state}
      </button>
    </form>`
    }
    <button type="button" class="privacy-help" aria-label="How incoming privacy works" aria-describedby="${tip}">${icon('info')}</button>
    <span role="tooltip" id="${tip}">On shows “Busy” for events copied into this calendar. Off shows the event title and source email, except for events marked private in Google. Updates include past copies and can take time. Original events stay unchanged.</span>
  </div>`;
}

function identityDialog(accounts: AccountRow[], identity: Extract<DashboardIdentity, { provider: 'x-auth' }>): string {
  const active = accounts.filter((a) => !a.mode || a.mode === 'active');
  return `<dialog id="identities" class="modal" aria-labelledby="identities-title">
    <div class="row"><h2 id="identities-title">Sign-in identities</h2>
      <button class="btn icon-only" type="button" aria-label="Close" onclick="this.closest('dialog').close()">${icon('remove')}</button>
    </div>
    <p>Request a change to who can sign in through ${escapeHtml(identity.label)}. Connecting a calendar only enables sync.</p>
    <form method="dialog" autocomplete="off">
      <label>Requested change<select id="login-change">
        <option value="add">Add a sign-in identity</option>
        <option value="edit">Edit access</option>
        <option value="remove">Remove sign-in access</option>
      </select></label>
      <p id="verify-login">For a new login, first <a href="${escapeHtml(identity.loginUrl)}" target="_blank" rel="noopener noreferrer">sign in to ${escapeHtml(identity.label)}</a> with that Google account and confirm the email on your account page.</p>
      <label>Google email<input type="email" id="login-email" required maxlength="254" placeholder="name@example.com"></label>
      <label>Access level<select id="login-role" required>
        <option value="">Select a role</option>
        <option value="owner">Owner</option>
        <option value="restricted" ${active.length ? '' : 'disabled'}>Restricted</option>
      </select></label>
      <p id="role-help" hidden></p>
      <label hidden>Assigned calendar<select id="login-calendar" disabled required>
        <option value="">Select a calendar</option>
        ${active.map((a) => `<option>${escapeHtml(a.email)}</option>`).join('')}
      </select></label>
      <p>Send the copied request to the x-cal operator for verification. Only the operator can apply it.</p>
      <textarea aria-label="Access request" readonly hidden rows="4"></textarea>
      <div class="modal-actions"><span role="status"></span>
        <button type="submit" class="btn btn-primary">Copy request</button>
      </div>
    </form>
  </dialog>`;
}

function timestamp(value: string | null | undefined): string {
  if (!value) return 'Never synced';
  return `<time datetime="${escapeHtml(value)}">${escapeHtml(value)}</time>`;
}

export function renderRestrictedPage(
  email: string,
  lastSuccess: string | null,
  failed: boolean,
  identity: DashboardIdentity
): string {
  return `${pageHeader(identity)}
  <div class="title"><div><h1>Calendar sync</h1><p class="notice">Read-only access</p></div></div>
  <section class="panel summary"><div class="sync-state ${failed ? 'warn' : ''}">
    <span class="badge">${icon('calendar', 24)}</span>
    <div style="min-width:0;overflow-wrap:anywhere"><strong>${escapeHtml(email)}</strong>
    <p>Last successful sync · ${timestamp(lastSuccess)}</p>
    ${failed ? '<p>The last sync reported a problem.</p>' : ''}</div>
  </div></section></main>${displayScript}</body></html>`;
}

function verificationPanel(
  verification: Verification | null,
  preview: boolean
) {
  const pending = !!verification && !verification.completed_at;
  const r = verification?.report;
  const problems = r && Object.values(r.byTarget).some(Boolean);
  const detail = pending
    ? 'Checking 91 days across Google calendars. This can take several minutes.'
    : verification?.error
      ? escapeHtml(verification.error)
      : r
        ? `${r.originals} originals · ${r.correct} of ${r.expected} correct · ${r.missing} missing · ${r.incorrect} incorrect · ${r.duplicates} duplicates · ${r.unexpected} unexpected`
        : 'Compare originals and busy blocks over the next 91 days without changing events.';
  return `<section class="verification panel" aria-label="Calendar verification">
    <div><strong>${pending ? 'Verifying calendars' : 'Calendar verification'}</strong>
      ${verification ? `<small> · ${pending ? 'Started' : 'Finished'} ${timestamp(new Date(verification.completed_at ?? verification.started_at).toISOString())}</small>` : ''}
      <p>${detail}</p></div>
    ${
      preview || pending
        ? ''
        : `<div class="accounts-footer">
      ${
        problems
          ? `<form action="/admin/repair" method="post" onsubmit="return confirm('Re-scan all calendars and repair current busy blocks? Google events will be checked again before changes.')">
        <button class="btn">Repair discrepancies</button></form>`
          : ''
      }
      <form action="/admin/verify" method="post"><button class="btn">${icon('check')} Verify calendars</button></form></div>`
    }
    </section>`;
}

function activityRows(logs: SyncLogRow[], accounts: AccountRow[]) {
  const label = (id: string) =>
    escapeHtml(accounts.find((a) => a.id === id)?.email ?? 'Removed calendar');
  return logs
    .flatMap((log) => {
      const changes: Activity[] = log.activity ? JSON.parse(log.activity) : [];
      // Older entries contain aggregate counts for a whole run, not per-account data.
      if (!changes.length) return [{ ...log, route: 'Sync run' }];
      return changes.map((c) => ({
        ...log,
        route: label(c.source) + (c.target ? ' → ' + label(c.target) : ''),
        events_found: c.found ?? 0,
        copies_created: c.created ?? 0,
        copies_updated: c.updated ?? 0,
        copies_deleted: c.deleted ?? 0,
        errors: c.error ?? null,
      }));
    })
    .slice(0, 20);
}

function calendarDialog() {
  return `<dialog class="modal" id="new-calendar" aria-labelledby="new-calendar-title">
    <h2 id="new-calendar-title">Add calendar</h2>
    <p>Choose how events from your other calendars will appear here before sync starts. This calendar’s own events are sent to your other calendars as Busy until you choose Details in Sync rules. Reconnecting keeps your settings.</p>
    <div class="choices">
      <a class="btn btn-primary" href="/auth/start?privacy=on">Show Busy only</a>
      <a class="btn" href="/auth/start">Include titles and source email</a>
    </div>
    <form method="dialog"><button class="btn">Cancel</button></form>
  </dialog>`;
}

export function renderAdminPage(
  accounts: AccountRow[],
  logs: SyncLogRow[],
  stats: { accounts: number; events: number; copies: number },
  accountStats: AccountDashboardStats[],
  repairCounts: SyncRepairCountRow[] = [],
  health?: {
    state: string;
    converged: boolean;
    issues: string[];
    repairsRemaining: number;
    sources?: { accountId: string; stale: boolean }[];
    audits?: { account_id: string; last_error: string | null }[];
    horizonCoveredUntil?: number | null;
    privacyDeferred?: boolean;
  },
  mode: 'access' | 'preview' | 'x-auth' = 'access',
  identity?: DashboardIdentity,
  verification: Verification | null = null
): string {
  const owner = identity?.provider === 'x-auth' && identity.role === 'owner' ? identity : null;
  const preview = mode === 'preview';
  const watching = {
    health: health?.state,
    converged: health?.converged,
    verifying: !!verification && !verification.completed_at,
    applying: accounts.some((a) => a.privacy_cursor),
    maintenance: accounts.some((a) => a.mode && a.mode !== 'active'),
    scanning: accounts.some((a) => a.scan_state || a.force_scan),
  };
  const pending =
    !preview &&
    health &&
    (watching.verifying ||
      !watching.converged ||
      watching.applying ||
      watching.maintenance ||
      watching.scanning);
  const coverage = health?.horizonCoveredUntil
    ? Math.max(
        0,
        Math.floor((health.horizonCoveredUntil - Date.now()) / 86400000)
      )
    : 0;
  const accountStatsMap = new Map(
    accountStats.map((stats) => [stats.account_id, stats])
  );
  const repairCountMap = new Map(
    repairCounts.map((row) => [row.account_id, row])
  );

  const sourceFreshness = new Map(
    health?.sources?.map((source) => [source.accountId, source.stale])
  );

  const discrepancies =
    verification?.report &&
    Object.values(verification.report.byTarget).some(Boolean);
  const healthy = health?.state === 'healthy' && !discrepancies;
  const catchingUp = health?.state === 'catching_up';
  const message = !accounts.length
    ? 'Connect your first calendar'
    : !health
      ? 'Sync status unavailable'
      : healthy
        ? 'Sync is up to date'
        : catchingUp
          ? 'Sync in progress'
          : discrepancies && health.state === 'healthy'
            ? 'Review the last verification'
            : 'Sync needs attention';
  const detail = !accounts.length
    ? 'Add a Google account to get started.'
    : health?.issues.length
      ? health.issues.map(escapeHtml).join(' · ')
      : health?.repairsRemaining
        ? `${health.repairsRemaining} updates queued`
        : accounts.some((a) => a.privacy_cursor)
          ? 'Applying calendar settings to existing copies.'
          : accounts.some((a) => a.private_scan)
            ? 'Checking existing copies for events marked private.'
          : discrepancies
            ? 'The last check found differences. Verify again after changes finish syncing.'
            : 'Changes sync automatically in the background.';
  const metric = (n: number, label: string) =>
    `<div class="metric"><strong>${n.toLocaleString('en-US')}</strong><span>${label}</span></div>`;
  return `${pageHeader(identity)}
    <div class="title">
      <div><h1>Calendar sync</h1>${preview ? '<p class="notice">Owner · Read-only preview</p><small>Managing calendars requires Cloudflare Access.</small>' : ''}</div>
      <div class="accounts-footer">
        ${owner ? `<button class="btn" type="button" id="open-identities" aria-haspopup="dialog" aria-controls="identities">${icon('person')} Sign-in identities</button>` : ''}
        ${
          preview
            ? `<a href="/admin" class="btn btn-primary">${icon('calendar')} Manage calendars</a>`
            : `<button class="btn btn-primary" aria-haspopup="dialog" onclick="document.getElementById('new-calendar').showModal()">${icon('add', 18)} Add calendar</button>`
        }
      </div>
    </div>
    ${owner ? identityDialog(accounts, owner) : ''}
    ${preview ? '' : calendarDialog()}
    <section class="panel summary" aria-label="Synchronization health" ${pending ? `data-refresh="${escapeHtml(JSON.stringify(watching))}"` : ''}>
      <div class="sync-state ${healthy || !accounts.length ? '' : 'warn'}">
        <span class="badge">${icon(!accounts.length ? 'calendar' : healthy ? 'check' : catchingUp ? 'sync' : 'info', 24)}</span>
        <div><strong>${message}</strong><p>${detail}</p></div>
      </div>
      ${metric(accounts.length, 'Calendars')}
      ${metric(coverage, 'Days covered')}
      ${metric(
        repairCounts.reduce((n, r) => n + r.repairs_remaining, 0),
        'Queued'
      )}
    </section>
    ${accounts.length > 1 ? verificationPanel(verification, preview) : ''}
    <section class="section-heading">
      <div><h2>Connected calendars</h2><small>${stats.events.toLocaleString('en-US')} events · ${stats.copies.toLocaleString('en-US')} busy blocks including history${pending ? '<span id="progress-check" role="status"> · Checking progress every minute</span>' : ''}</small></div>
      <div class="row">
        ${!preview && accounts.length > 1 ? '<a class="btn" href="/admin/rules">Sync rules</a>' : ''}
        <button class="btn" type="button" onclick="location.reload()" title="Reload the dashboard without starting a sync">${icon('sync', 15)} Refresh</button>
      </div>
    </section>

    <section class="panel calendars" aria-label="Connected calendars">
      ${
        !accounts.length
          ? '<p class="empty">No calendars connected yet.</p>'
          : `<table>
      <thead><tr><th>Google account</th><th>Events</th><th>Busy blocks</th><th>Incoming privacy</th><th>Sync status</th>${preview ? '' : '<th style="text-align:right">Actions</th>'}</tr></thead>
      <tbody>${accounts
        .map((a, index) => {
          const perAccountStats = accountStatsMap.get(a.id);
          const queue = repairCountMap.get(a.id);
          const repairsRemaining = queue?.repairs_remaining ?? 0;
          const failed = !!(a.target_error || queue?.incoming_errors);
          const auditFailed = health?.audits?.find(
            (j) => j.account_id === a.id && j.last_error
          );
          const inbound = failed
            ? 'Write failed'
            : auditFailed
              ? 'Check failed'
              : queue?.incoming
                ? queue.incoming + ' queued'
                : a.privacy_cursor
                  ? 'Applying settings'
                  : a.backfill_done === 0
                    ? 'Preparing'
                    : 'No pending writes';
          const reconnect = /invalid_grant|401/.test(
            [a.last_error, a.target_error, auditFailed?.last_error].join(' ')
          );
          const scanned = a.privacy_cursor
            ? Number(JSON.parse(a.privacy_cursor).scanned ?? 0)
            : 0;
          const discrepancies = verification?.report?.byTarget[a.id] ?? 0;
          const stale =
            sourceFreshness.get(a.id) ??
            (!a.last_success ||
              Date.now() - Date.parse(a.last_success) > 300000);
          const state =
            a.mode && a.mode !== 'active'
              ? a.mode
              : a.last_error
                ? 'Error'
                : repairsRemaining > 0 || a.scan_state || a.force_scan
                  ? 'Catching up'
                  : stale
                    ? 'Stale'
                    : 'Current';
          const removeMessage = escapeHtml(
            JSON.stringify(
              `Remove ${a.email}? This will delete all busy blocks.`
            )
          );
          const resyncMessage = escapeHtml(
            JSON.stringify(
              `Force a full re-sync for ${a.email}? This will clear its sync token and re-fetch from Google.`
            )
          );
          const syncTooltip = escapeHtml(
            `Run an immediate sync for ${a.email} instead of waiting for the background scheduler.`
          );
          const fullResyncTooltip = escapeHtml(
            `Clear ${a.email}'s stored sync token and re-fetch its calendar from Google on the next sync.`
          );
          const purgeTooltip = escapeHtml(
            `Rebuild current and upcoming busy blocks on ${a.email} while preserving history.`
          );
          const removeTooltip = escapeHtml(
            `Remove ${a.email} from x-cal and delete every busy block associated with it.`
          );
          const reauthTooltip = escapeHtml(
            `Reconnect Google access for ${a.email} without removing the account from x-cal.`
          );
          const id = encodeURIComponent(a.id);
          const email = escapeHtml(a.email);
          return `<tr>
          <td><div class="calendar-name"><span class="calendar-icon">${icon('calendar', 20)}</span><bdi>${email}</bdi></div></td>
          <td>${perAccountStats?.events_tracked ?? 0}</td>
          <td>${perAccountStats?.busy_blocks ?? 0}</td>
          <td>${incomingPrivacy(a, index, preview)}
            ${a.privacy_cursor ? `<small class="progress">${health?.privacyDeferred && !queue?.privacy ? 'Paused for daily budget' : 'Applying settings'} · <span data-checked="${escapeHtml(a.id)}">${scanned}</span> checked${queue?.privacy ? ' · ' + queue.privacy + ' queued' : ''}</small>` : ''}</td>
          <td><span class="direction">Outgoing · <span class="status ${state === 'Current' ? '' : 'warning'}">${state}</span>${repairsRemaining ? ` · ${repairsRemaining} queued` : ''}</span>
            <span class="time">Last read · ${timestamp(a.last_success)}</span>
            <span class="direction ${failed || auditFailed ? 'error' : ''}">Incoming · ${inbound}</span>
            ${discrepancies ? `<small class="progress">Last check · ${discrepancies} ${discrepancies === 1 ? 'discrepancy' : 'discrepancies'}</small>` : ''}
            ${
              reconnect && !preview
                ? `<a class="notice" href="/auth/start?reauth=${id}">Reconnect Google</a>`
                : failed || auditFailed || a.last_error
                  ? '<small class="progress">Automatic retry scheduled. Check Google access if this persists.</small>'
                  : ''
            }
          </td>
          ${
            preview
              ? ''
              : `<td><div class="actions">
            <form method="POST" action="/accounts/${id}/sync" data-async-action="true">
              <button type="submit" class="btn sync" data-loading-label="Syncing" aria-label="Sync ${email}" title="${syncTooltip}">${icon('sync', 15)} Sync</button>
            </form>
            <details>
              <summary class="more" aria-label="Manage calendar for ${email}" title="Reconnect or remove this calendar, or repair sync">Manage ${icon('down', 14)}</summary>
              <div class="menu">
                <a href="/auth/start?reauth=${id}" title="${reauthTooltip}">${icon('link')} Reconnect Google</a>
                <form method="POST" action="/accounts/${id}/full-reset" data-async-action="true" onsubmit="return confirm(${resyncMessage})">
                  <button type="submit" data-loading-label="Re-syncing" title="${fullResyncTooltip}">${icon('sync')} Full re-sync</button>
                </form>
                <hr>
                <form method="POST" action="/accounts/${id}/purge" data-async-action="true" onsubmit="return confirm('Delete and rebuild current and upcoming busy blocks? Past blocks and original events will be kept.')">
                  <button type="submit" class="danger" data-loading-label="Purging" title="${purgeTooltip}">${icon('trash')} Rebuild busy blocks</button>
                </form>
                <form method="POST" action="/accounts/${id}/delete" data-async-action="true" onsubmit="return confirm(${removeMessage})">
                  <button type="submit" class="danger" data-loading-label="Removing" title="${removeTooltip}">${icon('remove')} Remove calendar</button>
                </form>
              </div>
            </details>
          </div></td>`
          }
        </tr>`;
        })
        .join('')}</tbody></table>`
      }
    </section>
    <div class="section-heading">
      <h2 class="row">${icon('clock', 19)} Recent activity</h2>
      <button type="button" class="btn" id="sync-log-toggle" aria-expanded="true" aria-controls="sync-log-body">Hide activity</button>
    </div>
    <section class="panel activity" id="sync-log-body" aria-label="Recent activity">
      ${
        logs.length === 0
          ? '<p class="empty">No sync activity yet.</p>'
          : `<table>
        <thead><tr><th>Local time</th><th>Source → Destination</th><th>Found</th><th>Created</th><th>Updated</th><th>Deleted</th><th>Errors</th></tr></thead>
        <tbody>${activityRows(logs, accounts)
          .map((l) => {
            return `<tr>
            <td>${timestamp(l.timestamp)}</td>
            <td>${l.route}</td>
            <td data-label="Found">${l.events_found}</td>
            <td data-label="Created">${l.copies_created}</td>
            <td data-label="Updated">${l.copies_updated}</td>
            <td data-label="Deleted">${l.copies_deleted}</td>
            <td class="${l.errors ? 'error' : ''}" data-label="Errors">${l.errors ? escapeHtml(l.errors.slice(0, 240)) : '—'}</td>
          </tr>`;
          })
          .join('')}</tbody></table>`
      }
    </section>
  </main>
  ${displayScript}
  <dialog class="modal-backdrop" id="action-modal-backdrop" aria-labelledby="action-modal-title">
    <div class="modal" id="action-modal">
      <h3 id="action-modal-title"></h3>
      <p id="action-modal-message"></p>
      <ul id="action-modal-details" hidden></ul>
      <div class="modal-actions" id="action-modal-actions"></div>
    </div>
  </dialog>

  ${actionScript}

</body>
</html>`;
}
