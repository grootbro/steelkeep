"""Isolated encryption, transport and new-host recovery smoke test."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import secrets
import subprocess as sp
import sys
import tempfile
import threading
from uuid import uuid4

if os.environ.get('STEELKEEP_ACCEPTANCE') != 'synthetic-restic' or sys.platform != 'linux':
    raise SystemExit('Use only the isolated Linux disk fixture.')

os.umask(0o077)
scripts = Path(__file__).resolve().parents[1] / 'scripts'
spec = importlib.util.spec_from_file_location('image', scripts / 'steelkeep-image.py')
image = importlib.util.module_from_spec(spec)
spec.loader.exec_module(image)
worker = image.worker_module()


def capture(inputs, recipient, base):
    cfg = {'disks': [{'name': p.stem, 'path': str(p), 'size': p.stat().st_size} for p in inputs]}
    job = dict(id=str(uuid4()), lease=secrets.token_hex(32), partBytes=1024**2, maxBytes=image.MAX)
    parts = []

    def send(action, body, headers=None):
        if action == 'part':
            index = len(parts)
            assert int(headers['x-part-index']) == index
            digest = hashlib.sha256(body).hexdigest()
            assert headers['x-archive-sha256'] == digest
            name = f"steelkeep-{job['id']}-{index:06d}.part"
            (base / name).write_bytes(body)
            parts.append(dict(name=name, id=secrets.token_hex(16), index=index,
                              size=len(body), sha256=digest))
        else:
            assert action == 'complete' and len(parts) == body['parts']
        return {'ok': True}

    with image.sources(cfg) as items:
        result = image.capture(worker, send, job, items, recipient, threading.Event())
    assert result['format'] == 'disk-image'
    manifest = dict(result, version=1, jobId=job['id'], parts=parts)
    (base / 'manifest.json').write_text(json.dumps(manifest))
    return manifest


def test():
    with tempfile.TemporaryDirectory() as tmp:
        base = Path(tmp).resolve()
        key = base / 'key'
        sp.run(['age-keygen', '-o', key], check=True, stderr=sp.DEVNULL)
        recipient = sp.check_output(['age-keygen', '-y', key], text=True).strip()
        inputs = [base / 'boot.raw', base / 'data.raw']
        for disk in inputs:
            disk.write_bytes(secrets.token_bytes(2 * 1024**2))
            disk.chmod(0o400)
        manifest = capture(inputs, recipient, base)
        assert len(manifest['parts']) >= 4
        cmd = [sys.executable, scripts / 'steelkeep-assemble.py', '--manifest', base / 'manifest.json',
               '--sha256', manifest['sha256'], '--parts', base, '--stdout']
        archive = sp.check_output(cmd, timeout=30)
        assert hashlib.sha256(archive).hexdigest() == manifest['sha256']
        assert inputs[0].read_bytes()[:128] not in archive
        target = base / 'blank'
        restore = [sys.executable, scripts / 'steelkeep-image.py', 'restore', '--identity', key,
                   '--sha256', manifest['sha256'], '--target']
        sp.run(restore + [target], input=archive, check=True, timeout=30)
        for disk in inputs:
            assert (target / disk.name).read_bytes() == disk.read_bytes()
        assert (target / 'verified.json').is_file()
        assert sp.run(restore + [target], input=archive, timeout=30).returncode
        damaged = archive[:-8]
        restore[6] = hashlib.sha256(damaged).hexdigest()
        assert sp.run(restore + [base / 'bad'], input=damaged, timeout=30).returncode
        assert not (base / 'bad/verified.json').exists()
        inputs[0].chmod(0o600)
        try:
            capture(inputs, recipient, base)
        except ValueError:
            pass
        else:
            raise AssertionError('Writable source was accepted')
        print('Two encrypted disk images verified. Existing target, truncation and live file refused.')


if __name__ == '__main__':
    test()
