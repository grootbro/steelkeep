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

LIMIT = 5 * 1024**4
PART_BYTES = 128 * 1024**2
RESERVE = 8 * 1024**3
HEADROOM = 64 * 1024**2
MAX_ENTRIES = 20000
HEX = r'[a-f0-9]{64}'
ALIAS = r'[a-z][a-z0-9_-]{0,47}'
DATA_MARKERS = {
    'pg_version': 'postgres',
    'ibdata1': 'mysql', 'aria_log_control': 'mariadb', 'wiredtiger': 'mongodb',
    'dump.rdb': 'redis', 'appendonly.aof': 'redis', 'master.mdf': 'mssql',
}
DATA_DIRECTORIES = {'pg_wal': 'postgres', 'appendonlydir': 'redis'}
UNSAFE = set(DATA_MARKERS) | set(DATA_DIRECTORIES) | {'overlay2', 'pgdata', 'mongod.lock'}
SKIP = {'.cache', '.git', 'node_modules', '__pycache__'}


class Failure(Exception):
    pass


def require(condition, code='CAPTURE_FAILED'):
    if not condition:
        raise Failure(code)


def space(path, needed):
    require(shutil.disk_usage(path).free >= RESERVE + needed, 'DISK_SPACE')


class GuardedOutput:
    """Recheck the shared disk and lease during individual large files."""
    def __init__(self, stream, folder, cancelled=None):
        self.stream, self.folder, self.cancelled = stream, folder, cancelled
        self.remaining = 0

    def tell(self):
        return self.stream.tell()

    def write(self, data):
        if self.remaining < len(data):
            require(self.cancelled is None or not self.cancelled.is_set())
            space(self.folder, HEADROOM)
            self.remaining = 16 * 1024**2
        self.remaining -= len(data)
        return self.stream.write(data)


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


def payload(root, output, cancelled, work=None):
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
                        if work is not None:
                            space(work, info.st_size + HEADROOM)
                        member.size = info.st_size
                        with os.fdopen(fd, 'rb', closefd=False) as source:
                            archive.addfile(member, source)
                        files += 1
                    require(identity(info) == identity(os.fstat(fd)), 'SOURCE_CHANGED')
        require(identity(before) == identity(os.fstat(parent)), 'SOURCE_CHANGED')

    sink = GuardedOutput(output, work, cancelled) if work is not None else output
    with contextlib.ExitStack() as stack, tarfile.open(fileobj=sink, mode='w') as archive:
        parent = None
        for part in root.parts:
            parent = stack.enter_context(opened(part, parent, directory=True))
        boundary = mount(parent)
        visit(parent, ())
    require(files > 0)
    require(output.tell() <= LIMIT, 'SIZE_LIMIT')
    output.seek(0)


def restic(work, password, *args, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
           cancelled=None):
    cmd = ['restic', '--no-cache', '--repo', str(work / 'repository'),
           '--password-file', str(password), *args]
    # A compressed input can expand considerably on restore. Bound the child
    # by the actual free space and keep checking while other processes write.
    space(work, HEADROOM)
    previous = resource.getrlimit(resource.RLIMIT_FSIZE)
    ceiling = min(LIMIT, shutil.disk_usage(work).free - RESERVE)
    if previous[0] != resource.RLIM_INFINITY:
        ceiling = min(ceiling, previous[0])
    try:
        resource.setrlimit(resource.RLIMIT_FSIZE, (ceiling, previous[1]))
        child = subprocess.Popen(cmd, stdin=stdin, stdout=stdout, stderr=subprocess.DEVNULL,
                                 env={'PATH': '/usr/local/bin:/usr/bin:/bin', 'TMPDIR': str(work),
                                      'HOME': str(work), 'GOMAXPROCS': '2'}, cwd=work)
    finally:
        resource.setrlimit(resource.RLIMIT_FSIZE, previous)
    deadline = time.monotonic() + 24 * 3600
    try:
        while True:
            try:
                require(child.wait(timeout=0.5) == 0)
                break
            except subprocess.TimeoutExpired:
                require(time.monotonic() < deadline)
                require(cancelled is None or not cancelled.is_set())
                space(work, HEADROOM)
    finally:
        if child.poll() is None:
            child.kill()
        child.wait()


def capture(work, root, password, limit, cancelled):
    space(work, HEADROOM)
    with tempfile.TemporaryFile(dir=work) as clear:
        payload(root, clear, cancelled, work)
        require(not cancelled.is_set())
        clear_size = os.fstat(clear.fileno()).st_size
        space(work, clear_size + clear_size // 20 + HEADROOM)
        restic(work, password, 'init')
        restic(work, password, 'backup', '--host', 'steelkeep', '--stdin',
               '--stdin-filename', 'files.tar', stdin=clear, cancelled=cancelled)
        expected = sha256(clear)
    require(not cancelled.is_set())
    space(work, clear_size + HEADROOM)
    with tempfile.TemporaryFile(dir=work) as check:
        restic(work, password, 'dump', 'latest', 'files.tar', stdout=check, cancelled=cancelled)
        require(sha256(check) == expected)
    restic(work, password, 'check', '--read-data', cancelled=cancelled)
    archive = work / 'snapshot.tar'
    space(work, sum(p.stat().st_size + 4096 for p in (work / 'repository').rglob('*')) + HEADROOM)
    with archive.open('xb') as encrypted:
        with tarfile.open(fileobj=GuardedOutput(encrypted, work, cancelled), mode='w') as tar:
            tar.add(work / 'repository', arcname='repository')
    require(0 < archive.stat().st_size <= limit, 'SIZE_LIMIT')
    return archive


def unpack(stream, target, repository=False):
    """Only create regular files and directories under an exclusive, private directory."""
    directories = []
    total = files = 0
    with tarfile.open(fileobj=stream, mode='r:' if stream.seekable() else 'r|') as tar:
        for count, item in enumerate(tar, 1):
            parts = item.name.split('/')
            require(count <= (500000 if repository else MAX_ENTRIES) and 0 < len(parts) <= 48,
                    'SIZE_LIMIT')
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
            space(target, item.size + HEADROOM)
            with tar.extractfile(item) as source, path.open('x+b') as dest:
                digest = hashlib.sha256()
                sink = GuardedOutput(dest, target)
                for block in iter(lambda: source.read(1024**2), b''):
                    digest.update(block)
                    sink.write(block)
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
    space(args.target.parent, HEADROOM)
    with tempfile.TemporaryDirectory(dir=args.scratch) as tmp:
        work = Path(tmp).resolve()
        with args.archive.open('rb') as source:
            info = os.fstat(source.fileno())
            require(stat.S_ISREG(info.st_mode) and 0 < info.st_size <= LIMIT)
            space(work, info.st_size + HEADROOM)
            require(sha256(source) == args.sha256)
            unpack(source, work, repository=True)
        restic(work, password, 'check', '--read-data')
        with tempfile.TemporaryFile(dir=work) as clear:
            restic(work, password, 'dump', 'latest', 'files.tar', stdout=clear)
            clear.seek(0)
            space(args.target.parent, os.fstat(clear.fileno()).st_size + HEADROOM)
            args.target.mkdir(mode=0o700)
            count = unpack(clear, args.target)
            print(f'Verified {count} restored files.')


def request(origin, token, action, body, headers=None):
    payload = body if headers else json.dumps(body).encode('utf-8')
    connection = http.client.HTTPSConnection(origin.hostname, origin.port,
                                             timeout=600 if headers or action == 'complete' else 12)
    try:
        connection.request('POST', '/api/v1/file-worker/' + action, body=payload,
                           headers={'Authorization': 'Bearer ' + token,
                                    **(headers or {'Content-Type': 'application/json'})})
        response = connection.getresponse()
        if action in ('part', 'heartbeat', 'complete') and response.status in (408, 429, 500, 502, 503, 504):
            raise ConnectionError('Worker request temporarily unavailable')
        if action in ('upload', 'part', 'complete') and 400 <= response.status < 500:
            raise Failure('UPLOAD_FAILED')
        require(200 <= response.status < 300)
        data = response.read(8193)
        require(len(data) <= 8192)
        return json.loads(data)
    finally:
        connection.close()


def upload_headers(claim, size, digest):
    return {
        'Content-Type': 'application/octet-stream', 'Content-Length': str(size),
        'x-job-id': claim['id'], 'x-job-lease': claim['lease'],
        'x-archive-sha256': digest,
    }


def publish_parts(send, claim, source, lost, part_bytes, limit, format):
    """Publish a forward-only stream. A producer must raise on errors before EOF."""
    require(type(part_bytes) is int and 0 < part_bytes <= PART_BYTES)
    require(type(limit) is int and 0 < limit <= LIMIT)
    require(format in ('restic-tar', 'disk-image'))
    count = size = 0
    digest = hashlib.sha256()
    while True:
        require(not lost.is_set())
        # A pipe may return a short read without indicating EOF.
        chunk = source.read(part_bytes)
        require(isinstance(chunk, (bytes, bytearray)) and len(chunk) <= part_bytes)
        if not chunk:
            break
        if len(chunk) < part_bytes:
            chunk = bytearray(chunk)
            while len(chunk) < part_bytes:
                require(not lost.is_set())
                block = source.read(min(1024**2, part_bytes - len(chunk)))
                require(isinstance(block, (bytes, bytearray)) and len(block) <= part_bytes - len(chunk))
                if not block:
                    break
                chunk.extend(block)
        size += len(chunk)
        require(size <= limit, 'SIZE_LIMIT')
        digest.update(chunk)
        headers = upload_headers(claim, len(chunk), hashlib.sha256(chunk).hexdigest())
        headers['x-part-index'] = str(count)
        for retry in range(6):
            require(not lost.is_set())
            try:
                require(send('part', chunk, headers)['ok'] is True)
                break
            except (ConnectionError, TimeoutError, http.client.IncompleteRead, json.JSONDecodeError):
                # Only identical indexed parts are idempotent. Never retry completion.
                if retry == 5 or lost.wait(2 ** (retry + 1)):
                    raise
        count += 1
        if len(chunk) < part_bytes:
            break
        del chunk
    require(count > 0 and not lost.is_set())
    report = {'size': size, 'sha256': digest.hexdigest(), 'parts': count, 'format': format}
    completion = {**claim, **report}
    transient = (ConnectionError, TimeoutError, http.client.IncompleteRead, json.JSONDecodeError)
    try:
        result = send('complete', completion)
    except transient:
        # The POST may have committed. Query its exact receipt, never repeat it.
        result = {'pending': True}
    retries = 0
    while result.get('pending') is True:
        time.sleep(5)
        try:
            result = send('complete', {**completion, 'statusOnly': True})
            retries = 0
        except transient:
            retries += 1
            if retries >= 6:
                raise
    require(result['ok'] is True, 'UPLOAD_UNCONFIRMED')
    return report


def heartbeat(send, claim, stop, lost):
    last_ok, delay = time.monotonic(), 25
    while not stop.wait(delay):
        try:
            require(send('heartbeat', claim)['ok'] is True)
            last_ok, delay = time.monotonic(), 25
        except (ConnectionError, TimeoutError, http.client.IncompleteRead):
            # Leave room for a final request before the 120-second lease expires.
            if time.monotonic() - last_ok < 90:
                delay = 5
                continue
            lost.set()
            return
        except Exception:
            lost.set()
            return


PROCESSES = {
    b'postgres': 'postgres', b'postmaster': 'postgres', b'mysqld': 'mysql',
    b'mariadbd': 'mariadb', b'mongod': 'mongodb', b'redis-server': 'redis',
    b'clickhouse': 'clickhouse', b'clickhouse-serv': 'clickhouse', b'sqlservr': 'mssql',
}
CONTAINER = re.compile(rb'/(?:docker/|docker-|cri-containerd-|crio-|libpod-)([0-9a-f]{64})(?:\.scope)?(?:/|\s|$)')


def discover(roots, proc=Path('/proc')):
    """Return bounded local hints. Never collect arguments, environment or file contents."""
    engines, containers, folders = set(), set(), []
    partial = False
    try:
        with os.scandir(proc) as entries:
            seen = 0
            for entry in entries:
                if not entry.name.isdecimal():
                    continue
                if seen >= 2048:
                    partial = True
                    break
                seen += 1
                try:
                    with opened(entry.path, directory=True) as pid:
                        with opened('comm', pid) as fd:
                            engine = PROCESSES.get(os.read(fd, 64).strip())
                            if engine:
                                engines.add(engine)
                        with opened('cgroup', pid) as fd:
                            group = os.read(fd, 4097)
                            partial |= len(group) > 4096
                            match = CONTAINER.search(group)
                            if match:
                                containers.add(match[1])
                except (FileNotFoundError, ProcessLookupError):
                    continue  # Process exited between enumeration and read.
                except OSError:
                    partial = True
    except OSError:
        partial = True

    for alias, root in roots.items():
        kinds = set()

        def classify_folder(name):
            if name in {'uploads', 'media', 'attachments'}:
                kinds.add('uploads')
            if name in {'config', 'configs', 'configuration'}:
                kinds.add('config')

        try:
            with opened(root, directory=True) as directory, os.scandir(directory) as entries:
                classify_folder(root.name.lower())
                for index, entry in enumerate(entries):
                    if index >= 256:
                        partial = True
                        break
                    name = entry.name.lower()
                    if entry.is_symlink():
                        continue
                    if entry.is_dir(follow_symlinks=False):
                        classify_folder(name)
                        engine = DATA_DIRECTORIES.get(name)
                    elif entry.is_file(follow_symlinks=False):
                        engine = DATA_MARKERS.get(name)
                        if name in {'compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml'}:
                            kinds.add('compose')
                        if name in {'.env', 'config.json', 'config.yaml', 'config.yml', 'config.toml'}:
                            kinds.add('config')
                        if name.endswith(('.sqlite', '.sqlite3')):
                            # Suffixes are hints only. Capture independently checks SQLite headers.
                            engines.add('sqlite')
                    else:
                        continue
                    if engine:
                        engines.add(engine)
                        kinds.add('database')
        except OSError:
            partial = True
        if kinds:
            folders.append({'root': alias, 'kinds': sorted(kinds)})
    return {'engines': sorted(engines), 'containers': len(containers), 'folders': folders, 'partial': partial}


def publish_inventory(directory):
    """Run as a dedicated unprivileged service without worker credentials."""
    report = discover({})
    with tempfile.NamedTemporaryFile(mode='w', dir=directory, delete=False) as stream:
        json.dump({key: report[key] for key in ('engines', 'containers', 'partial')}, stream)
        stream.flush()
        os.fchmod(stream.fileno(), 0o644)
    os.replace(stream.name, directory / 'inventory.json')


def merge_inventory(report, path):
    # Treat the local helper as untrusted. A stale or invalid report must
    # neither propagate extra fields nor prevent normal backup polling.
    try:
        with opened(path) as fd:
            info = os.fstat(fd)
            require(stat.S_ISREG(info.st_mode) and not info.st_mode & 0o022
                    and 0 <= time.time() - info.st_mtime <= 120 and info.st_size <= 1024)
            host = json.loads(os.read(fd, 1025))
        require(isinstance(host, dict) and set(host) == {'engines', 'containers', 'partial'})
        require(isinstance(host['engines'], list) and all(isinstance(e, str) and e in PROCESSES.values()
                                                         for e in host['engines']))
        require(type(host['containers']) is int and 0 <= host['containers'] <= 2048
                and type(host['partial']) is bool)
        report['engines'] = sorted(set(report['engines']).union(host['engines']))
        report['containers'] = max(report['containers'], host['containers'])
        report['partial'] |= host['partial']
    except (OSError, ValueError, Failure, RecursionError):
        report['partial'] = True


def poll(config, discovery=False, host_report=None):
    origin, token, roots, password, scratch = config

    def send(action, body, headers=None):
        return request(origin, token, action, body, headers)

    body = {'version': '2', 'roots': list(roots)}
    if discovery:
        body['discovery'] = discover(roots)
        if host_report is not None:
            merge_inventory(body['discovery'], host_report)
    job = send('poll', body)['job']
    if job is None:
        return 'idle'
    require(str(UUID(job['id'])) == job['id'] and re.fullmatch(HEX, job['lease']))
    claim = {'id': job['id'], 'lease': job['lease']}
    stop, lost = threading.Event(), threading.Event()

    pulse = threading.Thread(target=heartbeat, args=(send, claim, stop, lost), daemon=True)
    pulse.start()
    uploading = False
    try:
        require(job['root'] in roots)
        limit = job['maxBytes']
        require(type(limit) is int and 0 < limit <= LIMIT)
        part_bytes = job['partBytes']
        require(type(part_bytes) is int and 0 < part_bytes <= PART_BYTES)
        with tempfile.TemporaryDirectory(dir=scratch) as tmp:
            archive = capture(Path(tmp), roots[job['root']], password, limit, lost)
            with archive.open('rb') as source:
                size = os.fstat(source.fileno()).st_size
                require(not lost.is_set())
                uploading = True
                if size > part_bytes:
                    publish_parts(send, claim, source, lost, part_bytes, limit, 'restic-tar')
                else:
                    headers = upload_headers(claim, size, sha256(source))
                    require(not lost.is_set())
                    require(send('upload', source, headers)['ok'] is True)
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
    run.add_argument('--discover', action='store_true',
                     help='Report engine hints, container count and approved folder categories on poll')
    run.add_argument('--host-report', type=Path)
    inventory = commands.add_parser('inventory')
    inventory.add_argument('--directory', required=True, type=Path)
    inventory.add_argument('--once', action='store_true')
    recover = commands.add_parser('restore')
    for flag in ('archive', 'password-file', 'target'):
        recover.add_argument('--' + flag, type=Path, required=True)
    recover.add_argument('--sha256', required=True)
    recover.add_argument('--scratch', type=Path)
    args = parser.parse_args()
    require(sys.platform == 'linux')
    os.umask(0o077)
    # Respect a tighter administrator-supplied service limit.
    soft, hard = resource.getrlimit(resource.RLIMIT_FSIZE)
    if soft == resource.RLIM_INFINITY or soft > LIMIT:
        resource.setrlimit(resource.RLIMIT_FSIZE, (LIMIT, hard))
    if args.command == 'restore':
        return restore(args)
    if args.command == 'inventory':
        require(os.geteuid() != 0 and args.directory.is_absolute())
        # DynamicUser with RuntimeDirectoryPreserve creates a managed symlink
        # into /run/private. Validate the real directory and write there.
        directory = args.directory.resolve(strict=True)
        info = directory.stat()
        require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.geteuid()
                and not info.st_mode & 0o022)
        while True:
            publish_inventory(directory)
            if args.once:
                return
            time.sleep(60)
    if args.host_report and not args.discover:
        parser.error('--host-report requires --discover')
    config = settings(args.config)
    while True:
        try:
            status = poll(config, args.discover, args.host_report)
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
