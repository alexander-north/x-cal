import { describe, expect, it } from 'vitest';

import { renderAdminPage } from '../src/ui/admin';

describe('admin UI rendering', () => {
  it('describes each destination without changing the privacy toggle action', () => {
    const accounts = [1, 0].map(privacy_mode => ({
      id: 'cal-' + privacy_mode, email: 'cal' + privacy_mode + '@example.com', privacy_mode,
      calendar_id: 'primary', access_token: '', refresh_token: '', token_expiry: 0,
      sync_token: null, added_at: 0,
    }));
    const html = renderAdminPage(accounts, [], { accounts: 2, events: 0, copies: 0 }, []);
    expect(html).not.toContain('aria-controls="identities"');
    expect(html).toContain('action="/accounts/cal-1/privacy/off"');
    expect(html).toContain('action="/accounts/cal-0/privacy/on"');
    expect(html).toContain('<span class="privacy-on">On</span>');
    expect(html).toContain('<strong class="privacy-off">Off</strong>');
    expect(html).not.toMatch(/privacy-note|Turn on incoming privacy/);
    for (const i of [0, 1]) {
      expect(html).toContain(`aria-pressed="${i === 0}" aria-label="Incoming privacy for ${accounts[i].email}" aria-describedby="privacy-tip-${i}"`);
      expect(html).toContain(`role="tooltip" id="privacy-tip-${i}"`);
    }
    expect(html).toContain('Original events stay unchanged.');
  });

  it('separates calendar consent from a local request for operator review', () => {
    const html = renderAdminPage([], [], { accounts: 0, events: 0, copies: 0 }, [], [], undefined,
      'x-auth', { provider: 'x-auth', label: 'Example Accounts', loginUrl: 'https://auth.example.test/login', role: 'owner' });
    expect(html).toContain('href="/auth/start"');
    expect(html).toContain('aria-controls="identities"');
    const dialog = html.split('<dialog id="identities"')[1].split('</dialog>')[0];
    expect(dialog).toContain('method="dialog"');
    expect(dialog).not.toContain('action=');
    expect(dialog).toContain('href="https://auth.example.test/login"');
    expect(dialog).toContain('value="restricted" disabled');
    expect(dialog).toContain('Edit access');
    expect(dialog).toContain('Remove sign-in access');
    expect(dialog).toContain('Only the operator can apply it.');
  });

  it('escapes dynamic text inside the remove confirmation handler', () => {
    const html = renderAdminPage(
      [
        {
          id: 'acct-1',
          email: `o'hara@example.com`,
          access_token: 'encrypted-access',
          refresh_token: 'encrypted-refresh',
          token_expiry: 0,
          calendar_id: `o'hara@example.com`,
          sync_token: null,
          added_at: 0,
        },
      ],
      [],
      { accounts: 1, events: 0, copies: 0 },
      [
        {
          account_id: 'acct-1',
          events_tracked: 7,
          busy_blocks: 3,
        },
      ], [], undefined,
      'x-auth', { provider: 'x-auth', label: 'Example Accounts', loginUrl: 'https://auth.example.test/login', role: 'owner' }
    );

    expect(html).toContain(
      `onsubmit="return confirm(&quot;Remove o&#39;hara@example.com? This will delete all busy blocks.&quot;)"`
    );
    expect(html).toContain('action="/accounts/acct-1/sync"');
    expect(html).toContain('data-async-action="true"');
    expect(html).toContain('action="/accounts/acct-1/full-reset"');
    expect(html).toContain('action="/accounts/acct-1/purge"');
    expect(html).toContain('<td>7</td>');
    expect(html).toContain('<td>3</td>');
    expect(html).toContain('id="action-modal-backdrop"');
    expect(html).toContain("submitAsyncAction");
    expect(html).toContain('Cross-account Google Calendar sync');
    expect(html).toContain('id="theme-toggle"');
    expect(html).toContain('value="light"');
    expect(html).toContain('value="dark"');
    expect(html).toContain('value="auto"');
    expect(html).toContain('id="sync-log-toggle"');
    expect(html).toContain('id="sync-log-body"');
    expect(html).toContain('<div class="accounts-footer">');
    expect(html).toContain('aria-label="Manage calendar for o&#39;hara@example.com"');
    expect(html).toContain('<option>o&#39;hara@example.com</option>');
    expect(html).not.toContain('action="/sync/trigger"');
    expect(html).not.toContain('action="/sync/full-reset"');
    expect(html).not.toContain('action="/sync/purge"');
    expect(html).not.toContain('Purge All x-cal Events');
    expect(html).toContain(
      `onsubmit="return confirm(&quot;Force a full re-sync for o&#39;hara@example.com? This will clear its sync token and re-fetch from Google.&quot;)"`
    );
    expect(html).toContain(
      `title="Run an immediate sync for o&#39;hara@example.com instead of waiting for the background scheduler."`
    );
    expect(html).toContain(
      `title="Clear o&#39;hara@example.com&#39;s stored sync token and re-fetch its calendar from Google on the next sync."`
    );
    expect(html).toContain(
      `title="Rebuild current and upcoming busy blocks on o&#39;hara@example.com while preserving history."`
    );
    expect(html).toContain(
      `title="Remove o&#39;hara@example.com from x-cal and delete every busy block associated with it."`
    );
    expect(html).toContain(
      `title="Reconnect Google access for o&#39;hara@example.com without removing the account from x-cal."`
    );
  });
});
