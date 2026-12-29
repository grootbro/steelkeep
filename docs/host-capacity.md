# Host storage

**Storage** shows available space on the Linux host running the collector. A shared device appears once, with the highest reserve of its roles. Google Drive quotas, S3 usage and disks on other workers are outside this report.

## Install on the Docker host

Use Python 3.10+ and systemd. Run as an administrator from a matching Steelkeep release. The collector reads filesystem counters and selected log and cache file sizes. It needs no Docker socket, network access or cloud credentials.

```sh
install -d -m 0755 /opt/steelkeep-checks
install -m 0644 scripts/steelkeep-capacity.py /opt/steelkeep-checks/
install -m 0644 deploy/systemd/steelkeep-capacity.service deploy/systemd/steelkeep-capacity.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now steelkeep-capacity.timer
systemctl start steelkeep-capacity.service
systemctl list-timers steelkeep-capacity.timer
ls -l /var/lib/steelkeep-capacity/report.json
```

By default the collector measures `/` and `/var/lib/docker`. If Docker uses another directory, set `STEELKEEP_DOCKER_ROOT` in the optional root-owned file `/etc/steelkeep/capacity.env` before starting the service. Set `STEELKEEP_STAGING_ROOT` there to include a third path. Use existing absolute host paths outside private temporary and home directories. Confirm the actual mount with `findmnt -T PATH`. A missing required path prevents a fresh report.

Add this entry to the **web** service’s existing volume list at deployment. Keep all existing mounts. Bind the directory so atomic report replacements remain visible.

```yaml
- /var/lib/steelkeep-capacity:/run/steelkeep-capacity:ro
```

The root-owned state directory is dedicated to non-secret measurements. The report is readable by the unprivileged web process. Keep scripts, units and configuration writable only by administrators. Never mount the host root, Docker socket or log directories in the application for this feature.

## Verify and act

1. Check **Storage**, authenticated `GET /api/v1/storage/capacity` or MCP `get_host_capacity` with the `read` scope. Compare available bytes to `df -B1 / /var/lib/docker`, adjusting the paths as needed. The timer samples approximately every five minutes.
2. Allow **24 GiB** free on the system disk, **20 GiB** on Docker and **16 GiB** on separate staging storage. Compare the proposed peak allocation, including concurrent transfers and temporary copies, with the displayed headroom on each affected disk. Headroom is advisory and reserves no space. Existing worker scratch checks and the optional 8 GiB shared data volume guard apply independently.
3. Below reserve is **low**. Less than 2 GiB above reserve or a projected crossing within seven days gives a **warning**. A temporary upload can trigger a warning. Recheck after it finishes. The forecast uses the median of matching-hour changes on consecutive days from up to seven days of hourly samples. It needs at least 24 hours of history and a positive growth rate to estimate a future crossing.
4. **Unconfigured** means the report is absent. **Unknown** indicates unreadable or invalid data. After 15 minutes a report becomes **stale** and provides no usable staging budget. Check `journalctl -u steelkeep-capacity.service -n 20`, the timer and the directory mount. The worker's existing volume reading covers only its configured data volume.

The space review lists measured journal, cached package and active Docker JSON log sizes when accessible. These figures include live files. Review rotation limits and inactive caches first. Preserve current logs, active uploads, database volumes, rollback material and retained archives. The collector performs no cleanup.
