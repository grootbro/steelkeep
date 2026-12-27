#!/usr/bin/python3 -I
"""Run once per minute as a host timer. Only the operator selects local images."""
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time

SANDBOX = [sys.executable, '-I', str(Path(__file__).with_name('postgres-sandbox.py'))]
WEB = ['docker', 'exec', '-i', '--', os.environ['STEELKEEP_WEB_CONTAINER'], 'bun', 'server/check-runner.ts']


def control(*args, result=None):
    return subprocess.run(WEB + list(args), input=json.dumps(result).encode() if result else b'',
                          check=True, capture_output=True, timeout=45).stdout


def available():
    mem = Path('/proc/meminfo').read_text()
    return (int(re.search(r'MemAvailable:\s+(\d+) kB', mem)[1]) >= 3 * 1024**2 and
            all(shutil.disk_usage(path).free >= 9 * 1024**3 for path in ('/tmp', os.getenv('STEELKEEP_DOCKER_ROOT', '/var/lib/docker'))))


def run(job):
    if not available():
        return {'error': 'RESOURCE_LIMIT'}
    if not job.get('manifest'):
        return {'error': 'MANIFEST_MISMATCH'}
    if int(job['size']) > 256 * 1024**2:
        return {'error': 'ARCHIVE_TOO_LARGE'}
    if job['major'] not in ('17', '18'):
        return {'error': 'VERSION_MISMATCH'}
    image = os.getenv('STEELKEEP_POSTGRES_' + job['major'], '')
    if not re.fullmatch('sha256:[0-9a-f]{64}', image):
        return {'error': 'SANDBOX_UNAVAILABLE'}
    args = SANDBOX + ['--image', image, '--sha256', job['sha256'], '--size', job['size'], '--manifest-prefix']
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
                if source.wait(timeout=15):
                    return {'error': 'DOWNLOAD_FAILED'}
                result = json.loads(raw)
                if check.returncode and 'error' not in result:
                    return {'error': 'SANDBOX_FAILED'}
                return result
        finally:
            if source.poll() is None:
                source.kill()


def main():
    subprocess.run(SANDBOX + ['--cleanup'], capture_output=True, check=True, timeout=90)
    job = json.loads(control('claim'))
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
