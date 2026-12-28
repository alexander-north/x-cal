# Xcal

Xcal keeps your availability in sync across the primary calendars of multiple Google accounts. Run it on your own Cloudflare Worker with D1. Each deployment is for one person.

For example, block time on your work calendar for personal appointments without sharing their titles. In the other direction, you can copy meeting titles to your personal calendar or switch off sharing altogether.

| Rule | What the destination receives |
| --- | --- |
| **Busy** | A private block titled **Busy**, without a description or source email |
| **Details** | A private block with the original title, source email and tracking IDs |
| **Off** | No new blocks. Current managed blocks are removed. Past blocks are kept unless you explicitly select historical cleanup. |

**Start with Busy on every calendar.** Adding a second calendar can start sharing in both directions immediately. A newly added calendar sends only Busy until you choose Details for a direction. Each destination also has an incoming default. A direct authorization without a privacy choice defaults to Details. Reconnecting preserves the previous setting and sends waiting updates on the next scheduled run. You can preview and apply individual directions under **Sync rules**. Changes run in batches, so previously shared details may remain visible until the update finishes.

Events marked private in Google are always copied as Busy, whatever the rule. Marking an event private later also hides its title on existing copies, including past ones.

Xcal skips free events, declined invitations, working locations and events with no duration. It tracks its own copies to avoid loops, refreshes a rolling window of at least 90 days, and retries failed writes. Sync is asynchronous. See the [sync specification](SPEC.md) for scheduling, repair and retention behavior.

## Self-hosting

You need Node.js 24 or newer, a Cloudflare account with a domain, Workers and D1, an XAuth issuer or Cloudflare Access, and a Google Cloud project. Use a fresh database and calendars you control. Start with disposable accounts so you can check both directions before connecting real data.

### 1. Prepare the project

```sh
npm ci
npm run typecheck
npm test
npm run test:worker
npx wrangler login
npx wrangler d1 create xcal-db
```

Copy [wrangler.example.toml](wrangler.example.toml) to `wrangler.toml`. Replace the example hostname with your own and paste the new D1 database ID into `database_id`. Use the same HTTPS hostname throughout. Keep the local configuration out of Git.

### 2. Restrict dashboard access

Choose one provider. The [XAuth client](vendor/x-auth-client/README.md) is bundled from a pinned public revision. Cloudflare Access remains available for installations without XAuth.

#### XAuth

Register a confidential client on your own [XAuth](https://github.com/alexander-north/x-auth) server with scopes `openid profile email`, client secret basic authentication and the exact HTTPS callback `https://calendar.example.com/api/xauth/callback`. Keep Google's Calendar consent callback separate. In your private Wrangler config, enable the XAuth variables from the example, enter your exact issuer and origin, and remove the Access example values. The optional secondary origin needs its own registered callback and a separate browser session.

After the first deployment in step 3, store the issued credentials and an independent random 32-byte base64url session key as Worker secrets.

```sh
npx wrangler secret put X_AUTH_CLIENT_ID
npx wrangler secret put X_AUTH_CLIENT_SECRET
npx wrangler secret put X_AUTH_SESSION_SECRET
```

The application denies dashboard access until an operator enrolls a verified issuer and subject pair. Confirm the subject directly with your issuer. Never infer it from email, Calendar consent or a request copied from the dashboard. XAuth reserves all subjects starting with `reviewer_` for managed demos. Xcal rejects these subjects at sign-in and on existing sessions, even if a local mapping exists.

After migrations, use a private D1 console or a parameterized operator tool to create the first owner. Replace the example literals safely.

```sql
INSERT INTO login_identities (issuer, subject, user_id, role, account_id)
VALUES ('https://auth.example.com/api/auth', 'verified-subject', 'primary', 'owner', NULL);
```

Owners can manage every calendar. For read-only status on one active calendar, use `restricted` and its account ID. Revoke access by deleting the specific issuer and subject mapping. Permissions are checked on each request. Changing a role requires a new mapping and fresh login. The display label is cosmetic. Use the exact configured HTTPS issuer to preserve session and permission checks.

#### Cloudflare Access

Create a dedicated Cloudflare Access self-hosted application for `calendar.example.com/admin` and its subpaths, using your chosen hostname. Allow only your own identity. **Anyone admitted by this application has full control of all connected calendars in Xcal.** Avoid shared application audiences and broad allow policies.

In `wrangler.toml`, set `ACCESS_ISSUER` to your team URL without a trailing slash and `ACCESS_AUDIENCE` to the application's 64-character audience tag. The Worker verifies signed Access tokens. Open `/admin` first to establish the secure cookie used for sibling routes, including Google consent. The public pages, status and optional Google notification endpoint must remain reachable without an Access login.

### 3. Configure Google and deploy

Enable the Google Calendar API, configure OAuth consent, and create a **Web application** OAuth client. Register the exact redirect URI `https://calendar.example.com/auth/callback` with your chosen hostname. Xcal requests full Calendar access by default. Review the consent screen, [Google's OAuth setup](https://developers.google.com/identity/protocols/oauth2/web-server), and the built-in privacy and terms pages for your deployment.

Generate a unique 32-byte encryption key locally. Store its 64 hexadecimal characters in a password manager. Keep it out of terminal recordings, commits and issue reports. Losing the key prevents the Worker from reading saved tokens.

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Apply the migrations to a new database only. Do not load the schema snapshot separately. The migrations start with sync paused. The following commands target your **remote** database and Worker. Enter the two OAuth values and encryption key at the secret prompts. Keep the database paused until all secrets are set.

```sh
npm run db:migrate
npm run deploy
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
npx wrangler secret put ENCRYPTION_KEY
```

Check that an anonymous browser cannot open the dashboard. Sign in through `/admin` and confirm that the database has no calendars. Activate the empty installation once, before adding accounts.

```sh
npx wrangler d1 execute xcal-db --remote --command "UPDATE sync_control SET mode='active' WHERE id=1 AND mode='paused' AND engine_version=2 AND NOT EXISTS (SELECT 1 FROM accounts); SELECT mode,engine_version FROM sync_control;"
```

Confirm that the result is `active` with engine version `2`. Do not use these installation instructions to replace an existing deployment.

### 4. Check synchronization

1. In **Add calendar**, connect two test accounts with **Show Busy only**. Review the matrix under **Sync rules**.
2. Create a timed event on one primary calendar. After the scheduler runs, check for a single private Busy block on the other calendar. Confirm it does not contain the title or source email.
3. Move the event, then cancel it. Check that the copy follows both changes. Repeat in the other direction and run **Verify calendars**.
4. Check `/admin/status` for detailed health. Public `/status` returns only `ok`, `state` and `checkedAt`.

Polling works without push notifications. To enable them, set `GOOGLE_NOTIFICATION_URL` in the local configuration to the public HTTPS endpoint on your host ending in `/notifications/google`, redeploy and check channel status. Keep the one-minute cron trigger enabled.

## Operator alerts

Optionally set `ALERT_WEBHOOK_URL` using `npx wrangler secret put ALERT_WEBHOOK_URL`. Use a private HTTPS endpoint. Alerts contain incident and recovery information without calendar contents or account names.

## Data and privacy

The operator controls the database, credentials and logs. Google access and refresh tokens are encrypted with the deployment key. D1 also holds account email addresses, event titles, times, identifiers, sync state and recent logs. **Busy limits what is copied. It does not hide source data from the deployment operator.** Treat database exports, captured requests and logs as sensitive. Review access policies before connecting any work account.

For bug reports, use synthetic examples. Never attach OAuth files, real event details, account identifiers, live configuration or unsanitized screenshots.

## Production updates

Apply pending D1 migrations in order, through [0011_blocking_events_index.sql](migrations/0011_blocking_events_index.sql), before releasing the matching Worker. Migration 0010 requests one check of each calendar for private events that were already copied with titles. The dashboard shows sync in progress until it finishes. The check cannot hide a title whose original event was already deleted, or a past copy in a direction set to Off. Remove those by hand if they matter. Migration 0011 only narrows an index, so it also works with the previous Worker.

See [private releases](RELEASE.md) for protected public checks, operator approval, encrypted local configuration and Worker rollback.

## Development

The automated checks run with generated identities and synthetic calendars. They do not verify your live Google consent configuration, Access policy or production quotas.

| Command | Coverage |
| --- | --- |
| `npm run typecheck` | TypeScript Worker sources |
| `npm test` | SQLite state, sync rules, authentication, HTTP routes and interface |
| `npm run test:worker` | Bundled Worker, local D1, signed test sessions and simulated Google API |
| `npm run test:queries` | Query plans and backlog costs |
| `npm run test:budget` | Seven simulated days of D1 usage |

For a local Worker, copy the example config, supply local-only bindings in `.dev.vars`, run `npm run db:migrate:local`, then `npm run dev`. The dashboard still requires a valid identity from the configured provider. The Worker integration test exercises authenticated flows without a live identity provider.

## License

[Apache License 2.0](LICENSE).
