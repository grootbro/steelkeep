"""Resource admission must precede all streaming and protect the operator's reserve."""
import importlib.util
import os
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

os.environ.update(STEELKEEP_WEB_CONTAINER='fixture', STEELKEEP_ARCHIVE_RESERVE_GIB='20')
path = Path(__file__).resolve().parents[1] / 'scripts' / 'steelkeep-restore-checks.py'
spec = importlib.util.spec_from_file_location('runner', path)
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)
c = runner.capacity
assert c.DISK_RESERVE == 20 * c.GIB

with patch.object(c, 'available_mib', return_value=7*1024), patch.object(Path, 'is_file', return_value=False), \
        patch.object(c.shutil, 'disk_usage', return_value=SimpleNamespace(free=23*c.GIB)):
    assert c.db_budget_mib() == 4*1024
    assert runner.preflight('postgres', c.GIB) is None
    assert runner.preflight('disk-image', 2*c.GIB) is None
    assert runner.preflight('restic-tar', c.GIB+1) is None
    with patch.object(runner, 'verify', side_effect=AssertionError('unexpected stream')):
        assert runner.run(dict(engine='restic-tar',size=str(2*c.GIB))) == {'error':'INSUFFICIENT_SPACE'}
        assert runner.run(dict(engine='mysql',size=str(3*c.GIB))) == {'error':'INSUFFICIENT_SPACE'}
        with patch.object(c, 'available_mib', return_value=4096):
            assert runner.run(dict(engine='mongodb',size='100')) == {'error':'INSUFFICIENT_MEMORY'}
with patch.object(c, 'available_mib', return_value=8000), patch.object(Path, 'is_file', return_value=True), \
        patch.object(Path, 'read_text', side_effect=[str(4*c.GIB),str(3*c.GIB)]):
    try:
        c.db_budget_mib()
    except OSError:
        pass
    else:
        raise AssertionError('insufficient cgroup memory admitted')
print('Large checks use available disk and memory, low-capacity jobs stop before download.')
