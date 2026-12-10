# Server file recovery pilot

Use native Steelkeep plans for database dumps. Use a separately encrypted Restic
repository for selected deployment manifests, persistent uploads and application
configuration. Record the exact services and volumes in scope, the path back to
each native database snapshot, and the steps and credentials needed to recover
the service on another server. Keep repository credentials outside the archives.

Start with a new isolated Linux environment and a new repository. Include only
explicitly selected paths. Leave live database data directories, caches, mounted
container layers and device files out of file capture. Never loosen an existing
database consistency requirement to make filesystem capture succeed.

## Synthetic proof

On the authorized Linux stand, with Restic and OpenSSL available, run:

```sh
STEELKEEP_ACCEPTANCE=synthetic-restic sh scripts/restic-restore-proof.sh
```

The script creates its own encrypted local repository, captures generated files,
reads all repository data, restores to a fresh directory and independently checks
file SHA-256, permission bits and a symbolic link. It cleans up its own fixture.
This source checkpoint has not run the proof. [Restic restore documentation](https://restic.readthedocs.io/en/stable/050_restore.html)

## Qualify a replacement host

1. Repeat the file proof in a new private S3-compatible bucket or dedicated prefix
   using the credentials for the replacement host. Exercise unreadable data and
   wrong repository credentials and confirm that a failed read cannot report success.
2. Restore to staging paths. Compare file digests and ownership, restore the linked
   database dump into a fresh database, then start a synthetic service and check
   its database, uploads and health endpoint independently.
3. Record the repository and snapshot IDs, restore time, checks and limitations.
   Keep retention/pruning outside the initial proof. [Restic retention documentation](https://restic.readthedocs.io/en/stable/060_forget.html)

A bootable host image requires a separate provider snapshot and clean-VM boot
proof. A portable server manifest plus file and database backups supports service
recovery on a separately provisioned machine. This pilot establishes no Google
Drive repository support.
