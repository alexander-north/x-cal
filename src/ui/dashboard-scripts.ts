export const displayScript = `<script>
  (() => {
    const root = document.documentElement;
    const theme = document.getElementById('theme-toggle');
    const media = matchMedia('(prefers-color-scheme: dark)');
    function update(mode) {
      root.dataset.themeMode = mode;
      root.dataset.theme = mode === 'auto' ? (media.matches ? 'dark' : 'light') : mode;
      for (const option of theme.querySelectorAll('input')) option.checked = option.value === mode;
    }
    update(root.dataset.themeMode);
    theme.addEventListener('change', e => {
      update(e.target.value);
      try { localStorage.setItem('xcal-theme-mode', e.target.value); } catch {}
    });
    media.addEventListener('change', () => update(root.dataset.themeMode));

    const identities = document.getElementById('identities');
    if (identities) {
      const form = identities.querySelector('form');
      const change = form.querySelector('#login-change');
      const email = form.querySelector('#login-email');
      const role = form.querySelector('#login-role');
      const roleHelp = form.querySelector('#role-help');
      const calendar = form.querySelector('#login-calendar');
      const draft = form.querySelector('textarea');
      const status = form.querySelector('[role=status]');
      function updateRequest() {
        status.textContent = '';
        form.querySelector('#verify-login').hidden = change.value !== 'add';
        role.parentElement.hidden = role.disabled = change.value === 'remove';
        roleHelp.hidden = role.disabled || !role.value;
        roleHelp.textContent = role.value === 'owner' ? 'Owners can view and manage every connected calendar.' :
          'Restricted logins can only view the sync status of one calendar.';
        calendar.parentElement.hidden = calendar.disabled = role.disabled || role.value !== 'restricted';
        draft.hidden = !form.checkValidity();
        const scope = role.disabled ? '' : ' (' + role.value + (calendar.disabled ? '' : ', calendar ' + calendar.value) + ')';
        draft.value = draft.hidden ? '' : 'Please verify this login for x-cal. ' +
          change.selectedOptions[0].text + ' for ' + email.value + scope + '.';
      }
      document.getElementById('open-identities').addEventListener('click', () => {
        form.reset();
        updateRequest();
        identities.showModal();
      });
      form.addEventListener('input', updateRequest);
      form.addEventListener('submit', async e => {
        e.preventDefault();
        updateRequest();
        if (draft.hidden) return;
        try {
          await navigator.clipboard.writeText(draft.value);
          status.textContent = 'Copied. Ready to send.';
        } catch {
          draft.select();
          status.textContent = 'Select and copy the text above.';
        }
      });
    }

    for (const control of document.querySelectorAll('.privacy-control')) {
      const show = () => {
        control.classList.remove('dismissed');
        control.classList.toggle('below', control.getBoundingClientRect().top < 170);
      };
      control.addEventListener('pointerenter', show);
      control.addEventListener('focusin', show);
      control.querySelector('.privacy-help').addEventListener('click', e => {
        show();
        e.currentTarget.focus();
      });
    }

    const full = new Intl.DateTimeFormat(undefined,{dateStyle:'medium',timeStyle:'medium'});
    const compact = new Intl.DateTimeFormat(undefined,{hour:'numeric',minute:'2-digit'});
    const date = new Intl.DateTimeFormat(undefined,{month:'short',day:'numeric'});
    const today = new Date().toDateString();
    for (const node of document.querySelectorAll('time')) {
      const instant = new Date(node.dateTime);
      if (!Number.isFinite(instant.getTime())) continue;
      node.title = full.format(instant);
      node.textContent = (instant.toDateString() === today ? 'Today' : date.format(instant)) + ', ' + compact.format(instant);
    }
    // The detailed status reads indexed queue heads. Only reload the dashboard
    // (which counts historical events) for a significant state transition.
    const summary = document.querySelector('[data-refresh]');
    if (summary) {
      const initial = JSON.parse(summary.dataset.refresh);
      const indicator = document.getElementById('progress-check');
      const idle = () => !document.hidden && document.activeElement === document.body &&
        !document.querySelector('dialog[open],details[open],.is-loading');
      setInterval(async () => {
        if (!idle()) return;
        try {
          const response = await fetch('/admin/status', {cache:'no-store', signal:AbortSignal.timeout(10000)});
          if (response.status !== 200 && response.status !== 503) throw new Error();
          const status = await response.json();
          if (!idle()) return;
          if (status.state !== initial.health || status.converged !== initial.converged ||
              status.verificationPending !== initial.verifying ||
              status.sources.some(a => a.maintenance) !== initial.maintenance ||
              status.sources.some(a => a.scanning) !== initial.scanning ||
              status.sources.some(a => a.privacyChecked !== null) !== initial.applying) {
            location.reload();
            return;
          }
          for (const el of document.querySelectorAll('[data-checked]')) {
            const account = status.sources.find(a => a.accountId === el.dataset.checked);
            if (account?.privacyChecked != null) el.textContent = String(account.privacyChecked);
          }
          indicator.textContent = ' · Checked ' + compact.format(new Date());
        } catch {
          indicator.textContent = ' · Could not check progress. Refresh to retry.';
        }
      }, 60000);
    }
    const menus = [...document.querySelectorAll('details')];
    for (const menu of menus) menu.addEventListener('toggle', () => {
      if (!menu.open) return;
      const box = menu.querySelector('.menu');
      const rect = menu.getBoundingClientRect();
      box.classList.toggle('above', rect.bottom + box.offsetHeight + 10 > innerHeight &&
        rect.top > box.offsetHeight + 10);
    });
    document.addEventListener('click', e => {
      for (const menu of menus) if (!menu.contains(e.target)) menu.open = false;
    });
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape') for (const control of document.querySelectorAll('.privacy-control')) {
        control.classList.add('dismissed');
      }
      if (e.key === 'Escape') for (const menu of menus) if (menu.open) {
        menu.open = false;
        menu.querySelector('summary').focus();
      }
    });
  })();
</script>`;

export const actionScript = `<script>
    (() => {
      const storageKeys = {
        logsCollapsed: 'xcal-sync-logs-collapsed',
      };
      const backdrop = document.getElementById('action-modal-backdrop');
      const modal = document.getElementById('action-modal');
      const titleEl = document.getElementById('action-modal-title');
      const messageEl = document.getElementById('action-modal-message');
      const detailsEl = document.getElementById('action-modal-details');
      const actionsEl = document.getElementById('action-modal-actions');
      const logToggle = document.getElementById('sync-log-toggle');
      const logBody = document.getElementById('sync-log-body');
      let lastFocus = null;
      let activeButton = null;
      let activeButtonHtml = '';

      function getStoredValue(key, fallback) {
        try {
          return localStorage.getItem(key) ?? fallback;
        } catch {
          return fallback;
        }
      }

      function setStoredValue(key, value) {
        try {
          localStorage.setItem(key, value);
        } catch {
          // Ignore storage failures so the controls still work for this session.
        }
      }

      function setLogsCollapsed(collapsed) {
        if (!logToggle || !logBody) return;
        logBody.hidden = collapsed;
        logToggle.setAttribute('aria-expanded', String(!collapsed));
        logToggle.textContent = collapsed ? 'Show activity' : 'Hide activity';
        setStoredValue(storageKeys.logsCollapsed, collapsed ? 'true' : 'false');
      }

      function closeModal() {
        backdrop.classList.remove('open');
        backdrop.close();
        modal.className = 'modal';
        document.body?.classList.remove('modal-open');
        lastFocus?.focus?.();
      }

      function restoreButton() {
        if (!activeButton) return;
        activeButton.disabled = false;
        activeButton.classList.remove('is-loading');
        activeButton.innerHTML = activeButtonHtml;
        activeButton = null;
        activeButtonHtml = '';
      }

      function showModal(payload) {
        modal.className = 'modal modal-' + (payload.tone || 'info');
        titleEl.textContent = payload.title || 'Action complete';
        messageEl.textContent = payload.message || '';
        actionsEl.innerHTML = '';

        const details = Array.isArray(payload.details) ? payload.details : [];
        if (details.length > 0) {
          detailsEl.hidden = false;
          detailsEl.innerHTML = details.map((item) => '<li>' + escapeHtml(item) + '</li>').join('');
        } else {
          detailsEl.hidden = true;
          detailsEl.innerHTML = '';
        }

        const actions = Array.isArray(payload.actions) && payload.actions.length > 0
          ? payload.actions
          : [{ label: 'Close', action: 'close' }];

        for (const action of actions) {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'btn btn-secondary';
          button.textContent = action.label;
          button.addEventListener('click', () => {
            if (action.action === 'close') {
              closeModal();
              return;
            }
            if (action.action === 'refresh') {
              window.location.reload();
              return;
            }
          });
          actionsEl.appendChild(button);
        }

        backdrop.classList.add('open');
        if (!backdrop.open) backdrop.showModal();
        document.body?.classList.add('modal-open');
        actionsEl.querySelector?.('button')?.focus();
      }

      function escapeHtml(text) {
        return text
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#39;');
      }

      async function submitAsyncAction(action, method, button, loadingLabel) {
        if (button) {
          activeButton = button;
          activeButtonHtml = button.innerHTML;
          button.disabled = true;
          button.classList.add('is-loading');
          button.innerHTML = '<span class="spinner" aria-hidden="true"></span>' + loadingLabel;
        }

        try {
          const response = await fetch(action, {
            method,
            headers: {
              'X-Requested-With': 'fetch',
            },
          });
          const contentType = response.headers.get('content-type') || '';
          const payload = contentType.includes('application/json')
            ? await response.json()
            : {
                title: 'Could not confirm the result',
                message: response.redirected || response.status === 401 || response.status === 403
                  ? 'Check your sign-in and refresh the dashboard before trying again.'
                  : 'The server returned an unexpected response (HTTP ' + response.status + '). Refresh the dashboard to check what changed.',
                tone: 'error',
                actions: [
                  { label: 'Refresh Dashboard', action: 'refresh' },
                  { label: 'Close', action: 'close' },
                ],
              };
          showModal(payload);
        } catch (err) {
          showModal({
            title: 'Request failed',
            message: 'The response was interrupted. Check your connection and refresh the dashboard before retrying.',
            tone: 'error',
            actions: [
              { label: 'Refresh Dashboard', action: 'refresh' },
              { label: 'Close', action: 'close' },
            ],
          });
        } finally {
          restoreButton();
        }
      }

      backdrop.addEventListener('click', (event) => {
        if (event.target === backdrop) {
          closeModal();
        }
      });

      backdrop.addEventListener('cancel', event => {
        event.preventDefault();
        closeModal();
      });

      const logsCollapsed = getStoredValue(storageKeys.logsCollapsed, 'false') === 'true';
      setLogsCollapsed(logsCollapsed);
      if (logToggle) {
        logToggle.addEventListener('click', () => {
          setLogsCollapsed(!logBody.hidden);
        });
      }

      for (const form of document.querySelectorAll('form[data-async-action="true"]')) {
        form.addEventListener('submit', async (event) => {
          if (event.defaultPrevented) return;
          event.preventDefault();
          if (activeButton) return;
          const button = event.submitter instanceof HTMLButtonElement
            ? event.submitter
            : form.querySelector('button[type="submit"]');
          const menu = form.closest?.('details');
          lastFocus = menu?.querySelector('summary') || button;
          if (menu) menu.open = false;
          const loadingLabel = button?.dataset.loadingLabel || button?.textContent || 'Working';
          await submitAsyncAction(form.action, form.method || 'POST', button, loadingLabel);
        });
      }
    })();
  </script>`;
