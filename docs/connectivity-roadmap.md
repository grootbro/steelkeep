# Steelkeep connectivity roadmap

Steelkeep connects directly to allowlisted sources and destinations. This document
describes how the local worker reports readiness and preserves execution state,
then defines the requirements for SSH transport and distributed database execution.
[Outbound file workers](server-file-recovery.md) already use a separate identity,
short renewable leases and verified Google Drive publication. They do not accept
database credentials, remote shell commands or restore commands.

## Current connectivity and execution

| Surface | Existing implementation | Gap |
| --- | --- | --- |
| Database connectivity | [Connection contracts](../server/contracts.ts), [services](../server/services.ts), [engine adapters](../server/engines/index.ts) accept exact allowlisted remote hosts and engine-specific credentials/TLS. | Reachable remote databases already work through direct network connections. No saved SSH host, tunnel or execution placement exists. |
| Connection probe | A connection profile offers independent API and local worker checks tied to the saved revision. | Driver access alone cannot prove native backup or restore permissions. |
| Worker ownership | [Worker](../server/worker.ts) uses one installation-wide PostgreSQL advisory lock, worker epoch and per-run execution tokens. Loss of its ownership connection aborts native work. | One local worker owns execution. A second process using the same metadata connection is refused. |
| Liveness | Per-run `heartbeat_at` is updated during execution. The local worker also records an epoch-fenced heartbeat and reports it through REST, MCP and Configuration. | Public liveness, metadata readiness and worker liveness answer different operational questions. Remote-worker health and placement remain separate work. |
| Native execution | [Process runner](../server/process.ts) uses an explicit executable allowlist, argv, sanitized environment, private credential files, bounded output, resource limits and process-group termination. | No SSH supervisor exists. Do not add arbitrary remote commands or user-supplied executables to this mechanism. |
| Recovery | [Restore](../server/restore.ts), [resources](../server/resources.ts), [source locks](../server/source-locks.ts) bind identity, permissions, source/target separation, checksum and durable reservations. | Transport and remote-worker changes must preserve the original resource identity and uncertain-outcome quarantine. |
| AI access | [AI agents](../server/agents.ts), [authentication](../server/auth.ts), [MCP](../server/mcp.ts) provide scoped automation identities. | These identities authorize application commands. Outbound execution and placement require separate identities and leases. |

## Worker health and recovery

The local worker now stores an epoch-fenced heartbeat and exposes it through REST,
MCP and Configuration. The metadata readiness probe checks the required migration
with a short deadline. A green web process can coexist with an unavailable worker.

The worker translates a definitive exhausted queue delivery to `failed`. If a
dispatched operation is missing its delivery or its identity disagrees, the job
becomes `interrupted`. After an unconfirmed terminal write, reconciliation waits
for the local execution to exit and fences the update with its execution token.
Sources and restore targets retain their reservations. A failed metadata lookup
does not establish a terminal queue outcome.

The [worker recovery tests](../tests/worker-recovery.integration.test.ts) cover rollback,
stale ownership, exhausted delivery and preservation of source and target holds.
The [acceptance ledger](acceptance.md) identifies separate runtime qualification.

## Local worker checks

After migration 16, open a connection and choose **Test from worker**.
The configure-scoped request queues one check for the saved revision. Use
`POST /api/v1/connections/:id/worker-probe` with `{"revision":1}` (substitute
the current revision), or MCP `request_worker_probe`. Read the latest result with
GET on the same path or `get_worker_probe` under the read scope.

Concurrent requests share the pending check. Unfinished checks expire after
60 seconds. Edits make earlier results stale. A restarted worker cannot reuse a
previous worker's running claim. Results never replace the separate API check.
An available result only proves the adapter's connection check passed at that time.

## Remaining connectivity work

### P1: one complete, narrowly qualified SSH profile

Start with PostgreSQL direct-versus-SSH transport. Add other engines after their
driver and native-client TLS behavior is qualified. SQLite and cloud-file sources
do not acquire a generic database tunnel option.

The proposal adds a `server/ssh/` configuration and transport module. It also changes
`server/migrate.ts`, `server/db.ts`, shared connection contracts, connection
services/history, `server/engines/types.ts`, PostgreSQL driver/native credential
construction in `server/engines/database.ts`, probe/backup/restore session creation,
REST/MCP and `src/forms.tsx`/connection-profile UI. An optional worker toolchain
profile may need the OpenSSH client. Ordinary UI edits can reuse the existing image.

Required behavior

1. Store named reusable SSH configurations with encrypted write-only credentials,
   explicit revision and pinned server host-key identity. Referenced configurations
   cannot be removed. Active jobs and uncertain source or target state block rotation.
   Credential changes invalidate affected checks and restore reviews deliberately.
2. Validate bastion host/port/user and inner database host/port separately. A
   tunnel is an authorized route to a selected database, not unrestricted access
   to other services on the bastion's network. No arbitrary ProxyCommand, shell
   snippet, dynamic SOCKS listener or forwarded authentication agent.
3. Spawn only owned SSH processes using argv and an explicit configuration.
   Bind the forwarding listener to loopback, bound connection time, require
   forwarding setup to succeed, monitor the child and close it in every outcome.
   Cancellation and SSH death must stop dependent database work promptly.
4. Keep private keys/known-host material in an owner-only temporary directory
   with regular 0600 files. Remove only those owned temporary resources. Do not
   put passwords, key passphrases, connection strings or raw stderr in argv/logs.
5. Preserve the configured database's identity and TLS peer name. The dial
   address may become loopback, but restore identity/fingerprints must never
   become an ephemeral forwarding port. A database certificate for its original
   hostname must still be checked with TLS verification enabled.
6. Probe, manifest, native dump/restore and final validation use the same transport
   settings. SSH authentication success, forwarded database reachability and native
   backup permissions have separate labels and timestamps.

Use a pinned SSH host key and reject unknown or changed keys. OpenSSH documents
configuration and forwarding in [ssh_config](https://man.openbsd.org/ssh_config.5)
and [ssh](https://man.openbsd.org/ssh.1). PostgreSQL documents separate host and
address fields in [libpq connection parameters](https://www.postgresql.org/docs/17/libpq-connect.html).

Qualification uses a synthetic SSH host and PostgreSQL with a known host key and verified
TLS peer. Run backup, upload, download and restore with independent data verification.
Exercise a changed or wrong host key, rejected authentication, blocked forwarding,
TLS mismatch, port collision, cancellation, SSH death and process cleanup. Preserve
uncertain restore reservations throughout the tests.

### P2: outbound execution workers as a separate trust boundary

An outbound worker runs near a private database and polls the control plane over
HTTPS. It runs native tools where the source and destination are reachable and
writes archives to storage the worker can access. Keep execution credentials and
placement separate from AI-agent API/MCP access. Required protocol behavior:

- Separate execution-agent identities, hash-only revocable credentials, capability
  and version reporting, heartbeat and explicit source/target placement.
- An HTTPS poll/claim/report protocol with per-attempt lease/epoch fencing on every
  heartbeat, log chunk, completion and failure. An agent ID and running status alone
  are insufficient to identify the current attempt after reconnect/reclaim.
- Bounded, assigned-job-only execution payloads and credentials. Never distribute
  the installation encryption key, owner bearer, metadata database access or a full
  Google refresh grant. Define expiring access and secret rotation explicitly.
- Agent-side host/file-root allowlists, native-tool compatibility and storage
  reachability. Validate SQLite paths and ClickHouse shared disks on the executor.
- Read-only remote restore preflight bound to the selected executor, target identity,
  grant/config revisions and review deadline, followed by the existing explicit
  confirmation, checksum gate, reservation and no-replay guarantees.
- A single authoritative publication path that verifies the claimed artifact and
  operation ownership. Remote reports do not become optimistic snapshot success.
- An agent/queue state machine that treats lost backup and lost restore outcomes
  differently. Existing immutable backup retry rules and source-lock journals still
  apply. Target writes always preserve uncertain recovery reservations.

Keep the local worker as the initial execution target. Add optional remote placement
under a dedicated execution-worker resource. Qualify it with fault injection and
native database round trips before enabling production placement.
