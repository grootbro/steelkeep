"""Run only on an isolated Linux stand with Restic and Python 3.10+."""
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tarfile
import tempfile
import threading
from unittest.mock import patch
from uuid import uuid4

if os.environ.get('STEELKEEP_ACCEPTANCE') != 'synthetic-restic' or sys.platform != 'linux':
    raise SystemExit('Requires the isolated Linux synthetic Restic fixture.')

os.umask(0o077)
script = Path(__file__).resolve().parents[1] / 'scripts' / 'steelkeep-file-worker.py'
spec = importlib.util.spec_from_file_location('worker', script)
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


def refuses(fn):
    try:
        fn()
    except worker.Failure:
        return
    raise AssertionError('Unsafe request accepted')


with tempfile.TemporaryDirectory() as tmp:
    base = Path(tmp).resolve()
    source = base / 'source'
    source.mkdir()
    (source / 'docs').mkdir()
    file = source / 'docs' / 'пример.bin'
    file.write_bytes(b'\0\1\2\xff' + secrets.token_bytes(65536))
    file.chmod(0o640)
    (source / 'empty').mkdir()
    token, password, scratch, cfg, archive = [base / f for f in ['token', 'password', 'work', 'config', 'archive.tar']]
    token.write_text('skfw_' + secrets.token_hex(32))
    password.write_text(secrets.token_hex(32))
    scratch.mkdir()
    (source / 'link').symlink_to(password)
    os.mkfifo(source / 'pipe')
    cfg.write_text(json.dumps(dict(origin='https://worker.example.test', tokenFile=str(token),
                                   passwordFile=str(password), scratch=str(scratch), roots={'docs': str(source)})))
    config = worker.settings(cfg)
    token.chmod(0o644)
    refuses(lambda: worker.settings(cfg))
    token.chmod(0o600)

    job = dict(id=str(uuid4()), root='docs', lease=secrets.token_hex(32), maxBytes=worker.LIMIT)
    calls = []

    def fake_request(origin, auth, action, body, headers):
        assert auth == token.read_text()
        calls.append(action)
        if action == 'poll':
            assert body == {'version': '1', 'roots': ['docs']}
            return {'job': job}
        if action == 'upload':
            assert headers['x-job-id'] == job['id'] and headers['x-job-lease'] == job['lease']
            data = body.read()
            assert len(data) == int(headers['Content-Length'])
            assert hashlib.sha256(data).hexdigest() == headers['x-archive-sha256']
            assert file.read_bytes() not in data and password.read_bytes() not in data
            archive.write_bytes(data)
        elif action == 'fail':
            assert body['code'] == 'CAPTURE_FAILED'
        else:
            assert action == 'heartbeat'
        return {'ok': True}

    with patch.object(worker, 'request', fake_request):
        job['root'] = '../escape'
        refuses(lambda: worker.poll(config))
        assert calls == ['poll', 'fail']
        job['root'] = 'docs'
        assert worker.poll(config) == 'uploaded'
        assert calls.count('upload') == 1
    assert not list(scratch.iterdir())

    def lose_response(origin, auth, action, body, headers):
        if action == 'upload':
            calls.append(action)
            raise TimeoutError()
        return fake_request(origin, auth, action, body, headers)

    calls.clear()
    with patch.object(worker, 'request', lose_response), patch.object(worker, 'capture', return_value=archive):
        refuses(lambda: worker.poll(config))
        assert calls == ['poll', 'upload'], 'Never replay or report failure after a lost upload reply.'

    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    target = base / 'restored'

    def restore(sha=digest, key=password):
        return subprocess.run([sys.executable, str(script), 'restore', '--archive', str(archive),
                               '--target', str(target), '--password-file', str(key),
                               '--scratch', str(scratch), '--sha256', sha], capture_output=True)

    wrong = base / 'wrong'
    wrong.write_text(secrets.token_hex(32))
    assert restore('0' * 64).returncode and restore(key=wrong).returncode and not target.exists()
    restored = restore()
    assert restored.returncode == 0, restored.stderr
    assert file.read_bytes() == (target / 'docs' / file.name).read_bytes()
    assert (target / 'docs' / file.name).stat().st_mode & 0o777 == 0o640
    assert (target / 'empty').is_dir() and not os.path.lexists(target / 'link') and not (target / 'pipe').exists()
    assert restore().returncode and not list(scratch.iterdir())

    def check_source():
        worker.payload(source, io.BytesIO(), threading.Event())

    (source / 'PG_VERSION').write_text('17')
    refuses(check_source)
    (source / 'PG_VERSION').unlink()
    (source / 'hard').hardlink_to(file)
    refuses(check_source)
    bad = io.BytesIO()
    with tarfile.open(fileobj=bad, mode='w') as tar:
        tar.addfile(tarfile.TarInfo('../escape'))
    bad.seek(0)
    refuses(lambda: worker.unpack(bad, scratch))
    assert not (base / 'escape').exists()
    print('Synthetic Restic round trip and file worker safety checks passed.')
