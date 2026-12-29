"""Synthetic Docker proof. Set STEELKEEP_ACCEPTANCE=synthetic-postgres on isolated Linux."""
import argparse
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from unittest.mock import patch
from datetime import datetime, timezone

if sys.platform != 'linux' or os.getenv('STEELKEEP_ACCEPTANCE') != 'synthetic-postgres':
    raise SystemExit('Requires an isolated Linux Docker runner and a synthetic fixture.')

parser = argparse.ArgumentParser()
parser.add_argument('--image', required=True)
args = parser.parse_args()
script = Path(__file__).resolve().parents[1] / 'scripts' / 'postgres-sandbox.py'
spec = importlib.util.spec_from_file_location('sandbox', script)
sandbox = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sandbox)


def check(dump, manifest, error=None, sha=None, size=None):
    sha = sha or hashlib.sha256(dump).hexdigest()
    cmd = [sys.executable, '-I', str(script), '--image', args.image, '--manifest-prefix',
           '--sha256', sha, '--size', str(size or len(dump))]
    raw = json.dumps(manifest, separators=(',', ':')).encode() + b'\n' + dump
    result = subprocess.run(cmd, input=raw, capture_output=True, timeout=100)
    assert result.stderr == b'', 'No native diagnostic or identifier may escape the sandbox.'
    summary = json.loads(result.stdout)
    if error:
        assert result.returncode and summary == {'error': error}, summary
    else:
        assert result.returncode == 0 and summary == dict(sha256=sha, size=len(dump), tables=1, rows=2), summary


def snapshot(cid):
    return sandbox.docker('exec', cid, 'pg_dump', '-Fc', '--no-owner', '--no-acl',
                          '--no-tablespaces', '-h', '/tmp', '-U', sandbox.USER, '-d', sandbox.DB)


def check_space_guard():
    chunk = b'x' * sandbox.MIB
    stream, staged = io.BytesIO(chunk * 2), io.BytesIO()
    # A concurrent write can exhaust the available budget after admission.
    with patch.object(sandbox.check_resources, 'require_space', side_effect=[None, None, OSError()]):
        try:
            sandbox.stage_archive(stream, staged, 2 * sandbox.MIB, 'a' * 64)
        except sandbox.Failure as exc:
            assert str(exc) == 'INSUFFICIENT_SPACE'
        else:
            raise AssertionError('Insufficient space must stop staging')
    assert staged.tell() == sandbox.MIB


def check_large():
    # An uncompressed native dump exceeds both the old 256 MiB admission limit
    # and the old 272 MiB container staging area. Keep the test client streaming.
    count, width = 560, 512 * 1024
    sandbox.require_space(tempfile.gettempdir(), 600 * sandbox.MIB)
    body = b'x' * width
    totals = [0, 0]
    for index in range(1, count + 1):
        row = b'{"id":%d,"body":"' % index + body + b'"}'
        digest = hashlib.md5(row, usedforsecurity=False).digest()
        for half in (0, 1):
            totals[half] += int.from_bytes(digest[8 * half:8 * half + 8], 'big', signed=True)
    with tempfile.TemporaryFile() as stream:
        with sandbox.sandbox(args.image) as (cid, major):
            manifest = dict(format=1, engine='postgres', serverVersion=f'{major}.0',
                            data={'"public"."large_probe"': dict(rows=str(count), hash_a=str(totals[0]),
                                                                  hash_b=str(totals[1]))})
            stream.write(json.dumps(manifest).encode() + b'\n')
            stream.flush()
            start = stream.tell()
            sandbox.docker('exec', '-i', cid, *sandbox.PSQL, payload=f"""
                CREATE TABLE large_probe(id integer PRIMARY KEY, body text);
                ALTER TABLE large_probe ALTER COLUMN body SET STORAGE EXTERNAL;
                INSERT INTO large_probe SELECT i,repeat('x',{width}) FROM generate_series(1,{count}) AS t(i);
            """.encode(), timeout=120)
            subprocess.run(['docker', 'exec', cid, 'pg_dump', '-Fc', '-Z0', '--no-owner', '--no-acl',
                            '--no-tablespaces', '-h', '/tmp', '-U', sandbox.USER, '-d', sandbox.DB],
                           stdout=stream, stderr=subprocess.DEVNULL, timeout=120, check=True)
        size = stream.seek(0, os.SEEK_END) - start
        assert size > 272 * sandbox.MIB, size
        stream.seek(start)
        digest = hashlib.sha256()
        while chunk := stream.read(sandbox.MIB):
            digest.update(chunk)
        stream.seek(0)
        result = subprocess.run([sys.executable, '-I', str(script), '--image', args.image, '--manifest-prefix',
                                 '--sha256', digest.hexdigest(), '--size', str(size)],
                                stdin=stream, capture_output=True, timeout=240)
        summary = json.loads(result.stdout)
        assert not result.stderr and result.returncode == 0, summary
        assert summary == dict(sha256=digest.hexdigest(), size=size, tables=1, rows=count), summary
        print(f'PG{major}: restored {size} bytes and matched independent SHA-256 and all {count} rows.')


def check_cleanup():
    ids = [ch * 64 for ch in 'abcd']
    removed = []
    def fake(*cmd, **options):
        if cmd[0] == 'ps':
            assert 'label=' + sandbox.LABEL in cmd
            return '\n'.join(ids).encode()
        if cmd[0] == 'inspect':
            key = cmd[-1]
            item = {'Name': '/steelkeep-pg-check-' + key[:32] if key != ids[1] else '/other',
                    'Id': key, 'Config': {'Labels': {'dev.steelkeep.postgres-check': 'v1' if key != ids[2] else 'v2'}},
                    'Created': datetime.now(timezone.utc).isoformat() if key == ids[3] else '2020-01-01T00:00:00Z'}
            return json.dumps([item]).encode()
        assert cmd[:2] == ('rm', '-fv')
        removed.append(cmd[-1])
    with patch.object(sandbox, 'docker', fake):
        assert sandbox.cleanup() == {'removed': 1}
    assert removed == [ids[0]]


check_cleanup()
check_space_guard()
with sandbox.sandbox(args.image) as (cid, major):
    fields = json.loads(sandbox.docker('inspect', cid))[0]
    assert fields['HostConfig']['NetworkMode'] == 'none' and not fields['HostConfig']['Privileged']
    assert fields['HostConfig']['ReadonlyRootfs'] and fields['HostConfig']['Memory'] > 0
    assert fields['Config']['User'] == 'postgres' and all(m['Type'] == 'tmpfs' for m in fields['Mounts'])
    assert sandbox.docker('exec', cid, *sandbox.PSQL, '-c', 'SHOW is_superuser').strip() == b'off'
    empty = snapshot(cid)
    sandbox.docker('exec', '-i', cid, *sandbox.PSQL, payload="""
        CREATE EXTENSION pg_trgm;
        CREATE TABLE "Weird""table"(id integer PRIMARY KEY, title text, payload bytea);
        INSERT INTO "Weird""table" VALUES (1,'Комета',decode('2000ff','hex')),(2,'Nova',null);
        CREATE INDEX title_idx ON "Weird""table" USING gin(title gin_trgm_ops);
    """.encode())
    dump = snapshot(cid)
    rows = sandbox.docker('exec', cid, *sandbox.PSQL, '-c',
                          'SELECT row_to_json(t)::text FROM "Weird""table" t ORDER BY id').splitlines()
    assert len(rows) == 2 and 'Комета'.encode() in rows[0] and b'2000ff' in rows[0]
    digests = [hashlib.md5(row, usedforsecurity=False).digest() for row in rows]
    data = {'rows': '2', 'hash_a': str(sum(int.from_bytes(h[:8], 'big', signed=True) for h in digests)),
            'hash_b': str(sum(int.from_bytes(h[8:], 'big', signed=True) for h in digests))}
    manifest = {'format': 1, 'engine': 'postgres', 'serverVersion': f'{major}.0',
                'data': {'"public"."Weird""table"': data}}

check(dump, manifest)
check(dump, manifest, 'CHECKSUM_MISMATCH', sha='0' * 64)
check(dump, manifest, 'SIZE_MISMATCH', size=len(dump) + 1)
check(dump, manifest, 'SIZE_MISMATCH', size=len(dump) - 1)
check(b'not a custom archive', manifest, 'INVALID_ARCHIVE')
data['hash_b'] = 'wrong'
check(dump, manifest, 'MANIFEST_MISMATCH')
check(empty, None, 'NO_DATA')
if os.getenv('STEELKEEP_LARGE_RESTORE') == '1':
    check_large()
print(f'PG{major} isolated custom restore: SHA-256, Unicode, bytea, pg_trgm and row digests passed. Invalid inputs rejected.')
