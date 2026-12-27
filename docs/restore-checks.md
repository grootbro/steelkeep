# Scheduled PostgreSQL restore checks

In **Recovery Center → PostgreSQL restore checks**, select a backup plan and choose **Run now** for a trial. Open **Edit schedule** to enable daily or weekly checks at a fixed UTC hour. A check uses the newest retained snapshot from that plan at queue time. Check the snapshot ID when a newer backup has since landed. A manual check leaves the next scheduled time unchanged. Pause prevents future occurrences and keeps the current check and its history.

## What a successful check means

1. Steelkeep reads the complete PostgreSQL archive from Drive or S3 and compares its size and SHA-256 with the recorded values.
2. A matching PostgreSQL 17 or 18 server starts with no network, host mounts, external database connection or source credentials. An unprivileged database role restores the archive into an empty database inside that disposable container.
3. Queries against the restored tables compare per-relation row counts and both order-independent row digest sums with the backup manifest. The result records the snapshot, time, SHA-256 and physical table and row counts. The runner removes its own isolated container after each check.

These checks test database contents. Use a reviewed restore for schema, sequence, application startup and cutover testing. An isolated check is separate from a manual restore and from storage metadata checks. Existing notification channels receive the success or failure events they subscribe to.

This bounded profile accepts nonempty PostgreSQL custom dumps up to **256 MiB**, up to 500 populated or empty ordinary tables, and the supported pg_trgm extension profile. At least one ordinary table row is required. Large restored datasets can exceed the temporary database limit even if the compressed file fits. This limit applies only to isolated verification. Other backup and restore operations keep their existing limits.

## Linux Docker host

Run the schema migration for the same release as the web container. Use a local Docker Engine, Python 3.10+ and systemd. A trusted host service needs Docker privileges. Keep the Docker socket out of the web and worker containers. Review the scripts and pin the images before enabling the service. Use images matching your database major versions and supported extension profiles.

From a matching release checkout, as an administrator on the Docker host:

```sh
docker pull postgres:17-alpine
docker pull postgres:18-alpine
web=$(docker compose -f compose.selfhost.yaml ps -q web)
test -n "$web" || exit 1
install -d -m 0755 /opt/steelkeep-checks
install -d -m 0700 /etc/steelkeep
install -m 0644 scripts/postgres-sandbox.py scripts/steelkeep-restore-checks.py /opt/steelkeep-checks/
umask 077
cat >/etc/steelkeep/restore-checks.env <<CONF
STEELKEEP_WEB_CONTAINER=$(docker inspect -f '{{.Name}}' "$web" | cut -c2-)
STEELKEEP_POSTGRES_17=$(docker image inspect -f '{{.Id}}' postgres:17-alpine)
STEELKEEP_POSTGRES_18=$(docker image inspect -f '{{.Id}}' postgres:18-alpine)
STEELKEEP_DOCKER_ROOT=$(docker info --format '{{.DockerRootDir}}')
CONF
install -m 0644 deploy/systemd/steelkeep-restore-checks.* /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now steelkeep-restore-checks.timer
systemctl start steelkeep-restore-checks.service
```

Check **Runner online** in Recovery Center. For troubleshooting use `journalctl -u steelkeep-restore-checks.service`. During upgrades refresh the two scripts, the pinned image IDs and the web container name. Before maintenance, pause schedules and wait for any currently running check. To stop future polling, disable the timer.

The timer polls about every 45 seconds. Only one sandbox runs at a time. Missed intervals collapse to one check. The runner marks a lost check failed after one hour on its next poll. A failed result never certifies the snapshot. The host needs at least 3 GiB available memory and 9 GiB free on the temporary and Docker filesystems. The sandbox uses one CPU, up to 1536 MiB memory and 1 GiB for database files. A private temporary file holds the downloaded archive while it is verified. Only stale containers matching the runner's own name and label are eligible for cleanup.

## Automation

| REST | MCP | Required scope |
| --- | --- | --- |
| GET /api/v1/restore-checks | list_restore_checks | read |
| PATCH /api/v1/restore-checks/:id | update_restore_check | configure and restore:run |
| POST /api/v1/restore-checks/:id/run | run_restore_check | restore:run |

Use the **backup plan ID** as the path parameter or MCP `planId`. Read the check revision first. Supply `enabled`, `revision`, `frequency` (daily or weekly), `weekday` (Sunday = 0) and `hour` (0–23 UTC). For manual runs provide an `idempotencyKey` UUID and reuse it if the response is lost. The returned check ID acknowledges queueing. Look up its status in the report, which includes the newest result per plan and 50 recent checks.
