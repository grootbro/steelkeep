#!/usr/bin/python3 -I
"""Read encrypted bytes on stdin. Restore into a fresh private directory, never a device."""
import argparse
import contextlib
import errno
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
# Keep the backup formats' own bounds. Both extractors recheck capacity
# during writes and read back the recovered bytes.
worker.RESERVE = max(8, int(os.getenv('STEELKEEP_ARCHIVE_RESERVE_GIB', '8'))) * GIB
image.RESERVE = worker.RESERVE + worker.HEADROOM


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
    require(shutil.disk_usage(work).free >= worker.RESERVE + amount, 'INSUFFICIENT_SPACE')


def environment(work):
    return {'HOME': str(work), 'TMPDIR': str(work), 'PATH': BIN, 'GOMAXPROCS': '2'}


def restore_folder(archive, work, fd):
    with archive.open('rb') as stream:
        worker.unpack(stream, work, repository=True)
    archive.unlink()  # Only the downloaded, already hashed scratch copy.
    # Do not place the key on disk or expose it to the web process. Only
    # the short-lived local decoder receives the anonymous file descriptor.
    def restic(*args, target=None):
        require_space(work, worker.HEADROOM)
        os.lseek(fd, 0, os.SEEK_SET)
        child = sp.Popen(['restic', '--no-cache', '--repo', str(work / 'repository'),
                          '--password-file', f'/proc/self/fd/{fd}', *args],
                         stdin=sp.DEVNULL, stdout=sp.PIPE if target else sp.DEVNULL,
                         stderr=sp.DEVNULL, pass_fds=(fd,), cwd=work, env=environment(work))
        try:
            count = 0
            if target:
                with child.stdout:
                    # Direct extraction avoids staging a second plaintext copy.
                    # Drain TAR padding and require a successful decoder exit.
                    count = worker.unpack(child.stdout, target)
                    while padding := child.stdout.read(BLOCK):
                        require(not padding.strip(b'\0'), 'INVALID_ARCHIVE')
            while child.poll() is None:
                try:
                    child.wait(timeout=1)
                except sp.TimeoutExpired:
                    require_space(work, worker.HEADROOM)
            require(child.returncode == 0)
            return count
        finally:
            if child.poll() is None:
                child.kill()
            child.wait()

    restic('check', '--read-data')
    target = work / 'recovered'
    target.mkdir(mode=0o700)
    return restic('dump', 'latest', 'files.tar', target=target)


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
                    try:
                        image.recover(expand.stdout, target)
                    except ValueError as exc:
                        if str(exc) == 'Insufficient recovery space':
                            raise Failure('INSUFFICIENT_SPACE') from None
                        # A concurrent writer can exhaust the reserve mid-disk.
                        require_space(work, worker.HEADROOM + 64 * image.BLOCK)
                        raise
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
    require(args.size > 0, 'SIZE_MISMATCH')
    require(re.fullmatch('[0-9a-f]{64}', args.sha256), 'CHECKSUM_MISMATCH')
    # Only Restic has a second encrypted copy while unpacking the repository.
    # The image decoder checks the declared raw sizes before creating files.
    staging = args.size if args.format == 'restic-tar' else 0
    require_space(scratch, args.size + staging + worker.HEADROOM)
    with tempfile.TemporaryDirectory(dir=scratch) as directory:
        work = Path(directory)
        archive = work / 'archive'
        digest = hashlib.sha256()
        with archive.open('xb') as output:
            left = args.size
            while left:
                block = source.read(min(left, BLOCK))
                require(block, 'SIZE_MISMATCH')
                require_space(work, left + staging + worker.HEADROOM)
                output.write(block)
                digest.update(block)
                left -= len(block)
            require(not source.read(1), 'SIZE_MISMATCH')
        require(digest.hexdigest() == args.sha256, 'CHECKSUM_MISMATCH')
        with os.fdopen(os.memfd_create('steelkeep-recovery'), 'w+b') as secret:
            secret.write(key)
            secret.seek(0)
            restore = restore_images if args.format == 'disk-image' else restore_folder
            try:
                count = restore(archive, work, secret.fileno())
            except worker.Failure as exc:
                if str(exc) == 'DISK_SPACE':
                    raise Failure('INSUFFICIENT_SPACE') from None
                raise Failure('INVALID_ARCHIVE') from None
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
    scratch = Path(os.getenv('STEELKEEP_CHECK_SCRATCH', '/tmp'))
    require(scratch.is_absolute() and scratch.resolve(strict=True) == scratch, 'SANDBOX_UNAVAILABLE')
    require_space(scratch, worker.HEADROOM)
    ceiling = shutil.disk_usage(scratch).free - worker.RESERVE
    soft, _ = resource.getrlimit(resource.RLIMIT_FSIZE)
    if soft != resource.RLIM_INFINITY:
        ceiling = min(ceiling, soft)
    require(ceiling > 0, 'INSUFFICIENT_SPACE')
    resource.setrlimit(resource.RLIMIT_FSIZE, (ceiling, ceiling))
    signal.signal(signal.SIGALRM, timeout)
    signal.signal(signal.SIGTERM, timeout)
    signal.alarm(max(1, int(os.getenv('STEELKEEP_CHECK_TIMEOUT_SECONDS', '3600'))))
    try:
        return verify(args, sys.stdin.buffer, key, scratch)
    finally:
        signal.alarm(0)


if __name__ == '__main__':
    try:
        result = main()
    except Failure as exc:
        result = {'error': str(exc)}
    except sp.TimeoutExpired:
        result = {'error': 'SANDBOX_TIMEOUT'}
    except FileNotFoundError:
        result = {'error': 'SANDBOX_UNAVAILABLE'}
    except OSError as exc:
        result = {'error': 'INSUFFICIENT_SPACE' if exc.errno in (errno.ENOSPC, errno.EDQUOT, errno.EFBIG) else 'RESTORE_FAILED'}
    except Exception:
        result = {'error': 'RESTORE_FAILED'}
    print(json.dumps(result))
    raise SystemExit(int('error' in result))
