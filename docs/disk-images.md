# Recover a Linux server from Google Drive

An image job reads one prepared snapshot set, compresses it with zstd, encrypts
it to an age recipient and uploads verified parts through Steelkeep. Recovery
can run on another trusted Linux machine with no access to the original host,
Steelkeep instance or metadata database.

## Prepare the source

1. Inventory every boot and data disk. Include EFI, bootloader partitions and
   attached volumes. Save the boot mode, disk order, sector sizes, machine type,
   network layout and cloud settings separately. External databases, object
   storage, DNS, IAM and secrets in managed services need independent backups.
2. Take a coordinated point-in-time snapshot of all disks through your storage
   provider. Check the consistency guarantees for your applications. A crash
   snapshot can require journal or database recovery. Retain database-native
   dumps as a second recovery path. An active writable filesystem can change
   between reads and corrupt an image.
3. Expose only snapshot clones on a trusted Linux worker. Keep them unmounted
   and read-only at the provider level. Check `lsblk -b -o NAME,TYPE,RO,SIZE,MOUNTPOINTS`
   and verify serial numbers. The worker checks kernel read-only flags or
   accepts trusted standalone `.raw` files with all write bits cleared. It cannot
   infer which volumes belong together or prove when a provider took a snapshot.
   Never flip write flags on production devices to satisfy a check.
4. On a separate recovery machine, use `umask 077` and
   `age-keygen -o /recovery/key.txt`. Keep two protected offline copies.
   Supply only the public recipient from `age-keygen -y /recovery/key.txt` to
   the worker. A folder recovery password cannot decrypt server images.
5. In **Servers → Add worker** create a dedicated credential. Keep it in a private
   file readable only by the worker. Use a dedicated OS account with read access
   to those snapshots only. Install Python 3.10+, age and zstd. Store
   `scripts/steelkeep-image.py` and `scripts/steelkeep-file-worker.py` together
   from the same release in an administrator-owned directory.

Create a mode-0600 file owned by the worker. Replace the example paths, sizes
in bytes, recipient and origin with the values verified above. Use canonical
absolute paths. Use a new alias for a different snapshot set.

```json
{
  "origin": "https://steelkeep.example.org",
  "tokenFile": "/etc/steelkeep-image/token",
  "alias": "system",
  "recipient": "age1...replace-with-the-public-recipient...",
  "disks": [
    {"name": "boot", "path": "/dev/sdc", "size": 268435456000},
    {"name": "data", "path": "/dev/sdd", "size": 214748364800}
  ]
}
```

```sh
python3 -IB scripts/steelkeep-image.py run --config /etc/steelkeep-image/worker.json
```

In **Servers**, create a server plan for this worker, select the disk set and
writable Drive destination and click **Run now**. The agent exits after one
assignment. Prepare fresh snapshots before starting it again. An offline
one-shot worker after completion is expected. Image jobs are manual.

## Keep the recovery record

After success, open **View archive**. Save the manifest JSON, job ID, archive
SHA-256 and manifest SHA-256 in a trusted location outside the source system.
Keep the entire set of Drive parts. Each part is checked against its digest
and stored in order. Publication requires the combined digest to match. The
manifest contains the ordered part IDs. It cannot decrypt the payload.
Disk labels and sizes are inside the ciphertext. Physical disk images can
include free sectors, deleted data, database credentials and private keys.

The protocol allows up to 32 disks, 5 TiB total raw input and 40,960 parts of
up to 128 MiB each. Compressed, encrypted output must also fit in 5 TiB. Check
provider transfer limits, free space, proxy timeouts and your bandwidth. The
worker holds a short renewable lease with a seven-day deadline. Avoid restarting
the API during transfers. Restarting can require a full reread of prior parts
within the final request timeout. A lost lease or failed publication can leave
unreferenced encrypted parts. Preserve them for reconciliation. There is no
cross-process resume of the source stream or automatic deletion of image parts.

## Recover on another server

Start with a clean, isolated Linux recovery host. Install the same tools, plus
rclone for [Drive downloads by ID](assemble.md). Provision a private staging
filesystem with capacity for the uncompressed disks plus an 8 GiB reserve and
temporary downloads. Keep the identity file private. Supply the two trusted
hashes from your independently saved recovery record.

```bash
set -euo pipefail
umask 077
python3 scripts/steelkeep-assemble.py \
  --manifest /recovery/manifest.json --manifest-sha256 "$MANIFEST_SHA256" \
  --sha256 "$ARCHIVE_SHA256" --remote drive:backups --scratch /recovery/scratch \
  --stdout | python3 scripts/steelkeep-image.py restore \
    --identity /recovery/key.txt --sha256 "$ARCHIVE_SHA256" --target /recovery/disks
```

The target must be a new directory under an existing trusted parent. For
local recovery, substitute `--parts /recovery/parts` for the remote and scratch
options. The restore command creates one new raw file per disk, verifies its
SHA-256 by reading it back and writes `verified.json` only after the complete
pipeline passes. Keep partial files isolated after a failure. Never boot a set
without its verification record. Choose a fresh target for another attempt.

1. Import the verified raw files as new volumes using the target provider's disk
   import tools. Preserve sector sizes, boot order, architecture, firmware mode
   and controller support. Retain the verified originals. Boot working copies.
2. Block inbound and outbound traffic before first boot. Duplicated bots, cron
   tasks, backup schedules and payment processors must stay isolated. Inspect
   mounts by UUID, boot logs, database recovery, container health and application
   data before enabling network access. Review instance identity, host keys,
   service credentials and provider-specific network configuration.
3. Reconcile data since the snapshot. Fence the old writers and test rollback
   before any approved DNS cutover. Do not attach restored disks alongside live
   originals with identical filesystem UUIDs.

The synthetic boot workflow starts a recovered Linux root and reads a second
recovered volume under QEMU with an external kernel and initramfs. Test your
own bootloader, cloud import and application startup separately.
