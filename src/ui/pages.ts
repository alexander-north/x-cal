import { ADMIN_PATH, escapeHtml } from '../http';

export function renderHomePage(origin: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>xcal</title>
  <style>
    :root {
      color-scheme: light;
      --bg: #f7f2e8;
      --panel: rgba(255, 252, 245, 0.92);
      --text: #1f2937;
      --muted: #5b6472;
      --line: rgba(120, 113, 108, 0.22);
      --accent: #0f766e;
      --accent-strong: #115e59;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: Georgia, "Times New Roman", serif;
      color: var(--text);
      background:
        radial-gradient(circle at top left, rgba(15, 118, 110, 0.12), transparent 30%),
        radial-gradient(circle at bottom right, rgba(180, 83, 9, 0.12), transparent 28%),
        linear-gradient(180deg, #efe7da 0%, var(--bg) 100%);
    }
    main {
      width: min(92%, 960px);
      margin: 0 auto;
      padding: 44px 0 72px;
    }
    .hero, .card {
      background: var(--panel);
      border: 1px solid var(--line);
      border-radius: 22px;
      box-shadow: 0 18px 48px rgba(31, 41, 55, 0.08);
      backdrop-filter: blur(12px);
    }
    .hero {
      padding: 36px;
      margin-bottom: 18px;
    }
    .eyebrow {
      margin-bottom: 12px;
      color: var(--muted);
      font-size: 0.95rem;
      letter-spacing: 0.12em;
      text-transform: uppercase;
    }
    h1 {
      margin: 0 0 14px;
      font-size: clamp(2.8rem, 9vw, 5rem);
      line-height: 0.95;
      letter-spacing: -0.05em;
    }
    .lede {
      max-width: 42rem;
      margin: 0 0 18px;
      font-size: 1.15rem;
      line-height: 1.7;
      color: var(--muted);
    }
    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: 12px;
      margin-top: 20px;
    }
    .btn, .text-link {
      text-decoration: none;
    }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-height: 44px;
      padding: 0 18px;
      border-radius: 999px;
      background: var(--accent);
      color: white;
      font-weight: 600;
    }
    .btn:hover { background: var(--accent-strong); }
    .text-link {
      color: var(--accent);
      font-weight: 600;
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 18px;
    }
    .card {
      padding: 24px;
    }
    h2 {
      margin: 0 0 10px;
      font-size: 1.25rem;
    }
    p, li {
      line-height: 1.7;
      color: var(--muted);
    }
    ul {
      margin: 0;
      padding-left: 20px;
    }
    footer {
      margin-top: 20px;
      color: var(--muted);
      font-size: 0.95rem;
    }
    @media (max-width: 760px) {
      main { width: min(94%, 960px); padding-top: 20px; }
      .hero, .card { border-radius: 18px; }
      .hero { padding: 24px; }
      .grid { grid-template-columns: 1fr; }
    }
  </style>
</head>
<body>
  <main>
    <section class="hero">
      <div class="eyebrow">Google Calendar Sync</div>
      <h1>xcal</h1>
      <p class="lede">xcal is a private Google Calendar synchronization tool that connects multiple calendars owned by the same user and creates mirrored busy blocks across them to prevent double-booking.</p>
      <p class="lede">After a calendar is connected with Google OAuth, xcal reads calendar changes and creates, updates, or removes xcal-managed busy events on the user's other connected calendars according to the saved sync rules.</p>
      <div class="actions">
        <a class="btn" href="${ADMIN_PATH}">Open Admin</a>
        <a class="text-link" href="/privacy">Privacy Policy</a>
        <a class="text-link" href="/terms">Terms of Service</a>
      </div>
    </section>

    <section class="grid">
      <article class="card">
        <h2>What xcal does</h2>
        <ul>
          <li>Connects multiple Google Calendars for one user.</li>
          <li>Detects events on a source calendar.</li>
          <li>Creates matching busy blocks on the user's other connected calendars according to the saved sync rules.</li>
          <li>Keeps those busy blocks updated when source events change or are deleted.</li>
        </ul>
      </article>
      <article class="card">
        <h2>Data used</h2>
        <p>xcal uses Google account email addresses, calendar identifiers, event metadata required for synchronization, and encrypted OAuth tokens. That data is used only to operate this synchronization service.</p>
      </article>
    </section>

    <footer>
      <p>Service URL: <a class="text-link" href="${escapeHtml(origin)}">${escapeHtml(origin)}</a></p>
    </footer>
  </main>
</body>
</html>`;
}

export function renderLegalPage(
  title: string,
  paragraphs: string[],
  origin: string
): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)} | xcal</title>
  <style>
    :root {
      color-scheme: light;
      --bg: #f5f1e8;
      --panel: #fffdf8;
      --text: #1f2937;
      --muted: #5b6472;
      --border: #d6cfc2;
      --accent: #0f766e;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: Georgia, "Times New Roman", serif;
      background: linear-gradient(180deg, #efe7da 0%, var(--bg) 100%);
      color: var(--text);
    }
    main {
      max-width: 760px;
      margin: 0 auto;
      padding: 48px 20px 72px;
    }
    .card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 32px;
      box-shadow: 0 10px 30px rgba(31, 41, 55, 0.08);
    }
    h1 {
      margin: 0 0 12px;
      font-size: clamp(2rem, 5vw, 3rem);
      line-height: 1.05;
    }
    p {
      margin: 0 0 16px;
      font-size: 1.05rem;
      line-height: 1.7;
    }
    .eyebrow, footer {
      color: var(--muted);
      font-size: 0.95rem;
    }
    footer {
      margin-top: 24px;
      padding-top: 20px;
      border-top: 1px solid var(--border);
    }
    a {
      color: var(--accent);
    }
  </style>
</head>
<body>
  <main>
    <div class="card">
      <div class="eyebrow">xcal</div>
      <h1>${escapeHtml(title)}</h1>
      ${paragraphs.map((paragraph) => `<p>${escapeHtml(paragraph)}</p>`).join('')}
      <footer>
        <p>Questions about this deployment can be directed to the operator of <a href="${escapeHtml(origin)}">${escapeHtml(origin)}</a>.</p>
      </footer>
    </div>
  </main>
</body>
</html>`;
}

export function renderPrivacyPage(origin: string, xAuth?: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Privacy Policy | xcal</title>
  <style>
    :root {
      color-scheme: light;
      --bg: #f5f1e8;
      --panel: #fffdf8;
      --text: #1f2937;
      --muted: #5b6472;
      --border: #d6cfc2;
      --accent: #0f766e;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: Georgia, "Times New Roman", serif;
      background: linear-gradient(180deg, #efe7da 0%, var(--bg) 100%);
      color: var(--text);
    }
    main {
      max-width: 860px;
      margin: 0 auto;
      padding: 48px 20px 72px;
    }
    .card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 32px;
      box-shadow: 0 10px 30px rgba(31, 41, 55, 0.08);
    }
    h1 {
      margin: 0 0 12px;
      font-size: clamp(2rem, 5vw, 3rem);
      line-height: 1.05;
    }
    h2 {
      margin: 28px 0 12px;
      font-size: 1.25rem;
      line-height: 1.2;
    }
    p, li {
      font-size: 1.05rem;
      line-height: 1.7;
    }
    p {
      margin: 0 0 16px;
    }
    ul {
      margin: 0 0 16px 22px;
      padding: 0;
    }
    li + li {
      margin-top: 8px;
    }
    .eyebrow, .meta, footer {
      color: var(--muted);
      font-size: 0.95rem;
    }
    .meta {
      margin-bottom: 20px;
    }
    footer {
      margin-top: 28px;
      padding-top: 20px;
      border-top: 1px solid var(--border);
    }
    a {
      color: var(--accent);
    }
  </style>
</head>
<body>
  <main>
    <div class="card">
      <div class="eyebrow">xcal</div>
      <h1>Privacy Policy</h1>
      <p class="meta">Last updated: December 23, 2026</p>
      <p>xcal is a private Google Calendar synchronization tool that connects multiple Google calendars owned or managed by the same user and creates mirrored busy blocks across those calendars to prevent double-booking. This privacy policy explains how xcal accesses, uses, stores, shares, retains, and deletes Google user data.</p>

      <h2>Google User Data xcal Accesses</h2>
      <ul>
        <li>Google account email address and primary calendar identifier for each connected Google account.</li>
        <li>OAuth access and refresh tokens for the Google Calendar permissions shown during consent. Deployments may use the full Calendar scope or the narrower owned-event and read-only calendar metadata scopes.</li>
        <li>Google Calendar event data from each connected account's primary calendar that is needed for synchronization, including event ID, title, start date or time, end date or time, all-day status, status, recurring event ID, and last-updated timestamp.</li>
        <li>Metadata written onto xcal-created busy blocks, including the copied event ID, source account email, source event ID, internal tracked-event ID, recurring event ID when present, sync timestamps, and xcal private extended properties used to identify and manage app-created events.</li>
        <li>For diagnostics, xcal may fetch a specific Google Calendar event and receive additional event fields returned by Google for that event, such as organizer, attendee self-response, description, and extended properties.</li>
        <li>Limited operational log data about sync activity, such as timestamps, account IDs, counts of events found or copied, and error messages. Verification temporarily stores event identifiers, times and title digests to compare calendars. Completed checks retain aggregate results.</li>
      </ul>

      <h2>How xcal Uses Google User Data</h2>
      <ul>
        <li>To authenticate connected Google accounts and maintain ongoing calendar access needed for synchronization.</li>
        <li>To read changes from connected primary calendars using the Google Calendar API, including incremental sync tokens where available.</li>
        <li>To create, update, and delete xcal-managed busy blocks on the user's other connected Google calendars.</li>
        <li>To mark app-created busy blocks with private extended properties so xcal can avoid duplicate processing, identify its own events, and repair or delete them later.</li>
        <li>To operate, secure, debug, and support the synchronization service.</li>
      </ul>
      <p>xcal does not sell Google user data and does not use Google user data for advertising.</p>

      <h2>How Google User Data Is Shared</h2>
      <ul>
        <li>xcal writes busy-block copies of source events into the other Google calendars that the user has explicitly connected to xcal. Copies retain the event time and private tracking properties. Copies either include the meeting title and a description identifying the source account, or show only Busy. Events marked private in Google Calendar are always copied as Busy. A newly connected calendar sends Busy copies until the owner chooses Details. Incoming privacy sets the default for a destination. Owners can override it for each direction. Busy omits the description and source email. Details includes them. Off stops new copies and removes current and upcoming managed blocks. Past copies keep their existing details unless the owner also selects historical cleanup. You can choose the incoming default when connecting a calendar. Background sync updates existing copies in batches. Previously shared details may remain visible while changes are pending. xcal sets those copied events to private visibility so other viewers of that calendar generally see the event as Busy instead of seeing the full details.</li>
        <li>Google user data is processed by Cloudflare as the hosting and database infrastructure provider for this deployment, including Cloudflare Workers and Cloudflare D1.</li>
        <li>Authorized operators of this private deployment may access stored data when needed to operate the service, investigate sync issues, respond to support requests, or process deletion requests.</li>
        <li>If enabled, service health alerts send a generic status and incident timestamp to the operator’s configured endpoint. They omit event and account details. Other than the service providers and account-to-account syncing described above, xcal does not share Google user data with advertisers, data brokers, or unrelated third parties.</li>
      </ul>

      <h2>Storage and Protection</h2>
      <ul>
        <li>OAuth access tokens and refresh tokens are encrypted at rest in Cloudflare D1 using the deployment's encryption key.</li>
        <li>xcal stores only the Google Calendar data needed to track source events, manage copied busy blocks, and keep connected calendars in sync.</li>
        <li>${
          xAuth
            ? `xcal uses HTTPS and ${escapeHtml(xAuth)} for sign-in. xcal stores the identity issuer, subject and assigned permissions separately from Calendar connections.`
            : 'The production deployment uses HTTPS, and the admin interface is protected by Cloudflare Access.'
        }</li>
        <li>xcal-created busy blocks are tagged with private extended properties so they can be managed without exposing those properties publicly on the calendar.</li>
      </ul>

      <h2>Data Retention and Deletion</h2>
      <ul>
        <li>Connected-account records, encrypted OAuth tokens, sync tokens, and event-sync metadata are retained while the account remains connected and while that data is needed to operate synchronization.</li>
        <li>Recent sync logs are stored on a rolling basis and automatically trimmed so only a limited recent log history is kept in the database.</li>
        <li>When an account is removed from xcal, xcal deletes the stored account record and attempts to remove associated xcal-managed busy blocks from connected calendars as part of cleanup.</li>
        <li>Some limited operational log entries that reference an account may remain until they rotate out of the rolling sync log.</li>
        <li>Users can request deletion by removing the account from xcal through the admin interface or by contacting the operator of this deployment. Users may also revoke xcal access from their Google account permissions at any time.</li>
      </ul>

      <footer>
        <p>Questions or deletion requests for this deployment can be directed to the operator of <a href="${escapeHtml(origin)}">${escapeHtml(origin)}</a>.</p>
      </footer>
    </div>
  </main>
</body>
</html>`;
}
