#!/usr/bin/env python3
"""Restore a trusted, checksum-verified MongoDB archive in a private 8.0 process.

The runner sends a JSON manifest line followed by the native gzip archive.
Only aggregate counts and archive identity leave the verifier on success.
"""
import argparse
from contextlib import contextmanager
import hashlib
import importlib.util
import json
from pathlib import Path
import re
import secrets
import signal
import subprocess
import sys
import tempfile
import time

# Share staging, timeout and Docker safeguards, keeping cleanup labels private.
spec = importlib.util.spec_from_file_location('sandbox', Path(__file__).with_name('postgres-sandbox.py'))
base = importlib.util.module_from_spec(spec)
spec.loader.exec_module(base)
base.LABEL = 'dev.steelkeep.mongodb-check=v1'
base.PREFIX = 'steelkeep-mongodb-check-'
Failure, require, docker = base.Failure, base.require, base.docker
SHELL = ['mongosh', '--quiet', '--norc', '--eval']


@contextmanager
def sandbox(image):
    require(isinstance(image, str) and re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9./@:_-]{0,255}', image),
            'SANDBOX_UNAVAILABLE')
    spec = json.loads(docker('image', 'inspect', image, error='SANDBOX_UNAVAILABLE'))[0]
    # Explicit tmpfs for both image volumes prevents anonymous disk volumes.
    require(set(spec['Config'].get('Volumes') or {}) == {'/data/db', '/data/configdb'},
            'SANDBOX_UNAVAILABLE')
    name = base.PREFIX + secrets.token_hex(16)
    # Reserve room for WiredTiger, mongorestore and the streaming data verifier.
    memory = base.db_budget_mib()
    require(memory >= 2048, 'RESOURCE_LIMIT')
    cid = docker('create', '--pull=never', '--name', name, '--label', base.LABEL, '--network=none',
                 '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--user=mongodb',
                 f'--memory={memory}m', f'--memory-swap={memory}m', '--cpus=1', '--pids-limit=160',
                 '--ulimit', 'core=0:0', '--log-driver=none', '--no-healthcheck',
                 '--tmpfs', f'/data/db:rw,nosuid,nodev,noexec,mode=1777,size={memory-1024}m',
                 '--tmpfs', '/data/configdb:rw,nosuid,nodev,noexec,mode=1777,size=8m',
                 '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,mode=1777,size=128m',
                 '-e', 'HOME=/tmp', '-e', 'MONGOSH_DISABLE_TELEMETRY=1', '-e', 'GOMAXPROCS=2',
                 '--entrypoint=mongod', spec['Id'], '--bind_ip', '127.0.0.1', '--nounixsocket',
                 '--noscripting', '--wiredTigerCacheSizeGB', '0.25',
                 '--setParameter', 'ttlMonitorEnabled=false', '--quiet').decode().strip()
    require(re.fullmatch('[a-f0-9]{64}', cid), 'SANDBOX_FAILED')
    try:
        docker('start', cid)
        for _ in range(10):
            try:
                version = docker('exec', cid, *SHELL, 'print(db.version())', timeout=8).strip()
                break
            except Failure as exc:
                if str(exc) != 'SANDBOX_FAILED':
                    raise
                time.sleep(.4)
        else:
            raise Failure('SANDBOX_FAILED')
        require(version.startswith(b'8.0.'), 'VERSION_MISMATCH')
        yield cid
    finally:
        docker('rm', '-fv', cid, error='SANDBOX_CLEANUP_FAILED')


def read_manifest(stream):
    line = stream.readline(2 * base.MIB + 2)
    error = 'MANIFEST_MISMATCH'
    require(line.endswith(b'\n') and len(line) <= 2 * base.MIB + 1, error)
    try:
        m = json.loads(line)
    except ValueError:
        raise Failure(error) from None
    require(isinstance(m, dict) and type(m.get('format')) is int and m['format'] == 1
            and m.get('engine') == 'mongodb', error)
    require(str(m.get('serverVersion')).startswith('8.0.'), 'VERSION_MISMATCH')
    db = m.get('database')
    require(isinstance(db, str) and re.fullmatch('[a-zA-Z0-9_][a-zA-Z0-9_-]{0,62}', db)
            and db.lower() not in ('local', 'config', 'admin'), error)
    data = m.get('data')
    require(isinstance(data, dict) and isinstance(m.get('objects'), dict)
            and data.keys() == m['objects'].keys(), error)
    require(len(data) <= 500, 'RESOURCE_LIMIT')
    total = 0
    for name, entry in data.items():
        require(re.fullmatch('[A-Za-z_][A-Za-z0-9_.-]{0,119}', name)
                and not name.startswith('system.') and name != '__steelkeep_empty_target', error)
        require(isinstance(entry, dict) and isinstance(entry.get('documents'), str)
                and re.fullmatch('[0-9]{1,7}', entry['documents']), error)
        for digest in (m['objects'][name], entry.get('bsonHashSum'), entry.get('bsonHashSquares')):
            require(isinstance(digest, str) and re.fullmatch('[0-9a-f]{64}', digest), error)
        total += int(entry['documents'])
    require(total <= 5_000_000, 'RESOURCE_LIMIT')
    require(total > 0, 'NO_DATA')
    return m


def read_archive(stream, output, size, sha256):
    base.stage_archive(stream, output, size, sha256)
    require(output.read(3) == b'\x1f\x8b\x08', 'INVALID_ARCHIVE')
    output.seek(0)


# Inspect the restored server from inside the sandbox. The archive never supplies
# code, paths, tool options, hostnames or credentials. Hash the original BSON byte
# sequence of each record to preserve field order, duplicate names and types.
# As in MongoSession.manifest, keep compound index keys ordered.
CHECK = r"""
const crypto = require('crypto');
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function sorted(x) {
  if (Array.isArray(x)) return x.map(sorted);
  if (x && typeof x === 'object') return Object.fromEntries(Object.keys(x).sort().map(k => [k,sorted(x[k])]));
  return x;
}
const names = db.adminCommand({listDatabases:1, nameOnly:true}).databases.map(d=>d.name)
  .filter(n=>!['admin','config','local'].includes(n));
if (names.length!==1 || !/^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,62}$/.test(names[0])) quit(1);
const target = db.getSiblingDB(names[0]), records = target.getCollectionInfos();
if (!records.length || records.length>500) quit(1);
const objects = Object.create(null);
for (const info of records) {
  const name = info.name, options = info.options || {};
  if (!/^[a-zA-Z_][a-zA-Z0-9_.-]{0,119}$/.test(name) || name.startsWith('system.') ||
      info.type!=='collection' || options.capped || options.timeseries || options.clusteredIndex ||
      options.encryptedFields || options.viewOn || options.changeStreamPreAndPostImages) quit(1);
  const indexes = target.getCollection(name).getIndexes();
  if (indexes.some(i=>i.expireAfterSeconds!==undefined)) quit(1);
  const normalized = indexes.map(({ns,key,...rest})=>({...rest,key:Object.entries(key||{})}))
    .sort((a,b)=>String(a.name).localeCompare(String(b.name)));
  objects[name] = digest(JSON.stringify(sorted(EJSON.serialize({type:info.type,options,indexes:normalized},{relaxed:false}))));
}
print(JSON.stringify({database:names[0],objects}));
"""


def verify_bson(cid, manifest):
    # Only validated namespaces that match the restored catalog reach the CLI.
    # Consume the native stream directly. No BSON goes to a file, stdout or logs.
    total = 0
    for name, expected in manifest['data'].items():
        command = ['docker', 'exec', cid, 'mongodump', '--db=' + manifest['database'],
                   '--collection=' + name, '--out=-', '--quiet']
        with subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL) as proc:
            count = sum_hash = squares = 0
            try:
                while header := proc.stdout.read(4):
                    require(len(header) == 4, 'VALIDATION_FAILED')
                    length = int.from_bytes(header, 'little', signed=True)
                    require(5 <= length <= 16 * base.MIB, 'VALIDATION_FAILED')
                    body = proc.stdout.read(length - 4)
                    require(len(body) == length - 4 and body[-1] == 0, 'VALIDATION_FAILED')
                    digest = hashlib.sha256(header)
                    digest.update(body)
                    value = int.from_bytes(digest.digest(), 'big')
                    sum_hash = (sum_hash + value) % (1 << 256)
                    squares = (squares + value * value) % (1 << 256)
                    total += 1
                    count += 1
                    require(total <= 5_000_000, 'RESOURCE_LIMIT')
                require(proc.wait() == 0, 'VALIDATION_FAILED')
            finally:
                if proc.poll() is None:
                    proc.kill()
        actual = dict(documents=str(count), bsonHashSum=f'{sum_hash:064x}',
                      bsonHashSquares=f'{squares:064x}')
        require(actual == expected, 'MANIFEST_MISMATCH')
    require(total > 0, 'NO_DATA')
    return total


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
    manifest = read_manifest(sys.stdin.buffer)
    with tempfile.TemporaryFile(buffering=0) as dump:
        read_archive(sys.stdin.buffer, dump, args.size, args.sha256)
        with sandbox(args.image) as cid:
            # Keep the original database name on a fresh, isolated server. No
            # connection to a production database or remote host is possible.
            docker('exec', '-i', cid, 'mongorestore', '--archive', '--gzip',
                   '--nsExclude=admin.*', '--nsExclude=local.*', '--nsExclude=config.*',
                   '--stopOnError', '--maintainInsertionOrder', '--numParallelCollections=1',
                   '--numInsertionWorkersPerCollection=1', '--writeConcern={"w":1,"j":true}',
                   '--quiet', stdin=dump, timeout=base.check_resources.TIMEOUT, error='RESTORE_FAILED')
            dump.close()  # Free the checked archive before reading back BSON.
            actual = json.loads(docker('exec', cid, *SHELL, CHECK, timeout=base.check_resources.TIMEOUT, error='VALIDATION_FAILED'))
            require(all(actual.get(k) == manifest[k] for k in ('objects', 'database')), 'MANIFEST_MISMATCH')
            total = verify_bson(cid, manifest)
    return dict(sha256=args.sha256, size=args.size, tables=len(manifest['data']), rows=total)


if __name__ == '__main__':
    signal.signal(signal.SIGALRM, base.interrupted)
    signal.signal(signal.SIGTERM, base.interrupted)
    signal.alarm(base.check_resources.TIMEOUT)
    try:
        print(json.dumps(main()))
    except (Exception, KeyboardInterrupt) as exc:
        print(json.dumps({'error': str(exc) if isinstance(exc, Failure) else 'SANDBOX_FAILED'}))
        sys.exit(1)
