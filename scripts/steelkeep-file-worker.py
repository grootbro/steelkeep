#!/usr/bin/env python3
"""Linux outbound file worker and offline recovery. Requires Python 3.10+ and Restic."""
import argparse
import contextlib
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import resource
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
from urllib.parse import urlsplit
from uuid import UUID

LIMIT = 512 * 1024**2
RESERVE = 8 * 1024**3
MAX_ENTRIES = 20000
HEX = r'[a-f0-9]{64}'
ALIAS = r'[a-z][a-z0-9_-]{0,47}'
UNSAFE = {'pg_wal', 'pg_version', 'ibdata1', 'wiredtiger', 'dump.rdb',
          'appendonly.aof', 'appendonlydir', 'overlay2', 'pgdata', 'mongod.lock'}
SKIP = {'.cache', '.git', 'node_modules', '__pycache__'}


class Failure(Exception):
    pass


def require(condition, code='CAPTURE_FAILED'):
    if not condition:
        raise Failure(code)


def space(path, needed):
    require(shutil.disk_usage(path).free >= RESERVE + needed, 'DISK_SPACE')


def private(path):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_uid in {0, os.geteuid()}
            and info.st_nlink == 1 and info.st_mode & 0o077 == 0 and info.st_size <= 65536)
    return path.read_text(encoding='utf-8').rstrip('\r\n')


def settings(path):
    cfg = json.loads(private(path))
    require(set(cfg) == {'origin', 'tokenFile', 'passwordFile', 'scratch', 'roots'})
    origin = urlsplit(cfg['origin'])
    require(origin.scheme == 'https' and origin.hostname and origin.username is None
            and origin.password is None and cfg['origin'] == 'https://' + origin.netloc)
    token, password, scratch = (Path(cfg[k]) for k in ('tokenFile', 'passwordFile', 'scratch'))
    for p in (path, token, password, scratch):
        require(p == p.resolve(strict=True))
    require(scratch.is_dir() and scratch.stat().st_uid == os.geteuid()
            and scratch.stat().st_mode & 0o077 == 0)
    bearer = private(token)
    require(re.fullmatch('skfw_' + HEX, bearer))
    require(password != token and re.fullmatch(r'[!-~]{32,512}', private(password)))
    roots = {key: Path(value) for key, value in cfg['roots'].items()}
    require(1 <= len(roots) <= 32)
    for alias, root in roots.items():
        require(re.fullmatch(ALIAS, alias) and root == root.resolve(strict=True) and root.is_dir())
        require(len(root.parts) >= 3 and root.parts[1] not in {'dev', 'sys', 'proc'})
        require(not UNSAFE.intersection(part.lower() for part in root.parts))
        require(not any(p.is_relative_to(root) for p in (path, token, password, scratch)))
    return origin, bearer, roots, password, scratch


def sha256(stream):
    digest = hashlib.sha256()
    stream.seek(0)
    for block in iter(lambda: stream.read(1024**2), b''):
        digest.update(block)
    stream.seek(0)
    return digest.hexdigest()


@contextlib.contextmanager
def opened(name, parent=None, directory=False):
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    fd = os.open(name, flags | (os.O_DIRECTORY if directory else 0), dir_fd=parent)
    try:
        yield fd
    finally:
        os.close(fd)


def mount(fd):
    # Device numbers alone do not distinguish nested bind mounts.
    return next(s for s in Path(f'/proc/self/fdinfo/{fd}').read_text().splitlines()
                if s.startswith('mnt_id:'))


def identity(info):
    return info.st_dev, info.st_ino, info.st_ctime_ns, info.st_size


def payload(root, output, cancelled):
    """Build a bounded, private, unlinked input. Never let Restic walk the live tree."""
    count = files = 0

    def visit(parent, prefix):
        nonlocal count, files
        before = os.fstat(parent)
        with os.scandir(parent) as entries:
            for entry in entries:
                require(not cancelled.is_set())
                count += 1
                name = entry.name
                require(count <= MAX_ENTRIES and len(prefix) < 48, 'SIZE_LIMIT')
                if name in SKIP:
                    continue
                require(name.lower() not in UNSAFE)
                info = entry.stat(follow_symlinks=False)
                directory = stat.S_ISDIR(info.st_mode)
                if not directory and not stat.S_ISREG(info.st_mode):
                    continue
                member = tarfile.TarInfo('/'.join((*prefix, name)))
                member.mode = info.st_mode & 0o777
                member.mtime = int(info.st_mtime)
                with opened(name, parent, directory) as fd:
                    require(identity(info) == identity(os.fstat(fd)), 'SOURCE_CHANGED')
                    require(mount(fd) == boundary)
                    if directory:
                        member.type = tarfile.DIRTYPE
                        archive.addfile(member)
                        visit(fd, (*prefix, name))
                    else:
                        require(info.st_nlink == 1)
                        require(output.tell() + info.st_size + 16384 <= LIMIT, 'SIZE_LIMIT')
                        require(os.pread(fd, 16, 0) != b'SQLite format 3\0')
                        member.size = info.st_size
                        with os.fdopen(fd, 'rb', closefd=False) as source:
                            archive.addfile(member, source)
                        files += 1
                    require(identity(info) == identity(os.fstat(fd)), 'SOURCE_CHANGED')
        require(identity(before) == identity(os.fstat(parent)), 'SOURCE_CHANGED')

    with contextlib.ExitStack() as stack, tarfile.open(fileobj=output, mode='w') as archive:
        parent = None
        for part in root.parts:
            parent = stack.enter_context(opened(part, parent, directory=True))
        boundary = mount(parent)
        visit(parent, ())
    require(files > 0)
    require(output.tell() <= LIMIT, 'SIZE_LIMIT')
    output.seek(0)


def restic(work, password, *args, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL):
    cmd = ['restic', '--no-cache', '--repo', str(work / 'repository'),
           '--password-file', str(password), *args]
    subprocess.run(cmd, stdin=stdin, stdout=stdout, stderr=subprocess.DEVNULL,
                   env={'PATH': '/usr/local/bin:/usr/bin:/bin', 'TMPDIR': str(work),
                        'HOME': str(work), 'GOMAXPROCS': '2'},
                   cwd=work, check=True, timeout=900)


def capture(work, root, password, limit, cancelled):
    space(work, LIMIT * 3)
    with tempfile.TemporaryFile(dir=work) as clear:
        payload(root, clear, cancelled)
        require(not cancelled.is_set())
        restic(work, password, 'init')
        restic(work, password, 'backup', '--host', 'steelkeep', '--stdin',
               '--stdin-filename', 'files.tar', stdin=clear)
        require(not cancelled.is_set())
        with tempfile.TemporaryFile(dir=work) as check:
            restic(work, password, 'dump', 'latest', 'files.tar', stdout=check)
            require(sha256(check) == sha256(clear))
    restic(work, password, 'check', '--read-data')
    archive = work / 'snapshot.tar'
    with tarfile.open(archive, 'w') as tar:
        tar.add(work / 'repository', arcname='repository')
    require(0 < archive.stat().st_size <= limit, 'SIZE_LIMIT')
    return archive


def unpack(stream, target, repository=False):
    """Only create regular files and directories under an exclusive, private directory."""
    directories = []
    total = files = 0
    with tarfile.open(fileobj=stream, mode='r:') as tar:
        for count, item in enumerate(tar, 1):
            parts = item.name.split('/')
            require(count <= MAX_ENTRIES and 0 < len(parts) <= 48, 'SIZE_LIMIT')
            require(not any(p in ('', '.', '..') for p in parts))
            require(not repository or parts[0] == 'repository')
            path = target.joinpath(*parts)
            if item.isdir():
                path.mkdir(mode=0o700)
                directories.append((path, item))
                continue
            require(item.type in (tarfile.REGTYPE, tarfile.AREGTYPE) and not item.sparse)
            total += item.size
            require(0 <= item.size and total <= LIMIT, 'SIZE_LIMIT')
            with tar.extractfile(item) as source, path.open('x+b') as dest:
                digest = hashlib.sha256()
                for block in iter(lambda: source.read(1024**2), b''):
                    digest.update(block)
                    dest.write(block)
                require(dest.tell() == item.size and sha256(dest) == digest.hexdigest())
            files += 1
            if not repository:
                path.chmod(item.mode & 0o777)
                os.utime(path, (item.mtime, item.mtime))
    require(files)
    if not repository:
        for path, item in reversed(directories):
            path.chmod(item.mode & 0o777)
            os.utime(path, (item.mtime, item.mtime))
    return files


def restore(args):
    require(re.fullmatch(HEX, args.sha256))
    require(args.target.parent.resolve(strict=True) == args.target.parent)
    require(args.target.name not in ('', '.', '..') and not os.path.lexists(args.target))
    password = args.password_file.resolve(strict=True)
    require(re.fullmatch(r'[!-~]{32,512}', private(password)))
    space(args.target.parent, LIMIT)
    with tempfile.TemporaryDirectory(dir=args.scratch) as tmp:
        work = Path(tmp).resolve()
        space(work, LIMIT * 3)
        with args.archive.open('rb') as source:
            info = os.fstat(source.fileno())
            require(stat.S_ISREG(info.st_mode) and 0 < info.st_size <= LIMIT)
            require(sha256(source) == args.sha256)
            unpack(source, work, repository=True)
        restic(work, password, 'check', '--read-data')
        with tempfile.TemporaryFile(dir=work) as clear:
            restic(work, password, 'dump', 'latest', 'files.tar', stdout=clear)
            clear.seek(0)
            space(args.target.parent, LIMIT)
            args.target.mkdir(mode=0o700)
            count = unpack(clear, args.target)
            print(f'Verified {count} restored files.')


def request(origin, token, action, body, headers=None):
    payload = body if headers else json.dumps(body).encode('utf-8')
    connection = http.client.HTTPSConnection(origin.hostname, origin.port,
                                             timeout=300 if headers else 12)
    try:
        connection.request('POST', '/api/v1/file-worker/' + action, body=payload,
                           headers={'Authorization': 'Bearer ' + token,
                                    **(headers or {'Content-Type': 'application/json'})})
        response = connection.getresponse()
        if action == 'upload' and 400 <= response.status < 500:
            raise Failure('UPLOAD_FAILED')
        require(200 <= response.status < 300)
        data = response.read(8193)
        require(len(data) <= 8192)
        return json.loads(data)
    finally:
        connection.close()


def poll(config):
    origin, token, roots, password, scratch = config

    def send(action, body, headers=None):
        return request(origin, token, action, body, headers)

    job = send('poll', {'version': '1', 'roots': list(roots)})['job']
    if job is None:
        return 'idle'
    require(str(UUID(job['id'])) == job['id'] and re.fullmatch(HEX, job['lease']))
    claim = {'id': job['id'], 'lease': job['lease']}
    stop, lost = threading.Event(), threading.Event()

    def heartbeat():
        while not stop.wait(25):
            try:
                require(send('heartbeat', claim)['ok'] is True)
            except Exception:
                lost.set()
                return

    pulse = threading.Thread(target=heartbeat, daemon=True)
    pulse.start()
    uploading = False
    try:
        require(job['root'] in roots)
        limit = job['maxBytes']
        require(type(limit) is int and 0 < limit <= LIMIT)
        with tempfile.TemporaryDirectory(dir=scratch) as tmp:
            archive = capture(Path(tmp), roots[job['root']], password, limit, lost)
            with archive.open('rb') as source:
                digest = sha256(source)
                require(not lost.is_set())
                uploading = True
                reply = send('upload', source, {
                    'Content-Type': 'application/octet-stream',
                    'Content-Length': str(archive.stat().st_size),
                    'x-job-id': claim['id'], 'x-job-lease': claim['lease'],
                    'x-archive-sha256': digest,
                })
                require(reply['ok'] is True)
        return 'uploaded'
    except Exception as exc:
        code = str(exc) if isinstance(exc, Failure) else 'CAPTURE_FAILED'
        # A lost upload response might already have published a snapshot.
        if not lost.is_set() and (not uploading or code == 'UPLOAD_FAILED'):
            require(send('fail', {**claim, 'code': code})['ok'] is True)
        if uploading and code != 'UPLOAD_FAILED':
            raise Failure('UPLOAD_UNCONFIRMED') from None
        raise Failure(code) from None
    finally:
        stop.set()
        pulse.join(timeout=14)


def main():
    parser = argparse.ArgumentParser()
    commands = parser.add_subparsers(dest='command', required=True)
    run = commands.add_parser('run')
    run.add_argument('--config', type=Path, required=True)
    run.add_argument('--once', action='store_true')
    recover = commands.add_parser('restore')
    for flag in ('archive', 'password-file', 'target'):
        recover.add_argument('--' + flag, type=Path, required=True)
    recover.add_argument('--sha256', required=True)
    recover.add_argument('--scratch', type=Path)
    args = parser.parse_args()
    require(sys.platform == 'linux')
    os.umask(0o077)
    # Also bounds Restic dump output when opening a compressed repository.
    resource.setrlimit(resource.RLIMIT_FSIZE, (LIMIT, LIMIT))
    if args.command == 'restore':
        return restore(args)
    config = settings(args.config)
    while True:
        try:
            status = poll(config)
            if args.once or status != 'idle':
                print(status, flush=True)
            if args.once:
                return
        except Exception as exc:
            if args.once:
                raise
            print(str(exc) if isinstance(exc, Failure) else 'REQUEST_FAILED', file=sys.stderr)
        time.sleep(15)


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        sys.exit(str(exc) if isinstance(exc, Failure) else 'FILE_WORKER_FAILED')
