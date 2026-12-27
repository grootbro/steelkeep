# Back up server folders

An outbound Linux worker captures an approved folder, encrypts it locally with
[Restic](https://restic.readthedocs.io/en/stable/040_backup.html), and sends one
portable archive over HTTPS to Steelkeep for storage in Google Drive. Larger
archives travel in 128 MiB parts with a JSON manifest. Each run creates an
independent full snapshot. The worker needs no inbound port, Google
credentials, owner token or metadata database access.

Use this for bounded folders such as application uploads and static content.
Use database plans for live database files. Keep separate records of the database
snapshots, services, owners and mounts required to rebuild an application.
For whole-machine recovery, use the [disk image worker](disk-images.md) with read-only snapshots.

## Enroll and start

1. Install Python 3.10+ and Restic on Linux. The worker uses the standard library,
   Linux procfs and the Restic executable in `/usr/local/bin`, `/usr/bin` or `/bin`.
   Copy [steelkeep-file-worker.py](../scripts/steelkeep-file-worker.py) from the
   matching release to an administrator-owned directory.
2. Create a dedicated unprivileged service account. Give it read-only access to
   each selected source, and its own empty scratch directory with mode `0700`.
   Keep credentials and scratch outside all source roots. Protect their parent
   directories against changes by other users.
3. As installation owner, choose **Servers → Add worker**. Save the one-time
   worker token to a private file. Use a different random recovery password per
   server. Generate it once, save an offline copy, and test that copy before
   relying on a backup. Losing the password makes the encrypted archives
   unrecoverable. Neither the worker token nor Steelkeep's Drive recovery key
   can replace it.
4. Use absolute, canonical paths. Set the configuration, token and password files
   to mode `0600` and ensure the service account can read them. Use a single line
   of 32–512 printable ASCII characters without spaces for the password. Example
   creation under the service account, in a private directory with no existing key:

   ```sh
   (umask 077; set -C; openssl rand -hex 32 > /etc/steelkeep-worker/recovery-password)
   ```

   Example `/etc/steelkeep-worker/worker.json`:

   ```json
   {
     "origin": "https://backup.example.com",
     "tokenFile": "/etc/steelkeep-worker/token",
     "passwordFile": "/etc/steelkeep-worker/recovery-password",
     "scratch": "/var/lib/steelkeep-files/scratch",
     "roots": {"uploads": "/srv/example/uploads"}
   }
   ```

5. Start one supervised instance with a read-only system and write access only
   to scratch. For example, run the following as the service account:

   ```sh
   python3 /opt/steelkeep/steelkeep-file-worker.py run --config /etc/steelkeep-worker/worker.json
   ```

   Add `--once` for one poll. `idle` means nothing was assigned. `uploaded` means
   the server acknowledged the archive. The service polls every 15 seconds and
   sends a heartbeat every 25 seconds during an active job. Restart the service
   after changing its local configuration. Revoke a compromised token in the UI
   and enroll a replacement. Retain old recovery passwords for earlier backups.
6. Choose the reported folder alias and a writable Google Drive connection.
   Run a manual backup and prove recovery before enabling a schedule. The server
   receives aliases and encrypted bundles. The agent never accepts a filesystem
   path, shell command, or upload destination from a job. For a transient
   transfer error, the worker retries an identical indexed part up to five
   times while it holds the job lease. It never replays the final publication.
   After a lost final response, check the job and destination before requesting
   another run.

## Discover local services and folders

Upgrade the server to metadata schema 19 and copy the matching Linux folder
worker before opting in. Add `--discover` to its normal start command and
restart that worker. Older servers reject polls carrying discovery data.

```sh
python3 /opt/steelkeep/steelkeep-file-worker.py run --config /etc/steelkeep-worker/worker.json --discover
```

Open **Servers → Discovery** for that worker. Review a suggested connection
or folder plan before saving it. The worker cannot create plans, obtain
database credentials or start backups from hints. Confirm the database
location from the perspective of the Steelkeep database worker.

Each idle poll checks up to 2,048 visible Linux processes using only
`comm` and `cgroup`, plus up to 256 immediate entries per approved root.
It skips symlinks, never opens application files for discovery and requires
no Docker socket, inbound access, port scans or extra privileges. Compose
filenames, configuration names and upload folders help classify aliases.
The count of distinct visible container groups is a lower bound. Process
names and SQLite filename extensions can suggest an engine without proving
that a database is running. Hidden services, nested data and nonstandard
names can be missed. **Partial** indicates a known read failure or scan limit.

The report contains engine types, a container count, known categories for
existing aliases and the partial flag. Readers can view the latest report
and server timestamp via `GET /api/v1/server-files` or MCP `list_server_files`.
A job heartbeat does not refresh discovery. Remove `--discover` and restart
the worker to clear the report at its next poll. Revoking a worker also
clears its report.

### Isolated PID namespaces

For a folder worker with private PIDs, keep its sandbox intact. Optionally
install [the inventory service](../infra/steelkeep-inventory.service) and the
matching worker script under `/usr/local/lib/steelkeep/` as a root-owned,
readable file. Start the service with systemd. It runs as a separate dynamic
user without network access, worker credentials or Docker privileges.
It publishes only engine types, container count and completeness once per
minute. Local readers can see this summary. Bind the directory
`/run/steelkeep-inventory` read-only into the folder worker and add
`--host-report /run/steelkeep-inventory/inventory.json` alongside `--discover`.
Mount the directory so atomic replacements remain visible. Invalid or expired
reports (older than two minutes) mark discovery partial and allow normal
polling to continue. Folder hints always come from the enrolled worker.

For safety, these top-level markers flag a folder as possible database data:

- Regular files named `PG_VERSION`, `ibdata1`, `aria_log_control`, `WiredTiger`,
  `dump.rdb`, `appendonly.aof` or `master.mdf`.
- Directories named `pg_wal` or `appendonlydir`.

Names are matched case-insensitively. A flagged alias cannot be selected for
a new folder plan. A previously queued backup for that alias fails with
`DATABASE_FOLDER` at assignment, without starting capture or changing the
schedule. Use a database connection and choose a separate file root.
The normal archive checks still apply independently of discovery.

## Recover on another server

Save the job's SHA-256 separately from Drive over a trusted channel. For a
multipart job, keep the manifest SHA-256 too. Keep the corresponding recovery
password in a separate private location. Recovery works without a running
Steelkeep installation.

For a single archive, download the TAR from the job's Drive link as
`/recovery/download/snapshot.tar` and proceed directly to restore.

For a multipart archive, download the JSON manifest from the job's Drive
link. Download all referenced `.part` files without renaming them into
`/recovery/download/parts`. Reassemble using
[steelkeep-assemble.py](../scripts/steelkeep-assemble.py) from the same release.
Use the **archive** digest for `EXPECTED_SHA256` and the **manifest** digest for
`MANIFEST_SHA256`. The command checks each part, the full archive and the file
written to disk.

```sh
python3 /opt/steelkeep/steelkeep-assemble.py \
  --manifest /recovery/download/job.json \
  --manifest-sha256 "$MANIFEST_SHA256" \
  --sha256 "$EXPECTED_SHA256" \
  --parts /recovery/download/parts \
  --output /recovery/download/snapshot.tar
```

Alternatively, with a configured rclone Drive remote, replace `--parts` and
its argument with `--remote drive:backups --scratch /recovery/scratch` to
fetch parts directly. Choose the exact folder holding the parts. Keep the
manifest and every part until the retention period ends.

Run restore offline as an unprivileged user. Choose a private destination
parent. The target must **not exist**, including as a symbolic link.

```sh
python3 /opt/steelkeep/steelkeep-file-worker.py restore \
  --archive /recovery/download/snapshot.tar \
  --sha256 "$EXPECTED_SHA256" \
  --password-file /recovery/keys/recovery-password \
  --scratch /recovery/scratch \
  --target /recovery/staging/uploads
```

The command verifies the outer hash, reads and checks the Restic repository,
[dumps](https://restic.readthedocs.io/en/stable/050_restore.html) the single
`files.tar` snapshot, and checks the bytes of each file after writing. If recovery
fails during extraction, preserve that partial directory for inspection and use
another fresh destination. Independently compare files and test the application
against a separate recovered database before any cutover.

## Scope and limits

- Use stable roots with trusted parent directories and no path symlinks. Up to
  32 aliases are allowed, each starting with a lowercase letter and containing
  only lowercase letters, digits, underscores or hyphens, up to 48 characters.
- Upgrade the server first, then deploy the v2 worker. The server still handles
  v1 single-file jobs. A v2 worker sends archives up to 128 MiB directly and
  larger archives in up to 40,960 parts (5 TiB total). Both the input TAR and
  the encrypted archive must fit within 5 TiB. The worker requires an available
  lease and a valid job throughout transfer. Keep the reverse proxy request
  limit at least 128 MiB and allow enough time for a part to reach Drive.
- Keeping a job on one API process avoids an extra transfer. If the running
  archive digest is lost, Steelkeep records a verification job in PostgreSQL.
  The installation worker rereads the parts from Drive in the background,
  validates their individual and combined SHA-256 values and publishes the
  manifest. The original seven-day assignment deadline still applies. A crash
  before manifest reservation allows the readback to restart. Once a manifest
  ID is reserved, an uncertain publication requires reconciliation.
- Deploy the API and installation worker first. Replace the Python script
  when the remote worker is idle, preserving its credentials and permissions.
  Restart that worker to load the new script. Earlier v2 clients can acknowledge
  the handoff before verification finishes. Updated clients poll the result
  without resubmitting the publication. Check for a **Succeeded** job and its
  manifest before using the archive. A failed upload can leave parts in Drive.
- In **Servers**, each plan links to its latest job even outside the recent
  100. Use `GET /api/v1/server-files/jobs/{id}` or MCP `get_server_file_job`
  for a specific ID. After losing a manual run response, choose **Recover
  result** in the same tab to reuse its request key. Clients editing schedules
  can supply `expected` with the previously read `cron`, `timezone` and
  `enabled`. On `SCHEDULE_CHANGED`, reload the plan before saving again.
- Limit each folder to 20,000 entries and at most 48 nested path components.
  Capture checks available space as the files and repository are written.
  Reserve 8 GiB on each filesystem plus roughly 2.2 times the uncompressed
  folder size on scratch, allowing extra room for TAR and repository metadata.
  Recovery needs space for the assembled archive, unpacked repository,
  uncompressed TAR and original files. Use encrypted scratch storage since the
  worker processes unlinked temporary plaintext.
- Files and empty directories retain ordinary permission bits and modification
  times to whole seconds. Ownership, ACLs, xattrs and special mode bits are
  omitted. Symlinks, devices, sockets, FIFOs, `.cache`, `.git`, `node_modules` and
  `__pycache__` are skipped. Hard-linked files, nested mounts, empty captures,
  recognized database markers and SQLite headers fail the job. These checks
  cannot identify all databases. Select only known application folders.
- This is a live directory walk. Changes during reads can fail a capture.
  For cross-file consistency, select an application-generated export or stable
  filesystem snapshot. The outer archive contains Restic repository metadata
  and may expose the backup host name. File contents and names are encrypted.
  Keep trusted worker hosts and verify restored data before using it.

## Synthetic checks

On an isolated Linux stand with Restic installed:

```sh
STEELKEEP_ACCEPTANCE=synthetic-restic python3 tests/file-worker.py
```

The test exercises real Restic capture and offline restore with simulated
HTTPS replies, including a 513 MiB random file transferred across multiple
requests. It checks bytes, permissions, short reads, lost responses, an
incorrect password, an incorrect hash, refused paths and an existing target.
The separate historical
`scripts/restic-restore-proof.sh` exercises plain Restic, which has different
symbolic link behavior.
