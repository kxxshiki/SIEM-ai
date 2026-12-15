"""Run a held-out cybersecurity.csv evaluation through the SIEM detector.

The script reads no application database or external service. It uses an
isolated in-memory SQLite store for the production correlation service and
the saved model artifacts. It never trains or tunes a model on evaluation
labels. Ground-truth columns are kept outside normalized detector rows.
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import importlib.metadata
import json
import os
import platform
import sys
import time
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
from app.services import ml_service, normalization_service, rule_engine_service  # noqa: E402
from app.services.correlation_incident_service import correlate_batch, INCIDENT_TYPES  # noqa: E402
from app.services.log_parser_service import parse_file_content  # noqa: E402

SEED_TRAIN = 20261215
SEED_VALIDATION_TEST = 20261216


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


def _metrics(labels, predicted):
    tp = sum(y and p for y, p in zip(labels, predicted))
    tn = sum((not y) and (not p) for y, p in zip(labels, predicted))
    fp = sum((not y) and p for y, p in zip(labels, predicted))
    fn = sum(y and (not p) for y, p in zip(labels, predicted))
    precision = tp / (tp + fp) if tp + fp else 0.0
    recall = tp / (tp + fn) if tp + fn else 0.0
    return {
        "n": len(labels), "tp": tp, "tn": tn, "fp": fp, "fn": fn,
        "accuracy": (tp + tn) / len(labels) if labels else None,
        "precision": precision, "recall": recall,
        "f1": 2 * precision * recall / (precision + recall) if precision + recall else 0.0,
        "false_positive_rate": fp / (fp + tn) if fp + tn else 0.0,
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
                  "models_trained_on_dataset": False, "threshold_tuning_on_validation_or_test": False},
        "saved_model": predict.get_metrics(),
        "model_artifacts_sha256": {
            name: hashlib.sha256((BACKEND / "app" / "ml" / "models" / name).read_bytes()).hexdigest()
            for name in ("isolation_forest.pkl", "random_forest.pkl", "metrics.pkl")
            if (BACKEND / "app" / "ml" / "models" / name).is_file()
        },
        "settings": {"isolation_forest_only": "decision from saved Isolation Forest; existing production eligibility gate",
                     "combined": "production signature rules + PostgreSQL correlation service + ML service",
                     "ground_truth_fields_used_for_detection": False},
        "latency": {"parse_seconds_one_run": parsing_seconds, "test_detection_seconds_one_run": detection_seconds,
                    "percentiles": "NA; one end-to-end timing sample is insufficient"},
        "environment": {
            "python": platform.python_version(), "platform": platform.platform(),
            "cpu_model": platform.processor() or "unavailable", "logical_cpu_count": os.cpu_count(),
            "memory_bytes": None, "gpu": "not measured",
            "libraries": {name: importlib.metadata.version(name)
                          for name in ("numpy", "pandas", "scikit-learn", "SQLAlchemy")},
            "hardware_load_isolated": False,
        },
        "metrics": results,
        "per_attack_type": per_attack,
    }
    (output / "cybersecurity_evaluation.json").write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    with (output / "cybersecurity_metrics.csv").open("w", newline="", encoding="utf-8") as handle:
        fields = ["configuration", *next(iter(results.values())).keys()]
        writer = csv.DictWriter(handle, fieldnames=fields)
        writer.writeheader()
        for name, metrics in results.items():
            writer.writerow({"configuration": name, **metrics})
    return payload


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("dataset", type=Path, help="Path to cybersecurity.csv")
    parser.add_argument("--output", type=Path, default=Path(__file__).parent / "results")
    args = parser.parse_args()
    print(json.dumps(evaluate(args.dataset, args.output), indent=2))


if __name__ == "__main__":
    main()
