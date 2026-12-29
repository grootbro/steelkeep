# Steelkeep capabilities

The Plans view reports schedule coverage, the last recorded slot and the latest
retained snapshot per plan. [Failure channels](notifications.md) can report skipped
slots. [Drive reconnection](google-drive.md) preserves linked plans, and the
[optional data volume guard](architecture.md) checks space before native work.

[Connection checks](connectivity-roadmap.md#local-worker-checks) report web
and local worker access independently in the connection profile, REST and MCP.

**Servers** uses separate outbound Linux workers for selected folders. See
[file backup and offline recovery](server-file-recovery.md) for credentials,
limits and a restore walkthrough. These workers receive only assigned folder aliases.
Native database operations still run on the installation worker.

The features below describe the implementation in this repository. Each test result
applies to the recorded revision, provider, engine and environment. See the
[acceptance ledger](acceptance.md), [engine profiles](engine-profiles.md) and
[native recovery results](server-runtime.md) for exact coverage.

## Reading the dashboard

**Recovery points** counts active database and Drive snapshots plus published folder and disk archives. **Backup storage** sums their recorded sizes by destination. Both exclude pending deletions. The metadata check in Recovery Center does not prove the archive bytes are intact.

**Needs attention** counts enabled schedules with a problem. **Restore tested** counts database and Drive sources with a successful restore of a retained snapshot. It excludes imported identities, designated restore targets and server archives. A successful validation followed by an interrupted job is shown separately.

The activity chart includes server jobs. Uploads count as running, and skipped server jobs have a separate status. The 30-day success rate uses succeeded, failed and interrupted jobs. Queued, active, cancelled and skipped records do not enter that ratio. REST and MCP expose the latest 100 database and Drive jobs in `jobs` and the latest 100 server jobs in `serverJobs`. Dashboard merges them by start of record and shows the newest 100 before filtering.

## Backup and recovery workflows

| Area | Implemented | Open work |
| --- | --- | --- |
| Overview | Infrastructure coverage, [host capacity](host-capacity.md), storage totals, a UTC activity chart, recent operations, job status counts and per-source evidence from manual restores and isolated [restore checks](restore-checks.md). A source profile shows which snapshot a validation applies to. | Qualify large history and verify the coverage of each number before expanding the chart or storage summaries. |
| Connections | Cursor pagination, four sort orders and filters by name, role, engine and last recorded availability. Explicit checks and revision-checked edits. Connection profiles show public configuration, related plans, jobs, snapshots and canonical recovery holds. Older-server fallbacks show their recent window. | Database discovery, per-source enable/disable controls and a database browser. Connection statistics describe recorded metadata. Physical storage capacity requires a separate measurement. |
| Backup plans | A selected source and one storage connection per plan. Manual execution, timezone cron, next-run previews and recorded schedule outcomes. Full plan history has server-side filters, five sort orders and installation and matching counts. [Retention](retention.md) supports keep-all, days and recent/weekly/monthly policies with preview and conditional deletion for qualified storage. | Select multiple databases, exclude tables, publish to multiple destinations with independent outcomes, and reuse schedules. |
| Storage | S3-compatible destinations and [Google Drive](google-drive.md) as a file source or archive destination. Drive supports browsing and verified import of portable archives for recovery on a fresh installation. | Provider quotas, separate volume management, and local, SFTP, FTP, SMB and Azure destinations. Drive provides review-only retention and keeps all archives. Automatic and reviewed conditional deletion require a qualified provider. |
| Snapshots | Full cursor history with source, storage, engine, date and availability filters. HEAD-based availability checks, stored SHA-256, revision-checked plain-text notes and retention locks. Authenticated downloads require `backup:download` and verify complete bytes. Reviewed single and bulk deletion requires `backup:delete` and records durable cleanup results and tombstones. Failed or uncertain deletion stays visible. | Longer cleanup history, broader provider/version and crash-boundary coverage, and more provider-specific conditional deletion profiles. |
| Restore | An actor-bound, expiring review checks source and destination identity, compatibility and target emptiness. An explicit confirmation and stored request key allow follow-up on the same command after a failed response or reload. Job history records source and target context. Uncertain writes retain the target reservation. | A dedicated restore history surface and scheduled restores. Scheduling needs durable destination identity, explicit review semantics and protection against replay of uncertain writes. |
| Run logs | Operations retain status, phase, timestamps, heartbeat, safe validation details and logs. Jobs and Snapshots share recent and full-history tables. The job inspector groups status and actions in one header above timestamped phases. | Broader adverse-outcome and version qualification. |

## Installation and operation

| Area | Implemented | Open work |
| --- | --- | --- |
| Database engines | PostgreSQL, MySQL, MariaDB, MongoDB, SQLite, Redis, ClickHouse and Microsoft SQL Server have bounded [engine profiles](engine-profiles.md). Exact native versions and recovery evidence are in [server runtime](server-runtime.md). | Broader engine/version/topology and adverse-path qualification. Firebird is outside the current engine scope. |
| Worker and connectivity | Direct connections to allowlisted endpoints, a singleton local worker with an epoch-fenced heartbeat, and queue reconciliation that preserves source and target recovery holds. Public web liveness, metadata readiness and worker status are separate observations. | Probe origin and execution identity, native SSH transport and outbound workers. See the [connectivity roadmap](connectivity-roadmap.md). |
| Authentication and automation | First-owner setup, email/password sign-in, Argon2id, revocable browser sessions and password change. Named AI-agent identities use scoped, expiring and revocable tokens. REST/OpenAPI and MCP share services and audit records. | Password recovery, two-factor authentication, multi-user roles, invitations and organization management. Execution credentials for remote workers will have their own policy. |
| Configuration | Keyboard-accessible tabs preserve drafts across owner account, API/MCP, notifications, agent permissions and installation settings. Controls appear when their services and scopes are available. | Define owning services before exposing new schedule, access and installation policy controls. |
| Notifications | Nine channel kinds with sealed credentials, success/failure rules, revision checks, queued test deliveries, bounded retries and explicit handling of uncertain outcomes. UI, REST and MCP expose attempt history. See [notifications](notifications.md). | Real provider and TLS qualification and per-source routing. |

## Recorded checks

- The connection-profile browser fixture verified deep links, profile-aware plan
  creation, stored edit values, last-check wording, job details, backup request
  keys and explicit restore review/confirmation. It also exercised read-only and
  missing-connection states. Desktop (1440×1000) and mobile (390×844) screenshots
  are in `output/playwright/connection-profile-{desktop,mobile}.png` for that run.
- Isolated server snapshot `4faa176ee9343e4d0ad5d7b106b5dff5a412b37572061e2e6cd056e8e5e89d29`
  passed both TypeScript configurations, 78 default tests and 612 assertions.
  Synthetic PostgreSQL checks passed 51 note assertions and 223 connection-history
  assertions covering 137 connections, 116 jobs, four sort orders, exact byte
  totals, recovery holds and scoped REST/MCP reads. Those fixtures used no native
  engine, S3 or external provider.
- Design checks span six main sections, authentication, dialogs, empty states
  and long content. The first 120-case run on snapshot `747fa278…` recorded
  harness initialization errors. The corrected run covered 18 affected cases
  without page errors, missing assets, document overflow or theme mismatches.
  See [design validation](design-validation.md).
- [Plan history](plan-history.md) passed 184 assertions on 137 plans. The
  [download qualification](snapshot-downloads.md) passed 53 real S3/HTTP assertions
  for complete SHA-256/bytes, corrupt-object refusal, permission checks, token
  revocation and cancellation cleanup. See [snapshot notes](snapshot-notes.md)
  and [reviewed deletion](snapshot-deletion.md) for the corresponding metadata
  and native S3 evidence.
- The [worker recovery tests](../tests/worker-recovery.integration.test.ts) exercise
  stale ownership, exhausted delivery, rollback and preservation of restore holds.
  For real worker starts and database round trips, use the separate qualification
  recorded with those releases. Browser fixtures establish rendering and wiring.
  Native recovery requires complete archive verification and checks of restored data.

## Linux server recovery

The [folder worker](server-file-recovery.md) can send large encrypted archives in
verified parts. The [image worker](disk-images.md) streams a prepared set of
read-only snapshots once. Both use outbound HTTPS, the same server plan API and
an [offline assembler](assemble.md). Disk recovery writes fresh raw files.
Snapshot acquisition, cloud resource provisioning, network isolation and cutover
remain operator steps. A completed upload does not certify a boot or service recovery.
