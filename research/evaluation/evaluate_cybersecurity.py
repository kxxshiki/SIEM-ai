"""Run a held-out cybersecurity.csv evaluation through the SIEM detector.

The script reads no application database or external service. It uses an
isolated in-memory SQLite store for the production correlation service and
the saved model artifacts. It never trains or tunes a model on evaluation
labels. Ground-truth columns are kept outside normalized detector rows.
"""

from __future__ import annotations

import argparse
import csv
import importlib.metadata
import json
import os
import platform
import sys
import time
import ctypes
import shutil
import subprocess
from statistics import mean, median, pstdev
from pathlib import Path

from sqlalchemy import create_engine
from sqlalchemy.orm import Session
from sklearn.model_selection import train_test_split

ROOT = Path(__file__).resolve().parents[2]
BACKEND = ROOT / "backend"
sys.path.insert(0, str(BACKEND))
os.environ.setdefault("DATABASE_URL", "postgresql+psycopg2://evaluation:evaluation@127.0.0.1:1/siem_evaluation_test")
os.environ.setdefault("SECRET_KEY", "local-evaluation-secret-key-0123456789")
os.environ.setdefault("NEO4J_URI", "bolt://127.0.0.1:1")
os.environ.setdefault("NEO4J_PASSWORD", "")
os.environ.setdefault("REDIS_ENABLED", "false")

from app.db.base import Base  # noqa: E402
from app.ml.models.user import User, UserRole  # noqa: E402
from app.models.alert import Alert  # noqa: E402
from app.models.correlation_incident import CorrelationIncident, CorrelationIncidentEvidence  # noqa: E402
from app.models.detection_rule import DetectionRule  # noqa: E402
from app.models.graph_sync_outbox import GraphSyncOutbox  # noqa: E402
from app.models.log_entry import LogEntry  # noqa: E402
from app.models.mitre_technique import MitreTechnique  # noqa: E402
from app.models.upload import Upload  # noqa: E402
from app.ml.feature_engineering import build_feature_matrix  # noqa: E402
from app.ml import predict  # noqa: E402
from app.ml.train import fit_estimators, LABELS as MODEL_LABELS  # noqa: E402
from app.services import ml_service, normalization_service, rule_engine_service  # noqa: E402
from app.services.correlation_incident_service import correlate_batch, INCIDENT_TYPES  # noqa: E402
from app.services.log_parser_service import parse_file_content  # noqa: E402

SEED_TRAIN = 20261215
SEED_VALIDATION_TEST = 20261216
BENCHMARK_REPEATS = 30


def _hardware_memory_bytes():
    try:
        class MemoryStatus(ctypes.Structure):
            _fields_ = [("dwLength", ctypes.c_ulong), ("dwMemoryLoad", ctypes.c_ulong),
                        ("ullTotalPhys", ctypes.c_ulonglong), ("ullAvailPhys", ctypes.c_ulonglong),
                        ("ullTotalPageFile", ctypes.c_ulonglong), ("ullAvailPageFile", ctypes.c_ulonglong),
                        ("ullTotalVirtual", ctypes.c_ulonglong), ("ullAvailVirtual", ctypes.c_ulonglong),
                        ("ullAvailExtendedVirtual", ctypes.c_ulonglong)]
        status = MemoryStatus(); status.dwLength = ctypes.sizeof(status)
        if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
            return int(status.ullTotalPhys)
    except Exception:
        pass
    try:
        import psutil
        return int(psutil.virtual_memory().total)
    except Exception:
        return None


def _gpu_inventory():
    executable = shutil.which("nvidia-smi")
    if not executable:
        return "not reported by nvidia-smi"
    try:
        result = subprocess.run([executable, "--query-gpu=name", "--format=csv,noheader"],
                                capture_output=True, text=True, timeout=5, check=True)
        return result.stdout.strip() or "nvidia-smi found; no GPU names returned"
    except Exception:
        return "nvidia-smi query failed"


def _ground_truth(value: str) -> bool:
    normalized = str(value or "").strip().lower()
    if normalized in {"0", "false", "benign", "normal", "clean", "no", ""}:
        return False
    if normalized in {"1", "true", "attack", "malicious", "threat", "yes"}:
        return True
    try:
        return float(normalized) != 0
    except ValueError:
        return normalized not in {"none", "null", "nan"}


def _class_target(label: bool, attack_type: str) -> int:
    """Map training-only labels to the production classifier vocabulary."""
    if not label:
        return 0
    category = str(attack_type or "other_attack").strip().lower().replace("-", "_").replace(" ", "_")
    try:
        return MODEL_LABELS.index(category)
    except ValueError:
        return MODEL_LABELS.index("other_attack")


def _metrics(labels, predicted):
    tp = sum(y and p for y, p in zip(labels, predicted))
    tn = sum((not y) and (not p) for y, p in zip(labels, predicted))
    fp = sum((not y) and p for y, p in zip(labels, predicted))
    fn = sum(y and (not p) for y, p in zip(labels, predicted))
    precision = tp / (tp + fp) if tp + fp else None
    recall = tp / (tp + fn) if tp + fn else None
    return {
        "n": len(labels), "tp": tp, "tn": tn, "fp": fp, "fn": fn,
        "accuracy": (tp + tn) / len(labels) if labels else None,
        "precision": precision, "recall": recall,
        "f1": 2 * tp / (2 * tp + fp + fn) if 2 * tp + fp + fn else None,
        "false_positive_rate": fp / (fp + tn) if fp + tn else None,
    }


def evaluate(dataset: Path, output: Path) -> dict:
    with dataset.open("r", encoding="utf-8-sig", newline="") as handle:
        source_rows = list(csv.DictReader(handle))
    if not source_rows:
        raise ValueError("Dataset contains no data rows.")
    if not {"label", "attack_type"}.issubset({key.strip().lower() for key in source_rows[0]}):
        raise ValueError("cybersecurity.csv must contain label and attack_type ground-truth columns.")

    labels = [_ground_truth(row.get("label")) for row in source_rows]
    attack_types = [str(row.get("attack_type") or "unknown").strip() for row in source_rows]
    parsed_started = time.perf_counter()
    parsed = parse_file_content(dataset.read_text(encoding="utf-8-sig"), dataset.name)
    if len(parsed) != len(source_rows):
        raise ValueError(f"Logical CSV record mismatch: csv={len(source_rows)} parsed={len(parsed)}")
    normalized = [normalization_service.normalize(row) for row in parsed]
    parsing_seconds = time.perf_counter() - parsed_started

    indices = list(range(len(labels)))
    y = [int(label) for label in labels]
    train, remainder = train_test_split(indices, test_size=0.4, random_state=SEED_TRAIN, stratify=y)
    validation, test = train_test_split(
        remainder, test_size=0.5, random_state=SEED_VALIDATION_TEST,
        stratify=[y[index] for index in remainder],
    )
    eval_rows = [normalized[index] for index in test]
    eval_labels = [labels[index] for index in test]
    eval_types = [attack_types[index] for index in test]
    ids = list(range(1, len(test) + 1))

    # Train only on the training partition. Ground-truth columns are read into
    # parallel targets and are never included in the feature matrix.
    train_rows = [normalized[index] for index in train]
    train_targets = [_class_target(labels[index], attack_types[index]) for index in train]
    X_train = build_feature_matrix(train_rows)
    iso_model, rf_model, normal_training_rows = fit_estimators(X_train, train_targets)
    predict._iso_forest, predict._rf = iso_model, rf_model
    predict._metrics = {
        "data_source": "cybersecurity.csv training partition",
        "training_rows": len(train),
        "isolation_forest_training_rows": normal_training_rows,
        "validation_rows": len(validation), "test_rows": len(test),
        "threshold_tuning": False,
    }
    rule_engine_service.annotate_behavioral_network_events(eval_rows)

    engine = create_engine("sqlite:///:memory:")
    Base.metadata.create_all(engine)
    try:
        with Session(engine) as db:
            user = User(username="isolated-evaluation", email="evaluation@example.test",
                        hashed_password="unused", role=UserRole.user, status="active")
            db.add(user)
            db.flush()
            upload = Upload(username=user.username, owner_id=user.id, session_id="evaluation-only",
                            filename=dataset.name, status="completed")
            db.add(upload)
            db.flush()
            logs = [LogEntry(**{
                "upload_id": upload.id,
                **{key: value for key, value in row.items() if key in LogEntry.__table__.columns and key != "id"},
            }) for row in eval_rows]
            db.add_all(logs)
            db.flush()
            ids = [log.id for log in logs]
            rules_started = time.perf_counter()
            rule_alerts = rule_engine_service.evaluate_batch(
                eval_rows, ids, correlation_scope="isolated-evaluation", count_thresholds=False,
                include_incident_events=False,
            )
            correlated_ids = correlate_batch(db, upload.id, eval_rows, ids)
            incident_event_ids = {log_id for row, log_id in zip(eval_rows, ids)
                                  if row.get("event_type") in INCIDENT_TYPES}
            ml_alerts = ml_service.evaluate_batch(
                eval_rows, ids, skip_ids={item["log_id"] for item in rule_alerts} | incident_event_ids,
            )
            detection_seconds = time.perf_counter() - rules_started
            combined_ids = {item["log_id"] for item in rule_alerts + ml_alerts}
            combined_ids.update(db.scalars(
                __import__("sqlalchemy").select(Alert.log_id).where(Alert.id.in_(correlated_ids))
            ).all())
            rules_only_ids = {item["log_id"] for item in rule_alerts}
            rules_only_ids.update(db.scalars(
                __import__("sqlalchemy").select(Alert.log_id).where(Alert.id.in_(correlated_ids))
            ).all())
            feature_matrix = build_feature_matrix(eval_rows)
            is_anomaly, _, _ = predict.predict_batch(feature_matrix)
            anomaly_ids = {
                log_id for row, log_id, anomaly in zip(eval_rows, ids, is_anomaly)
                if bool(anomaly) and ml_service._has_detection_context(row)
            }
    finally:
        Base.metadata.drop_all(engine)
        engine.dispose()

    predictions = {
        "all_benign_baseline": [False] * len(test),
        "rules_only": [index in rules_only_ids for index in ids],
        "isolation_forest_only": [index in anomaly_ids for index in ids],
        "combined_rules_and_ml": [index in combined_ids for index in ids],
    }
    results = {name: _metrics(eval_labels, values) for name, values in predictions.items()}
    benchmark = {"repeats": BENCHMARK_REPEATS, "scope": "in-process detector stage on held-out rows; excludes parsing, DB writes, graph, network",
                 "hardware_load_isolated": False, "configurations": {}}
    # Repeated inference-only timings complement the one-pass end-to-end
    # evaluation timing above. Inputs and saved artifacts remain fixed.
    feature_matrix = build_feature_matrix(eval_rows)
    incident_event_ids = {log_id for row, log_id in zip(eval_rows, ids)
                          if row.get("event_type") in INCIDENT_TYPES}
    for config in ("rules_only", "isolation_forest_only", "hybrid_rules_ml"):
        samples = []
        for _ in range(BENCHMARK_REPEATS):
            started = time.perf_counter()
            rule_alerts = []
            if config in {"rules_only", "hybrid_rules_ml"}:
                rule_alerts = rule_engine_service.evaluate_batch(
                    eval_rows, ids, correlation_scope="isolated-evaluation-benchmark",
                    count_thresholds=False, include_incident_events=False)
            if config == "isolation_forest_only":
                predict.predict_batch(feature_matrix)
            elif config == "hybrid_rules_ml":
                ml_service.evaluate_batch(eval_rows, ids,
                                          skip_ids={a["log_id"] for a in rule_alerts} | incident_event_ids)
            samples.append(time.perf_counter() - started)
        benchmark["configurations"][config] = {
            "seconds": samples, "mean_seconds": mean(samples), "median_seconds": median(samples),
            "population_sd_seconds": pstdev(samples),
            "rows_per_second_median": len(eval_rows) / median(samples) if median(samples) else None,
        }
    per_attack = {}
    for name, values in predictions.items():
        for attack in sorted(set(eval_types)):
            selected = [i for i, value in enumerate(eval_types) if value == attack]
            per_attack.setdefault(attack, {})[name] = _metrics(
                [eval_labels[i] for i in selected], [values[i] for i in selected],
            )
    output.mkdir(parents=True, exist_ok=True)
    payload = {
        "status": "measured",
        "dataset": dataset.name,
        "rows": len(source_rows),
        "class_distribution": {"benign": sum(not value for value in labels), "threat": sum(labels)},
        "split": {"train_rows": len(train), "validation_rows": len(validation), "test_rows": len(test),
                  "train_seed": SEED_TRAIN, "validation_test_seed": SEED_VALIDATION_TEST,
                  "models_trained_on_dataset": True, "isolation_forest_fit_rows": normal_training_rows,
                  "threshold_tuning_on_validation_or_test": False},
        "trained_model": predict.get_metrics(),
        "settings": {"isolation_forest_only": "training-only Isolation Forest; production structured-flow eligibility gate",
                     "combined": "production signature rules + PostgreSQL correlation service + ML service",
                     "ground_truth_fields_used_for_detection": False,
                     "training_labels_used_only_as_targets": True},
        "latency": {"parse_seconds_one_run": parsing_seconds, "test_detection_seconds_one_run": detection_seconds,
                    "percentiles": "NA; one end-to-end timing sample is insufficient"},
        "environment": {
            "python": platform.python_version(), "platform": platform.platform(),
            "cpu_model": platform.processor() or "unavailable", "logical_cpu_count": os.cpu_count(),
            "memory_bytes": _hardware_memory_bytes(), "gpu": _gpu_inventory(),
            "libraries": {name: importlib.metadata.version(name)
                          for name in ("numpy", "pandas", "scikit-learn", "SQLAlchemy")},
            "hardware_load_isolated": False,
        },
        "metrics": results,
        "per_attack_type": per_attack,
        "repeatable_performance": benchmark,
    }
    (output / "cybersecurity_evaluation.json").write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    with (output / "cybersecurity_metrics.csv").open("w", newline="", encoding="utf-8") as handle:
        fields = ["configuration", *next(iter(results.values())).keys()]
        writer = csv.DictWriter(handle, fieldnames=fields)
        writer.writeheader()
        for name, metrics in results.items():
            writer.writerow({"configuration": name, **metrics})
    with (output / "cybersecurity_per_attack_metrics.csv").open("w", newline="", encoding="utf-8") as handle:
        fields = ["attack_type", "configuration", *next(iter(results.values())).keys()]
        writer = csv.DictWriter(handle, fieldnames=fields)
        writer.writeheader()
        for attack, configurations in sorted(per_attack.items()):
            for name, metrics in configurations.items():
                writer.writerow({"attack_type": attack, "configuration": name, **metrics})
    (output / "cybersecurity_performance.csv").write_text(
        "configuration,repeats,mean_seconds,median_seconds,population_sd_seconds,rows_per_second_median\n" +
        "".join(f"{name},{BENCHMARK_REPEATS},{values['mean_seconds']},{values['median_seconds']},"
                f"{values['population_sd_seconds']},{values['rows_per_second_median']}\n"
                for name, values in benchmark["configurations"].items()), encoding="utf-8")
    return payload


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("dataset", type=Path, help="Path to cybersecurity.csv")
    parser.add_argument("--output", type=Path, default=Path(__file__).parent / "results")
    args = parser.parse_args()
    print(json.dumps(evaluate(args.dataset, args.output), indent=2))


if __name__ == "__main__":
    main()
