#!/usr/bin/env python3
"""Run on a trusted Linux executor, never inside the web container.

stdin: optional one-line Steelkeep manifest, then a custom-format pg_dump.
Only fixed Docker commands can reach the host. No database credentials, mounts,
published ports, restored names or SQL diagnostics cross the sandbox boundary.
"""
import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import re
import resource
import secrets
import signal
import subprocess
import sys
import tempfile
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
import check_resources

MIB = 1024 ** 2
LABEL = 'dev.steelkeep.postgres-check=v1'
PREFIX = 'steelkeep-pg-check-'
USER = 'sk_import'
DB = 'sk_rehearsal'
PSQL = ['psql', '-XqAtw', '-v', 'ON_ERROR_STOP=1', '-h', '/tmp', '-U', USER, '-d', DB]


class Failure(Exception):
    pass


def require(condition, error):
    if not condition:
        raise Failure(error)


def require_space(path, amount):
    try:
        check_resources.require_space(path, amount)
    except OSError:
        raise Failure('INSUFFICIENT_SPACE') from None


def db_budget_mib():
    try:
        return check_resources.db_budget_mib()
    except OSError:
        raise Failure('INSUFFICIENT_MEMORY') from None


def output_limit():
    # Bound even a malicious TOC. No subprocess stderr is persisted.
    resource.setrlimit(resource.RLIMIT_FSIZE, (4 * MIB, 4 * MIB))


def docker(*args, stdin=None, payload=None, timeout=30, error='SANDBOX_FAILED'):
    try:
        with tempfile.TemporaryFile() as out:
            proc = subprocess.run(['docker', *args], stdin=stdin, input=payload, stdout=out,
                                  stderr=subprocess.DEVNULL, timeout=timeout, preexec_fn=output_limit)
            require(proc.returncode == 0 and out.tell() < 4 * MIB, error)
            out.seek(0)
            return out.read()
    except subprocess.TimeoutExpired:
        raise Failure('SANDBOX_TIMEOUT') from None


def cleanup():
    """Only reap expired, labelled, randomly named rehearsals by full ID."""
    removed = 0
    for cid in docker('ps', '-aq', '--no-trunc', '--filter', 'label=' + LABEL).decode().splitlines():
        require(re.fullmatch('[a-f0-9]{64}', cid), 'SANDBOX_CLEANUP_FAILED')
        item = json.loads(docker('inspect', '--type=container', cid))[0]
        created = datetime.fromisoformat(item['Created'].replace('Z', '+00:00'))
        if (item['Id'] == cid and re.fullmatch('/' + PREFIX + '[a-f0-9]{32}', item['Name'])
                and item['Config']['Labels'].get(LABEL.split('=')[0]) == 'v1'
                and (datetime.now(timezone.utc) - created).total_seconds() > check_resources.TIMEOUT + 300):
            docker('rm', '-fv', cid, error='SANDBOX_CLEANUP_FAILED')
            removed += 1
    return {'removed': removed}


# No TCP listener. Provision once, then allow only the dedicated import role.
BOOT = f"""
umask 077
initdb -D "$PGDATA" --no-sync --encoding=UTF8 --locale=C --auth-local=trust --auth-host=reject >/dev/null
exec postgres -D "$PGDATA" -h '' -k /tmp -c shared_buffers=32MB -c max_connections=10 \
  -c max_parallel_workers=0 -c statement_timeout={check_resources.TIMEOUT * 1000} -c jit=off
"""
INIT = """
psql -Xqtw -v ON_ERROR_STOP=1 -h /tmp -U postgres -d postgres \
  -c 'CREATE ROLE sk_import LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS' \
  -c 'CREATE DATABASE sk_rehearsal OWNER sk_import TEMPLATE template0'
echo 'local sk_rehearsal sk_import trust' > "$PGDATA/pg_hba.conf"
pg_ctl -D "$PGDATA" reload >/dev/null
"""


@contextmanager
def sandbox(image):
    require(isinstance(image, str) and re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9./@:_-]{0,255}', image),
            'SANDBOX_FAILED')
    # PG18 moved the declared Docker volume one level up. Do not permit any
    # implicit host-backed anonymous volumes, including from a custom image.
    spec = json.loads(docker('image', 'inspect', image))[0]
    volumes = list(spec['Config'].get('Volumes') or {})
    require(volumes in [['/var/lib/postgresql'], ['/var/lib/postgresql/data']], 'SANDBOX_FAILED')
    root = volumes[0]
    memory = db_budget_mib()
    name = PREFIX + secrets.token_hex(16)
    cid = docker('create', '--pull=never', '--name', name, '--label', LABEL, '--network=none',
                 '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--user=postgres',
                 f'--memory={memory}m', f'--memory-swap={memory}m', '--cpus=1', '--pids-limit=64',
                 '--ulimit', 'core=0:0', '--log-driver=none', '--no-healthcheck',
                 '--tmpfs', root + f':rw,nosuid,nodev,noexec,mode=1777,size={memory - 512}m',
                 '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,mode=1777,size=32m',
                 '-e', 'PGDATA=' + root + '/check', '--entrypoint=/bin/sh',
                 spec['Id'], '-ecu', BOOT).decode().strip()
    require(re.fullmatch('[a-f0-9]{64}', cid), 'SANDBOX_FAILED')
    try:
        docker('start', cid)
        for _ in range(60):
            try:
                docker('exec', cid, 'pg_isready', '-h', '/tmp', '-U', 'postgres', '-d', 'postgres')
                break
            except Failure:
                time.sleep(.25)
        else:
            raise Failure('SANDBOX_FAILED')
        docker('exec', cid, '/bin/sh', '-ecu', INIT)
        version = docker('exec', cid, *PSQL, '-c', 'SHOW server_version_num').strip()
        major = int(version) // 10000
        require(major in (17, 18), 'VERSION_MISMATCH')
        yield cid, major
    finally:
        docker('rm', '-fv', cid, error='SANDBOX_CLEANUP_FAILED')


def stage_archive(stream, output, size, sha256):
    """Stage one private, seekable copy. Reserve space for remaining bytes at each write."""
    require(isinstance(size, int) and size > 0, 'INVALID_ARCHIVE')
    require(isinstance(sha256, str) and re.fullmatch('[a-f0-9]{64}', sha256), 'CHECKSUM_MISMATCH')
    scratch = tempfile.gettempdir()
    require_space(scratch, size)
    remaining = size
    while remaining:
        part = stream.read(min(MIB, remaining))
        require(part, 'SIZE_MISMATCH')
        require_space(scratch, remaining)
        try:
            require(output.write(part) == len(part), 'INSUFFICIENT_SPACE')
        except OSError:
            raise Failure('INSUFFICIENT_SPACE') from None
        remaining -= len(part)
    require(not stream.read(1), 'SIZE_MISMATCH')
    # Verify the complete staged bytes, independently of the web stream hash.
    output.seek(0)
    digest = hashlib.sha256()
    while block := output.read(MIB):
        digest.update(block)
    require(digest.hexdigest() == sha256, 'CHECKSUM_MISMATCH')
    output.seek(0)


def read_archive(stream, output, size, sha256):
    stage_archive(stream, output, size, sha256)
    require(output.read(5) == b'PGDMP', 'INVALID_ARCHIVE')
    output.seek(0)


def restore(cid, major, dump):
    # Read the TOC via stdin and replay the same private descriptor for restore.
    # Only the filtered TOC and PostgreSQL socket need room in the container's /tmp.
    listing = docker('exec', '-i', cid, 'pg_restore', '--list', stdin=dump,
                     timeout=check_resources.TIMEOUT, error='INVALID_ARCHIVE')
    versions = re.findall(rb'^;\s+Dumped (?:from database|by pg_dump) version: (\d+)\.', listing, re.M)
    require(versions == [str(major).encode()] * 2, 'VERSION_MISMATCH')
    # Same default public schema and trusted extension profile as NativeAdapter.
    toc = []
    for line in listing.split(b'\n'):
        entry = re.match(rb'^\d+;\s+\d+\s+\d+\s+(.+)', line)
        if not entry:
            continue
        item = entry[1]
        if re.match(rb'(?:SCHEMA - public|(?:COMMENT|ACL) - SCHEMA public)(?:\s|$)', item):
            continue
        if item.startswith(b'EXTENSION '):
            require(item.strip() == b'EXTENSION - pg_trgm', 'INVALID_ARCHIVE')
        toc.append(line)
    require(toc, "NO_DATA")
    docker('exec', '-i', cid, '/bin/sh', '-ceu', 'umask 077; cat > /tmp/toc', payload=b'\n'.join(toc)+b'\n')
    dump.seek(0)
    docker('exec', '-i', cid, 'pg_restore', '--exit-on-error', '--no-owner', '--no-acl', '--no-tablespaces',
           '--single-transaction', '--no-password', '-h', '/tmp', '-U', USER, '-d', DB,
           '--use-list=/tmp/toc', stdin=dump, timeout=check_resources.TIMEOUT, error='RESTORE_FAILED')


# Match NativeAdapter.pgManifest, including session settings, qualified names,
# materialized views and both commutative sums. Count each stored table row once
# even for inheritance/partitions. Never interpolate database names in a client.
CHECK = """
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL timezone='UTC';
SET LOCAL DateStyle='ISO, YMD';
SET LOCAL extra_float_digits=3;
SET LOCAL intervalstyle='postgres';
SET LOCAL search_path=pg_catalog;
SET LOCAL bytea_output='hex';
SET LOCAL lc_monetary='C';
SET LOCAL row_security=off;
DO $body$
DECLARE t record; logical jsonb; data jsonb := '{}'; n bigint; total bigint := 0; tables int := 0;
BEGIN
  FOR t IN SELECT c.relname, n.nspname, c.relkind, c.relispopulated
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_' AND c.relkind IN ('r','p','m','f')
  LOOP
    IF t.relkind='f' THEN RAISE EXCEPTION 'unsupported'; END IF;
    IF t.relkind='m' AND NOT t.relispopulated THEN
      logical := jsonb_build_object('state','unpopulated');
    ELSE
      EXECUTE format($q$SELECT jsonb_build_object('rows',count(*)::text,
        'hash_a',COALESCE(sum(('x'||substr(md5(row_to_json(t)::text),1,16))::bit(64)::bigint),0)::text,
        'hash_b',COALESCE(sum(('x'||substr(md5(row_to_json(t)::text),17,16))::bit(64)::bigint),0)::text)
        FROM %I.%I AS t$q$,t.nspname,t.relname) INTO logical;
    END IF;
    data := data || jsonb_build_object('"'||replace(t.nspname,'"','""')||'"."'||replace(t.relname,'"','""')||'"',logical);
    IF t.relkind='r' THEN
      EXECUTE format('SELECT count(*) FROM ONLY %I.%I',t.nspname,t.relname) INTO n;
      total := total+n;
      tables := tables+1;
    END IF;
  END LOOP;
  PERFORM set_config('steelkeep.evidence', jsonb_build_object('data',data,'tables',tables,'rows',total)::text,true);
END $body$;
SELECT current_setting('steelkeep.evidence');
COMMIT;
"""


def validate(cid, major, manifest):
    result = json.loads(docker('exec', '-i', cid, *PSQL, payload=CHECK.encode(),
                               timeout=check_resources.TIMEOUT, error='VALIDATION_FAILED'))
    if manifest is not None:
        require(isinstance(manifest, dict) and manifest.get('format') == 1
                and manifest.get('engine') == 'postgres' and str(manifest.get('serverVersion')).startswith(str(major)+'.')
                and manifest.get('data') == result['data'], 'MANIFEST_MISMATCH')
    require(0 < result['tables'] <= 500 and 0 < result['rows'] < 2**53, 'NO_DATA')
    return result['tables'], result['rows']


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--image')
    parser.add_argument('--sha256')
    parser.add_argument('--size', type=int)
    parser.add_argument('--manifest-prefix', action='store_true')
    parser.add_argument('--cleanup', action='store_true')
    args = parser.parse_args()
    if args.cleanup:
        return cleanup()
    manifest = None
    if args.manifest_prefix:
        prefix = sys.stdin.buffer.readline(2 * MIB + 2)
        require(prefix.endswith(b'\n') and len(prefix) <= 2 * MIB + 1, 'MANIFEST_MISMATCH')
        try:
            manifest = json.loads(prefix)
        except ValueError:
            raise Failure('MANIFEST_MISMATCH') from None
    with tempfile.TemporaryFile(buffering=0) as dump:
        read_archive(sys.stdin.buffer, dump, args.size, args.sha256)
        with sandbox(args.image) as (cid, major):
            restore(cid, major, dump)
            dump.close()
            tables, rows = validate(cid, major, manifest)
    return dict(sha256=args.sha256, size=args.size, tables=tables, rows=rows)


def interrupted(*_):
    raise Failure('SANDBOX_TIMEOUT')


if __name__ == '__main__':
    signal.signal(signal.SIGALRM, interrupted)
    signal.signal(signal.SIGTERM, interrupted)
    signal.alarm(check_resources.TIMEOUT)
    try:
        print(json.dumps(main()))
    except (Exception, KeyboardInterrupt) as exc:
        print(json.dumps({'error': str(exc) if isinstance(exc, Failure) else 'SANDBOX_FAILED'}))
        sys.exit(1)
