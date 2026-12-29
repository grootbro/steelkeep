"""Shared budgets for the isolated restore runner, never the backup worker."""
import errno
import os
from pathlib import Path
import shutil

MIB = 1024**2
GIB = 1024 * MIB
DISK_RESERVE = max(8, int(os.getenv('STEELKEEP_ARCHIVE_RESERVE_GIB', '8'))) * GIB
TIMEOUT = min(3600, max(60, int(os.getenv('STEELKEEP_CHECK_TIMEOUT_SECONDS', '3600'))))


def require_space(path, amount):
    if amount < 0 or shutil.disk_usage(path).free < DISK_RESERVE + amount + 64 * MIB:
        raise OSError(errno.ENOSPC, 'Insufficient restore workspace')


def available_mib():
    for line in Path('/proc/meminfo').read_text().splitlines():
        if line.startswith('MemAvailable:'):
            return int(line.split()[1]) // 1024
    raise OSError(errno.ENOMEM, 'Memory availability unknown')


def db_budget_mib():
    # Docker creates a separate cgroup, outside the timer's MemoryMax. Leave
    # headroom for the host, and limit the container (including its tmpfs).
    available = available_mib()
    budget = min(available - 3072, available * 3 // 4)
    root = Path('/sys/fs/cgroup')
    if (root / 'memory.max').is_file():
        maximum = (root / 'memory.max').read_text().strip()
        if maximum != 'max':
            usage = int((root / 'memory.current').read_text())
            budget = min(budget, (int(maximum) - usage) // MIB - 1024)
    if budget < 2048:
        raise OSError(errno.ENOMEM, 'Insufficient memory for the isolated database')
    return budget
