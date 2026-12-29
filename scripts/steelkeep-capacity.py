"""Publish bounded, read-only disk observations. Never scan backups or remove files."""
import json
import os
import stat
import tempfile
import time
from pathlib import Path

GIB = 1024**3
HOUR = 3600
WEEK = 168 * HOUR
REPORT = Path("/var/lib/steelkeep-capacity/report.json")


def probe(path):
    directory = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        device = os.fstat(directory).st_dev
        fs = os.fstatvfs(directory)
        return device, fs.f_blocks * fs.f_frsize, fs.f_bavail * fs.f_frsize
    finally:
        os.close(directory)


def samples(previous, now, available):
    # Keep one point per UTC hour. A timer retry never appends a duplicate.
    points = {}
    if isinstance(previous, list):
        for pair in previous:
            if (isinstance(pair, list) and len(pair) == 2 and
                    all(type(n) is int and n >= 0 for n in pair) and
                    now - WEEK <= pair[0] < now):
                points[pair[0] // HOUR] = pair
    points[now // HOUR] = [now, available]
    return [points[k] for k in sorted(points)]


def volumes(targets, previous, now):
    disks = {}
    for role, path, floor in targets:
        device, total, free = probe(path)
        if not 0 <= free <= total or not total:
            raise ValueError("Invalid filesystem measurement")
        if device not in disks:
            old = next((v for v in previous if isinstance(v, dict)
                        and v.get("device") == device and v.get("totalBytes") == total), {})
            disks[device] = {
                "device": device, "totalBytes": total, "availableBytes": free,
                "minimumBytes": floor, "roles": [],
                "samples": samples(old.get("samples"), now, free),
            }
        disk = disks[device]
        disk["roles"].append(role)
        disk["minimumBytes"] = max(floor, disk["minimumBytes"])
    return list(disks.values())


def allocated(root, suffix, depth):
    # Traverse only the known journal, package and container log layouts.
    # Ignore links, rotated snapshots outside the layout and mounted subtrees.
    device = root.lstat().st_dev
    if not stat.S_ISDIR(root.lstat().st_mode):
        raise ValueError("Invalid diagnostic root")

    def size(path, levels):
        total = 0
        with os.scandir(path) as entries:
            for entry in entries:
                info = entry.stat(follow_symlinks=False)
                if info.st_dev != device:
                    continue
                if levels and stat.S_ISDIR(info.st_mode):
                    total += size(entry.path, levels - 1)
                elif stat.S_ISREG(info.st_mode) and entry.name.endswith(suffix):
                    total += info.st_blocks * 512
        return total

    return size(root, depth)


def collect(now):
    docker = Path(os.environ.get("STEELKEEP_DOCKER_ROOT", "/var/lib/docker"))
    targets = [("root", Path("/"), 24 * GIB), ("docker", docker, 20 * GIB)]
    if staging := os.environ.get("STEELKEEP_STAGING_ROOT"):
        targets.append(("staging", Path(staging), 16 * GIB))
    previous = []
    try:
        if REPORT.stat().st_size <= 65536:
            old = json.loads(REPORT.read_bytes())
            if isinstance(old, dict) and isinstance(old.get("volumes"), list):
                previous = old["volumes"]
    except (FileNotFoundError, ValueError):
        pass
    disks = volumes(targets, previous, now)
    diagnostics = {}
    for key, path, suffix, depth in [
        ("journal", Path("/var/log/journal"), (".journal", ".journal~"), 1),
        ("packages", Path("/var/cache/apt/archives"), ".deb", 0),
        ("logs", docker / "containers", "-json.log", 1),
    ]:
        try:
            diagnostics[key] = allocated(path, suffix, depth)
        except (OSError, ValueError):
            # An unreadable source is unknown, not zero bytes.
            continue
    return {"sampledAt": now, "volumes": disks, "diagnostics": diagnostics}


def publish(report):
    # Publish a complete file across a directory bind mount, never truncate in place.
    fd, name = tempfile.mkstemp(dir=REPORT.parent)
    try:
        with os.fdopen(fd, "w") as stream:
            json.dump(report, stream, separators=(",", ":"))
            stream.flush()
            os.fchmod(stream.fileno(), 0o644)
            os.fsync(stream.fileno())
        os.replace(name, REPORT)
    finally:
        Path(name).unlink(missing_ok=True)


if __name__ == "__main__":
    publish(collect(int(time.time())))
