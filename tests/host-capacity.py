"""Synthetic capacity collector tests. Run with python3 -I tests/host-capacity.py."""
import importlib.util
import json
import tempfile
from pathlib import Path
from unittest.mock import patch

script = Path(__file__).resolve().parents[1] / "scripts" / "steelkeep-capacity.py"
spec = importlib.util.spec_from_file_location("capacity", script)
capacity = importlib.util.module_from_spec(spec)
spec.loader.exec_module(capacity)
now = 1800000000

with tempfile.TemporaryDirectory() as work:
    base = Path(work)
    disk = capacity.probe(base)
    assert disk[1] >= disk[2] >= 0
    targets = [("root", base, 24), ("docker", base, 20), ("staging", base, 16)]
    volumes = capacity.volumes(targets, [], now)
    assert len(volumes) == 1
    assert volumes[0]["roles"] == ["root", "docker", "staging"]
    assert volumes[0]["minimumBytes"] == 24
    with patch.object(capacity, "probe", side_effect=[(1, 100, 91), (2, 100, 90), (1, 100, 91)]):
        separate = capacity.volumes(targets, volumes, now + 3600)
        assert len(separate) == 2 and separate[0]["roles"] == ["root", "staging"]
        assert separate[1]["samples"] == [[now+3600, 90]]
    points = [[now-i*3600, 20] for i in range(200)]
    recent = capacity.samples(points, now+1, 40)
    assert len(recent) <= 169 and recent[-1] == [now+1, 40]
    folder = base / "logs"
    folder.mkdir()
    (folder / "item.journal").write_text("journal")
    (folder / "item.log").write_text("unrelated log")
    (folder / "link.journal").symlink_to(folder / "item.log")
    measured = capacity.allocated(folder, ".journal", 0)
    assert measured == (folder / "item.journal").stat().st_blocks * 512

    capacity.REPORT = base / "report.json"
    capacity.publish({"sampledAt": now})
    with capacity.REPORT.open() as first:
        capacity.publish({"sampledAt": now + 300})
        assert json.load(first)["sampledAt"] == now
    assert json.loads(capacity.REPORT.read_bytes())["sampledAt"] == now+300
print("Host capacity tests passed")
