import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';
import { renderAdminPage } from '../src/ui/admin';
import { actionScript, displayScript } from '../src/ui/dashboard-scripts';

// Execute the shipped script, using a small DOM fixture. Browser confirmation
// semantics set defaultPrevented when an inline onsubmit handler returns false.
// A separate real-browser check covers the native event dispatch ordering.
class Element {
  listeners = new Map<string, Function[]>();
  classes = new Set<string>();
  classList = {
    add: (s: string) => this.classes.add(s),
    remove: (s: string) => this.classes.delete(s),
    contains: (s: string) => this.classes.has(s),
  };
  dataset: Record<string, string> = {};
  innerHTML = '';
  textContent = '';
  disabled = false;
  hidden = false;
  addEventListener(name: string, callback: Function) {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), callback]);
  }
  setAttribute() {}
  open = false;
  showModal() {
    this.open = true;
  }
  close() {
    this.open = false;
  }
  appendChild() {}
  querySelectorAll() {
    return [];
  }
}
class Button extends Element {}
const entities: Record<string, string> = {
  '&quot;': '"', '&#39;': "'", '&amp;': '&', '&lt;': '<', '&gt;': '>',
};
const decode = (s: string) =>
  s.replace(/&(?:quot|#39|amp|lt|gt);/g, entity => entities[entity]);

// Only execute the two imported script constants, never markup from the page.
function scriptBody(script: string) {
  const source = script.trim();
  expect(source.startsWith('<script>') && source.endsWith('</script>')).toBe(true);
  return source.slice('<script>'.length, -'</script>'.length);
}

function fixture(accepted: boolean) {
  const html = renderAdminPage(
    [
      {
        id: 'a',
        email: 'a@example.com',
        access_token: 'unused',
        refresh_token: 'unused',
        token_expiry: 0,
        calendar_id: 'a',
        sync_token: null,
        added_at: 0,
      },
    ],
    [],
    { accounts: 1, events: 0, copies: 0 },
    []
  );
  const forms = [
    ...html.matchAll(
      /<form([^>]*data-async-action="true"[^>]*)>([\s\S]*?)<\/form>/g
    ),
  ].map((match) => {
    const button = new Button();
    button.innerHTML = 'Action';
    return Object.assign(new Element(), {
      action: /action="([^"]+)"/.exec(match[1])![1],
      method: 'POST',
      button,
      confirmation: /onsubmit="([^"]+)"/.exec(match[1])?.[1],
      querySelector: () => button,
    });
  });
  const nodes = new Map<string, Element>();
  const document = Object.assign(new Element(), {
    documentElement: new Element(),
    getElementById: (id: string) => {
      if (!nodes.has(id)) nodes.set(id, new Element());
      return nodes.get(id);
    },
    querySelectorAll: () => forms,
    createElement: () => new Element(),
  });
  const fetch = vi.fn(
    async () =>
      new Response(
        JSON.stringify({
          title: 'Done',
          actions: [{ label: 'Close', action: 'close' }],
        }),
        { headers: { 'Content-Type': 'application/json' } }
      )
  );
  const sandbox = {
    document,
    fetch,
    HTMLButtonElement: Button,
    HTMLInputElement: Element,
    window: { matchMedia: () => ({ matches: false, addEventListener() {} }) },
    localStorage: { getItem: () => null, setItem() {} },
    confirm: () => accepted,
  };
  expect(html).toContain(actionScript);
  runInNewContext(scriptBody(actionScript), sandbox);
  return {
    forms,
    fetch,
    nodes,
    async submit(action: string) {
      const form = forms.find((f) => f.action.endsWith(action))!;
      const event = new Event('submit', { cancelable: true });
      Object.defineProperty(event, 'submitter', { value: form.button });
      if (
        form.confirmation &&
        runInNewContext(
          `(function(){${decode(form.confirmation)}})()`,
          sandbox
        ) === false
      )
        event.preventDefault();
      for (const listener of form.listeners.get('submit') ?? [])
        await listener(event);
      return form;
    },
  };
}
for (const action of ['/purge', '/delete', '/full-reset']) {
  it(`sends no request when ${action} confirmation is cancelled`, async () => {
    const ui = fixture(false);
    const form = await ui.submit(action);
    expect(ui.fetch).not.toHaveBeenCalled();
    expect(form.button.disabled).toBe(false);
    expect(ui.nodes.get('action-modal-backdrop')?.classes.has('open')).toBe(
      false
    );
  });
  it(`submits ${action} once when confirmation is accepted`, async () => {
    const ui = fixture(true);
    const form = await ui.submit(action);
    expect(ui.fetch).toHaveBeenCalledExactlyOnceWith(
      `/accounts/a${action}`,
      expect.objectContaining({ method: 'POST' })
    );
    expect(form.button.disabled).toBe(false);
    expect(ui.nodes.get('action-modal-backdrop')?.classes.has('open')).toBe(
      true
    );
  });
}

it.each([401, 404, 200])(
  'does not report success or display HTML on an unexpected %s response',
  async (status) => {
    const ui = fixture(true);
    ui.fetch.mockResolvedValueOnce(
      new Response(status === 404 ? '' : '<html>Provider sign-in page</html>', {
        status,
      })
    );
    await ui.submit('/sync');
    expect(ui.nodes.get('action-modal-title')?.textContent).toBe(
      'Could not confirm the result'
    );
    const message = ui.nodes.get('action-modal-message')?.textContent;
    expect(message).toContain(status === 401 ? 'sign-in' : 'HTTP ' + status);
    expect(message).not.toContain('Provider');
  }
);

it('checks status only while idle, updates progress and reloads on completion', async () => {
  const body = new Element(),
    summary = new Element(),
    scanned = new Element(),
    indicator = new Element();
  scanned.dataset.checked = 'a';
  summary.dataset.refresh = JSON.stringify({
    health: 'catching_up',
    converged: false,
    verifying: true,
    applying: true,
    maintenance: false,
    scanning: false,
  });
  const document = Object.assign(new Element(), {
    documentElement: new Element(),
    hidden: true,
    body,
    activeElement: body,
    getElementById: (id: string) =>
      id === 'identities'
        ? null
        : id === 'progress-check'
          ? indicator
          : new Element(),
    querySelector: (q: string) => (q === '[data-refresh]' ? summary : null),
    querySelectorAll: (q: string) => (q === '[data-checked]' ? [scanned] : []),
  });
  const status = {
    state: 'catching_up',
    converged: false,
    verificationPending: true,
    sources: [
      {
        accountId: 'a',
        privacyChecked: 24,
        maintenance: false,
        scanning: false,
      },
    ],
  };
  const fetch = vi.fn(async () => Response.json(status));
  const reload = vi.fn();
  let tick!: () => Promise<void>;
  runInNewContext(scriptBody(displayScript), {
    document,
    fetch,
    AbortSignal,
    location: { reload },
    matchMedia: () => new Element(),
    setInterval: (fn: () => Promise<void>, ms: number) => {
      expect(ms).toBe(60000);
      tick = fn;
    },
  });
  await tick();
  document.hidden = false;
  document.activeElement = indicator;
  await tick();
  expect(fetch).not.toHaveBeenCalled();
  document.activeElement = body;
  await tick();
  expect(fetch).toHaveBeenCalledWith('/admin/status', expect.anything());
  expect(scanned.textContent).toBe('24');
  expect(reload).not.toHaveBeenCalled();
  status.verificationPending = false;
  await tick();
  expect(reload).toHaveBeenCalledOnce();
});
