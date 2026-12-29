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
            assert 'label=' + sandbox.LABEL in cmd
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
    with patch.object(sandbox, 'docker', fake):
        assert sandbox.cleanup() == {'removed': 1}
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
check(dump, manifest, 'ARCHIVE_TOO_LARGE', size=257 * sandbox.MIB)
check(b'invalid archive', manifest, 'INVALID_ARCHIVE')
check(dump, {**manifest, 'database': 'local'}, 'MANIFEST_MISMATCH')
check(dump, {**manifest, 'serverVersion': '7.0.0'}, 'VERSION_MISMATCH')
check(dump, {**manifest, 'data': {}, 'objects': {}}, 'NO_DATA')
check(dump, {**manifest, 'objects': dict(entries=schema(False), empty=schema(False))}, 'MANIFEST_MISMATCH')
manifest['data']['entries']['bsonHashSquares'] = '0' * 64
check(dump, manifest, 'MANIFEST_MISMATCH')
print('MongoDB 8.0 synthetic restore passed. Archive SHA-256, raw BSON, compound index, empty collection and negative cases verified.')
