"""Exercise real Restic/age payloads using only private disposable fixture paths."""
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import secrets
import subprocess as sp
import sys
import tempfile
import threading
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4

if os.environ.get('STEELKEEP_ACCEPTANCE') != 'synthetic-restic' or sys.platform != 'linux':
    sys.exit('Use only the isolated Linux file-worker fixture.')

os.umask(0o077)
path = Path(__file__).resolve().parents[1] / 'scripts' / 'server-archive-sandbox.py'
spec = importlib.util.spec_from_file_location('sandbox', path)
s = importlib.util.module_from_spec(spec)
spec.loader.exec_module(s)
worker, image = s.worker, s.image


def rejected(reason, fn, *args):
    try:
        fn(*args)
    except s.Failure as error:
        assert str(error) == reason
    else:
        raise AssertionError('Invalid input accepted')


def options(data, kind):
    return SimpleNamespace(format=kind, size=len(data), sha256=hashlib.sha256(data).hexdigest())


with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp).resolve()
    keys, scratch, live, capture = [root / name for name in ['keys', 'scratch', 'live', 'capture']]
    for p in keys, scratch, live, capture:
        p.mkdir()
    plan, worker_id = str(uuid4()), str(uuid4())
    password = keys / (worker_id + '.worker.key')
    password.write_text(secrets.token_hex(32))
    private = keys / (plan + '.key')
    restic_args = (keys, plan, worker_id, 'restic-tar')
    image_args = (keys, plan, worker_id, 'disk-image')
    rejected('SANDBOX_UNAVAILABLE', s.credential, *image_args)
    rejected('SANDBOX_UNAVAILABLE', s.credential, keys, '../any', worker_id, 'restic-tar')
    private.symlink_to(password)
    rejected('SANDBOX_UNAVAILABLE', s.credential, *restic_args)
    private.unlink()
    private.write_text('x' * 48)
    private.chmod(0o644)
    rejected('SANDBOX_UNAVAILABLE', s.credential, *restic_args)
    private.chmod(0o600)
    assert s.credential(*restic_args) == private.read_bytes()
    private.unlink()
    key = s.credential(*restic_args)
    assert key == password.read_bytes()

    (live / 'sub').mkdir()
    payload = secrets.token_bytes(65536)
    (live / 'sub' / 'content').write_bytes(payload)
    (live / 'note').write_text('restore proof')
    archive = worker.capture(capture, live, password, 16 * 1024**2, threading.Event()).read_bytes()
    args = options(archive, 'restic-tar')
    rejected('CHECKSUM_MISMATCH', s.verify, args, io.BytesIO(bytes(len(archive))), key, scratch)
    rejected('SIZE_MISMATCH', s.verify, args, io.BytesIO(archive + b'!'), key, scratch)
    rejected('SIZE_MISMATCH', s.verify, args, io.BytesIO(archive[:-1]), key, scratch)
    rejected('SIZE_MISMATCH', s.verify, SimpleNamespace(size=0), io.BytesIO(), key, scratch)
    rejected('RESTORE_FAILED', s.verify, args, io.BytesIO(archive), b'x' * 64, scratch)
    # Refuse before reading any bytes when the estimated peak would eat into the reserve.
    incoming = io.BytesIO(archive)
    low = SimpleNamespace(free=worker.RESERVE)
    ample = SimpleNamespace(free=worker.RESERVE + s.GIB)
    with patch.object(s.shutil, 'disk_usage', return_value=low):
        rejected('INSUFFICIENT_SPACE', s.verify, args, incoming, key, scratch)
        assert incoming.tell() == 0
    # A concurrent write after admission must also abort and release scratch.
    with patch.object(s.shutil, 'disk_usage', side_effect=[ample, low]):
        rejected('INSUFFICIENT_SPACE', s.verify, args, incoming, key, scratch)
    assert not list(scratch.iterdir())
    unpack = worker.unpack

    def low_during_extraction(stream, target, repository=False):
        if repository:
            return unpack(stream, target, True)
        with patch.object(s.shutil, 'disk_usage', return_value=low):
            return unpack(stream, target)

    with patch.object(worker, 'unpack', low_during_extraction):
        rejected('INSUFFICIENT_SPACE', s.verify, args, io.BytesIO(archive), key, scratch)
    assert not list(scratch.iterdir())

    def inspect(stream, target, repository=False):
        count = unpack(stream, target, repository)
        if not repository:
            assert not stream.seekable()
            assert (target / 'sub' / 'content').read_bytes() == payload
            assert (target / 'note').read_text() == 'restore proof'
        return count

    with patch.object(worker, 'unpack', inspect):
        proof = s.verify(args, io.BytesIO(archive), key, scratch)
    assert proof == dict(sha256=args.sha256, size=len(archive), rows=2, tables=1)
    assert (live / 'sub' / 'content').read_bytes() == payload
    assert not list(scratch.iterdir())

    sp.run(['age-keygen', '-o', private], stderr=sp.DEVNULL, check=True)
    recipient = sp.check_output(['age-keygen', '-y', private], text=True).strip()
    key = s.credential(*image_args)
    raw = root / 'data.raw'
    raw.write_bytes(payload)
    raw.chmod(0o400)
    with image.sources({'disks': [{'name': 'data', 'path': str(raw), 'size': len(payload)}]}) as disks:
        packed = io.BytesIO()
        image.pack(packed, disks, threading.Event())

    def encrypt(content):
        compressed = sp.check_output(['zstd', '-q', '-c'], input=content)
        return sp.check_output(['age', '-r', recipient], input=compressed)

    ciphertext = encrypt(packed.getvalue())
    restore = image.recover

    def inspect_image(stream, target):
        restore(stream, target)
        assert (target / 'data.raw').read_bytes() == payload
        assert json.loads((target / 'verified.json').read_text())[0]['sha256'] == hashlib.sha256(payload).hexdigest()

    with patch.object(image, 'recover', inspect_image):
        args = options(ciphertext, 'disk-image')
        assert s.verify(args, io.BytesIO(ciphertext), key, scratch) == dict(
            sha256=args.sha256, size=args.size, tables=1, rows=1)
    with patch.object(s.shutil, 'disk_usage', side_effect=[ample, ample, low]):
        rejected('INSUFFICIENT_SPACE', s.verify, args, io.BytesIO(ciphertext), key, scratch)
    assert not list(scratch.iterdir())
    corrupt = encrypt(packed.getvalue()[:-32] + bytes(32))
    try:
        s.verify(options(corrupt, 'disk-image'), io.BytesIO(corrupt), key, scratch)
    except ValueError as error:
        assert 'Disk digest mismatch' in str(error)
    else:
        raise AssertionError('Corrupt restored disk accepted')
    assert raw.read_bytes() == payload and not list(scratch.iterdir())
    print('Restored two files and one raw disk, checked readback, keys, corruption, cleanup and space guards.')

    if os.environ.get('STEELKEEP_LARGE_RESTORE') == '1':
        s.require_space(scratch, 5 * s.GIB)
        # Keep fixture generation, native encryption and verification streaming.
        # Release the disposable source and its repository before starting restore.
        with tempfile.TemporaryDirectory(dir=root) as temporary:
            source, repo = Path(temporary) / 'source', Path(temporary) / 'repo'
            source.mkdir()
            repo.mkdir()
            expected = hashlib.sha256()
            with (source / 'large.bin').open('xb') as output:
                for _ in range(1025):
                    block = secrets.token_bytes(s.BLOCK)
                    expected.update(block)
                    output.write(block)
            encrypted = worker.capture(repo, source, password, worker.LIMIT, threading.Event())
            large = encrypted.replace(root / 'large.tar')

        def inspect_large(stream, target, repository=False):
            count = unpack(stream, target, repository)
            if not repository:
                assert not stream.seekable()
                with (target / 'large.bin').open('rb') as restored:
                    assert worker.sha256(restored) == expected.hexdigest()
            return count

        with large.open('rb') as stream, patch.object(worker, 'unpack', inspect_large):
            size = large.stat().st_size
            assert size > s.GIB
            args = SimpleNamespace(size=size, format='restic-tar', sha256=worker.sha256(stream))
            proof = s.verify(args, stream, password.read_bytes(), scratch)
            assert proof == dict(sha256=args.sha256, size=size, tables=1, rows=1)
        large.unlink()
        assert not list(scratch.iterdir())
        print(f'Restored {size} encrypted Restic bytes and independently matched the recovered file SHA-256.')

        # A compressed disk can need far more room than its stored size.
        raw_size = 2 * s.GIB + s.BLOCK
        disk = root / 'large.raw'
        with disk.open('xb') as output:
            output.write(payload)
            output.truncate(raw_size)
        disk.chmod(0o400)
        with disk.open('rb') as original:
            original_digest = worker.sha256(original)

        def inspect_large_image(stream, target):
            restore(stream, target)
            with (target / 'large.raw').open('rb') as restored:
                assert os.fstat(restored.fileno()).st_size == raw_size
                assert worker.sha256(restored) == original_digest

        with tempfile.TemporaryFile(dir=root) as encoded:
            with image.sources({'disks': [{'name': 'large', 'path': str(disk), 'size': raw_size}]}) as disks:
                with image.pipeline(['zstd', '-q', '-c'], ['age', '-r', recipient],
                                    lambda stream: image.pack(stream, disks, threading.Event())) as encrypted:
                    while block := encrypted.read(s.BLOCK):
                        encoded.write(block)
            args = SimpleNamespace(size=encoded.tell(), format='disk-image', sha256=worker.sha256(encoded))
            with patch.object(image, 'recover', inspect_large_image):
                proof = s.verify(args, encoded, key, scratch)
            assert proof == dict(sha256=args.sha256, size=args.size, tables=1, rows=1)
        assert not list(scratch.iterdir())
        print(f'Restored and independently hashed {raw_size} raw disk bytes. Scratch is empty.')
