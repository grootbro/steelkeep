#!/usr/bin/env python3
"""Steelkeep offline recovery. Run with python3 -I and keep the key separate."""
import argparse
import os
from pathlib import Path
import subprocess
import sys
import tempfile

# Filled by the Recovery Center from the selected record and bundled tools.
RECORD = {}
TOOLS = {}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--input', required=True, type=Path, help='Original archive or multipart manifest')
    parser.add_argument('--key', required=True, type=Path, help='Private password or age identity file')
    parser.add_argument('--target', required=True, type=Path, help='New directory under an existing private parent')
    if RECORD['manifest']:
        parts = parser.add_mutually_exclusive_group(required=True)
        parts.add_argument('--parts', type=Path, help='Directory with downloaded parts')
        parts.add_argument('--remote', help='Read parts by ID from a configured rclone Drive folder')
    args = parser.parse_args()
    os.umask(0o077)
    target = args.target.absolute()
    if (target.name in ('', '.', '..') or os.path.lexists(target)
            or target.parent.resolve(strict=True) != target.parent):
        parser.error('Use a fresh target with an existing parent and no symbolic links.')
    if sys.platform != 'linux' or os.geteuid() == 0:
        parser.error('Use an unprivileged account on an isolated Linux recovery host.')
    print('Steelkeep job', RECORD['id'], '\nExpected SHA-256', RECORD['sha256'], flush=True)
    with tempfile.TemporaryDirectory(dir=target.parent) as temp:
        work = Path(temp)
        for name, source in TOOLS.items():
            (work / name).write_text(source, encoding='utf-8')

        def run(tool, *params):
            subprocess.run([sys.executable, '-IB', work / tool, *params], check=True)

        archive = args.input.absolute()
        if RECORD['manifest']:
            archive = work / 'verified.archive'
            location = (['--parts', args.parts.absolute()] if args.parts else
                        ['--remote', args.remote, '--scratch', work])
            run('steelkeep-assemble.py', '--manifest', args.input.absolute(), '--manifest-sha256',
                RECORD['manifest'], '--sha256', RECORD['sha256'], *location, '--output', archive)
        common = ['restore', '--archive', archive, '--sha256', RECORD['sha256'], '--target', target]
        if RECORD['kind'] == 'image':
            run('steelkeep-image.py', *common, '--identity', args.key.absolute())
        else:
            run('steelkeep-file-worker.py', *common, '--password-file', args.key.absolute(), '--scratch', work)
    print('Review the recovered data in isolation before bringing any service online.')


if __name__ == '__main__':
    main()
