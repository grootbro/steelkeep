<div align="center">

<a href="docs/assets/dashboard-dark.png"><img src="docs/assets/readme-poster.png" alt="Steelkeep — Backups you can restore. Dashboard with recovery points and 14 days of job activity."></a>

<p><strong>Eight database engines. Google Drive. Linux folders and disk images.</strong><br>
Manage backups and test restores from one self-hosted dashboard.</p>

<p><strong><a href="#self-host">Self-host</a> · <a href="#database-profiles">Databases</a> · <a href="#google-drive">Google Drive</a> · <a href="#recovery-center">Recovery&nbsp;Center</a> · <a href="#api-and-ai-agents">MCP and API</a></strong></p>

</div>

## What can I back up?

| Source | Storage | Restore to |
| :--- | :--- | :--- |
| [Database](docs/engine-profiles.md) | S3 or Drive | Separate empty database |
| [My Drive folder](docs/google-drive.md) | S3 or Drive | Empty Drive folder |
| [Linux folder](docs/server-file-recovery.md) | Drive | New directory on another host |
| [Linux disk snapshots](docs/disk-images.md) | Drive | New raw disk images |

Use S3-compatible storage or Google Drive. For Drive-to-Drive backups, choose an archive folder outside the source tree.

**Screenshots** · [Dashboard](docs/assets/README.md#dashboard) · [Server discovery](docs/assets/README.md#server-discovery) · [Recovery Center](docs/assets/README.md#recovery-center)

> [!IMPORTANT]
> **Steelkeep is in alpha.** Check the [tested configurations](docs/server-runtime.md) for your engine.
> Keep an independent copy of your data until you’ve restored and checked it on your own installation.

## Self-host

Start with **Bun 1.4**, **Docker Compose** and a non-root service account. Compose runs the web app, a worker and PostgreSQL for Steelkeep’s metadata. Bring your own archive storage.

### 1. Prepare the installation

```sh
git clone https://github.com/grootbro/steelkeep.git
cd steelkeep
bun scripts/setup-local.ts
```

Setup creates `.env` and private files under `.steelkeep/`. Keep the directory out of Git and back up the metadata encryption key (`.steelkeep/key`) separately. You’ll need that key to recover saved connection credentials.

### 2. Configure access

In `.env`, replace the example `STEELKEEP_ALLOWED_HOSTS` list with the exact database and storage hostnames reachable from the containers. This example allows one PostgreSQL host and one S3 endpoint.

```dotenv
STEELKEEP_ALLOWED_HOSTS=db.example.com,s3.example.com
```

Using Drive? Complete [Google OAuth setup](docs/google-drive.md#one-time-server-setup) before starting the stack.

<details>
<summary><strong>Serving Steelkeep over HTTPS</strong></summary>

Point your reverse proxy at `127.0.0.1:4310`. Preserve the Host header and streaming responses. Replace the example domain in these settings and in the owner command below.

```dotenv
STEELKEEP_PUBLIC_HOSTS=backup.example.com
STEELKEEP_ALLOWED_ORIGINS=https://backup.example.com
STEELKEEP_SECURE_COOKIE=true
```

For large Linux archives, allow requests of at least 128 MiB. See [server installation](docs/server-installation.md) for network, storage and upgrade guidance.

</details>

### 3. Build once and start

```sh
docker compose -f compose.selfhost.yaml pull database
docker compose -f compose.selfhost.yaml build migrate
docker compose -f compose.selfhost.yaml build worker
docker compose -f compose.selfhost.yaml up -d --no-build --pull never
```

Check readiness using the configured host. For HTTPS, replace `http://127.0.0.1:4310` with your public origin, such as `https://backup.example.com`.

```sh
curl -fsS --retry 10 --retry-connrefused --retry-delay 2 \
  http://127.0.0.1:4310/api/v1/ready
```

Wait for the readiness check to return `ready`. It checks the web app and metadata database. After signing in, check the worker heartbeat in **Configuration → Installation**.

### 4. Create the first owner

For a local installation, run this command and open the private link within five minutes.

```sh
docker compose -f compose.selfhost.yaml exec web bun scripts/setup-owner.ts
```

<details>
<summary><strong>Generate the link for an HTTPS domain instead</strong></summary>

```sh
docker compose -f compose.selfhost.yaml exec \
  -e STEELKEEP_SETUP_ORIGIN=https://backup.example.com \
  web bun scripts/setup-owner.ts
```

</details>

Already have an account? Open [Steelkeep on localhost](http://127.0.0.1:4310) or your HTTPS domain and sign in with your email and password.

<details>
<summary>Forgot the owner password?</summary>

Use an interactive terminal on the Docker host, with the checkout matching the deployed version. The administrator helper asks twice with hidden input. Successful reset signs the owner out of existing browser sessions. The email, agent tokens and backups stay unchanged.

```sh
python3 -I scripts/steelkeep-owner-password --container "$(docker compose -f compose.selfhost.yaml ps -q web)"
```

</details>

## Your first backup and restore

Try this with a small PostgreSQL database and a separate empty target on the same major version.

1. **Connections** · Add the source, archive storage and restore target. Test the connections and check worker access.
2. **Backup plans** · Choose the source and storage, then start a manual backup.
3. **Jobs** · Follow the capture and upload. Open the resulting snapshot to see its size and SHA-256.
4. **Recovery Center** · Select the snapshot, choose **Check storage**, then **Choose destination**. Review the target and confirm the restore.
5. **Jobs** · Read the validation result. Query the restored database and compare a few known records before enabling a schedule.

[See a PostgreSQL → Drive → PostgreSQL recovery test](docs/google-drive.md#postgresql-recovery-proof) with independent checks of the archive, rows, constraints, indexes and sequences.

## Infrastructure and storage

Open **Dashboard → Infrastructure** to find a disconnected worker, a folder without a plan or a source that only gets manual backups. Select **Review gaps** to focus on work that needs attention.

**Dashboard → Storage** separates recorded backup sizes from measured free space. [Install the optional Linux collector](docs/host-capacity.md) to see disk reserves, trends and cleanup suggestions. The same measurements are available through `GET /api/v1/storage/capacity` and the read-only MCP tool `get_host_capacity`.

## Recovery Center

**Can you still restore last night’s backup?** In **Recovery Center → Restore checks**, run a trial or schedule daily or weekly verification. Steelkeep checks SHA-256, then restores PostgreSQL, MySQL or MongoDB into a disposable database and compares the data with its manifest. It can also decrypt and recover server folders and disk images into temporary storage. Restore checks use available workspace and memory, with a free-space reserve. [Configure the runner and recovery keys](docs/restore-checks.md).

Open **Jobs → All operations** for a live view of databases, Drive and server archives. Select **Servers** to track a file upload or open a specific job, including older jobs. The Dashboard chart covers 7, 14 or 30 days. Its disk card shows free space when the data volume probe is configured.

Press **⌘K** or **Ctrl+K** to jump to a page, connection or recent job. In **Jobs** and **Snapshots**, save up to six filter sets per view in this browser. Search text stays out of saved filters.

Search by source, destination, UTC date, ID or SHA-256. Use **All copies of this source** to compare recovery points. **Check N snapshots** shows how many database and Drive objects can be checked on this page. The check reads storage metadata. Each row also shows whether that exact copy has a verified restore. Folder and disk archives show their publication record separately.

| Question | Where to look |
| :--- | :--- |
| Did the scheduled backup run? | **Dashboard** shows the last scheduled result and the latest copy separately. A manual run leaves a missed slot visible. |
| Is the archive still there? | **Check storage** refreshes object metadata. A full download verifies the archive bytes against SHA-256. |
| Has this copy been restored? | **Jobs** shows validation for the selected restore. Check which snapshot was tested before relying on that result. |
| What if the original server disappears? | Save the [offline recovery kit](docs/recovery-center.md) for a Linux archive, its trusted hashes and all archive files in advance. Keep the decryption key separately. |

If a restore stops after writes may have started, Steelkeep keeps the destination reserved. Inspect it before proceeding and use a fresh target for another attempt.

**Missed runs** · Server folder failures and skipped schedules share the same delivery history as database jobs. Enable automatic delivery and failure alerts in **Configuration → Notifications**. [Notification channels](docs/notifications.md) include email, Telegram, Slack, Discord and webhooks.

**Retention** · Keep everything by default, or preview [retention policies](docs/retention.md) on supported S3-compatible storage. For Google Drive, review the estimated savings and protected snapshots before deciding what to keep. Drive previews never delete files.

## Database profiles

Native database jobs run on the installation worker. The archive limit is **2 GiB** for a database or My Drive source. Individual engine limits may be lower.

| Engine | Profile | Before you connect |
| :--- | :--- | :--- |
| [PostgreSQL](docs/server-postgres18.md) | 17 or 18 | Match the client and target major version. Sequence changes during capture prevent publication. |
| [MySQL](docs/server-sqlclients.md) | 8.0 · InnoDB | Use MySQL 8 clients and explicitly allow a server-wide read lock. |
| [MariaDB](docs/server-sqlclients.md) | 11 · InnoDB | Use MariaDB 11 clients and explicitly allow a server-wide read lock. |
| [MongoDB](docs/server-mongodb.md) | 8.0 · standalone | Use Database Tools 100.20 and explicitly allow a server-wide fsync lock. |
| SQLite | Initialized local files | Mount separate source and target roots on the worker and allowlist both. |
| Redis | Standalone 7 or 8 | One logical database, up to 5,000 keys and 64 MiB. Atomic capture blocks other commands. |
| ClickHouse | 25.8 · Atomic | Plain MergeTree tables, an idle window and a shared backup disk. |
| [SQL Server](docs/server-mssql.md) | 2019 or 2022 · 2022 tested | Read-only source and optional Linux x64 DacFx helper. Exports a logical BACPAC. |

Check [schema restrictions and permissions](docs/engine-profiles.md) and [native tooling](docs/native-tooling.md) before scheduling. Database archives retain their native format. Configure encryption at the storage provider.

## Google Drive

In **Connections → Add connection → Google Drive**, choose **Back up a folder**, **Store backups in Drive**, or both. Keep the archive folder outside the source tree. Review the [provider requirements](docs/google-drive.md#google-requirements-and-primary-documentation) for your use case.

- **Capture files.** My Drive supports up to 1,000 entries and 32 levels. Docs, Sheets and Slides become DOCX, XLSX and PPTX files. [See export limits](docs/google-drive.md#initial-file-profile-and-limits).
- **Move to another installation.** Keep each database or Drive export with its `.recovery.json` descriptor. Open **Drive recovery** to [import and verify the archive](docs/google-drive.md#recover-on-another-server). Save the [separate recovery key](docs/google-drive.md#save-the-drive-file-recovery-key) for encrypted `.skdrive` files.
- **Reconnect an account.** Use [Manage connected accounts](docs/google-drive.md#reconnect-an-existing-account) to renew access while preserving linked folders and schedules.

## Linux servers

Enroll an outbound HTTPS worker in **Servers**. Run the folder worker with `--discover` to report visible database engines, container counts and approved folder categories. If a suggested folder needs storage, **Connect Drive** starts in storage mode. After sign-in, review the selected worker and folder before saving the plan. A container count alone cannot identify the databases that need backups.

- **Folders** · Schedule [encrypted Restic snapshots](docs/server-file-recovery.md) of uploads, media or completed exports. Use native database backups for live database files.
- **Disks** · Prepare consistent, read-only snapshots first. Run a [one-time image job](docs/disk-images.md) with zstd and age. Test boot and application health on an isolated host after recovery.

The v2 protocol supports **up to 5 TiB** per archive in [verified parts](docs/assemble.md) of up to 128 MiB. Both input and encrypted output must fit. Keep the original manifest and every part together. Folder recovery needs the Restic password. Image recovery needs the private age identity.

## API and AI agents

Create an agent in **Configuration → AI agents**. Give its bearer token to your MCP client through its secret store. The default token is read-only and expires in 24 hours.

| Interface | Path | Try it |
| :--- | :--- | :--- |
| MCP · Streamable HTTP | `/mcp` | Ask for `get_schedule_health`, then `list_recovery_points`. |
| REST | `/api/v1` | Read `GET /api/v1/worker/status`. |
| Scalar · OpenAPI | `/openapi` · `/openapi/json` | Browse operations or generate a client. |
| Agent guide | `/steelkeep-agent.md` | Read the operating instructions for your installation. |

> **Try a read-only request**
>
> Which plans missed their last run? For each affected source, show the latest copy and the last snapshot that passed a restore test.

Grant `backup:run` only to agents that should start backups. Restore, download and deletion each have separate [permissions](docs/authentication.md).

## Project resources

[Architecture](docs/architecture.md) · [Capabilities](docs/capabilities.md) · [Recovery evidence](docs/acceptance.md) · [CI](https://github.com/grootbro/steelkeep/actions/workflows/ci.yml) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [MIT license](LICENSE)

Steelkeep uses TypeScript, TanStack Start, React, Elysia and Bun. PostgreSQL stores metadata. The dashboard, REST API and MCP server share the same application services.

<details>
<summary><strong>Development checks</strong></summary>

```sh
bun install --frozen-lockfile
bun run typecheck
bun run typecheck:acceptance
bun run test
```

Use disposable fixtures for development. Default tests do not start database fixtures. Keep the checkout and fixture guards in historical acceptance scripts. See the [acceptance ledger](docs/acceptance.md) for the separate native recovery tests.

</details>
