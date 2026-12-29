"""Runs on a disposable Linux Docker stand with STEELKEEP_ACCEPTANCE=synthetic-mongodb."""
import argparse
from datetime import datetime, timezone
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
from unittest.mock import patch

if sys.platform != 'linux' or os.getenv('STEELKEEP_ACCEPTANCE') != 'synthetic-mongodb':
    raise SystemExit('Requires an isolated Linux Docker runner and a synthetic fixture.')

parser = argparse.ArgumentParser()
parser.add_argument('--image', required=True)
args = parser.parse_args()
script = Path(__file__).resolve().parents[1] / 'scripts' / 'mongodb-sandbox.py'
spec = importlib.util.spec_from_file_location('sandbox', script)
sandbox = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sandbox)


def check(dump, manifest, error=None, sha=None, size=None):
    sha = sha or hashlib.sha256(dump).hexdigest()
    cmd = [sys.executable, '-I', str(script), '--image', args.image, '--manifest-prefix',
           '--sha256', sha, '--size', str(size or len(dump))]
    raw = json.dumps(manifest, separators=(',', ':')).encode() + b'\n' + dump
    result = subprocess.run(cmd, input=raw, capture_output=True, timeout=130)
    assert result.stderr == b'', 'Native diagnostics and identifiers must remain private.'
    summary = json.loads(result.stdout)
    if error:
        assert result.returncode and summary == {'error': error}, summary
    else:
        assert result.returncode == 0 and summary == dict(sha256=sha, size=len(dump), tables=2, rows=2), summary


def check_cleanup():
    ids = [ch * 64 for ch in 'abcd']
    removed = []

    def fake(*cmd, **_):
        if cmd[0] == 'ps':
            assert 'label=' + sandbox.base.LABEL in cmd
            return '\n'.join(ids).encode()
        if cmd[0] == 'inspect':
            cid = cmd[-1]
            return json.dumps([{
                'Name': '/steelkeep-mongodb-check-' + cid[:32] if cid != ids[1] else '/unrelated',
                'Id': cid, 'Config': {'Labels': {'dev.steelkeep.mongodb-check': 'v1' if cid != ids[2] else 'v2'}},
                'Created': datetime.now(timezone.utc).isoformat() if cid == ids[3] else '2020-01-01T00:00:00Z'
            }]).encode()
        assert cmd[:2] == ('rm', '-fv')
        removed.append(cmd[-1])
    with patch.object(sandbox.base, 'docker', fake):
        assert sandbox.base.cleanup() == {'removed': 1}
    assert removed == [ids[0]]


def hashes(raw):
    digests = []
    while raw:
        size, = struct.unpack_from('<i', raw)
        assert 5 <= size <= len(raw)
        digests.append(int.from_bytes(hashlib.sha256(raw[:size]).digest(), 'big'))
        raw = raw[size:]
    return dict(documents=str(len(digests)), bsonHashSum='%064x' % (sum(digests) % 2**256),
                bsonHashSquares='%064x' % (sum(x*x for x in digests) % 2**256))


def schema(compound):
    # Independent canonical EJSON fixture matching MongoSession.manifest.
    def number(i):
        return {'$numberInt': str(i)}
    indexes = [dict(name='_id_', key=[['_id', number(1)]], v=number(2))]
    if compound:
        indexes.append(dict(name='tag_date', key=[['tag', number(1)], ['when', number(-1)]], v=number(2)))
    doc = dict(type='collection', indexes=indexes, options={})
    return hashlib.sha256(json.dumps(doc, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


check_cleanup()
with sandbox.sandbox(args.image) as cid:
    fields = json.loads(sandbox.docker('inspect', cid))[0]
    assert fields['HostConfig']['NetworkMode'] == 'none' and not fields['HostConfig']['Privileged']
    assert fields['HostConfig']['ReadonlyRootfs'] and fields['HostConfig']['Memory'] > 0
    assert fields['Config']['User'] == 'mongodb' and all(m['Type'] == 'tmpfs' for m in fields['Mounts'])
    assert fields['HostConfig']['LogConfig']['Type'] == 'none'
    sandbox.docker('exec', cid, *sandbox.SHELL, """
      const testdb=db.getSiblingDB('sk_fixture');
      testdb.createCollection('empty');
      testdb.entries.insertMany([
        {_id:1,tag:'Данные',when:ISODate('2026-03-11T06:00:00Z'),amount:NumberDecimal('1.25'),
         seq:NumberLong('9007199254740993'),payload:BinData(0,'AP9BQn8=')},
        {_id:2,tag:'B',when:null, nested:{flag:true,values:[1,2]}}
      ]);
      testdb.entries.createIndex({tag:1,when:-1},{name:'tag_date'});
      if (testdb.entries.countDocuments({})!==2) quit(1);
    """)
    raw = sandbox.docker('exec', cid, 'mongodump', '--db=sk_fixture', '--collection=entries', '--out=-', '--quiet')
    assert 'Данные'.encode() in raw and b'\x00\xffAB\x7f' in raw
    assert struct.pack('<q', 9007199254740993) in raw
    dump = sandbox.docker('exec', cid, 'mongodump', '--db=sk_fixture', '--archive',
                          '--gzip', '--numParallelCollections=1', '--quiet')
    assert dump[:3] == b'\x1f\x8b\x08'
    manifest = dict(format=1, engine='mongodb', serverVersion='8.0.0', database='sk_fixture',
                    data=dict(entries=hashes(raw), empty=hashes(b'')),
                    objects=dict(entries=schema(True), empty=schema(False)))

check(dump, manifest)
check(dump, manifest, 'CHECKSUM_MISMATCH', sha='0' * 64)
check(dump, manifest, 'SIZE_MISMATCH', size=len(dump) + 1)
check(dump, manifest, 'SIZE_MISMATCH', size=len(dump) - 1)
check(dump, manifest, 'SIZE_MISMATCH', size=257 * sandbox.base.MIB)
check(b'invalid archive', manifest, 'INVALID_ARCHIVE')
check(dump, {**manifest, 'database': 'local'}, 'MANIFEST_MISMATCH')
check(dump, {**manifest, 'serverVersion': '7.0.0'}, 'VERSION_MISMATCH')
check(dump, {**manifest, 'data': {}, 'objects': {}}, 'NO_DATA')
check(dump, {**manifest, 'objects': dict(entries=schema(False), empty=schema(False))}, 'MANIFEST_MISMATCH')
manifest['data']['entries']['bsonHashSquares'] = '0' * 64
check(dump, manifest, 'MANIFEST_MISMATCH')
if os.environ.get('STEELKEEP_LARGE_RESTORE') == '1':
    # A single incompressible collection above the old archive limit. The
    # verifier must read it back without making a second copy on /tmp.
    with tempfile.TemporaryFile() as stream:
        sandbox.base.require_space(tempfile.gettempdir(), 600 * sandbox.base.MIB)
        with sandbox.sandbox(args.image) as cid:
            sandbox.docker('exec', cid, *sandbox.SHELL, """
                const random=require('crypto').randomBytes;
                const collection=db.getSiblingDB('sk_fixture').bulk;
                for(let i=0;i<264;i++) {
                  collection.insertOne({_id:i, payload:BinData(0,random(1048576).toString('base64'))});
                }
                if(collection.countDocuments({}) !== 264) quit(1);
            """, timeout=180)
            source = ['docker', 'exec', cid, 'mongodump', '--db=sk_fixture', '--quiet']
            with subprocess.Popen([*source, '--collection=bulk', '--out=-'], stdout=subprocess.PIPE) as proc:
                digests = []
                while header := proc.stdout.read(4):
                    length, = struct.unpack('<i', header)
                    assert 4 < length <= 16 * sandbox.base.MIB
                    raw = header + proc.stdout.read(length - 4)
                    assert len(raw) == length and raw[-1] == 0
                    digests.append(int.from_bytes(hashlib.sha256(raw).digest(), 'big'))
                assert proc.wait(timeout=60) == 0 and len(digests) == 264
            entry = dict(documents='264', bsonHashSum='%064x' % (sum(digests) % 2**256),
                         bsonHashSquares='%064x' % (sum(x*x for x in digests) % 2**256))
            prefix = dict(format=1, engine='mongodb', serverVersion='8.0.0', database='sk_fixture',
                          data=dict(bulk=entry), objects=dict(bulk=schema(False)))
            stream.write(json.dumps(prefix).encode() + b'\n')
            start = stream.tell()
            stream.flush()
            subprocess.run([*source, '--archive', '--gzip'], stdout=stream, check=True, timeout=180)
        size = stream.seek(0, os.SEEK_END) - start
        assert size > 256 * sandbox.base.MIB
        stream.seek(start)
        digest = hashlib.sha256()
        while block := stream.read(sandbox.base.MIB):
            digest.update(block)
        stream.seek(0)
        cmd = [sys.executable, '-I', str(script), '--image', args.image, '--manifest-prefix',
               '--sha256', digest.hexdigest(), '--size', str(size)]
        result = subprocess.run(cmd, stdin=stream, capture_output=True, timeout=300)
        assert result.returncode == 0 and result.stderr == b'', result.stdout
        assert json.loads(result.stdout) == dict(sha256=digest.hexdigest(), size=size, tables=1, rows=264)
        print('Large MongoDB archive verified', size, 'bytes, 264 documents')
print('MongoDB 8.0 synthetic restore passed. Archive SHA-256, raw BSON, compound index, empty collection and negative cases verified.')
