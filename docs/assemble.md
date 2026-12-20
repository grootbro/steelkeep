# Reassemble a multipart backup on another host

Keep a copy of [the assembler](../scripts/steelkeep-assemble.py) from the same
release. It runs on Linux with Python 3.10+ and needs no Steelkeep instance.
It reconstructs the encrypted archive. You still need the recovery key and the
restore tool for that archive format.

## Before an incident

1. Record the completed job ID, format, byte count, archive SHA-256 and manifest
   SHA-256 outside the backup folder, through a trusted channel. Retain the
   decryption key separately. Record which images and database backups belong
   together.
2. Keep `steelkeep-<job-id>.json` and **every** referenced `.part` file.
   A set of parts without its completed manifest cannot be assembled by this tool.
3. Rehearse the full recovery on an isolated host, including application checks.
   Passing this step establishes that the encrypted archive is intact. It does
   not establish that an image boots or that a live database is consistent.

## Assemble on a recovery volume

Download the original JSON manifest from the completed job's Drive link. Preserve
its exact bytes. Set `EXPECTED_SHA256` to the trusted **archive** digest and
`MANIFEST_SHA256` to the separate **manifest** digest, both in lowercase hex.
The second digest is optional for assembly and recommended for every recovery.
A checksum copied from the downloaded JSON alone cannot authenticate that JSON.

Use an unprivileged account, private directories and absolute paths without
symlinks. Allow the full encrypted size plus 8 GiB free on a filesystem that
supports hard links. Use an unused output filename. The assembler reads back
the staged file to verify its SHA-256 before publishing it with mode `0600`.
An existing file or symlink blocks publication.

**Offline.** Download the parts into one directory with their original names.
No network or additional packages are needed.

```sh
python3 scripts/steelkeep-assemble.py \
  --manifest /recovery/job.json --manifest-sha256 "$MANIFEST_SHA256" \
  --sha256 "$EXPECTED_SHA256" --parts /recovery/parts \
  --output /recovery/verified.archive
```

**From Drive.** Configure a trusted [rclone Drive remote](https://rclone.org/drive/)
with read access to the backup folder on the recovery host. Use a remote that
supports [copy by ID](https://rclone.org/drive/#copyid). The example reads the
`backups` folder on the configured `drive` remote. Keep authentication material
in rclone's protected configuration. Provide a private scratch directory with
at least 8 GiB plus 513 MiB free, in addition to the output bytes if both share
the volume.

```sh
python3 scripts/steelkeep-assemble.py \
  --manifest /recovery/job.json --manifest-sha256 "$MANIFEST_SHA256" \
  --sha256 "$EXPECTED_SHA256" --remote drive:backups \
  --scratch /recovery/scratch --output /recovery/verified.archive
```

The assembler checks the folder's [listing](https://rclone.org/commands/rclone_lsjson/)
against the manifest by filename, ID and size, skips shortcuts and refuses
ambiguous names. It fetches up to four parts at a time by ID. Each part is
verified before any of its bytes are written. Both modes require an exact
match for the complete archive digest. Allow memory for a 128 MiB part plus
Python and manifest metadata.

For a `restic-tar` job, continue with [folder recovery](server-file-recovery.md#recover-on-another-server),
using the assembled file as `--archive`. A `disk-image` requires its own image
recovery procedure. Do not extract either archive onto a running system.

## Verify a stream with limited disk space

Use `--stdout` only with a pipe. This Bash example verifies a complete stream
without writing an assembled archive. A nonzero exit from either process fails
the check. Read the verification result on standard error.

```bash
set -o pipefail
python3 scripts/steelkeep-assemble.py \
  --manifest /recovery/job.json --manifest-sha256 "$MANIFEST_SHA256" \
  --sha256 "$EXPECTED_SHA256" --remote drive:backups \
  --scratch /recovery/scratch --stdout | sha256sum
```

**A receiver can get a partial stream.** Each part passes its individual hash
check first. The final part is withheld until the combined digest matches.
A failure can still occur after earlier bytes have been emitted. Never pipe
directly to a disk device, a live service or a destructive command. Preserve
any partially restored target for inspection and use a new one for a new attempt.

## Synthetic checks

On an isolated Linux runner, run
`STEELKEEP_ACCEPTANCE=synthetic-restic python3 tests/assemble.py`.
The test uses generated parts and a simulated rclone executable. It covers local
and remote assembly, changed bytes, missing parts, mismatched Drive identities,
a broken pipe, the free-space guard and refusal to replace an existing output.
