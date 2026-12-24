import type { Env } from '../types';
import { escapeHtml as esc, html } from '../http';
import { SyncLockHeldError } from '../sync/runtime';
import { defaultMode, type RuleMode } from '../sync/rules';
import {
  getRuleState,
  previewRules,
  applyRules,
  RuleError,
  type RuleState,
  type Estimate,
} from '../sync/rule-changes';
import { pageHeader, type DashboardIdentity } from './admin';
import { displayScript } from './dashboard-scripts';
import { ruleStyles, ruleScript } from './rule-controls';

const modes: RuleMode[] = ['details', 'busy', 'off'];
const labels = { details: 'Details', busy: 'Busy', off: 'Off' };
type Preview = Awaited<ReturnType<typeof previewRules>>;

function matrix({ calendars, rules, stamp }: RuleState, changes: Estimate[]) {
  const address = (email: string) => {
    const at = email.lastIndexOf('@');
    return at < 1
      ? esc(email)
      : esc(email.slice(0, at)) +
          '<span class="domain">' +
          esc(email.slice(at)) +
          '</span>';
  };
  const headers = calendars
    .map(
      (c, i) =>
        `<th scope="col"><span class="num">${i + 1}</span><bdi>${address(c.email)}</bdi></th>`
    )
    .join('');
  const rows = calendars
    .map((source, i) => {
      const cells = calendars
        .map((target, j) => {
          if (i === j)
            return '<td class="self" aria-label="Same calendar">—</td>';
          const current = rules.mode(source.id, target);
          const value =
            changes.find(
              (c) => c.source_id === source.id && c.target_id === target.id
            )?.mode ?? current;
          return `<td>
      <span class="mobile-target">To <bdi>${esc(target.email)}</bdi></span>
      <select name="pair.${i}.${j}" data-source="${i}" data-target="${j}" data-current="${current}" data-default="${defaultMode(target)}"
        aria-label="From ${esc(source.email)} to ${esc(target.email)}">
        ${modes.map((m) => `<option value="${m}"${value === m ? ' selected' : ''}>${labels[m]}</option>`).join('')}
      </select></td>`;
        })
        .join('');
      return `<tr><th scope="row"><span class="num">${i + 1}</span><span class="phone-from">From </span><bdi>${address(source.email)}</bdi></th>${cells}</tr>`;
    })
    .join('');
  return `<section id="editor" ${changes.length ? 'hidden' : ''}>
   <h1>Sync rules</h1>
   <p class="intro">Choose what each source calendar sends to each destination. The reverse direction has its own setting.</p>
   <div class="legend">
     <span><strong class="details">Details</strong> Title and source email. Events marked private in Google are still sent as Busy.</span>
     <span><strong class="busy">Busy</strong> Time only, with a Busy label</span>
     <span><strong class="off">Off</strong> No active copies</span>
   </div>
   <div class="preset" id="preset-bar" hidden>
     <label for="preset">Start with a preset</label>
     <select id="preset">
      <option value="busy">Busy everywhere</option>
      <option value="details">Details everywhere</option>
      <option value="hub">Details on one calendar, Busy elsewhere</option>
      <option value="collect">Send only to one calendar</option>
      <option value="send">Send Busy only from one calendar</option>
      <option value="defaults">Restore calendar defaults</option>
     </select>
     <select id="focus-calendar" aria-label="Choose a calendar for this preset" hidden>
       ${calendars.map((c, i) => `<option value="${i}">${esc(c.email)}</option>`).join('')}
     </select>
     <button class="btn" id="set-draft" type="button">Use preset</button>
   </div>
   <form method="post" action="/admin/rules/preview" id="matrix">
     <input type="hidden" name="stamp" value="${esc(stamp)}">
     <div class="panel matrix-scroll" role="region" aria-label="Sharing directions" tabindex="0">
       <table class="matrix" style="--width:${190 + calendars.length * 120}px" aria-label="Sync rules by source and destination">
         <thead><tr><th scope="col">From ↓ &nbsp; To →</th>${headers}</tr></thead>
         <tbody>${rows}</tbody>
       </table>
     </div>
     <div class="rule-actions panel">
       <span id="count" role="status">Review your changes before saving.</span>
       <button class="btn" type="button" id="reset-draft" hidden>Reset draft</button>
       <button class="btn btn-primary" type="submit" id="review">Review changes</button>
     </div>
   </form>
   <details class="defaults panel"><summary>History and calendar defaults</summary>
     <p>Switching to Busy or Details also updates tracked past copies. Off removes current and upcoming managed blocks. Past copies stay unless you choose to remove them during review. Original events stay unchanged.</p>
     <p>Presets change only this draft. A newly added calendar sends Busy until you choose Details for a direction. What it receives follows the choice made when adding it. A destination with custom rules is managed here.</p>
     ${calendars.map((c) => `<div class="default-line"><bdi>${esc(c.email)}</bdi><strong>${labels[defaultMode(c)]}</strong></div>`).join('')}
   </details>
 </section>`;
}

function review({ state, estimates, plan }: Preview) {
  const name = (id: string) =>
    esc(state.calendars.find((a) => a.id === id)!.email);
  const count = (n: number, kind: string) =>
    n.toLocaleString('en-US') + ' ' + kind + ' block' + (n === 1 ? '' : 's');
  return `<section id="review-panel">
   <h1>Review sync changes</h1>
   <p class="intro">Estimates reflect the latest sync. Changes run in the background after you apply them. Original events stay unchanged.</p>
   <form action="/admin/rules/apply" method="post" id="apply-rules">
   <input type="hidden" name="plan" value="${esc(plan)}">
   <div class="panel">
   ${estimates
     .map((c, i) => {
       const off = c.mode === 'off';
       const action = off
         ? 'Remove ' + count(c.live, 'current or upcoming')
         : 'Check and update ' +
           count(c.live, 'current or upcoming') +
           ' and ' +
           count(c.past, 'past') +
           (c.from === 'off'
             ? ' · Create up to ' + count(c.missing, 'missing')
             : '');
       return `<div class="change">
       <div class="route"><bdi>${name(c.source_id)}</bdi> → <bdi>${name(c.target_id)}</bdi></div>
       <div class="switch"><span>${labels[c.from]}</span> → <strong class="${c.mode}">${labels[c.mode]}</strong></div>
       <div class="impact">${action}.${c.unknown ? ' Check ' + c.unknown + ' pending or unclassified copies.' : ''}
        ${c.mode === 'details' ? '<div class="notice">Titles and source email will be visible on this calendar, including on past copies. Events marked private in Google stay Busy.</div>' : ''}
        ${
          off
            ? `<p>Past copies keep their existing details by default.</p>
          ${c.past || c.unknown ? `<label class="remove-history"><input type="checkbox" name="past.${i}" value="remove"> Also delete tracked history for this direction (${c.past} known past). This cannot be undone by re-enabling sync.</label>` : ''}`
            : ''
        }
       </div>
     </div>`;
     })
     .join('')}
   </div>
   <div class="rule-actions panel">
     <span>${estimates.length} direction${estimates.length === 1 ? '' : 's'} changed · Preview valid for 10 minutes</span>
     <button class="btn" type="button" id="edit-draft" hidden>Back to editing</button>
     <button class="btn btn-primary" type="submit">Apply changes</button>
   </div></form>
 </section>`;
}

export function renderRulePage(
  state: RuleState,
  identity?: DashboardIdentity,
  preview?: Preview
) {
  const blocked =
    state.calendars.length < 2 ||
    state.calendars.some((a) => a.mode !== 'active');
  return (
    pageHeader(identity, 'Sync rules') +
    `<style>${ruleStyles}</style>
 <div class="rule-page"><a class="back" href="/admin">← Calendar sync</a>
 ${
   blocked
     ? '<h1>Sync rules</h1><p class="intro">Connect at least two calendars and wait for any maintenance to finish before editing rules.</p>'
     : (preview ? review(preview) : '') +
       matrix(state, preview?.estimates ?? [])
 }
 </div></main>${displayScript}${blocked ? '' : ruleScript}</body></html>`
  );
}

export async function rulePage(
  request: Request,
  url: URL,
  env: Env,
  owner: string,
  identity?: DashboardIdentity
) {
  const path = url.pathname;
  try {
    if (request.method === 'GET' && path === '/admin/rules')
      return html(renderRulePage(await getRuleState(env.DB), identity));
    if (
      request.method !== 'POST' ||
      !['/admin/rules/preview', '/admin/rules/apply'].includes(path)
    )
      return new Response('Not found', { status: 404 });
    if (
      request.headers.get('content-type')?.split(';')[0] !==
      'application/x-www-form-urlencoded'
    )
      throw new RuleError(
        'Use the sync rules form to review these changes.',
        400
      );
    const form = new URLSearchParams(await request.text());
    if (path === '/admin/rules/preview') {
      const preview = await previewRules(env, owner, form);
      return html(renderRulePage(preview.state, identity, preview));
    }
    await applyRules(env, owner, form);
    return Response.redirect(url.origin + '/admin', 303);
  } catch (e) {
    if (!(e instanceof RuleError || e instanceof SyncLockHeldError)) throw e;
    return html(
      pageHeader(identity, 'Sync rules') +
        `<h1>Sync rules</h1><p class="notice">${esc(e.message)}</p>
     <p><a class="btn" href="/admin/rules">Return to sync rules</a></p></main>${displayScript}</body></html>`,
      { status: e instanceof RuleError ? e.status : 409 }
    );
  }
}
