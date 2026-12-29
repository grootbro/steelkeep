#!/usr/bin/env python3
"""Consume a prefixed MySQL 8 dump and compare data in a disposable database."""
import argparse
from contextlib import contextmanager
import hashlib
import importlib.util
import json
from pathlib import Path
import re
import secrets
import shutil
import signal
import sys
import tempfile
import time

# Private module instance. Reuse the bounded Docker client, alarm handling and
# cleanup checks, with a separate label and namespace for MySQL.
spec = importlib.util.spec_from_file_location('sandbox', Path(__file__).with_name('postgres-sandbox.py'))
base = importlib.util.module_from_spec(spec)
spec.loader.exec_module(base)
base.LABEL = 'dev.steelkeep.mysql-check=v1'
base.PREFIX = 'steelkeep-mysql-check-'
Failure, require, docker = base.Failure, base.require, base.docker
DB = 'skrehearsal'
CLIENT = ['mysql', '--no-defaults', '--protocol=socket', '--socket=/tmp/mysql.sock',
          '--default-character-set=utf8mb4', '--batch', '--binary-mode', '--local-infile=0',
          '--raw', '--skip-column-names', '--skip-reconnect']
IMPORT = [*CLIENT, '--user=skimport', DB]
READ = [*CLIENT, '--user=skreader', DB]

# No image entrypoint, anonymous volumes, TCP listener or writable host bind.
BOOT = """
umask 077
mkdir /var/lib/mysql/data
set -- --no-defaults --datadir=/var/lib/mysql/data --secure-file-priv=NULL --skip-log-bin \
  --innodb-buffer-pool-size=64M --innodb-redo-log-capacity=32M
mysqld "$@" --initialize-insecure
exec mysqld "$@" --mysqlx=OFF --skip-networking --socket=/tmp/mysql.sock \
  --pid-file=/tmp/mysql.pid --local-infile=0 --event-scheduler=DISABLED \
  --default-time-zone=+00:00 --max-connections=8 --max-allowed-packet=64M
"""
INIT = b"""
CREATE DATABASE skrehearsal CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
CREATE USER 'skimport'@'localhost';
CREATE USER 'skreader'@'localhost';
GRANT CREATE, INSERT, SELECT, ALTER, INDEX, REFERENCES ON skrehearsal.* TO 'skimport'@'localhost';
GRANT SELECT ON skrehearsal.* TO 'skreader'@'localhost';
ALTER USER 'root'@'localhost' ACCOUNT LOCK;
"""


def version(value):
    match = re.fullmatch(r'8\.(\d+)\.\d+.*', str(value), re.ASCII)
    require(match and 'mariadb' not in value.lower(), 'VERSION_MISMATCH')
    return int(match[1])


@contextmanager
def sandbox(image):
    require(isinstance(image, str) and re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9./@:_-]{0,255}', image),
            'SANDBOX_UNAVAILABLE')
    info = json.loads(docker('image', 'inspect', image, error='SANDBOX_UNAVAILABLE'))[0]
    require(set(info['Config'].get('Volumes') or {}) <= {'/var/lib/mysql'}, 'SANDBOX_UNAVAILABLE')
    name = base.PREFIX + secrets.token_hex(16)
    cid = docker('create', '--pull=never', '--name', name, '--label', base.LABEL,
                 '--network=none', '--read-only', '--user=mysql', '--cap-drop=ALL',
                 '--security-opt=no-new-privileges', '--no-healthcheck', '--log-driver=none',
                 '--memory=1536m', '--memory-swap=1536m', '--cpus=1', '--pids-limit=128',
                 '--ulimit', 'core=0:0', '--tmpfs', '/var/lib/mysql:rw,nosuid,nodev,noexec,mode=1777,size=1g',
                 '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,mode=1777,size=128m',
                 '--entrypoint=/bin/sh', info['Id'], '-ecu', BOOT).decode().strip()
    require(re.fullmatch('[a-f0-9]{64}', cid), 'SANDBOX_FAILED')
    try:
        docker('start', cid)
        for _ in range(90):
            try:
                result = docker('exec', cid, *CLIENT, '--user=root', '-e', 'SELECT VERSION()')
                break
            except Failure:
                time.sleep(.4)
        else:
            raise Failure('SANDBOX_FAILED')
        server = result.decode().strip()
        version(server)
        docker('exec', '-i', cid, *CLIENT, '--user=root', payload=INIT)
        yield cid, server
    finally:
        docker('rm', '-fv', cid, error='SANDBOX_CLEANUP_FAILED')


def read_archive(stream, dump, size, digest):
    require(isinstance(size, int) and size > 0, 'INVALID_ARCHIVE')
    require(size <= base.MAX_BYTES, 'ARCHIVE_TOO_LARGE')
    require(isinstance(digest, str) and re.fullmatch('[a-f0-9]{64}', digest), 'CHECKSUM_MISMATCH')
    require(shutil.disk_usage(tempfile.gettempdir()).free >= 8192 * base.MIB + size, 'RESOURCE_LIMIT')
    sha = hashlib.sha256()
    remaining = size
    while remaining:
        block = stream.read(min(remaining, base.MIB))
        require(block, 'SIZE_MISMATCH')
        sha.update(block)
        dump.write(block)
        remaining -= len(block)
    require(not stream.read(1), 'SIZE_MISMATCH')
    require(sha.hexdigest() == digest, 'CHECKSUM_MISMATCH')
    dump.seek(0)
    require(re.match(rb'-- MySQL dump [0-9.]+\s+Distrib 8\.', dump.readline(1024)), 'INVALID_ARCHIVE')
    dump.seek(0)


def identifier(raw):
    value = bytes.fromhex(raw.decode('ascii')).decode('utf8')
    require(0 < len(value) <= 64 and not re.search(r'[\x00-\x1f]', value), 'VALIDATION_FAILED')
    return '`' + value.replace('`', '``') + '`'


def query(cid, statement):
    return docker('exec', '-i', cid, *READ, payload=statement.encode(),
                  timeout=250, error='VALIDATION_FAILED').splitlines()


def verify(cid, expected):
    # Encode names before reading tab-separated metadata. Generate identifiers
    # from the restored catalog only, never from manifest keys or host input.
    columns = {}
    for line in query(cid, """
        SELECT HEX(t.table_name), HEX(c.column_name), t.table_type, t.engine
        FROM information_schema.tables t LEFT JOIN information_schema.columns c
          ON c.table_schema=t.table_schema AND c.table_name=t.table_name
        WHERE t.table_schema=DATABASE() ORDER BY t.table_name,c.ordinal_position;
    """):
        fields = line.split(b'\t')
        require(len(fields) == 4 and fields[2:] == [b'BASE TABLE', b'InnoDB'], 'VALIDATION_FAILED')
        table = identifier(fields[0])
        columns.setdefault(table, []).append(identifier(fields[1]))
        require(len(columns) <= 500 and len(columns[table]) <= 512, 'RESOURCE_LIMIT')
    require(columns, 'NO_DATA')
    require(columns.keys() == expected.keys(), 'MANIFEST_MISMATCH')
    # Mirror NativeAdapter.myManifest. Both sums and the exact count are text.
    sql = ["SET SESSION time_zone='+00:00';"]
    for name, names in columns.items():
        expr = ','.join(f"IFNULL(HEX(CAST({col} AS BINARY)),'~')" for col in names)
        row = f"MD5(CONCAT_WS('#',{expr}))"
        sums = ','.join(f'COALESCE(SUM(CAST(CONV(SUBSTR({row},{offset},15),16,10) AS DECIMAL(65,0))),0)'
                        for offset in (1, 16))
        sql.append(f'SELECT COUNT(*),{sums} FROM {name};')
    result = query(cid, '\n'.join(sql))
    require(len(result) == len(columns), 'VALIDATION_FAILED')
    total = 0
    for name, line in zip(columns, result):
        require(re.fullmatch(rb'\d+\t\d+\t\d+', line), 'VALIDATION_FAILED')
        count, a, b = line.decode('ascii').split('\t')
        require({'rows': count, 'hash_a': a, 'hash_b': b} == expected[name], 'MANIFEST_MISMATCH')
        total += int(count)
    require(0 < total < 2**53, 'NO_DATA')
    return len(columns), total


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--image')
    parser.add_argument('--sha256')
    parser.add_argument('--size', type=int)
    parser.add_argument('--manifest-prefix', action='store_true')
    parser.add_argument('--cleanup', action='store_true')
    args = parser.parse_args()
    if args.cleanup:
        return base.cleanup()
    require(args.manifest_prefix, 'MANIFEST_MISMATCH')
    prefix = sys.stdin.buffer.readline(2 * base.MIB + 2)
    require(prefix.endswith(b'\n') and len(prefix) <= 2 * base.MIB + 1, 'MANIFEST_MISMATCH')
    try:
        m = json.loads(prefix)
    except ValueError:
        raise Failure('MANIFEST_MISMATCH') from None
    require(isinstance(m, dict) and m.get('format') == 1 and m.get('engine') == 'mysql'
            and isinstance(m.get('data'), dict), 'MANIFEST_MISMATCH')
    minor = version(m.get('serverVersion'))
    with tempfile.TemporaryFile(buffering=0) as dump:
        read_archive(sys.stdin.buffer, dump, args.size, args.sha256)
        with sandbox(args.image) as (cid, server):
            require(version(server) >= minor, 'VERSION_MISMATCH')
            docker('exec', '-i', cid, *IMPORT, stdin=dump, timeout=300, error='RESTORE_FAILED')
            tables, rows = verify(cid, m['data'])
    return dict(sha256=args.sha256, size=args.size, tables=tables, rows=rows)


if __name__ == '__main__':
    signal.signal(signal.SIGALRM, base.interrupted)
    signal.signal(signal.SIGTERM, base.interrupted)
    signal.alarm(600)
    try:
        print(json.dumps(main()))
    except (Exception, KeyboardInterrupt) as exc:
        print(json.dumps({'error': str(exc) if isinstance(exc, Failure) else 'SANDBOX_FAILED'}))
        sys.exit(1)
