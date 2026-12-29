#!/usr/bin/python3 -I
"""Read encrypted bytes on stdin. Restore into a fresh private directory, never a device."""
import argparse
import contextlib
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import pwd
import re
import resource
import shutil
import signal
import stat
import subprocess as sp
import sys
import tempfile
from uuid import UUID

GIB = 1024**3
BLOCK = 1024**2
KEYS = Path('/etc/steelkeep/archive-checks')
BIN = '/opt/steelkeep-checks:/usr/local/bin:/usr/bin:/bin'


def module(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).resolve().with_name(name + '.py'))
    imported = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(imported)
    return imported


worker = module('steelkeep-file-worker')
image = module('steelkeep-image')
# Bound expanded output as well as compressed input. The worker and image
# extractors also check remaining disk space and read back every restored file.
worker.LIMIT = image.MAX = 2 * GIB
worker.RESERVE = image.RESERVE = max(8, int(os.getenv('STEELKEEP_ARCHIVE_RESERVE_GIB', '8'))) * GIB


class Failure(Exception):
    pass


def require(condition, reason='RESTORE_FAILED'):
    if not condition:
        raise Failure(reason)


def credential(directory, plan, worker_id, kind):
    try:
        require(str(UUID(plan)) == plan and (worker_id is None or str(UUID(worker_id)) == worker_id),
                'SANDBOX_UNAVAILABLE')
        require(directory == directory.resolve(strict=True), 'SANDBOX_UNAVAILABLE')
        parent = os.open(directory, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY)
        try:
            info = os.fstat(parent)
            require(info.st_uid == os.geteuid() and stat.S_IMODE(info.st_mode) == 0o700,
                    'SANDBOX_UNAVAILABLE')
            flags = os.O_NOFOLLOW | os.O_NONBLOCK | os.O_RDONLY
            try:
                fd = os.open(plan + '.key', flags, dir_fd=parent)
            except FileNotFoundError:
                if kind != 'restic-tar' or not worker_id:
                    raise
                fd = os.open(worker_id + '.worker.key', flags, dir_fd=parent)
            with os.fdopen(fd, 'rb') as key:
                info = os.fstat(key.fileno())
                require(stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid() and
                        stat.S_IMODE(info.st_mode) in (0o400, 0o600) and info.st_nlink == 1 and
                        0 < info.st_size < 8192, 'SANDBOX_UNAVAILABLE')
                raw = key.read(8192)
                require(len(raw) == info.st_size, 'SANDBOX_UNAVAILABLE')
        finally:
            os.close(parent)
        if kind == 'disk-image':
            lines = [line for line in raw.splitlines() if line and not line.startswith(b'#')]
            require(len(lines) == 1 and re.fullmatch(rb'AGE-SECRET-KEY-1[0-9A-Z]+', lines[0]),
                    'SANDBOX_UNAVAILABLE')
            return lines[0] + b'\n'
        require(kind == 'restic-tar' and re.fullmatch(rb'[!-~]{32,512}', raw.rstrip(b'\r\n')),
                'SANDBOX_UNAVAILABLE')
        return raw
    except (OSError, ValueError, RuntimeError):
        raise Failure('SANDBOX_UNAVAILABLE') from None


def require_space(work, amount):
    require(shutil.disk_usage(work).free >= worker.RESERVE + amount, 'RESOURCE_LIMIT')


def environment(work):
    return {'HOME': str(work), 'TMPDIR': str(work), 'PATH': BIN, 'GOMAXPROCS': '2'}


def restore_folder(archive, work, fd):
    with archive.open('rb') as stream:
        worker.unpack(stream, work, repository=True)
    archive.unlink()  # Only the downloaded, already hashed scratch copy.
    # Do not place the key on disk or expose it to the web process. Only
    # the short-lived local decoder receives the anonymous file descriptor.
    def restic(*args, output=None):
        os.lseek(fd, 0, os.SEEK_SET)
        child = sp.Popen(['restic', '--no-cache', '--repo', str(work / 'repository'),
                          '--password-file', f'/proc/self/fd/{fd}', *args],
                         stdin=sp.DEVNULL, stdout=sp.PIPE if output else sp.DEVNULL,
                         stderr=sp.DEVNULL, pass_fds=(fd,), cwd=work, env=environment(work))
        try:
            if output:
                with child.stdout:
                    while block := child.stdout.read(BLOCK):
                        require(output.tell() + len(block) <= worker.LIMIT, 'RESOURCE_LIMIT')
                        require_space(work, worker.HEADROOM)
                        output.write(block)
                output.flush()
            require(child.wait(timeout=225) == 0)
        finally:
            if child.poll() is None:
                child.kill()
            child.wait()

    restic('check', '--read-data')
    with tempfile.TemporaryFile(dir=work) as clear:
        restic('dump', 'latest', 'files.tar', output=clear)
        # Avoid retaining a second copy of the repository while extracting.
        shutil.rmtree(work / 'repository')
        size = os.fstat(clear.fileno()).st_size
        require(0 < size <= worker.LIMIT, 'RESOURCE_LIMIT')
        require_space(work, size + worker.HEADROOM)
        target = work / 'recovered'
        target.mkdir(mode=0o700)
        clear.seek(0)
        return worker.unpack(clear, target)


def restore_images(archive, work, fd):
    target = work / 'recovered'
    with archive.open('rb') as stream:
        decrypt = sp.Popen(['age', '-d', '-i', f'/proc/self/fd/{fd}'], pass_fds=(fd,),
                           stdin=stream, stdout=sp.PIPE, stderr=sp.DEVNULL, cwd=work, env=environment(work))
        try:
            expand = sp.Popen(['zstd', '-q', '-d', '-c', '-M128MB'], stdin=decrypt.stdout,
                              stdout=sp.PIPE, stderr=sp.DEVNULL, cwd=work, env=environment(work))
            decrypt.stdout.close()
            try:
                with expand.stdout, contextlib.redirect_stdout(io.StringIO()):
                    image.recover(expand.stdout, target)
                require(expand.wait(timeout=15) == 0 and decrypt.wait(timeout=15) == 0)
            finally:
                if expand.poll() is None:
                    expand.kill()
                expand.wait()
        finally:
            decrypt.stdout.close()
            if decrypt.poll() is None:
                decrypt.kill()
            decrypt.wait()
    return len(json.loads((target / 'verified.json').read_bytes()))


def verify(args, source, key, scratch):
    require(0 < args.size <= GIB, 'ARCHIVE_TOO_LARGE')
    require(re.fullmatch('[0-9a-f]{64}', args.sha256), 'CHECKSUM_MISMATCH')
    require_space(scratch, 2 * args.size + worker.HEADROOM)
    with tempfile.TemporaryDirectory(dir=scratch) as directory:
        work = Path(directory)
        archive = work / 'archive'
        digest = hashlib.sha256()
        with archive.open('xb') as output:
            left = args.size
            while left:
                block = source.read(min(left, BLOCK))
                require(block, 'SIZE_MISMATCH')
                require_space(work, worker.HEADROOM)
                output.write(block)
                digest.update(block)
                left -= len(block)
            require(not source.read(1), 'SIZE_MISMATCH')
        require(digest.hexdigest() == args.sha256, 'CHECKSUM_MISMATCH')
        with os.fdopen(os.memfd_create('steelkeep-recovery'), 'w+b') as secret:
            secret.write(key)
            secret.seek(0)
            restore = restore_images if args.format == 'disk-image' else restore_folder
            count = restore(archive, work, secret.fileno())
        require(count > 0, 'NO_DATA')
        return {'sha256': digest.hexdigest(), 'size': args.size, 'tables': 1, 'rows': count}


def timeout(*_):
    raise Failure('SANDBOX_TIMEOUT')


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument('--plan-id', required=True)
    parser.add_argument('--worker-id')
    parser.add_argument('--format', required=True, choices=('restic-tar', 'disk-image'))
    parser.add_argument('--size', type=int, required=True)
    parser.add_argument('--sha256', required=True)
    args = parser.parse_args()
    require(sys.platform == 'linux' and os.geteuid() == 0, 'SANDBOX_UNAVAILABLE')
    key = credential(KEYS, args.plan_id, args.worker_id, args.format)
    nobody = pwd.getpwnam('nobody')
    os.setgroups([])
    os.setgid(nobody.pw_gid)
    os.setuid(nobody.pw_uid)
    os.chdir('/tmp')
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_FSIZE, (worker.LIMIT, worker.LIMIT))
    signal.signal(signal.SIGALRM, timeout)
    signal.alarm(620)
    return verify(args, sys.stdin.buffer, key, Path('/tmp'))


if __name__ == '__main__':
    try:
        result = main()
    except Failure as exc:
        result = {'error': str(exc)}
    except sp.TimeoutExpired:
        result = {'error': 'SANDBOX_TIMEOUT'}
    except FileNotFoundError:
        result = {'error': 'SANDBOX_UNAVAILABLE'}
    except Exception:
        result = {'error': 'RESTORE_FAILED'}
    print(json.dumps(result))
    raise SystemExit(int('error' in result))
