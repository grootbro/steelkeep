#!/usr/bin/env python3
"""Reassemble encrypted Steelkeep parts without a running Steelkeep installation."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
from uuid import UUID

MAX_PART = 128 * 1024**2
MAX_PARTS = 40960
RESERVE = 8 * 1024**3
BATCH = 4
HASH = r'[a-f0-9]{64}'


class Failure(Exception):
    pass


def require(condition, message):
    if not condition:
        raise Failure(message)


def space(path, needed):
    require(shutil.disk_usage(path).free >= RESERVE + needed,
            'Insufficient space to retain the 8 GiB reserve.')


def directory(path):
    require(path == path.resolve(strict=True) and path.is_dir(),
            'Use an absolute directory without symlinks.')
    return path


def read_file(path, limit):
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    with os.fdopen(fd, 'rb') as src:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and 0 < info.st_size <= limit,
                'Expected a regular file within its declared size.')
        data = src.read(info.st_size)
        require(len(data) == info.st_size and not src.read(1), 'File changed during read.')
        return data


def unique_keys(pairs):
    obj = dict(pairs)
    require(len(obj) == len(pairs), 'Duplicate manifest field.')
    return obj


def load_manifest(args):
    raw = read_file(args.manifest, 24 * 1024**2)
    if args.manifest_sha256 is not None:
        require(hashlib.sha256(raw).hexdigest() == args.manifest_sha256,
                'Manifest SHA-256 mismatch.')
    m = json.loads(raw.decode('utf-8'), object_pairs_hook=unique_keys)
    require(isinstance(m, dict) and set(m) == {'version', 'jobId', 'format', 'size', 'sha256', 'parts'}
            and type(m['version']) is int and m['version'] == 1
            and m['format'] in ('restic-tar', 'disk-image')
            and isinstance(m['jobId'], str) and str(UUID(m['jobId'])) == m['jobId']
            and type(m['size']) is int and 0 < m['size'] <= MAX_PART * MAX_PARTS
            and isinstance(m['parts'], list) and 1 <= len(m['parts']) <= MAX_PARTS,
            'Invalid manifest header.')
    require(re.fullmatch(HASH, args.sha256) and m['sha256'] == args.sha256,
            'Expected archive SHA-256 does not match manifest.')
    ids = set()
    size = 0
    for index, part in enumerate(m['parts']):
        require(isinstance(part, dict) and set(part) == {'index', 'id', 'name', 'size', 'sha256'}
                and type(part['index']) is int and part['index'] == index
                and part['name'] == f"steelkeep-{m['jobId']}-{index:06d}.part"
                and isinstance(part['id'], str) and re.fullmatch(r'[a-zA-Z0-9_-]{10,200}', part['id'])
                and part['id'] not in ids
                and type(part['size']) is int and 0 < part['size'] <= MAX_PART
                and isinstance(part['sha256'], str) and re.fullmatch(HASH, part['sha256']),
                f'Invalid manifest part {index}.')
        ids.add(part['id'])
        size += part['size']
    require(size == m['size'], 'Manifest total size mismatch.')
    return m


def rclone(*args, listing=False):
    # Never use a shell, send credentials on argv, or relay provider diagnostics.
    with subprocess.Popen(['rclone', '--ask-password=false', '--drive-skip-shortcuts',
                           '--max-duration', '1h', *args],
                          stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                          stdout=subprocess.PIPE if listing else subprocess.DEVNULL) as proc:
        try:
            if listing:
                limit = 32 * 1024**2
                data = proc.stdout.read(limit + 1)
                require(len(data) <= limit, 'Drive listing exceeds the recovery limit.')
            require(proc.wait(timeout=3600) == 0, 'rclone failed. Check the selected Drive remote and folder.')
        finally:
            if proc.poll() is None:
                proc.kill()
    if listing:
        return json.loads(data)


def check_remote(remote, manifest):
    name, _, folder = remote.partition(':')
    require(':' in remote and re.fullmatch(r'[a-zA-Z0-9_][a-zA-Z0-9_.-]*', name)
            and not re.search(r'[:\\\x00-\x1f]', folder)
            and (not folder or all(item not in ('', '.', '..') for item in folder.split('/'))),
            'Choose a configured rclone Drive remote and a relative folder.')
    rows = rclone('lsjson', remote, '--files-only', '--no-modtime', '--no-mimetype',
                  '--include', f"/steelkeep-{manifest['jobId']}-*.part", listing=True)
    require(isinstance(rows, list), 'Cannot read Drive listing.')
    remaining = {p['name']: p for p in manifest['parts']}
    for row in rows:
        require(isinstance(row, dict), 'Invalid Drive listing.')
        part = remaining.pop(row.get('Path'), None)
        require(part and row.get('ID') == part['id'] and row.get('Size') == part['size']
                and row.get('IsDir') is False, 'Duplicate or mismatched part in Drive.')
    require(not remaining, 'A part is missing from Drive.')


def sources(args, manifest):
    parts = manifest['parts']
    if args.parts:
        folder = directory(args.parts)
        for part in parts:
            yield part, folder / part['name']
        return
    check_remote(args.remote, manifest)
    scratch = directory(args.scratch or Path(tempfile.gettempdir()))
    for start in range(0, len(parts), BATCH):
        batch = parts[start:start + BATCH]
        # Bound transfers even if provider objects change after the listing.
        budget = len(batch) * MAX_PART + 1024**2
        space(scratch, budget)
        with tempfile.TemporaryDirectory(dir=scratch) as tmp:
            pairs = []
            for part in batch:
                pairs.extend((part['id'], str(Path(tmp) / part['name'])))
            # The selected folder was checked above. Fetch by ID so duplicate names
            # or renames cannot silently redirect the download to another file.
            rclone('backend', 'copyid', args.remote, '--max-transfer', f'{budget // 1024**2}Mi', '--', *pairs)
            for part in batch:
                yield part, Path(tmp) / part['name']


def assemble(args, manifest, output):
    digest = hashlib.sha256()
    count = 0
    for part, path in sources(args, manifest):
        data = read_file(path, part['size'])
        require(len(data) == part['size'] and hashlib.sha256(data).hexdigest() == part['sha256'],
                f"Part {part['index']} size or SHA-256 mismatch.")
        digest.update(data)
        count += len(data)
        if count == manifest['size']:
            require(digest.hexdigest() == args.sha256, 'Combined archive SHA-256 mismatch.')
        if args.output:
            space(args.output.parent, len(data))
        require(output.write(data) == len(data), 'Incomplete write.')
        del data
    require(count == manifest['size'], 'Incomplete archive.')
    output.flush()


def save(args, manifest):
    dest = args.output
    parent = directory(dest.parent)
    require(not os.path.lexists(dest), 'Choose an unused output path.')
    space(parent, manifest['size'])
    with tempfile.TemporaryDirectory(dir=parent) as tmp:
        stage = Path(tmp) / 'archive'
        with stage.open('xb+') as out:
            assemble(args, manifest, out)
            os.fsync(out.fileno())
            out.seek(0)
            check = hashlib.sha256()
            for block in iter(lambda: out.read(1024**2), b''):
                check.update(block)
            require(check.hexdigest() == args.sha256, 'Output readback SHA-256 mismatch.')
        # Link only after successful verification. Never replace a concurrent file.
        os.link(stage, dest)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--manifest', required=True, type=Path)
    parser.add_argument('--sha256', required=True, help='independently trusted archive SHA-256')
    parser.add_argument('--manifest-sha256', help='independently trusted manifest SHA-256')
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument('--parts', type=Path, help='absolute local directory with downloaded parts')
    source.add_argument('--remote', help='configured rclone Drive remote, e.g. drive:backups')
    parser.add_argument('--scratch', type=Path, help='private staging directory for Drive downloads')
    target = parser.add_mutually_exclusive_group(required=True)
    target.add_argument('--output', type=Path, help='new archive file on a private filesystem')
    target.add_argument('--stdout', action='store_true', help='stream encrypted bytes to a pipe')
    args = parser.parse_args()
    os.umask(0o077)
    manifest = load_manifest(args)
    if args.stdout:
        require(stat.S_ISFIFO(os.fstat(1).st_mode), 'Use a pipe for --stdout. Use --output for a file.')
        assemble(args, manifest, sys.stdout.buffer)
    else:
        save(args, manifest)
    print(f"Verified {manifest['format']} archive, {manifest['size']} bytes, SHA-256 {args.sha256}.",
          file=sys.stderr)


if __name__ == '__main__':
    try:
        main()
    except Failure as exc:
        sys.exit(str(exc))
    except (OSError, ValueError, TypeError, RecursionError, subprocess.SubprocessError):
        sys.exit('Assembly failed. Check inputs, I/O and the receiving pipeline.')
