# Back up server folders

An outbound Linux worker captures an approved folder, encrypts it locally with
[Restic](https://restic.readthedocs.io/en/stable/040_backup.html), and sends one
portable archive over HTTPS to Steelkeep for storage in Google Drive. Each run
creates an independent full snapshot. The worker needs no inbound port, Google
credentials, owner token or metadata database access.

Use this for bounded folders such as application uploads and static content.
Use database plans for live database files. Keep separate records of the database
snapshots, services, owners and mounts required to rebuild an application.
Boot disks and whole-machine images require separate recovery procedures.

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
   path, shell command, or upload destination from a job. A lost upload response
   requires checking the job and destination before requesting another run.

## Recover on another server

Download the specific archive from the job's Drive link. Copy its SHA-256 from
Steelkeep over a trusted channel. Use the matching recovery password and a private
destination parent. The target must **not exist**, including as a symbolic link.
Run offline as an unprivileged user:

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
- Both the input tar and encrypted bundle must fit in 512 MiB each. Limit each
  folder to 20,000 entries and at most 48 nested path components. A reverse proxy
  may impose a lower request size or timeout. Reserve 8 GiB plus 1.5 GiB of
  free scratch space. Recovery also checks target space. Use encrypted scratch
  storage since the worker processes unlinked temporary plaintext.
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

The test exercises the worker's real Restic capture and offline restore with
simulated HTTPS replies. It checks bytes, permissions, an incorrect password,
an incorrect hash, refused paths and an existing target. The separate historical
`scripts/restic-restore-proof.sh` exercises plain Restic, which has different
symbolic link behavior.
