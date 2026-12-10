# Steelkeep platform goal

Owner scope update · 31 October 2026

Owner delivery update · 24 November 2026

The November production checkpoint delivered native Google Drive in both
roles, reviewed file recovery, and the requested workspace quality pass (resizable/icon-rail
sidebar, aligned account/theme/logout, modal background locking and internal scroll,
client-side deep navigation, one initial loader, prepaint saved/dark theme and aligned
dropdowns). PRs #1 and #2 are merged; the final main CI passed on `4924d4f`.
Qualification and live-proof boundaries are recorded in `docs/google-drive.md` and
`docs/interface-quality-pass.md`. The broader platform goal remains in progress.

Next, connect and back up the owner's actual application databases on servers A, B,
C and the accessible VPN hosts through the platform/MCP. Files/projects/host images
are outside this first server batch. A separate agent may inventory hosts and recover
C's identity from history in parallel. Keep system/proof/cache and
legacy copies distinct from authoritative application databases. Preserve private
networking and working services, use restricted backup roles, respect the required
engine versions/consistency methods, and qualify missing transports/profiles before
claiming coverage. Check each archive by a complete independent download/hash.

No Mac application runtimes or Docker builds are authorized. Reuse existing images
and dependencies. The one-off small ready-package deployment below the shared-stand
8 GiB reserve is authorized; broader capture workspace requirements still need to
be satisfied. Preserve archives, source data, private credentials and rollback paths.

Build a complete self-hosted open-source backup and recovery platform for everyday use. The earlier goal's restriction against building a platform and its optional AI-agent scope are superseded by the owner's explicit instructions.

Use TypeScript, TanStack Start/Router/DB, Elysia, PostgreSQL metadata, S3-compatible artifacts, durable jobs/workers and timezone scheduling. OpenAPI/Scalar, native MCP and AI-agent management are required: named agents, scoped permissions, expiry, revocation and audit through shared application services.

Build the full backup and recovery workflow in the approved TypeScript stack with Steelkeep's original PNG artwork and Milk/Graphite/Blue Violet palette. Include compact owner setup and daily sign-in, one light/dark button, Overview, Connections, Plans, Jobs, Snapshots, reviewed Restore and Configuration. Guide the first backup from database and storage setup through checks, plan creation and execution to an inspectable artifact. Show operation phases, logs, history, availability and integrity evidence. Label connectivity, backup permissions, stored-object metadata and full-download checksum results separately. Record implemented behavior, open work and qualification evidence in [Capabilities](docs/capabilities.md).

Required engine profiles: PostgreSQL, MySQL, MariaDB, MongoDB, SQLite, Redis, ClickHouse and Microsoft SQL Server. Publish exact qualified versions, consistency guarantees, prerequisites and limitations. Implement retries, restart recovery, cancellation, idempotency, uncertain-outcome blocking, secret protection and separate empty restore-target guards. Never replay an uncertain restore or overwrite a source.

Complete usable installation/operation documentation and actual synthetic integration/E2E proofs through UI and MCP. Written tests, mocked views and CLI exit codes alone do not establish backup/recovery: require native dump/upload/download/restore, independent SHA-256 and database-content checks. Existing successful proofs do not qualify subsequent changes automatically.

Work in the repository and keep the capability and qualification ledgers current. Use relevant skills and parallel agents with disjoint write scopes. The lead agent integrates finished slices. Prefer existing dependencies, Vite and source mounts. Package at a deliberate checkpoint, and clean only verified obsolete project resources. Preserve data, archives and volumes.

Docker Desktop and local development processes are stopped. Continue code and design work locally. Use an isolated server stand for application and browser runs, dependency installation, builds, typechecks and tests. Prioritize the workflows and screen hierarchy recorded in [DESIGN.md](DESIGN.md).

Do not touch unrelated projects or production, connect or move real data/secrets, deploy, publish or incur expenses without separate authorization. Billing, paid Cloud, PITR and enterprise features remain outside scope unless separately requested. Continue autonomously until the agreed platform scope is complete, reporting tested behavior and material limitations honestly.
