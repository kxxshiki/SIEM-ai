"""Shared metric and runtime helpers for the SIEM ablation experiment."""
from __future__ import annotations

import csv
import os
import random
import statistics
import sys
from pathlib import Path

from scipy.stats import t

ROOT = Path(__file__).resolve().parents[2]
BACKEND = ROOT / "backend"
OUT = Path(__file__).resolve().parent / "results"
FIXTURE = BACKEND / "unit_tests" / "fixtures" / "detection_events.json"
REPEATS = 30
WARMUPS = 5
SEED = 20261212
sys.path.insert(0, str(BACKEND))

# Service imports require settings; these values point to dead-end local ports.
# The benchmark constructs no engine and never opens a database connection.
os.environ.setdefault("DATABASE_URL", "postgresql+psycopg2://benchmark:benchmark@127.0.0.1:1/siem_benchmark_test")
os.environ.setdefault("SECRET_KEY", "benchmark-only-secret-key-0123456789")
os.environ.setdefault("NEO4J_URI", "bolt://127.0.0.1:1")
os.environ.setdefault("NEO4J_PASSWORD", "")
os.environ.setdefault("REDIS_ENABLED", "false")

from app.services import normalization_service, rule_engine_service  # noqa: E402


def write_csv(path: Path, rows: list[dict], fields: list[str]) -> None:
    with path.open("w", newline="", encoding="utf-8") as handle:
        writer = csv.DictWriter(handle, fieldnames=fields)
        writer.writeheader()
        writer.writerows(rows)


def wilson(successes: int, total: int, z: float = 1.959963984540054):
    if total == 0:
        return None, None
    p = successes / total
    den = 1 + z * z / total
    center = (p + z * z / (2 * total)) / den
    half = z * ((p * (1 - p) / total + z * z / (4 * total * total)) ** 0.5) / den
    return max(0.0, center - half), min(1.0, center + half)


def mean_ci(values: list[float]):
    n = len(values)
    mean = statistics.mean(values)
    sd = statistics.stdev(values) if n > 1 else 0.0
    margin = float(t.ppf(0.975, n - 1)) * sd / (n**0.5) if n > 1 else float("nan")
    return mean, sd, mean - margin, mean + margin


def bootstrap_f1_interval(predicted: list[bool], labels: list[bool], *, seed: int = SEED):
    """Stratified event bootstrap, descriptive for the checked-in fixture."""
    rng = random.Random(seed)
    positive = [i for i, label in enumerate(labels) if label]
    negative = [i for i, label in enumerate(labels) if not label]
    values = []
    for _ in range(10_000):
        sample = ([rng.choice(positive) for _ in positive]
                  + [rng.choice(negative) for _ in negative])
        tp = sum(labels[i] and predicted[i] for i in sample)
        fp = sum((not labels[i]) and predicted[i] for i in sample)
        fn = sum(labels[i] and (not predicted[i]) for i in sample)
        precision = tp / (tp + fp) if tp + fp else 0.0
        recall = tp / (tp + fn) if tp + fn else 0.0
        values.append(2 * precision * recall / (precision + recall) if precision + recall else 0.0)
    values.sort()
    return values[249], values[9749]


def physical_memory_bytes():
    if sys.platform != "win32":
        return None
    try:
        import ctypes

        class MemoryStatus(ctypes.Structure):
            _fields_ = [("dwLength", ctypes.c_ulong), ("dwMemoryLoad", ctypes.c_ulong),
                        ("ullTotalPhys", ctypes.c_ulonglong), ("ullAvailPhys", ctypes.c_ulonglong),
                        ("ullTotalPageFile", ctypes.c_ulonglong), ("ullAvailPageFile", ctypes.c_ulonglong),
                        ("ullTotalVirtual", ctypes.c_ulonglong), ("ullAvailVirtual", ctypes.c_ulonglong),
                        ("ullAvailExtendedVirtual", ctypes.c_ulonglong)]

        status = MemoryStatus()
        status.dwLength = ctypes.sizeof(status)
        if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
            return int(status.ullTotalPhys)
    except Exception:
        return None
    return None
