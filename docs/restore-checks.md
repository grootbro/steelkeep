# Scheduled restore checks

In **Recovery Center → restore checks**, select a backup plan and choose **Run now** for a trial. Open **Edit schedule** to enable daily or weekly checks at a fixed UTC hour. A check uses the newest retained snapshot from that plan at queue time. Check the snapshot ID when a newer backup has since landed. A manual check leaves the next scheduled time unchanged. Pause prevents future occurrences and keeps the current check and its history.

## What a successful check means

Steelkeep pins the newest successful publication when the check enters the queue. It verifies the complete stored byte count and SHA-256 before restoring. A missing or incompatible copy cannot silently fall back to an older one. Open a result to see its snapshot ID, timing, digest and counts. A check proves only that snapshot. Newer backups need their own checks.

| Source | What is restored and compared |
| --- | --- |
| PostgreSQL 17, 18 | Custom dump, physical table counts and both row digest sums per relation |
| MySQL 8.0, 8.4 | SQL dump, per-table row counts and data digests |
| MongoDB 8.0 | Gzip archive, collection and index metadata, BSON document counts and digests |
| Server folders | Single or multipart Drive archive, Restic repository read check, decrypted file extraction in a private directory |
| Disk images | Drive archive, age decryption, zstd decompression and image verification in temporary files |

Database checks require a supported manifest and nonempty data. Each check uses a disposable container without external networking, host mounts or source credentials. Folder and image checks run unprivileged in a private workspace. Keep an independent copy of your recovery key.

### How large a snapshot can I check?

The runner uses current capacity instead of fixed 256 MiB and 1 GiB thresholds. It reads the published size before downloading, checks disk space during writes and verifies the entire SHA-256. Only one check runs at a time. Backup creation, file-format and ordinary download limits are unchanged.

| Check | Space needed above the reserve |
| --- | --- |
| Database | One staged dump. The restored database must fit the container’s memory-backed data directory. |
| Restic folder | The larger of twice the encrypted archive size during repository extraction, or the repository plus the recovered files during streamed extraction. |
| Disk image | The encrypted archive plus the raw images. The image headers are checked before writing the output. |

Allow additional space for filesystem overhead and the runner’s write buffer. The default free-space floor is 8 GiB. To raise it, set `STEELKEEP_ARCHIVE_RESERVE_GIB` in the runner environment. This applies to the scratch filesystem and to the Docker filesystem for database checks. If the runner cannot maintain the floor, the check fails and the snapshot remains unverified. Look for **Insufficient space** or **Insufficient memory** in the check details, then free resources or use a larger runner.

Database sandboxes reserve at least 3 GiB of host memory for other workloads and take at most 75% of available memory. They need a budget of at least 2 GiB, including database processes. The data directory receives that budget less 512 MiB for PostgreSQL and MySQL or 1 GiB for MongoDB. RAM limits apply to expanded data and indexes. Compressed size alone cannot predict the memory needed.

A successful check does not test application startup, cutover or bootability. Use a separate recovery drill for those. Existing notification channels receive the success or failure events they subscribe to.

## Linux Docker host

Run the schema migration for the same release as the web container. Use a local Docker Engine, Python 3.10+ and systemd. A trusted host service needs Docker privileges. Keep the Docker socket out of the web and worker containers. Review the scripts and pin the images before enabling the service. Use images matching your database major versions and supported extension profiles.

From a matching release checkout, as an administrator on the Docker host:

```sh
docker pull postgres:17-alpine
docker pull postgres:18-alpine
# Include only the engine versions you operate.
docker pull mysql:8.0.46
docker pull mysql:8.4
docker pull mongo:8.0
web=$(docker compose -f compose.selfhost.yaml ps -q web)
test -n "$web" || exit 1
install -d -m 0755 /opt/steelkeep-checks
install -d -m 0700 /etc/steelkeep
install -m 0644 scripts/*-sandbox.py scripts/check_resources.py scripts/steelkeep-restore-checks.py scripts/steelkeep-file-worker.py scripts/steelkeep-image.py /opt/steelkeep-checks/
umask 077
cat >/etc/steelkeep/restore-checks.env <<CONF
STEELKEEP_WEB_CONTAINER=$(docker inspect -f '{{.Name}}' "$web" | cut -c2-)
STEELKEEP_POSTGRES_17=$(docker image inspect -f '{{.Id}}' postgres:17-alpine)
STEELKEEP_POSTGRES_18=$(docker image inspect -f '{{.Id}}' postgres:18-alpine)
STEELKEEP_MYSQL_80=$(docker image inspect -f '{{.Id}}' mysql:8.0.46)
STEELKEEP_MYSQL_84=$(docker image inspect -f '{{.Id}}' mysql:8.4)
STEELKEEP_MONGODB_80=$(docker image inspect -f '{{.Id}}' mongo:8.0)
STEELKEEP_DOCKER_ROOT=$(docker info --format '{{.DockerRootDir}}')
CONF
install -m 0644 deploy/systemd/steelkeep-restore-checks.* /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now steelkeep-restore-checks.timer
systemctl start steelkeep-restore-checks.service
```

Check **Runner online** in Recovery Center. For troubleshooting use `journalctl -u steelkeep-restore-checks.service`. During upgrades refresh all runner scripts, the service unit, the pinned image IDs and the web container name. Before maintenance, pause schedules and wait for any currently running check. To stop future polling, disable the timer.

The timer polls about 45 seconds after each run ends. Missed intervals collapse to one check. The default time budget is one hour and can be shortened with `STEELKEEP_CHECK_TIMEOUT_SECONDS` (60–3600). Heartbeats continue during large restores. An abandoned job is marked failed after 70 minutes on the next poll. Only stale containers matching the runner’s own name and label are eligible for cleanup.

## Server recovery keys

Install Restic for folders, or age and zstd for disk images. Use trusted executables in `/opt/steelkeep-checks` or the system path. Create `/etc/steelkeep/archive-checks` as root with mode 0700. Make only the required keys visible to the service, preferably using a systemd read-only bind into that directory.

- `<plan-id>.key` takes priority. Use the matching Restic password or age identity for the plan.
- `<worker-id>.worker.key` is an optional Restic fallback only for plans sharing that worker’s password.
- Each key must be a regular root-owned file, mode 0400 or 0600, without links. Never put keys in the web container, repository or API. An absent key blocks the check. An incorrect key fails the restore.

For large restores, give the service a private, disk-backed `/tmp`. A RAM-backed temporary directory competes with the isolated database for memory. Scratch files are removed after success or failure, including when the parent times out a child.

The timer advertises available profiles on each poll and serializes all engines. Each schedule is independent of backup creation. Spread weekly checks across quiet hours and review a manual trial before enabling them.

## Automation

| REST | MCP | Required scope |
| --- | --- | --- |
| GET /api/v1/restore-checks | list_restore_checks | read |
| PATCH /api/v1/restore-checks/:id | update_restore_check | configure and restore:run |
| POST /api/v1/restore-checks/:id/run | run_restore_check | restore:run |

Use the **database or file plan ID** as the path parameter or MCP `planId`. Read the check revision, engine and any blocking reason first. In successful results, `tables` and `rows` represent collections and documents for MongoDB. For server archives `rows` counts recovered entries and `tables` is 1. Supply `enabled`, `revision`, `frequency` (daily or weekly), `weekday` (Sunday = 0) and `hour` (0–23 UTC). For manual runs provide an `idempotencyKey` UUID and reuse it if the response is lost. The returned check ID acknowledges queueing. Look up its status in the report, which includes the newest result per plan and 50 recent checks.
