#!/usr/bin/python3 -I
"""Run once per minute as a host timer. Only the operator selects local images."""
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import time

HERE = Path(__file__).resolve().parent
IMAGES = {
    'postgres:17': 'STEELKEEP_POSTGRES_17', 'postgres:18': 'STEELKEEP_POSTGRES_18',
    'mysql:8.0': 'STEELKEEP_MYSQL_80', 'mysql:8.4': 'STEELKEEP_MYSQL_84',
    'mongodb:8.0': 'STEELKEEP_MONGODB_80',
}
SANDBOX = {kind: [sys.executable, '-I', str(HERE / name)]
           for kind, name in [('postgres','postgres-sandbox.py'), ('mysql','mysql-sandbox.py'),
                              ('mongodb','mongodb-sandbox.py'), ('archive','server-archive-sandbox.py')]}
KEYS = Path('/etc/steelkeep/archive-checks')


def profiles():
    result = []
    for profile, key in IMAGES.items():
        image = os.getenv(key, '')
        if re.fullmatch(r'sha256:[0-9a-f]{64}', image) and subprocess.run(
                ['docker', 'image', 'inspect', '--format={{.Id}}', image],
                capture_output=True, timeout=10).returncode == 0:
            result.append(profile)
    if not KEYS.is_dir() or KEYS.resolve() != KEYS or KEYS.stat().st_uid or stat.S_IMODE(KEYS.stat().st_mode) != 0o700:
        return result
    if shutil.which('restic', path='/opt/steelkeep-checks:/usr/local/bin:/usr/bin:/bin'):
        result.append('restic-tar')
    if shutil.which('age') and shutil.which('zstd'):
        result.append('disk-image')
    for p in KEYS.glob('*.key'):
        match = re.fullmatch(r'([a-f0-9-]{36})(\.worker)?\.key', p.name)
        if not match:
            continue
        info = p.lstat()
        if info.st_size and stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_nlink == 1 and stat.S_IMODE(info.st_mode) in (0o400, 0o600):
            result.append(('worker:' if match[2] else 'plan:') + match[1])
    return result
WEB = ['docker', 'exec', '-i', '--', os.environ['STEELKEEP_WEB_CONTAINER'], 'bun', 'server/check-runner.ts']


def control(*args, result=None):
    return subprocess.run(WEB + list(args), input=json.dumps(result).encode() if result is not None else b'',
                          check=True, capture_output=True, timeout=45).stdout


def available():
    mem = Path('/proc/meminfo').read_text()
    return (int(re.search(r'MemAvailable:\s+(\d+) kB', mem)[1]) >= 3 * 1024**2 and
            all(shutil.disk_usage(path).free >= 9 * 1024**3 for path in ('/tmp', os.getenv('STEELKEEP_DOCKER_ROOT', '/var/lib/docker'))))


def run(job):
    if not available():
        return {'error': 'RESOURCE_LIMIT'}
    engine = job['engine']
    if engine in ('restic-tar', 'disk-image'):
        if int(job['size']) > 1024**3:
            return {'error':'ARCHIVE_TOO_LARGE'}
        args = SANDBOX['archive'] + ['--format', engine, '--plan-id', job['planId'], '--worker-id', job['workerId']]
    else:
        if not job.get('manifest'):
            return {'error': 'MANIFEST_MISMATCH'}
        if int(job['size']) > 256 * 1024**2:
            return {'error': 'ARCHIVE_TOO_LARGE'}
        name = IMAGES.get(engine + ':' + str(job['major']))
        if not name:
            return {'error': 'VERSION_MISMATCH'}
        image = os.getenv(name, '')
        if not re.fullmatch('sha256:[0-9a-f]{64}', image):
            return {'error': 'SANDBOX_UNAVAILABLE'}
        args = SANDBOX[engine] + ['--image', image, '--manifest-prefix']
    args += ['--sha256', job['sha256'], '--size', job['size']]
    # The only data path out of the web container is a pipe into the verifier.
    with subprocess.Popen(WEB + ['stream', job['id']], stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as source:
        try:
            with subprocess.Popen(args, stdin=source.stdout, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as check:
                source.stdout.close()
                deadline = time.monotonic() + 690
                try:
                    while True:
                        try:
                            raw, _ = check.communicate(timeout=45)
                            break
                        except subprocess.TimeoutExpired:
                            if time.monotonic() >= deadline:
                                return {'error': 'RUNNER_TIMEOUT'}
                            try:
                                control('heartbeat', job['id'])
                            except subprocess.SubprocessError:
                                pass
                finally:
                    if check.poll() is None:
                        check.kill()
                result = json.loads(raw)
                if result.get('error') == 'SANDBOX_UNAVAILABLE':
                    return result
                if source.wait(timeout=15):
                    return {'error': 'DOWNLOAD_FAILED'}
                if check.returncode and 'error' not in result:
                    return {'error': 'SANDBOX_FAILED'}
                return result
        finally:
            if source.poll() is None:
                source.kill()


def main():
    for engine in ('postgres','mysql','mongodb'):
        subprocess.run(SANDBOX[engine] + ['--cleanup'], capture_output=True, check=True, timeout=90)
    job = json.loads(control('claim', result=profiles()))
    if not job:
        return
    try:
        result = run(job)
    except (ValueError, KeyError, OSError, subprocess.SubprocessError):
        result = {'error': 'SANDBOX_FAILED'}
    for i in range(3):
        try:
            control('finish', job['id'], result=result)
            break
        except subprocess.SubprocessError:
            if i == 2:
                raise
            time.sleep(5)
    print('restore check', job['id'], result.get('error', 'completed'))


if __name__ == '__main__':
    main()
