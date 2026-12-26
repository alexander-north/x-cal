# x-cal synchronization contract

x-cal mirrors availability among one person's Google accounts. Each primary calendar can send and receive availability. Each direction is configured independently. The implementation uses a Cloudflare Worker, a one-minute cron trigger and D1; there is no Durable Object or sub-minute scheduler.

## Availability and timing

- Mirror ongoing events and events starting within a 91-day snapshot, refreshing daily with a short scheduling margin so at least 90 days remain covered. Record actual coverage; overdue refreshes are unhealthy.
- Treat cancelled, transparent (Free), self-declined, working-location and zero-duration timed events as nonblocking. Accepted, tentative and unanswered invitations remain blocking unless explicitly Free.
- Expand recurring events with Google's `singleEvents=true`. Each instance has its own identity and can be changed or cancelled independently.
- Preserve timed instants and all-day date ranges. All-day end dates are exclusive in the source calendar's timezone. A timezone change recomputes that calendar's all-day boundaries and rescans it; other calendars continue syncing. Reject malformed or ambiguous time ranges without advancing the source cursor.
- Keep historical blocks when events naturally age out. An explicit cancellation, move outside the window or change to Free removes obsolete blocks, including previously future blocks.
- Copies use `X-Cal: {title}` or `Busy` according to the source-to-destination rule. Directions set to Off have no expected active copy. An original whose visibility is `private` or `confidential` always uses `Busy`, on every route. Busy-only copies omit the description and source email. All copies have private visibility, opaque transparency, no reminders or attendees, and private source identity metadata. Only positively identified managed events may be edited or deleted.

## Durable state and recovery

`migrations/` defines the database. `schema.sql` is an equivalent fresh-database snapshot, not an upgrade script.

| Table | Responsibility |
| --- | --- |
| accounts | Encrypted credentials, timezone, source cursor, page checkpoint, maintenance mode and successful/failed poll timestamps |
| events | Latest desired source state, including cancellations, compact source payload, content revision and full-scan generation |
| copies | Durable Google event identity, pending/present/deleted state, applied content revision, remote etag, last-applied interval/payload and a transactional pending-repair marker (verification timestamps remain for compatibility) |
| sync_repairs | Current per-event/per-target work, retry delay and managed-lookup page checkpoint |
| orphan_copies | Managed blocks found without a local mapping, pending safe adoption or cleanup |
| sync_lock / sync_fence | Global lease and transactional stale-owner rejection |
| sync_jobs / scan_pages | Resumable window audits, account-level receipts and compact page identity markers |
| sync_control | Engine mode/version, resumable migration, work summary and daily row usage |
| sync_log | Bounded invocation summaries with per-source reads and source-to-destination changes |
| verification | One resumable scan or its latest aggregate report |
| sync_rules | Per-direction exceptions to incoming privacy, with cascading cleanup on removal |
| alert_state | Persistent incident start, delivery status and retry time |

A source page, its replacement work and its next cursor commit in one D1 batch. A full scan has fixed boundaries across all pages. Missing-source cleanup occurs only after the last page succeeds. A 410 sync token or invalid page cursor causes a fresh authoritative scan; existing identities are retained.

Repairs derive their action from the current source row. Acknowledgement checks both the selected job revision and current source hash. A cancellation can retire work even if no remote ID was ever reserved. Duplicate recovery stays pending until a metadata lookup completes. Timestamps never establish which content was applied. The engine reserves a random Google-compatible ID in D1 before POST; ambiguous success is recovered by reading that ID. Confirmed deleted IDs get a new persisted generation. Legacy managed blocks are adopted by source metadata, and duplicates are removed after a canonical block is present.

Updates use complete PUT payloads, so timed/all-day conversion does not retain incompatible old fields. GET/list ownership checks and `If-Match` etags precede updates and deletes. Unexpected ownership changes produce visible repair failures rather than modifying an unrecognized event.

Target polling enqueues repairs for changed managed etags, including cancelled copies. Identical write echoes do not enqueue work. Independent window audits check the next 24 hours hourly, the next week every six hours, and the full horizon daily. A wider completed check also certifies its smaller windows. Receipts replace per-copy verification writes; missing blocks are inferred only after all audit pages complete. Full Re-sync requests a fresh source baseline and explicit target work while retaining identities and applied revisions; it reports partial while work remains.

## Scheduling and limits

Up to two due sources are polled per minute, targeting a three-minute feed interval for six accounts. Confirmed change notifications use a ten-second coalescing delay and a 15-minute fallback poll. Delayed or lost callbacks can extend discovery to that fallback interval. Changed events get deadlines based on both desired and last-applied intervals: two minutes after detection for ongoing/next-day effects, 27 minutes within a week, six hours minus discovery time within a month, and 24 hours minus discovery time beyond a month. End-to-end targets are five minutes, 30 minutes, six hours and 24 hours respectively. These are healthy-workload targets, not guarantees during outages, imports or overload. Successive edits retain the earliest unresolved deadline. Clock-driven promotions are indexed.

Each invocation budgets 45 Google requests and 45 D1 statements, including batch members and transactional guards; release capacity remains reserved. Each source may process two pages of up to 500 entries. An existing token retains its original page size until a new full baseline installs the replacement options. A completed full scan gets an early follow-up delta poll. A 1,000-instance source snapshot is covered by local regression tests; bigger/slow calendars may miss freshness targets and must surface degraded health.

Selection uses bounded per-destination, per-priority retry indexes. Provider failures back off the destination for at most five minutes, or longer if Retry-After asks, without blocking source discovery or other targets. A rejection that concerns one copy (an invalid payload, a conflict or changed ownership) backs off that copy alone, up to an hour, while the rest of the destination continues. New content for a failed copy is tried again at once. Reconnecting a calendar saves its new credentials and clears the waits and errors left by the old ones in one transaction. A turn that began with the old credentials cannot record their failure afterwards. A manual sync tries that calendar's waiting updates in both directions without resetting their failure counts. Neither action shortens a Retry-After longer than five minutes. Background checks receive a turn every five minutes during repair backlogs. A reserved repair slot every ten minutes alternates between eligible month and distant work, so a week-level backlog cannot starve either tier. Work progresses sooner whenever capacity is available. Metadata lookups are limited to adoption/duplicate recovery; normal mapped writes use the known Google ID. A lookup continues across short pages, restarts after deleting a duplicate, and never holds up other queued work.

D1 reports measured row reads/writes to a per-invocation accumulator. Audits and target backfills use an index that holds only events that block time, so a calendar full of free or declined events does not use up the daily allowance. Background work stops after approximately 800,000 reads or 45,000 writes per UTC day and resumes after reset. These are soft stop thresholds: a started atomic batch and release accounting may exceed them. They deliberately leave room below the free account allowance, and do not measure unrelated D1 consumers or all HTTP reads. Compare them with Cloudflare Analytics before release. SQL/fetch limits remain separate.

The global lease lasts 120 seconds, renews before operations when needed, and fences every sync-state write transaction. Google requests time out after ten seconds. A stale owner cannot commit new state or release its successor's lease. External operations are not distributed transactions; stable IDs and conditional writes make uncertain outcomes recoverable.

## Maintenance

Purge and Remove are durable account modes. The scheduler resumes them, with at most 15 deletions in a turn. Purging/removing accounts are excluded from normal mirroring. A cleanup cursor advances over empty pages; after deletions, listing restarts to avoid mutation-induced pagination skips.

Purge fixes a cutoff on its first listing. Google filtering and a local interval check restrict deletion to managed events ending after that cutoff. Historical mappings and pending jobs survive. A bounded target backfill rebuilds the active window. Other sources retain their tokens. Remove cleans that account's managed events and its source blocks on every other account. Credentials and tracking survive failures until remote cleanup completes; final D1 deletion is transactional and child-first.

Local reset commands use the same lease and enqueue Worker work. `clear-tracking --yes` is disabled because forgetting remote identities creates unsafe recovery conditions. Destructive form submissions honor Cancel before any asynchronous request is sent.

A privacy change commits the setting and a resumable cursor under the lease. Up to eight existing copies per destination are queued at a time. Current blocks go first, then history. A copy that fails, or whose source cannot be read, keeps retrying without holding back later pages; the pass completes only when every queued copy is done. The scheduler pauses new pages at 22,000 writes or 400,000 reads for the UTC day to leave room for sync. A reversal restarts the cursor and outstanding jobs use the latest setting. Late edits or cancellations can leave history outside the desired set. A verified retained block is updated in place at its existing time. Missing historical blocks are left absent.

An event's visibility is part of its stored revision. When it becomes private, every copy that still has a title is queued as a privacy update, including past copies, which keep their recorded interval. The stored visibility survives deletion of the original, because Google's tombstones omit it. Audits and verification expect Busy for these events. Releases before migration 0010 did not record visibility. That migration requests one resumable listing per source, from its oldest tracked event through the active window, to find private originals already copied with titles. Convergence is not reported until it finishes. Two kinds of copy can keep an earlier title: one whose original was already deleted, since its visibility can no longer be read, and a past copy on a route set to Off, which Off leaves unchanged.

## Directional sync rules

Connecting a calendar stores a Busy rule from it to every destination whose default is Details, in the same transaction as the account. Its titles are not sent until the owner chooses Details. For other pairs, the destination's incoming privacy setting provides the default. Custom rules override it in one direction only. No pair can target itself. The global destination toggle is unavailable while exceptions exist. Database triggers refresh a compact rule snapshot on the sync control row whenever an exception changes. The engine reads this with the lease to avoid scanning all pairs on each turn.

Only an authenticated owner can preview and apply changes. Preview reads local counts and binds the proposed settings to the operator, calendar set, current defaults, rule revision and a ten-minute expiry. Apply validates the preview under the lease. Exceptions, resumable work and invalidation of earlier verification results commit in the same fenced transaction.

New work, destination audits, backfills, orphan handling, repair execution and verification use the effective direction. A worker rechecks the current rule even for previously queued writes. Off prevents new mirrors and removes current managed copies after identity, interval and etag checks. History stays by default. Explicit history removal applies only to tracked copies on selected routes during that pass. A later change supersedes queued work. Re-enabling a route starts a bounded scan of live originals and retains their source cursors. Rule changes use the same batch and daily headroom controls as privacy changes.

## Independent verification

An owner can request a read-only comparison with Google across a fixed 91-day window. The scheduler reads one page of up to 100 events per available turn. It compares originals with managed copies by source identity, time, visibility, privacy, title, description, reminders and transparency. Temporary checkpoints keep event identifiers, times and title digests. On completion the checkpoint is replaced by totals and per-destination discrepancy counts. Provider errors, changed calendar settings, scans older than two hours or checkpoints reaching 1,200,000 bytes abort the check without certifying a partial result.

Google calendars are read at different times and ordinary synchronization continues during verification. Concurrent edits can produce transient differences. A separately confirmed repair requests fresh source baselines for all calendars. Normal ownership checks and conditional writes apply. Recheck after convergence. An unrecognized event may still require operator review.

## Health and operations

Authenticated `/admin/status` separates `converged` from `state` (`healthy`, `catching_up`, `degraded`). It returns HTTP 200 for current coverage and checks with no breached deadlines, including intentional backlog within policy; 503 means stale/unknown coverage, overdue work, failed providers, migration/maintenance, paused mode or budget throttling. Source freshness allows the active polling interval plus two minutes, five minutes for ordinary polls and 17 minutes for confirmed notification channels. Failed provider checks back off independently so other calendars can progress. Horizon coverage must reach at least 90 days from the request time. Audit age and actual frozen bounds are checked, so cached success cannot remain healthy after the Worker stalls.

Health reads only account/job metadata, indexed queue heads and a periodically repaired summary. Queue changes atomically mark the summary dirty; failed or deferred summary updates are retried. Changed totals refresh at most once every five minutes, counting each queue in one pass; unchanged totals refresh hourly. Summary timestamps disclose age, and actual queue heads independently prevent a stale zero count from claiming convergence. An audit is a periodic fallback: silent remote drift can take its audit interval plus repair time to recover. A status request does not contact Google to prove every event anew.

The Worker verifies XAuth sessions against local issuer and subject permissions, or verifies signed Cloudflare Access identities against a pinned issuer and audience. It requires same-origin POSTs and binds Calendar OAuth state to the initiating operator. Edge Access policy remains an additional deployment control. Public `/status` exposes only `ok`, `state` and `checkedAt`. Optional [operator alerts](README.md#operator-alerts) use the same policy.

## Validation

`npm test` runs stateful scenarios against real SQLite with foreign keys and transactions, with a deterministic Google fake for pagination, tokens, etags, tombstones, failures and lost responses. Tests also exercise migration preservation, CLI lease coordination, HTTP health behavior and destructive-action cancellation. `npm run typecheck` checks the Worker sources.

Live Google behavior, deployment Access policies, cron activation and production quotas require deployment validation. Use disposable calendars for live recurrence, cancellation/restoration and timed/all-day conversion checks before treating a new release as production-verified.

`npm run test:queries` measures real D1 query plans with 1×/10×/100× history, thousands of upcoming non-blocking events and delayed work. `npm run test:budget` replays seven days with actual D1 metering, daily horizon refreshes, near-window concentration, changes, silent drift and health checks.
