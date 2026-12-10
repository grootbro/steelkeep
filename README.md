<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="public/brandassets/lockup-dark.png">
  <img src="public/brandassets/lockup-light.png" alt="steelkeep" width="420">
</picture>

### Database backups. A clear path to recovery.

Self-hosted backups for eight database engines and Google Drive folders.<br>
Schedule backups, follow jobs, and verify restores into a separate destination.

<p>
  <a href="#project-status"><img src="https://img.shields.io/badge/status-alpha-F59E0B?style=flat-square&amp;labelColor=0F172A" alt="Status: alpha"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-6366F1?style=flat-square&amp;labelColor=0F172A" alt="License: MIT"></a>
  <a href="#database-profiles"><img src="https://img.shields.io/badge/database_engines-8-3B82F6?style=flat-square&amp;labelColor=0F172A" alt="Eight database engine profiles"></a>
  <a href="#api-and-ai-agents"><img src="https://img.shields.io/badge/MCP-native-8B5CF6?style=flat-square&amp;labelColor=0F172A" alt="Native MCP server"></a>
</p>

**[Self-host](#self-host)** · **[Database profiles](#database-profiles)** · **[Google Drive](#google-drive)** · **[MCP and API](#api-and-ai-agents)**

</div>

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/dashboard-dark.png">
  <img src="docs/assets/dashboard-light.png" alt="Steelkeep dashboard with snapshot totals, job activity by status, recent operations and storage by volume" width="1440" height="1323">
</picture>

<p align="center"><sub>Steelkeep running with synthetic demo data · <a href="docs/assets/dashboard-light.png">Light</a> · <a href="docs/assets/dashboard-dark.png">Dark</a> · <a href="docs/assets/README.md">Capture details</a></sub></p>

## What you can do

| Workflow | How it works |
| :--- | :--- |
| **Run backups on your schedule** | Connect a supported database or Google Drive folder. Run a backup now or schedule it in your timezone. Store archives in S3-compatible storage or Google Drive. |
| **See what’s recoverable** | Inspect each source’s latest retained snapshot, its object check and its latest verified restore. Open job logs or download an archive with complete-byte SHA-256 verification. |
| **Restore with a review** | Choose a separate empty target and review its identity before writing. Inspect the result of the checksum and restored-data validation. |
| **Keep and automate** | Set days-based or GFS retention, protect snapshots with locks, and grant scripts and AI agents scoped access through REST, OpenAPI or native MCP. |

## Project status

> [!IMPORTANT]
> **Steelkeep is alpha software.** All eight database profiles have synthetic native
> backup and restore evidence for specific versions and configurations. Check your engine’s
> [profile](docs/engine-profiles.md) and the [runtime qualification](docs/server-runtime.md),
> then test a restore on your installation. The current [CI results](https://github.com/grootbro/steelkeep/actions/workflows/ci.yml)
> cover source checks and the isolated Drive interface.

## Database profiles

| Engine | Current profile | Capture and prerequisites |
| --- | --- | --- |
| PostgreSQL | 17 / 18 | Exported snapshot; exact matching-major clients and restore target. Sequence changes during capture refuse publication. [Qualification](docs/server-postgres18.md). |
| MySQL | 8.0, ordinary InnoDB tables | Real MySQL 8 clients and an explicitly permitted server-wide read lock. |
| MariaDB | 11, ordinary InnoDB tables | Separate MariaDB 11 clients and an explicitly permitted server-wide read lock. |
| MongoDB | 8.0 standalone | Database Tools 100.20; explicitly permitted, journaled server-wide fsync lock. |
| SQLite | Worker-local initialized files | Native Online Backup; separate allowlisted source and target mounts. |
| Redis | Standalone 7 / 8, one logical database | Atomic native DUMP/RESTORE with absolute expiry; up to 5,000 keys / 64 MiB. |
| ClickHouse | 25.8, Atomic / plain MergeTree | Server-native backup, an owner-maintained idle window and a backup disk shared with the worker. |
| SQL Server | 2019 / 2022 profile; 2022 tested | Read-only source, .NET 10 Linux x64 / DacFx 170.5.96; BACPAC logical portability. |

Archives currently have a **2 GiB limit**. Each profile has version, schema and
consistency requirements; eight adapters do not imply arbitrary-version or cluster support.

<details>
<summary><strong>Read the engine boundaries before connecting a database</strong></summary>

MySQL/MariaDB refuse stored programs, views, triggers/events and non-InnoDB tables.
MongoDB replica sets/shards and ClickHouse distributed/replicated tables need additional
profiles. SQL Server BACPAC is logical portability, not native `.bak`, log-chain recovery
or PITR. Source locking and maintenance requirements vary by engine.

Read the [full profiles](docs/engine-profiles.md), [native tooling](docs/native-tooling.md)
and [independent runtime evidence](docs/server-runtime.md).

</details>

## Google Drive

Back up a selected Google Drive folder, or use Drive to store database and file
archives. Connect once with Google OAuth from **Connections → Add connection → Google Drive**,
then choose a source folder, backup storage, or both.

Keep the archive and its `.recovery.json` descriptor together. On another server,
attach the archive folder, import a copy with full SHA-256 verification, and review
a separate empty restore target. The archive and descriptor carry the metadata the
new installation needs. Save the separate recovery key for encrypted Drive-file archives.

The initial file profile supports My Drive, ordinary files and portable
Docs/Sheets/Slides exports. Read the [Google Drive setup and recovery guide](docs/google-drive.md)
for OAuth configuration, exact limits, provider requirements and qualification status.

On 11 December 2026, a deployed Steelkeep release backed up a synthetic PostgreSQL 17
database to Drive and restored it into a separate PostgreSQL 17 database. An independent
client matched the archive SHA-256 and compared the restored rows, constraints, indexes
and sequence state. [PostgreSQL recovery proof](docs/google-drive.md#postgresql-recovery-proof)

## The workspace

Filter connections, plans, snapshots or jobs. Open a connection to see its recent
activity, storage and recovery history. **Configuration → Installation** shows the
worker’s last heartbeat. The desktop sidebar can resize or collapse, and the light
or dark theme follows your saved preference. [Interface checks](docs/interface-quality-pass.md)

## Self-host

Set up with Bun 1.4 and Docker Compose. The worker needs access to your source database and archive storage. Use an S3-compatible bucket or configure [Google Drive](docs/google-drive.md). Run setup as the intended non-root service owner. Native package pins are in [Dockerfile.engines](Dockerfile.engines). SQL Server uses the optional [x64 extension](Dockerfile.mssql) and applicable Microsoft terms.

### 1. Prepare your installation

From a source checkout:

```sh
git clone https://github.com/grootbro/steelkeep.git
cd steelkeep
bun install --frozen-lockfile
bun scripts/setup-local.ts
```

### 2. Configure access

Edit `.env` before starting. Set exact database and S3 hostnames in `STEELKEEP_ALLOWED_HOSTS`. For HTTPS also set:

```dotenv
STEELKEEP_PUBLIC_HOSTS=backup.example.com
STEELKEEP_ALLOWED_ORIGINS=https://backup.example.com
STEELKEEP_SECURE_COOKIE=true
```

### 3. Build once and start

Keep the generated `.steelkeep/key`, `.steelkeep/token` and `.steelkeep/metadata-password` private. Setup preserves existing files. Build the web and multi-engine worker once, then start:

```sh
docker compose -f compose.selfhost.yaml pull database
docker compose -f compose.selfhost.yaml build migrate
docker compose -f compose.selfhost.yaml build worker
docker compose -f compose.selfhost.yaml up -d --no-build --pull never
```

The web server binds `127.0.0.1:4310` on the host. Put your HTTPS reverse proxy in front of that port and preserve the Host header and streaming responses. Compose provisions PostgreSQL for Steelkeep’s metadata. Configure your archive storage separately. Worker-local SQLite files and ClickHouse shared disks need explicit mounts and allowlists. [Engine profiles](docs/engine-profiles.md)

### 4. Create your account

Create a private, single-use setup link immediately before opening it:

```sh
docker compose -f compose.selfhost.yaml exec \
  -e STEELKEEP_SETUP_ORIGIN=https://backup.example.com \
  web bun scripts/setup-owner.ts
```

The link expires in five minutes and contains no installation key. Choose your name, email and password; later visits use ordinary sign-in. For loopback-only HTTP testing, use `http://127.0.0.1:4310` and `STEELKEEP_SECURE_COOKIE=false`. See [authentication](docs/authentication.md).

### Your first backup

1. In Connections, add your database and archive storage, then test both. Use a dedicated database role with the documented permissions.
2. Create a plan with that source and destination. Start manually or configure a timezone schedule.
3. Follow the actual worker phases in Jobs. Open the resulting snapshot to inspect size, SHA-256, availability and logs.
4. Test recovery into a separate empty destination. A stored archive and a successful restore validation are distinct results.

> [!NOTE]
> Keep an independent protected copy of the metadata encryption key. Losing it makes
> stored connection credentials unrecoverable. Drive-file archives are encrypted by
> Steelkeep. Database dumps retain their native format, and storage-side encryption
> is managed by your storage provider.

## API and AI agents

Connect your MCP client to your installation:

```text
https://backup.example.com/mcp
```

| Interface | Endpoint | Use it for |
| :--- | :--- | :--- |
| **MCP** | `/mcp` | Native Streamable HTTP tools for AI agents |
| **REST** | `/api/v1` | Scripts, integrations and application commands |
| **OpenAPI / Scalar** | `/openapi` · `/openapi/json` | Browse the API and its schemas |
| **Agent guide** | `/steelkeep-agent.md` | Installation-served operating instructions |

Create an agent in **Configuration → AI agents**, then give its token to your MCP
client as a bearer credential. The default grant is read-only and expires in 24 hours.
Tokens are shown once and stored hashed. Delegation cannot increase permissions or
outlive its issuer; revocation includes descendants. No model-provider account is required.

<details>
<summary>Available agent scopes</summary>

`read` · `configure` · `backup:run` · `restore:run` · `jobs:cancel` ·
`agents:manage` · `backup:delete` · `backup:download`

See [authentication and agent access](docs/authentication.md).

</details>

## How recovery stays deliberate

An empty-target review expires and is bound to the actor, source artifact, destination identity and permissions. SHA-256 is checked before restore writes. Unknown restore outcomes retain a destination reservation and are never automatically replayed; inspect partial data and prepare a fresh target.

Snapshot availability HEAD checks inspect object metadata, not downloaded bytes. Native downloads and restores verify complete bytes. Manual deletion requires a reviewed selection and explicit acknowledgement; ambiguous conditional deletes stay held without retry. See [downloads](docs/snapshot-downloads.md), [reviewed deletion](docs/snapshot-deletion.md) and [retention](docs/retention.md).

## Documentation

| Start here | Go deeper |
| :--- | :--- |
| [Installation](docs/server-installation.md) | [Architecture](docs/architecture.md) |
| [Engine profiles and permissions](docs/engine-profiles.md) | [Native tooling](docs/native-tooling.md) |
| [Sign-in and AI agents](docs/authentication.md) | [Recovery acceptance evidence](docs/acceptance.md) |
| [Google Drive and portable recovery](docs/google-drive.md) | [Drive setup and limitations](docs/google-drive.md#initial-file-profile-and-limits) |
| [Retention policies](docs/retention.md) | [Runtime qualification](docs/server-runtime.md) |
| [Snapshot downloads](docs/snapshot-downloads.md) | [Feature parity and remaining work](docs/databasement-parity.md) |
| [Reviewed deletion](docs/snapshot-deletion.md) | [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) |
| [Server file recovery pilot](docs/server-file-recovery.md) | [Worker health and recovery](docs/architecture.md) |

## Built with

**TypeScript** · **TanStack Start / Router / DB** · **React** · **Elysia** · **Bun**<br>
PostgreSQL metadata · Kysely · pg-boss · S3-compatible archives

The web dashboard, REST API and MCP server call the same application services.
Native tools run in the worker.

## Development

The synthetic development fixtures contain deliberately public disposable credentials. Never reuse them for real services. Follow [architecture and development evidence](docs/architecture.md) and the guarded acceptance scripts; heavy native fixtures are opt-in.

```sh
bun run typecheck
bun run typecheck:acceptance
bun run test
```

Default tests do not start database fixtures. The CI workflow installs locked dependencies,
runs both TypeScript checks and default tests, and builds the web application.
See the [GitHub CI results](https://github.com/grootbro/steelkeep/actions/workflows/ci.yml);
these checks do not qualify native recovery.

Some historical acceptance harnesses deliberately require their original absolute checkout
and fixture identities. They are operator-specific tools, not a portable test suite;
don't remove their guards just to run them elsewhere. Native acceptance requires
independent archive-byte and restored-data checks. Historical proofs don't automatically
qualify newer source, packages or images. See the [acceptance ledger](docs/acceptance.md),
[native tooling](docs/native-tooling.md) and [parity tracker](docs/databasement-parity.md).

## Contributing and license

See [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md). Steelkeep source is [MIT licensed](LICENSE). Adapted Databasement interface material, fonts and optional Microsoft tooling retain their respective [notices and terms](THIRD-PARTY-NOTICES.md). Salt.md was an interaction reference; its AGPL source/assets were not copied.
