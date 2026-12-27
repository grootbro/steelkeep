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


with patch.object(worker.shutil, 'disk_usage') as usage:
    usage.return_value.free = worker.RESERVE + worker.HEADROOM
    output = io.BytesIO()
    guard = worker.GuardedOutput(output, Path('/'))
    guard.write(b'first')
    usage.return_value.free = worker.RESERVE
    guard.remaining = 0
    refuses(lambda: guard.write(b'second'))
    assert output.getvalue() == b'first'


stop, lost = threading.Event(), threading.Event()
with patch.object(stop, 'wait', side_effect=[False, False, True]) as waits:
    with patch.object(worker, 'request', side_effect=[ConnectionError(), {'ok': True}]):
        worker.heartbeat(worker.request, {}, stop, lost)
    assert [call.args[0] for call in waits.call_args_list] == [25, 5, 25]
    assert not lost.is_set()
with patch.object(stop, 'wait', return_value=False):
    with patch.object(worker, 'request', side_effect=worker.Failure('LEASE_LOST')):
        worker.heartbeat(worker.request, {}, stop, lost)
    assert lost.is_set()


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

    job = dict(id=str(uuid4()), root='docs', lease=secrets.token_hex(32), maxBytes=worker.LIMIT,
               partBytes=worker.PART_BYTES)
    calls = []

    def fake_request(origin, auth, action, body, headers):
        assert auth == token.read_text()
        calls.append(action)
        if action == 'poll':
            assert body == {'version': '2', 'roots': ['docs']}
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
    for name in ('Master.MDF', 'aria_log_control'):
        marker = source / 'docs' / name
        marker.write_bytes(b'live')
        refuses(check_source)
        marker.unlink()
    (source / 'hard').hardlink_to(file)
    refuses(check_source)
    (source / 'hard').unlink()
    bad = io.BytesIO()
    with tarfile.open(fileobj=bad, mode='w') as tar:
        tar.addfile(tarfile.TarInfo('../escape'))
    bad.seek(0)
    refuses(lambda: worker.unpack(bad, scratch))
    assert not (base / 'escape').exists()

    # A real encrypted bundle larger than the old cap. Keep memory bounded
    # and compare restored bytes independently of the worker's checks.
    archive = base / 'large.tar'
    target = base / 'large-restored'
    large = source / 'large.bin'
    expected = hashlib.sha256()
    with large.open('xb') as writer:
        for _ in range(513):
            block = secrets.token_bytes(1024**2)
            writer.write(block)
            expected.update(block)
    job['id'] = str(uuid4())
    posted = []
    receipt = {}

    def accept_part(origin, auth, action, body, headers):
        assert auth == token.read_text()
        if action == 'part':
            assert headers['x-job-id'] == job['id'] and headers['x-job-lease'] == job['lease']
            assert headers['x-part-index'] == str(len(posted))
            assert not posted or posted[-1] == worker.PART_BYTES
            assert 0 < len(body) == int(headers['Content-Length']) <= worker.PART_BYTES
            assert hashlib.sha256(body).hexdigest() == headers['x-archive-sha256']
            with archive.open('ab') as sink:
                sink.write(body)
            posted.append(len(body))
        elif action == 'complete':
            assert not receipt and body['id'] == job['id'] and body['lease'] == job['lease']
            receipt.update(body)
        else:
            assert action in ('poll', 'heartbeat')
            return fake_request(origin, auth, action, body, headers)
        return {'ok': True}

    with patch.object(worker, 'request', accept_part):
        assert worker.poll(config) == 'uploaded'
    assert receipt['parts'] == len(posted) >= 5 and receipt['format'] == 'restic-tar'
    assert receipt['size'] == sum(posted) == archive.stat().st_size > 512 * 1024**2
    with archive.open('rb') as encrypted:
        assert worker.sha256(encrypted) == receipt['sha256']
    restored = restore(receipt['sha256'])
    assert restored.returncode == 0, restored.stderr
    independent = hashlib.sha256()
    with (target / large.name).open('rb') as recovered:
        for block in iter(lambda: recovered.read(1024**2), b''):
            independent.update(block)
    assert independent.digest() == expected.digest()
    assert not list(scratch.iterdir())

    class ShortReader(io.BytesIO):
        def read(self, n):
            return super().read(min(2, n))

    class BrokenReader(ShortReader):
        def read(self, n):
            block = super().read(n)
            if not block:
                raise worker.Failure('CAPTURE_FAILED')
            return block

    def parts(reader, send, limit=100):
        return worker.publish_parts(send, {'id': job['id'], 'lease': job['lease']},
                                    reader, threading.Event(), 5, limit, 'disk-image')

    attempts = []

    def lose_once(action, body, headers=None):
        attempts.append((action, bytes(body), headers['x-part-index']) if headers else (action,))
        if len(attempts) == 1:
            raise TimeoutError()
        return {'ok': True}

    stream = b'1234567890'
    result = parts(ShortReader(stream), lose_once)
    assert result == {'size': len(stream), 'sha256': hashlib.sha256(stream).hexdigest(),
                      'parts': 2, 'format': 'disk-image'}
    assert attempts == [('part', b'12345', '0'), ('part', b'12345', '0'),
                        ('part', b'67890', '1'), ('complete',)]
    attempts.clear()
    refuses(lambda: parts(BrokenReader(stream), lose_once))
    refuses(lambda: parts(ShortReader(stream), lose_once, 8))
    refuses(lambda: parts(ShortReader(b''), lose_once))
    assert ('complete',) not in attempts

    def receipt_after_loss(action, body, headers=None):
        if action == 'part':
            return {'ok': True}
        assert action == 'complete'
        attempts.append(body)
        if len(attempts) == 1:
            assert 'statusOnly' not in body
            raise TimeoutError()
        assert body == {**attempts[0], 'statusOnly': True}
        return {'ok': len(attempts) == 3, 'pending': len(attempts) == 2}

    attempts.clear()
    with patch.object(worker.time, 'sleep'):
        assert parts(ShortReader(stream), receipt_after_loss) == result
    assert len(attempts) == 3
    print('Synthetic Restic round trip and file worker safety checks passed.')
