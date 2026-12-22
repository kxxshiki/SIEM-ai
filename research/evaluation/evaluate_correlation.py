"""Reproducible RQ2 run through the current SIEM parser, detector and correlator.

Only correlation-eligible events and alerts are persisted in a temporary
SQLite database. Original data files are read-only. IncidentId is retained in
a separate label counter for pairwise scoring and is removed before parsing.
Neo4j uses a newly created, uniquely named database that is dropped on exit.
"""

from __future__ import annotations

import argparse
import csv
import ctypes
import hashlib
import json
import os
import platform
import shutil
import subprocess
import sys
import tempfile
import time
import warnings
from collections import Counter
from datetime import datetime
from pathlib import Path
from statistics import mean, median, pstdev
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[2]
BACKEND = ROOT / "backend"
os.chdir(BACKEND)
sys.path.insert(0, str(BACKEND))
# Never let a runner connect to the application PostgreSQL DB. SQLite is used
# for this isolated, single-process correlation experiment.
os.environ["DATABASE_URL"] = "postgresql+psycopg2://evaluation:disabled@127.0.0.1:1/siem_rq2_isolated"
os.environ["REDIS_ENABLED"] = "false"

from sqlalchemy import create_engine, delete, select  # noqa: E402
from sqlalchemy.orm import Session  # noqa: E402

from app.config import settings  # noqa: E402
from app.db.base import Base  # noqa: E402
from app.graph import graph_client  # noqa: E402
from app.graph.graph_sync_service import sync_batch  # noqa: E402
from app.graph.graph_schema import CONSTRAINTS  # noqa: E402
from app.models.alert import Alert  # noqa: E402
from app.models.correlation_incident import CorrelationIncident, CorrelationIncidentEvidence  # noqa: E402
from app.models.graph_sync_outbox import GraphSyncOutbox  # noqa: E402
from app.models.log_entry import LogEntry  # noqa: E402
from app.models.upload import Upload  # noqa: E402
from app.ml.models.user import User, UserRole  # noqa: E402
from app.services import ml_service, normalization_service, rule_engine_service  # noqa: E402
from app.services.correlation_incident_service import INCIDENT_TYPES, correlate_batch  # noqa: E402
from app.services.log_parser_service import extract_common_fields, iter_file_records  # noqa: E402
from neo4j import GraphDatabase  # noqa: E402

warnings.filterwarnings("ignore", message="Received notification from DBMS server.*")

WINDOWS_EXCLUDED = {
    "incidentid", "incidentgrade", "alertid", "alerttitle", "category",
    "mitretechniques", "evidencerole", "suspicionlevel", "lastverdict",
}
BATCH_SIZE = 2000


def _system_memory_bytes():
    try:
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
        pass
    try:
        import psutil
        return int(psutil.virtual_memory().total)
    except Exception:
        return None


def _hardware():
    gpu = "not reported by nvidia-smi"
    executable = shutil.which("nvidia-smi")
    if executable:
        try:
            result = subprocess.run([executable, "--query-gpu=name", "--format=csv,noheader"],
                                    capture_output=True, text=True, timeout=5, check=True)
            gpu = result.stdout.strip() or "nvidia-smi found; no GPU names returned"
        except Exception:
            gpu = "nvidia-smi query failed"
    return {"platform": platform.platform(), "python": platform.python_version(),
            "cpu_model": platform.processor() or "unavailable", "logical_cpus": os.cpu_count(),
            "memory_bytes": _system_memory_bytes(), "gpu": gpu,
            "load_isolation": "not controlled"}


def _linux_records(path: Path):
    yield from iter_file_records(path, path.name)


def _windows_records(path: Path, gold_counts: Counter):
    # Stream input; IncidentId never enters the parser or detector structures.
    with path.open("r", encoding="utf-8-sig", newline="", errors="replace") as source:
        reader = csv.DictReader(source)
        if not reader.fieldnames or "IncidentId" not in reader.fieldnames:
            raise ValueError("Windows.csv must contain IncidentId for post-hoc grouping agreement.")
        for original in reader:
            incident = (original.get("IncidentId") or "").strip()
            if incident:
                gold_counts[incident] += 1
            safe = {key: value for key, value in original.items()
                    if key and key.strip().lower() not in WINDOWS_EXCLUDED}
            parsed = extract_common_fields(safe, path.name)
            # Ensure only the safe columns can reach text classification or ML.
            parsed["raw_log"] = json.dumps(safe, ensure_ascii=False, sort_keys=True)
            parsed["extra_fields"] = safe
            yield parsed, incident


def _log_from_row(row, log_id, upload_id):
    return LogEntry(id=log_id, upload_id=upload_id, timestamp=row.get("timestamp"),
                    source=row.get("source"), event_type=row.get("event_type"),
                    username=row.get("username"), ip_address=row.get("ip_address"),
                    device=row.get("device"), severity=row.get("severity"),
                    platform=row.get("platform"), country=row.get("country"),
                    raw_log=row.get("raw_log"), source_file=row.get("source_file"))


def _reset_correlation(db):
    db.execute(delete(GraphSyncOutbox).where(GraphSyncOutbox.sync_key.like("alert:%")))
    db.execute(delete(CorrelationIncidentEvidence))
    db.execute(delete(CorrelationIncident))
    db.execute(delete(Alert).where(Alert.rule_name.like("correlation_%")))
    db.commit()


def _pair_counts(gold_counts, predicted_sets, gold_by_row):
    gold_pairs = sum(n * (n - 1) // 2 for n in gold_counts.values())
    pred_pairs = sum(len(rows) * (len(rows) - 1) // 2 for rows in predicted_sets)
    true_pairs = 0
    for rows in predicted_sets:
        labels = Counter(gold_by_row[row] for row in rows if row in gold_by_row and gold_by_row[row])
        true_pairs += sum(n * (n - 1) // 2 for n in labels.values())
    precision = true_pairs / pred_pairs if pred_pairs else None
    recall = true_pairs / gold_pairs if gold_pairs else None
    f1 = (2 * precision * recall / (precision + recall)
          if precision is not None and recall is not None and precision + recall else 0.0
          if gold_pairs else None)
    return {"gold_pairs": gold_pairs, "predicted_pairs": pred_pairs,
            "matching_pairs": true_pairs, "precision": precision, "recall": recall, "f1": f1}


def _neo4j_create_database(name):
    driver = GraphDatabase.driver(settings.NEO4J_URI,
                                  auth=(settings.NEO4J_USER, settings.NEO4J_PASSWORD),
                                  connection_timeout=5)
    driver.verify_connectivity()
    with driver.session(database="system") as admin:
        existing = set(admin.run("SHOW DATABASES YIELD name RETURN name").value())
        if name in existing:
            driver.close()
            raise RuntimeError("Unique RQ2 Neo4j database name unexpectedly already exists.")
        admin.run(f"CREATE DATABASE `{name}` WAIT 60 SECONDS").consume()
    return driver


def _graph_project_and_count(name, driver, db):
    original_database = graph_client.DATABASE
    graph_client.close_driver()
    graph_client.DATABASE = name
    try:
        if not graph_client.check_connectivity(force=True):
            raise RuntimeError("Neo4j test database is not reachable through the configured driver.")
        for statement in CONSTRAINTS:
            if not graph_client.run_write(statement):
                raise RuntimeError("Could not establish isolated graph constraints.")
        incidents = db.scalars(select(CorrelationIncident).where(CorrelationIncident.alert_id.is_not(None))).all()
        if incidents:
            log_ids = set(db.scalars(select(CorrelationIncidentEvidence.log_id).where(
                CorrelationIncidentEvidence.incident_id.in_([i.id for i in incidents]))).all())
            alert_ids = {i.alert_id for i in incidents if i.alert_id is not None}
            logs = {log.id: log for log in db.scalars(select(LogEntry).where(LogEntry.id.in_(log_ids))).all()}
            alerts = {a.id: a for a in db.scalars(select(Alert).where(Alert.id.in_(alert_ids))).all()}
            projected = {}
            for incident in incidents:
                anchor = alerts.get(incident.alert_id)
                for log_id in sorted(db.scalars(select(CorrelationIncidentEvidence.log_id).where(
                        CorrelationIncidentEvidence.incident_id == incident.id)).all()):
                    log = logs.get(log_id)
                    if log is not None:
                        graph_alert = anchor if anchor and anchor.log_id == log.id else None
                        existing = projected.get(log_id)
                        if existing is None or graph_alert is not None:
                            projected[log_id] = (log, graph_alert, db.get(Upload, log.upload_id))
            if projected and not sync_batch(list(projected.values())):
                raise RuntimeError("Neo4j refused the isolated experiment projection.")
        with driver.session(database=name) as session:
            nodes = session.run("MATCH (n) RETURN count(n)").single()[0]
            relationships = session.run("MATCH ()-[r]->() RETURN count(r)").single()[0]
        return {"nodes": nodes, "relationships": relationships,
                "projected_scope": "correlated incident evidence and correlated alerts only"}
    finally:
        graph_client.close_driver()
        graph_client.DATABASE = original_database


def evaluate_one(path: Path, kind: str, repeats: int):
    if not path.is_file():
        raise FileNotFoundError(path)
    gold_counts = Counter()
    tmp = tempfile.NamedTemporaryFile(prefix="siem_rq2_", suffix=".sqlite", delete=False)
    tmp.close()
    sqlite_path = Path(tmp.name)
    engine = create_engine(f"sqlite:///{sqlite_path.as_posix()}")
    graph_db = f"siem-rq2-{uuid4().hex[:12]}"
    graph_driver = None
    graph_client.close_driver()
    old_database = graph_client.DATABASE
    graph_counts = {"status": "not_run", "nodes": None, "relationships": None}
    started_all = time.perf_counter()
    parse_seconds = normalize_seconds = detect_seconds = correlation_seconds = 0.0
    source_records = candidate_count = rule_alert_count = ml_alert_count = 0
    candidate_rows, candidate_ids, gold_by_log = [], [], {}
    try:
        Base.metadata.create_all(engine)
        with Session(engine, expire_on_commit=False) as db:
            user = User(username=f"rq2-{kind}", email=f"rq2-{kind}@example.invalid",
                        hashed_password="unused", role=UserRole.user, status="active")
            db.add(user)
            db.flush()
            upload = Upload(username=user.username, owner_id=user.id, session_id=f"rq2-{kind}",
                            filename=path.name, status="completed")
            db.add(upload)
            db.flush()
            upload_id = upload.id
            records = _linux_records(path) if kind == "linux" else _windows_records(path, gold_counts)
            batch = []
            last_id = 0

            def process_batch(parsed_batch):
                nonlocal last_id, source_records, candidate_count, rule_alert_count, ml_alert_count
                nonlocal parse_seconds, normalize_seconds, detect_seconds, correlation_seconds
                source_records += len(parsed_batch)
                before = time.perf_counter()
                if kind == "windows":
                    parsed_rows = [item[0] for item in parsed_batch]
                    gold_labels = [item[1] for item in parsed_batch]
                else:
                    parsed_rows = parsed_batch
                    gold_labels = [None] * len(parsed_batch)
                rows = [normalization_service.normalize(dict(record)) for record in parsed_rows]
                normalize_seconds += time.perf_counter() - before
                ids = list(range(last_id + 1, last_id + len(rows) + 1))
                last_id += len(rows)
                detect_start = time.perf_counter()
                rule_alerts = rule_engine_service.evaluate_batch(
                    rows, ids, correlation_scope=f"rq2-{kind}", count_thresholds=False,
                    include_incident_events=False)
                flagged = {a["log_id"] for a in rule_alerts}
                incident_ids = {i for row, i in zip(rows, ids) if row.get("event_type") in INCIDENT_TYPES}
                ml_alerts = ml_service.evaluate_batch(rows, ids, skip_ids=flagged | incident_ids)
                detect_seconds += time.perf_counter() - detect_start
                rule_alert_count += len(rule_alerts)
                ml_alert_count += len(ml_alerts)
                candidate_positions = [i for i, row in enumerate(rows)
                                       if row.get("event_type") in INCIDENT_TYPES and row.get("ip_address")]
                save_ids = {ids[i] for i in candidate_positions}
                save_ids.update(a["log_id"] for a in rule_alerts)
                save_ids.update(a["log_id"] for a in ml_alerts)
                db.add_all([_log_from_row(rows[i], ids[i], upload_id)
                            for i in range(len(rows)) if ids[i] in save_ids])
                db.flush()
                for item in rule_alerts + ml_alerts:
                    db.add(Alert(**item, upload_id=upload_id))
                if candidate_positions:
                    c_rows = [rows[i] for i in candidate_positions]
                    c_ids = [ids[i] for i in candidate_positions]
                    candidate_count += len(c_rows)
                    candidate_rows.extend(c_rows)
                    candidate_ids.extend(c_ids)
                    if kind == "windows":
                        gold_by_log.update({ids[i]: gold_labels[i] for i in candidate_positions if gold_labels[i]})
                    corr_start = time.perf_counter()
                    correlate_batch(db, upload_id, c_rows, c_ids)
                    correlation_seconds += time.perf_counter() - corr_start
                db.commit()

            record_iter = iter(records)
            while True:
                parse_started = time.perf_counter()
                try:
                    record = next(record_iter)
                except StopIteration:
                    break
                parse_seconds += time.perf_counter() - parse_started
                batch.append(record)
                if len(batch) >= BATCH_SIZE:
                    process_batch(batch)
                    batch = []
            if batch:
                process_batch(batch)

            incidents = db.scalars(select(CorrelationIncident).where(
                CorrelationIncident.alert_id.is_not(None))).all()
            cluster_sizes = {}
            predicted_clusters = {}
            actual_alerts = db.scalars(select(Alert).where(Alert.rule_name.like("correlation_%"))).all()
            for incident in incidents:
                evidence_ids = db.scalars(select(CorrelationIncidentEvidence.log_id).where(
                    CorrelationIncidentEvidence.incident_id == incident.id)).all()
                n = len(evidence_ids)
                cluster_sizes[incident.id] = n
                predicted_clusters[incident.id] = n
            clusters = len(incidents)
            correlated_after = len(actual_alerts)
            # Event-level comparator: each event at or beyond the configured
            # threshold would have produced its own un-deduplicated alert.
            correlated_before = sum(max(0, size - incident.threshold + 1)
                                    for incident, size in zip(incidents, cluster_sizes.values()))
            baseline_alerts = rule_alert_count + ml_alert_count + correlated_before
            alerts_after = rule_alert_count + ml_alert_count + correlated_after
            reduction = ((baseline_alerts - alerts_after) / baseline_alerts * 100
                         if baseline_alerts else None)
            avg_cluster = correlated_before / clusters if clusters else None

            agreement = None
            if kind == "windows":
                # Group IDs emitted by the correlator; IncidentId was absent
                # from every normalized row. Score exact event-pair overlap.
                pred_sets = []
                for incident in incidents:
                    pred_sets.append(set(db.scalars(select(CorrelationIncidentEvidence.log_id).where(
                        CorrelationIncidentEvidence.incident_id == incident.id)).all()))
                agreement = _pair_counts(gold_counts, pred_sets, gold_by_log)

            benchmark_seconds = []
            for _ in range(repeats):
                _reset_correlation(db)
                t0 = time.perf_counter()
                if candidate_rows:
                    correlate_batch(db, upload_id, candidate_rows, candidate_ids)
                db.commit()
                benchmark_seconds.append(time.perf_counter() - t0)
            # Restore one result after benchmarks so graph projection and
            # counts describe an actual, completed correlator run.
            _reset_correlation(db)
            if candidate_rows:
                correlate_batch(db, upload_id, candidate_rows, candidate_ids)
            db.commit()

            try:
                graph_driver = _neo4j_create_database(graph_db)
                graph_counts = _graph_project_and_count(graph_db, graph_driver, db)
                graph_counts["status"] = "measured"
            except Exception as exc:
                graph_counts = {"status": f"unavailable:{type(exc).__name__}",
                                "nodes": None, "relationships": None}
            finally:
                graph_client.close_driver()
                if graph_driver is not None:
                    try:
                        with graph_driver.session(database="system") as admin:
                            admin.run(f"DROP DATABASE `{graph_db}` IF EXISTS WAIT 60 SECONDS").consume()
                    finally:
                        graph_driver.close()

        elapsed = time.perf_counter() - started_all
        pairwise = agreement or {"gold_pairs": None, "predicted_pairs": None,
                                 "matching_pairs": None, "precision": None,
                                 "recall": None, "f1": None,
                                 "note": "Dataset has no IncidentId pairwise gold labels."}
        return {
            "dataset": path.name, "kind": kind, "dataset_sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
            "dataset_bytes": path.stat().st_size, "records": source_records,
            "correlation_eligible_records": candidate_count,
            "alerts_before_correlation_A": baseline_alerts,
            "alerts_after_correlation": alerts_after,
            "correlated_clusters_C": clusters,
            "alert_reduction_percent": reduction,
            "average_alerts_per_cluster": avg_cluster,
            "correlation_execution_seconds_first_run": correlation_seconds,
            "repeat_count": repeats,
            "repeat_correlation_seconds": benchmark_seconds,
            "repeat_correlation_median_seconds": median(benchmark_seconds),
            "repeat_correlation_mean_seconds": mean(benchmark_seconds),
            "repeat_correlation_population_sd_seconds": pstdev(benchmark_seconds),
            "parse_seconds_accumulated": parse_seconds,
            "normalize_seconds": normalize_seconds,
            "detection_seconds": detect_seconds,
            "end_to_end_rows_per_second": source_records / elapsed if elapsed else None,
            "noncorrelation_rule_alerts": rule_alert_count,
            "noncorrelation_ml_alerts": ml_alert_count,
            "windows_incidentid_pairwise": pairwise,
            "neo4j": graph_counts,
            "hardware": _hardware(),
            "method": {
                "production_parser_and_normalizer": True,
                "production_rule_ml_and_correlation_services": True,
                "incidentid_used_as_correlation_input": False,
                "windows_excluded_fields": sorted(WINDOWS_EXCLUDED) if kind == "windows" else [],
                "alert_A_definition": "non-correlation detector alerts plus event-level threshold-crossing alerts in correlated clusters",
                "graph_scope": "correlated incident evidence and correlated alerts; not every benign/unalerted source row",
                "database": "temporary isolated SQLite file; removed after run",
                "neo4j_database": graph_db,
                "neo4j_cleanup": "drop attempted in finally",
            },
        }
    finally:
        graph_client.close_driver()
        graph_client.DATABASE = old_database
        if graph_driver is not None:
            graph_driver.close()
        engine.dispose()
        try:
            sqlite_path.unlink(missing_ok=True)
        except OSError:
            pass


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--datasets", type=Path, default=ROOT / "datasets")
    parser.add_argument("--output", type=Path, default=Path(__file__).parent / "results")
    parser.add_argument("--repeats", type=int, default=5)
    args = parser.parse_args()
    if args.repeats < 3:
        parser.error("Use at least 3 repetitions for repeatable timing summaries.")
    if not args.datasets.is_absolute():
        args.datasets = ROOT / args.datasets
    if not args.output.is_absolute():
        args.output = ROOT / args.output
    linux = args.datasets / "Linux_2k_log.txt"
    if not linux.exists():
        linux = args.datasets / "Linux_2k.log"
    windows = args.datasets / "Windows.csv"
    results = []
    if linux.exists():
        results.append(evaluate_one(linux, "linux", args.repeats))
    if windows.exists():
        results.append(evaluate_one(windows, "windows", args.repeats))
    if not results:
        raise SystemExit(f"No Linux_2k_log.txt/Linux_2k.log or Windows.csv found in {args.datasets}")
    args.output.mkdir(parents=True, exist_ok=True)
    payload = {"status": "measured", "generated_at_utc": datetime.utcnow().isoformat() + "Z",
               "results": results}
    (args.output / "rq2_correlation_results.json").write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    fields = ["dataset", "dataset_bytes", "records", "correlation_eligible_records",
              "alerts_before_correlation_A", "alerts_after_correlation", "correlated_clusters_C",
              "alert_reduction_percent", "average_alerts_per_cluster",
              "correlation_execution_seconds_first_run", "repeat_count",
              "repeat_correlation_median_seconds", "repeat_correlation_mean_seconds",
              "repeat_correlation_population_sd_seconds", "end_to_end_rows_per_second",
              "windows_incidentid_pairwise_precision", "windows_incidentid_pairwise_recall",
              "windows_incidentid_pairwise_f1", "neo4j_nodes", "neo4j_relationships"]
    with (args.output / "rq2_correlation_results.csv").open("w", newline="", encoding="utf-8") as handle:
        writer = csv.DictWriter(handle, fieldnames=fields)
        writer.writeheader()
        for item in results:
            pair = item["windows_incidentid_pairwise"]
            writer.writerow({"dataset": item["dataset"], "dataset_bytes": item["dataset_bytes"],
                             "records": item["records"],
                             "correlation_eligible_records": item["correlation_eligible_records"],
                             "alerts_before_correlation_A": item["alerts_before_correlation_A"],
                             "alerts_after_correlation": item["alerts_after_correlation"],
                             "correlated_clusters_C": item["correlated_clusters_C"],
                             "alert_reduction_percent": item["alert_reduction_percent"],
                             "average_alerts_per_cluster": item["average_alerts_per_cluster"],
                             "correlation_execution_seconds_first_run": item["correlation_execution_seconds_first_run"],
                             "repeat_count": item["repeat_count"],
                             "repeat_correlation_median_seconds": item["repeat_correlation_median_seconds"],
                             "repeat_correlation_mean_seconds": item["repeat_correlation_mean_seconds"],
                             "repeat_correlation_population_sd_seconds": item["repeat_correlation_population_sd_seconds"],
                             "end_to_end_rows_per_second": item["end_to_end_rows_per_second"],
                             "windows_incidentid_pairwise_precision": pair.get("precision"),
                             "windows_incidentid_pairwise_recall": pair.get("recall"),
                             "windows_incidentid_pairwise_f1": pair.get("f1"),
                             "neo4j_nodes": item["neo4j"].get("nodes"),
                             "neo4j_relationships": item["neo4j"].get("relationships")})
    print(json.dumps(payload, indent=2))


if __name__ == "__main__":
    main()
