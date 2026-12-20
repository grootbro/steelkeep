# Recovery Center

Open **Recovery Center** at `/recovery`. Choose a type and UTC publication
date or search for a source, storage name, ID or checksum. Open a row to see
its digest and use **All copies of this source** to compare recovery points.
The catalog includes active snapshots and completed folder and image archives
with recorded integrity metadata. Publication and recorded availability do
not prove that a restore will succeed.

## Database snapshots and Drive exports

Use **Check storage** to refresh object metadata. **Choose destination** opens
the existing restore workflow for users with restore permission. Select a
separate restore target, run preflight, review the source and destination and
confirm. Check validation in Jobs. Keep unresolved destinations isolated if
a restore stops after writing. Use **Drive recovery** to import an eligible
archive from another installation before picking it in the catalog.

## Offline recovery on another Linux host

Download the kit and original archive or manifest from the selected point
while the installation is available. Save the exact command from the dialog.
Keep trusted copies of the kit and hashes outside the source, separately
from your password or age identity. Each Python kit contains the helpers
for its format and a specific job ID and digests. No key, data, authorization
or client secrets are included. Review the kit and verify its provenance
before running it. Treat it as executable code.

Use a private directory on a fresh isolated Linux host, Python 3.10+ and an
unprivileged user. Install Restic for folders or age and zstd for images.
For multipart backups use local parts or a configured read-only rclone
Drive remote. Keep the original manifest bytes. Compare both hashes with
the independent record. Provide the correct key file with mode 0600.
Reserve space for the encrypted archive, working files, recovered data and
at least 8 GiB free. Run the displayed command with a new target path.
The kit stages multipart output on the target filesystem and verifies hashes.
It refuses existing targets. Inspect partial output after failure and choose
a fresh target on the next attempt.

Follow the [folder](server-file-recovery.md), [multipart](assemble.md) or
[disk image](disk-images.md) guide. Verify recovered data in isolation. For
disks, check `verified.json`, import copies into fresh volumes, then test boot
and application health with external traffic blocked. No cloud resources,
network cutover or live disk writes are initiated by this interface.

## Automation

`GET /api/v1/recovery/catalog` and MCP `list_recovery_points` require read
access. Both support `kind` (database, drive, folder or image), `sourceId`
(connection ID or file plan ID), `day` (YYYY-MM-DD UTC), `search` and
`offset`. Results include a total and up to 12 newest points per page.
The existing reviewed restore endpoint remains the only way to start a
database or Drive restore through this interface.
