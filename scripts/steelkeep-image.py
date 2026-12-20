#!/usr/bin/env python3
"""One-shot Linux snapshot worker. The only restore outputs are new raw files."""
import argparse
import contextlib
import fcntl
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import stat
import struct
import subprocess as sp
import sys
import threading
import time
from urllib.parse import urlsplit
from uuid import UUID

MAGIC = b"STEELKEEP-DISKS\x00\x01"
MAX = 5 * 1024**4
BLOCK = 1024**2
RESERVE = 8 * 1024**3
LABEL = r'[a-z][a-z0-9_-]{0,47}'
ENV = {'PATH': '/usr/local/bin:/usr/bin:/bin', 'HOME': '/nonexistent', 'GOMAXPROCS': '2'}


def require(ok, reason='Invalid disk image or configuration'):
    if not ok:
        raise ValueError(reason)


def worker_module():
    path = Path(__file__).resolve().with_name('steelkeep-file-worker.py')
    spec = importlib.util.spec_from_file_location('file_worker', path)
    worker = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(worker)
    return worker


def exact(stream, length):
    data = stream.read(length)
    require(len(data) == length, 'Truncated image')
    return data


def disk_list(items):
    require(type(items) is list and 1 <= len(items) <= 32)
    names = set()
    for item in items:
        require(set(item) == {'name', 'size'} and re.fullmatch(LABEL, item['name']))
        require(item['name'] not in names)
        require(type(item['size']) is int and 0 < item['size'] <= MAX and item['size'] % 512 == 0)
        names.add(item['name'])
    total = sum(x['size'] for x in items)
    require(total <= MAX, 'Disk set exceeds the supported image size')
    return total


def source_identity(stream):
    s = os.fstat(stream.fileno())
    if stat.S_ISBLK(s.st_mode):
        # BLKROGET and BLKGETSIZE64. Never change kernel write flags.
        require(struct.unpack('=i', fcntl.ioctl(stream, 0x125e, bytes(4)))[0] == 1,
                'Only read-only snapshot devices are allowed')
        require(not (Path('/sys/dev/block') / f'{os.major(s.st_rdev)}:{os.minor(s.st_rdev)}' / 'partition').exists())
        size = struct.unpack('=Q', fcntl.ioctl(stream, 0x80081272, bytes(8)))[0]
        return ('block', s.st_rdev), size, 0
    require(stat.S_ISREG(s.st_mode) and s.st_nlink == 1 and not s.st_mode & 0o222,
            'Only read-only raw images are allowed')
    return ('file', s.st_dev, s.st_ino), s.st_size, s.st_ctime_ns


@contextlib.contextmanager
def sources(cfg):
    require(1 <= len(cfg['disks']) <= 32)
    items, seen = [], set()
    with contextlib.ExitStack() as stack:
        for disk in cfg['disks']:
            require(set(disk) == {'name', 'path', 'size'})
            path = Path(disk['path'])
            require(path == path.resolve(strict=True))
            require(stat.S_ISBLK(path.stat().st_mode) or path.suffix == '.raw')
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            stream = stack.enter_context(os.fdopen(fd, 'rb'))
            ident = source_identity(stream)
            require(ident[0] not in seen and disk['size'] == ident[1])
            seen.add(ident[0])
            items.append((dict(name=disk['name'], size=ident[1]), stream, ident))
        disk_list([d for d, _, _ in items])
        yield items


def pack(out, items, stopped):
    header = json.dumps([d for d, _, _ in items], separators=(',', ':')).encode()
    out.write(MAGIC + struct.pack('>I', len(header)) + header)
    for disk, stream, before in items:
        digest = hashlib.sha256()
        remaining = disk['size']
        while remaining:
            require(not stopped.is_set(), 'Worker lease lost')
            data = exact(stream, min(BLOCK, remaining))
            out.write(data)
            digest.update(data)
            remaining -= len(data)
        require(source_identity(stream) == before, 'Snapshot source changed')
        out.write(digest.digest())


@contextlib.contextmanager
def pipeline(first, second, producer):
    """Propagate producer, compression and encryption errors before publishing EOF."""
    with contextlib.ExitStack() as stack:
        def launch(args, stdin):
            proc = sp.Popen(args, stdin=stdin, stdout=sp.PIPE, stderr=sp.DEVNULL, env=ENV)
            stack.enter_context(proc)
            stack.callback(proc.kill)
            return proc
        a = launch(first, sp.PIPE)
        b = launch(second, a.stdout)
        a.stdout.close()
        errors = []

        def feed():
            try:
                with a.stdin:
                    producer(a.stdin)
            except BaseException as exc:
                errors.append(exc)

        thread = threading.Thread(target=feed, daemon=True)
        thread.start()

        class CheckedStream:
            def read(self, length):
                data = b.stdout.read(length)
                if not data:
                    thread.join(timeout=30)
                    require(not thread.is_alive(), 'Pipeline did not finish')
                    if errors:
                        raise errors[0]
                    require(a.wait(timeout=30) == 0 and b.wait(timeout=30) == 0,
                            'Disk encryption or compression pipeline failed')
                return data

        try:
            yield CheckedStream()
        finally:
            b.kill()
            a.kill()
            thread.join(timeout=10)


def capture(worker, send, job, items, recipient, stopped):
    require(re.fullmatch('age1[0-9a-z]{58}', recipient))
    claim = {'id': job['id'], 'lease': job['lease']}
    with pipeline(['zstd', '-q', '-1', '-T1', '-c'], ['age', '-r', recipient],
                  lambda out: pack(out, items, stopped)) as stream:
        return worker.publish_parts(send, claim, stream, stopped,
                                    job['partBytes'], job['maxBytes'], 'disk-image')


def run(config):
    worker = worker_module()
    cfg = json.loads(worker.private(config))
    require(set(cfg) == {'origin', 'tokenFile', 'recipient', 'alias', 'disks'})
    require(re.fullmatch(LABEL, cfg['alias']))
    origin = urlsplit(cfg['origin'])
    require(origin.scheme == 'https' and origin.hostname and origin.username is None
            and origin.password is None and cfg['origin'] == 'https://' + origin.netloc)
    token = worker.private(Path(cfg['tokenFile']))
    require(re.fullmatch('skfw_' + worker.HEX, token))
    require(re.fullmatch('age1[0-9a-z]{58}', cfg['recipient']))
    sp.run(['age', '-r', cfg['recipient']], stdin=sp.DEVNULL, stdout=sp.DEVNULL,
           stderr=sp.DEVNULL, env=ENV, check=True, timeout=10)
    sp.run(['zstd', '--version'], stdout=sp.DEVNULL, env=ENV, check=True, timeout=10)

    def send(action, body, headers=None):
        return worker.request(origin, token, action, body, headers)

    with sources(cfg) as items:
        while True:
            job = send('poll', {'version': '2-image', 'roots': [cfg['alias']]})['job']
            if job is not None:
                break
            time.sleep(10)
        require(job['root'] == cfg['alias'] and str(UUID(job['id'])) == job['id']
                and re.fullmatch(worker.HEX, job['lease']))
        claim = {'id': job['id'], 'lease': job['lease']}
        stopped = threading.Event()

        pulse = threading.Thread(target=worker.heartbeat, args=(send, claim, stopped, stopped), daemon=True)
        pulse.start()
        publishing = False

        def track(action, body, headers=None):
            nonlocal publishing
            if action == 'complete':
                publishing = True
            return send(action, body, headers)

        try:
            receipt = capture(worker, track, job, items, cfg['recipient'], stopped)
            print(json.dumps({'jobId': job['id'], **receipt}), flush=True)
        except Exception:
            if not publishing and not stopped.is_set():
                with contextlib.suppress(Exception):
                    send('fail', {**claim, 'code': 'CAPTURE_FAILED'})
            raise
        finally:
            stopped.set()
            pulse.join(timeout=15)


def recover(stream, target):
    require(exact(stream, len(MAGIC)) == MAGIC)
    length = struct.unpack('>I', exact(stream, 4))[0]
    require(0 < length <= 8192)
    disks = json.loads(exact(stream, length))
    total = disk_list(disks)
    require(target.name not in ('', '.', '..') and not os.path.lexists(target))
    require(target.parent == target.parent.resolve(strict=True))
    require(shutil.disk_usage(target.parent).free >= total + RESERVE, 'Insufficient recovery space')
    target.mkdir(mode=0o700)
    for disk in disks:
        digest = hashlib.sha256()
        path = target / (disk['name'] + '.raw')
        remaining = disk['size']
        with path.open('xb') as dst:
            while remaining:
                if remaining == disk['size'] or remaining % (64 * BLOCK) < BLOCK:
                    require(shutil.disk_usage(target).free >= RESERVE + min(64 * BLOCK, remaining))
                data = exact(stream, min(remaining, BLOCK))
                digest.update(data)
                dst.write(data)
                remaining -= len(data)
            dst.flush()
            os.fsync(dst.fileno())
        require(exact(stream, 32) == digest.digest(), 'Disk digest mismatch')
        with path.open('rb') as disk_file:
            readback = hashlib.sha256()
            for chunk in iter(lambda: disk_file.read(BLOCK), b''):
                readback.update(chunk)
            require(readback.digest() == digest.digest(), 'Disk readback failed')
        disk['sha256'] = digest.hexdigest()
    require(not stream.read(1), 'Unexpected trailing data')
    with (target / 'verified.json').open('x') as receipt:
        json.dump(disks, receipt, indent=2)
        receipt.flush()
        os.fsync(receipt.fileno())
    print(f'Verified {len(disks)} disk images ({total} bytes).')


def restore(args):
    require(re.fullmatch('[0-9a-f]{64}', args.sha256))
    info = args.identity.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_uid in {0, os.geteuid()}
            and info.st_mode & 0o077 == 0 and info.st_size < 8192)
    # Restrict age to a plain native identity, never a plugin identity.
    lines = [s for s in args.identity.read_text().splitlines() if s and not s.startswith('#')]
    require(len(lines) == 1 and re.fullmatch('AGE-SECRET-KEY-1[0-9A-Z]+', lines[0]))

    def feed(out):
        digest = hashlib.sha256()
        with (args.archive.open('rb') if args.archive else contextlib.nullcontext(sys.stdin.buffer)) as source:
            for data in iter(lambda: source.read(BLOCK), b''):
                digest.update(data)
                out.write(data)
        require(digest.hexdigest() == args.sha256, 'Encrypted archive checksum mismatch')

    with pipeline(['age', '-d', '-i', str(args.identity.resolve())],
                  ['zstd', '-q', '-d', '-c', '-M128MB'], feed) as stream:
        recover(stream, args.target)


def main():
    os.umask(0o077)
    require(sys.platform == 'linux')
    parser = argparse.ArgumentParser()
    commands = parser.add_subparsers(dest='command', required=True)
    start = commands.add_parser('run')
    start.add_argument('--config', type=Path, required=True)
    recovery = commands.add_parser('restore')
    recovery.add_argument('--identity', type=Path, required=True)
    recovery.add_argument('--sha256', required=True)
    recovery.add_argument('--archive', type=Path, help='Read stdin if omitted')
    recovery.add_argument('--target', type=Path, required=True)
    args = parser.parse_args()
    if args.command == 'run':
        run(args.config)
    else:
        restore(args)


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        sys.exit(str(error) if isinstance(error, ValueError) else 'Disk image operation failed.')
