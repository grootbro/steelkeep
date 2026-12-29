"""Disposable Linux Docker proof of the MySQL 8 backup/restore-check contract."""
import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
from unittest.mock import patch

if sys.platform != 'linux' or os.getenv('STEELKEEP_ACCEPTANCE') != 'synthetic-mysql':
    raise SystemExit('Requires an isolated Docker runner with synthetic fixtures.')

parser = argparse.ArgumentParser()
parser.add_argument('--image', required=True)
args = parser.parse_args()
script = Path(__file__).resolve().parents[1] / 'scripts' / 'mysql-sandbox.py'
spec = importlib.util.spec_from_file_location('mysql_sandbox', script)
sandbox = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sandbox)


def run(dump, manifest, error=None, digest=None, size=None):
    digest = digest or hashlib.sha256(dump).hexdigest()
    raw = json.dumps(manifest).encode() + b'\n' + dump
    cmd = [sys.executable, '-I', str(script), '--image', args.image, '--manifest-prefix',
           '--sha256', digest, '--size', str(size or len(dump))]
    result = subprocess.run(cmd, input=raw, capture_output=True, timeout=125)
    assert not result.stderr, 'No SQL or diagnostics may escape the sandbox'
    summary = json.loads(result.stdout)
    if error:
        assert result.returncode and summary == {'error': error}, summary
    else:
        assert not result.returncode and summary == dict(sha256=digest, size=len(dump), tables=2, rows=2), summary


def snapshot(cid):
    # Same flags as server/engines/native.ts, against synthetic InnoDB tables.
    return sandbox.docker('exec', cid, 'mysqldump', '--no-defaults', '--protocol=socket',
                          '--socket=/tmp/mysql.sock', '--user=skimport', '--single-transaction',
                          '--skip-lock-tables', '--skip-add-locks', '--skip-add-drop-table',
                          '--skip-triggers', '--skip-routines', '--skip-events', '--hex-blob',
                          '--quick', '--default-character-set=utf8mb4', '--no-tablespaces',
                          '--set-gtid-purged=OFF', '--column-statistics=0', sandbox.DB)


def digest_rows(rows):
    # Independent reference implementation of Steelkeep's persisted sums.
    def encoded(row):
        return '#'.join('~' if v is None else v.hex().upper() for v in row).encode('ascii')
    values = [hashlib.md5(encoded(row), usedforsecurity=False).hexdigest() for row in rows]
    a, b = (str(sum(int(value[i:i + 15], 16) for value in values)) for i in [0, 15])
    return {'rows': str(len(rows)), 'hash_a': a, 'hash_b': b}


def check_cleanup():
    ids = [c * 64 for c in 'abcd']
    removed = []

    def fake(*cmd, **kwargs):
        if cmd[0] == 'ps':
            assert 'label=dev.steelkeep.mysql-check=v1' in cmd
            return '\n'.join(ids).encode()
        if cmd[0] == 'inspect':
            key = cmd[-1]
            item = {'Name': '/steelkeep-mysql-check-' + key[:32] if key != ids[1] else '/other',
                    'Id': key, 'Created': '2020-01-01T00:00:00Z' if key != ids[2] else '2099-01-01T00:00:00Z',
                    'Config': {'Labels': {'dev.steelkeep.mysql-check': 'v1'} if key != ids[3] else {}}}
            return json.dumps([item]).encode()
        assert cmd[:2] == ('rm', '-fv')
        removed.append(cmd[2])

    with patch.object(sandbox.base, 'docker', fake):
        assert sandbox.base.cleanup() == {'removed': 1}
        assert removed == [ids[0]]


check_cleanup()
with sandbox.sandbox(args.image) as (cid, version):
    info = json.loads(sandbox.docker('inspect', cid))[0]
    assert info['HostConfig']['NetworkMode'] == 'none' and info['HostConfig']['ReadonlyRootfs']
    assert all(m['Type'] == 'tmpfs' for m in info['Mounts'])
    grants = sandbox.docker('exec', cid, *sandbox.IMPORT, '-e', 'SHOW GRANTS')
    assert b'FILE' not in grants and b'GRANT OPTION' not in grants and b'SUPER' not in grants
    assert sandbox.query(cid, 'SELECT @@local_infile, @@skip_networking;') == [b'0\t1']
    empty = snapshot(cid)
    sandbox.docker('exec', '-i', cid, *sandbox.IMPORT, payload="""
        CREATE TABLE `items``list` (id INT PRIMARY KEY, title VARCHAR(60), payload VARBINARY(8)) ENGINE=InnoDB;
        CREATE TABLE other (id INT PRIMARY KEY) ENGINE=InnoDB;
        INSERT INTO `items``list` VALUES (1,'Комета',0x2000FF),(2,'Nova',NULL);
    """.encode())
    dump = snapshot(cid)
    records = [(b'1', 'Комета'.encode(), bytes.fromhex('2000ff')), (b'2', b'Nova', None)]
    data = {'`items``list`': digest_rows(records), '`other`': digest_rows([])}
    manifest = {'format': 1, 'engine': 'mysql', 'serverVersion': version, 'data': data}
    assert sandbox.verify(cid, data) == (2, 2)

run(dump, manifest)
run(dump, manifest, 'CHECKSUM_MISMATCH', digest='0' * 64)
run(dump, manifest, 'SIZE_MISMATCH', size=len(dump) - 1)
run(dump, manifest, 'SIZE_MISMATCH', size=len(dump) + 1)
run(dump, manifest, 'ARCHIVE_TOO_LARGE', size=257 * sandbox.base.MIB)
run(b'not a MySQL backup', manifest, 'INVALID_ARCHIVE')
run(dump, dict(manifest, engine='mariadb'), 'MANIFEST_MISMATCH')
run(dump, dict(manifest, serverVersion='9.0.0'), 'VERSION_MISMATCH')
run(empty, dict(manifest, data={}), 'NO_DATA')
data['`items``list`']['hash_b'] = '0'
run(dump, manifest, 'MANIFEST_MISMATCH')
print('MySQL 8 isolated restore passed. SHA-256, Unicode, binary data, NULL, identifiers and row digests checked.')
