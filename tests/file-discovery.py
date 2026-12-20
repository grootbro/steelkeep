"""Local, synthetic discovery checks. No host process scan or requests."""
import importlib.util
import os
from pathlib import Path
import sys
import tempfile
from unittest.mock import patch

if os.environ.get('STEELKEEP_ACCEPTANCE') != 'synthetic-restic' or sys.platform != 'linux':
    raise SystemExit('Requires the isolated Linux synthetic Restic fixture.')

script = Path(__file__).resolve().parents[1] / 'scripts' / 'steelkeep-file-worker.py'
spec = importlib.util.spec_from_file_location('worker', script)
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)

with tempfile.TemporaryDirectory() as tmp:
    base = Path(tmp)
    proc = base / 'proc'
    for pid, name, group in [
        ('1', 'postgres', 'system.slice/docker-' + 'a' * 64 + '.scope'),
        ('2', 'postgres', 'docker/' + 'a' * 64),
        ('3', 'mongod', 'system.slice/cri-containerd-' + 'b' * 64 + '.scope'),
        ('4', 'never-send-me', 'user.slice')
    ]:
        p = proc / pid
        p.mkdir(parents=True)
        (p / 'comm').write_text(name + '\n')
        (p / 'cgroup').write_text('0::/' + group + '\n')
        (p / 'environ').write_text('PRIVATE_ARGUMENT')

    app = base / 'private-app'
    (app / 'uploads').mkdir(parents=True)
    (app / '.env').write_text('PRIVATE_KEY')
    (app / 'compose.yaml').write_text('PRIVATE_HOST')
    (app / 'uploads' / 'hidden.sqlite').touch()
    (app / 'unrelated.sqlite3').touch()
    (app / 'pg_wal').touch()
    (app / 'backup.sql').touch()
    (app / 'link.sqlite').symlink_to(app / '.env')
    data = base / 'private-db'
    data.mkdir()
    (data / 'dump.rdb').touch()
    roots = {'assets': app, 'data': data}
    result = worker.discover(roots, proc)
    assert result == {
        'engines': ['mongodb', 'postgres', 'redis', 'sqlite'],
        'folders': [
            {'root': 'assets', 'kinds': ['compose', 'config', 'uploads']},
            {'root': 'data', 'kinds': ['database']}
        ],
        'containers': 2, 'partial': False
    }
    assert worker.discover(roots, base / 'missing')['partial']
    assert worker.discover({'bad': app / 'link.sqlite'}, proc)['partial']
    for i in range(257):
        (app / str(i)).touch()
    assert worker.discover(roots, proc)['partial']

    inventory = base / 'inventory.json'
    with patch.object(worker, 'discover', return_value={**result, 'engines': ['mongodb', 'postgres', 'redis']}):
        worker.publish_inventory(base)
    link = base / 'managed'
    link.symlink_to(base, target_is_directory=True)
    if os.geteuid() != 0:
        with patch.object(sys, 'argv', ['worker', 'inventory', '--directory', str(link), '--once']), \
                patch.object(worker, 'publish_inventory') as publish:
            worker.main()
            publish.assert_called_once_with(base.resolve())
    report = worker.discover({}, base / 'missing')
    worker.merge_inventory(report, inventory)
    assert report == dict(engines=['mongodb', 'postgres', 'redis'], containers=2, folders=[], partial=True)
    assert 'assets' not in inventory.read_text()
    os.utime(inventory, (1, 1))
    for invalid in (None, '{"engines":["private"],"containers":1,"partial":false}', 'invalid'):
        if invalid:
            inventory.write_text(invalid)
        local = dict(engines=[], containers=0, folders=[], partial=False)
        worker.merge_inventory(local, inventory)
        assert local == dict(engines=[], containers=0, folders=[], partial=True)

    with patch.object(worker, 'discover', return_value=result) as scan, \
            patch.object(worker, 'request', return_value={'job': None}) as send:
        config = (None, 'token', roots, None, None)
        assert worker.poll(config) == 'idle'
        scan.assert_not_called()
        assert send.call_args.args[3] == {'version': '2', 'roots': list(roots)}
        assert worker.poll(config, True) == 'idle'
        scan.assert_called_once_with(roots)
        assert send.call_args.args[3] == {'version': '2', 'roots': list(roots), 'discovery': result}

print('Opt-in local server discovery passed')
