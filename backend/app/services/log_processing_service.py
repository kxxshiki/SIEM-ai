
"""
Log Processing Service.

Processes uploaded log files, normalizes records, stores logs, generates
rule-based and ML alerts, and schedules alert investigations.
"""

from datetime import datetime
from io import StringIO
from itertools import islice
import logging
import os
from pathlib import Path
import tempfile
import time
from typing import Any, Sequence

from sqlalchemy import delete, func, insert, select, text, update
from sqlalchemy.orm import Session

from app.core import ttl_cache
from app.db.postgres import SessionLocal
from app.ml.models.audit_log import AuditLog
from app.models.alert import Alert
from app.models.log_entry import LogEntry
from app.models.upload import Upload
from app.models.graph_sync_outbox import GraphSyncOutbox
from app.models.correlation_incident import CorrelationIncident, CorrelationIncidentEvidence
from app.services import ml_service, rule_engine_service
from app.services.rule_engine_service import annotate_behavioral_network_events
from app.services.correlation_incident_service import correlate_batch, INCIDENT_TYPES
from app.services import graph_sync_worker, investigation_worker
from app.services.log_parser_service import iter_file_records
from app.services.normalization_service import normalize, recover_network_fields


logger = logging.getLogger("siem.upload")

BATCH_SIZE = 10_000
INVESTIGATION_BATCH_SIZE = 500
MAX_FILES_PER_BATCH = 20


def process_uploaded_logs_batch(
    upload_jobs: Sequence[tuple[int, str, str, str]],
) -> None:
    """
    Process up to 20 uploaded files sequentially.

    Each job is:
        (upload_id, stored_path, filename, username)

    A failed file does not prevent subsequent files from processing.
    """
    if not upload_jobs:
        logger.warning("Received an empty upload batch")
        return

    if len(upload_jobs) > MAX_FILES_PER_BATCH:
        logger.error(
            "Upload batch has %s files; maximum is %s",
            len(upload_jobs),
            MAX_FILES_PER_BATCH,
        )

        # Mark all supplied jobs as failed instead of leaving them queued.
        for upload_id, stored_path, filename, _ in upload_jobs:
            _mark_upload_failed(
                upload_id,
                f"Batch exceeds the maximum of {MAX_FILES_PER_BATCH} files.",
            )
            logger.error(
                "Rejected upload_id=%s filename=%s: batch limit exceeded",
                upload_id,
                filename,
            )
            try:
                os.remove(stored_path)
            except FileNotFoundError:
                pass
        return

    completed = 0
    failed = 0

    logger.info("Starting upload batch with %s file(s)", len(upload_jobs))

    for index, (
        upload_id,
        stored_path,
        filename,
        username,
    ) in enumerate(upload_jobs, start=1):
        logger.info(
            "Processing file %s/%s: upload_id=%s filename=%s",
            index,
            len(upload_jobs),
            upload_id,
            filename,
        )

        try:
            success = _process_single_upload(
                upload_id=upload_id,
                stored_path=stored_path,
                filename=filename,
                username=username,
            )

            if success:
                completed += 1
            else:
                failed += 1

        except Exception:
            failed += 1
            logger.exception(
                "Unexpected failure for upload_id=%s filename=%s",
                upload_id,
                filename,
            )
            _mark_upload_failed(
                upload_id,
                "Unexpected error during background processing.",
            )

    logger.info(
        "Upload batch finished: total=%s completed=%s failed=%s",
        len(upload_jobs),
        completed,
        failed,
    )


def reprocess_existing_upload(upload_id: int, actor: str) -> None:
    """Rerun detection over stored rows, adding only alerts not already represented."""
    db = SessionLocal()
    new_alert_ids: list[int] = []
    try:
        upload = db.scalar(select(Upload).where(Upload.id == upload_id).with_for_update())
        if upload is None or upload.status != "processing":
            return
        username = upload.username
        last_id = 0
        while batch := db.scalars(select(LogEntry).where(LogEntry.upload_id == upload_id, LogEntry.id > last_id)
                                  .order_by(LogEntry.id).limit(BATCH_SIZE)).all():
            last_id = batch[-1].id
            rows = [{column.name: getattr(log, column.name) for column in LogEntry.__table__.columns} for log in batch]
            for row in rows:
                for key, value in recover_network_fields(row.get("raw_log", "")).items():
                    row.setdefault(key, value)
            annotate_behavioral_network_events(rows)
            for log, row in zip(batch, rows):
                log.event_type = row.get("event_type")
                log.severity = row.get("severity")
            ids = [log.id for log in batch]
            rule_alerts = rule_engine_service.evaluate_batch(rows, ids, correlation_scope=username,
                                                              count_thresholds=False, include_incident_events=False)
            already_flagged = {alert["log_id"] for alert in rule_alerts}
            correlated_ids = correlate_batch(db, upload_id, rows, ids)
            incident_event_ids = {log_id for row, log_id in zip(rows, ids) if row.get("event_type") in INCIDENT_TYPES}
            ml_alerts = ml_service.evaluate_batch(rows, ids, skip_ids=already_flagged | incident_event_ids)
            custom_alerts = rule_engine_service.evaluate_custom_rules(db, rows, ids)
            candidates = rule_alerts + ml_alerts + custom_alerts
            if not candidates and not correlated_ids:
                continue
            existing = set(db.execute(select(Alert.log_id, Alert.alert_type, Alert.rule_name)
                                      .where(Alert.log_id.in_(ids))).all())
            unique = []
            for alert in candidates:
                signature = (alert.get("log_id"), alert.get("alert_type"), alert.get("rule_name"))
                if signature in existing:
                    continue
                existing.add(signature)
                unique.append({**alert, "upload_id": upload_id})
            if unique:
                inserted = db.execute(insert(Alert).returning(Alert.id, Alert.log_id), unique).all()
                new_alert_ids.extend(row.id for row in inserted)
                db.execute(insert(GraphSyncOutbox), [
                    {"sync_key": f"alert:{alert_id}", "log_id": log_id, "alert_id": alert_id}
                    for alert_id, log_id in inserted
                ])
            new_alert_ids.extend(correlated_ids)
            db.commit()
        upload = db.scalar(select(Upload).where(Upload.id == upload_id).with_for_update())
        if upload is None:
            return
        upload.alerts_created = db.scalar(select(func.count(Alert.id)).where(Alert.upload_id == upload_id)) or 0
        upload.status = "completed"
        upload.error_message = None
        db.add(AuditLog(user=actor, action="reprocess_log_upload", target=f"{upload.filename or 'Upload'} [#{upload_id}]"))
        db.commit()
        for start in range(0, len(new_alert_ids), INVESTIGATION_BATCH_SIZE):
            investigation_worker.enqueue(new_alert_ids[start:start + INVESTIGATION_BATCH_SIZE])
        graph_sync_worker.notify()
        ttl_cache.invalidate_prefix("summary:")
        ttl_cache.invalidate_prefix("graph-")
    except Exception:
        db.rollback()
        logger.exception("Reprocessing failed for upload_id=%s", upload_id)
        try:
            upload = db.scalar(select(Upload).where(Upload.id == upload_id).with_for_update())
            if upload and upload.status == "processing":
                upload.status = "completed"
                upload.error_message = "Reprocessing failed. Existing logs and alerts were retained. Retry the action."
                db.add(AuditLog(user=actor, action="reprocess_log_upload_failed", target=f"{upload.filename or 'Upload'} [#{upload_id}]"))
                db.commit()
        except Exception:
            db.rollback()
            logger.exception("Could not record reprocessing failure for upload_id=%s", upload_id)
    finally:
        db.close()


def process_uploaded_logs(
    upload_id: int,
    content_bytes: bytes,
    filename: str,
    username: str,
) -> None:
    """Backward-compatible single-file processing entry point."""
    with tempfile.NamedTemporaryFile(delete=False) as staged:
        staged.write(content_bytes)
        stored_path = staged.name
    _process_single_upload(
        upload_id=upload_id,
        stored_path=stored_path,
        filename=filename,
        username=username,
    )


_LOG_COPY_FIELDS = (
    "timestamp", "source", "event_type", "username", "ip_address", "device",
    "severity", "platform", "country", "raw_log", "source_file",
)
_LOG_COPY_SQL = (
    "COPY log_entries (id, upload_id, " + ", ".join(_LOG_COPY_FIELDS)
    + ", created_at) FROM STDIN WITH (FORMAT csv, NULL '\\N')"
)


def _persist_log_batch(db: Session, upload_id: int, records: list[dict[str, Any]]) -> list[int]:
    if len(records) < 512 or db.get_bind().dialect.driver != "psycopg2":
        ids = list(db.scalars(
            insert(LogEntry).returning(LogEntry.id, sort_by_parameter_order=True),
            [{**row, "upload_id": upload_id} for row in records],
        ))
        db.execute(insert(GraphSyncOutbox), [
            {"sync_key": f"log:{log_id}", "log_id": log_id} for log_id in ids
        ])
        return ids

    # Allocate IDs in input order so detection still sees the exact source row
    # for every alert. The COPY and projection jobs share the ORM transaction.
    ids = list(db.scalars(text("""
        SELECT nextval(pg_get_serial_sequence('log_entries', 'id'))
        FROM generate_series(1, :count)
    """), {"count": len(records)}))
    now = datetime.utcnow()

    def cell(value):
        if value is None:
            return r"\N"
        return '"' + str(value).replace('"', '""') + '"'

    with StringIO() as buffer:
        for log_id, record in zip(ids, records, strict=True):
            values = (log_id, upload_id, *(record.get(key) for key in _LOG_COPY_FIELDS), now)
            buffer.write(",".join(cell(value) for value in values) + "\n")
        buffer.seek(0)
        with db.connection().connection.driver_connection.cursor() as cursor:
            cursor.copy_expert(_LOG_COPY_SQL, buffer)
    db.execute(text("""
        INSERT INTO graph_sync_outbox (sync_key, log_id, next_attempt_at, created_at)
        SELECT 'log:' || id, id, :created_at, :created_at
        FROM unnest(CAST(:ids AS integer[])) AS source(id)
    """), {"ids": ids, "created_at": now})
    return ids


def _process_single_upload(
    upload_id: int,
    stored_path: str,
    filename: str,
    username: str,
) -> bool:
    """Parse, normalize, store, and detect threats for one uploaded file."""
    db: Session = SessionLocal()

    saved = 0
    failed = 0
    alerts_created = 0
    total_parsed = 0
    investigation_ids: list[int] = []
    owns_staged_file = True
    completed = False
    records = None

    try:
        upload = (
            db.query(Upload)
            .filter(Upload.id == upload_id)
            .first()
        )

        if upload is None:
            logger.error("Upload record %s was not found", upload_id)
            return False

        correlation_scope = upload.username
        claimed = db.execute(
            update(Upload)
            .where(Upload.id == upload_id, Upload.status == "queued")
            .values(status="processing", error_message=None)
        ).rowcount
        db.commit()
        if claimed != 1:
            owns_staged_file = False
            logger.info("Upload %s was already claimed by another worker", upload_id)
            return False

        parse_started = time.perf_counter()
        records = iter_file_records(Path(stored_path), filename)
        while True:
            batch_start = time.perf_counter()
            parsed_batch = list(islice(records, BATCH_SIZE))
            if not parsed_batch:
                break
            parse_batch_seconds = time.perf_counter() - batch_start
            total_parsed += len(parsed_batch)
            normalize_start = time.perf_counter()

            normalized_batch: list[dict[str, Any]] = []

            for parsed in parsed_batch:
                try:
                    parsed = dict(parsed)
                    parsed["source_file"] = parsed.get("source_file") or filename
                    normalized = normalize(parsed)

                    if not normalized:
                        failed += 1
                        continue

                    normalized_batch.append(normalized)

                except Exception:
                    failed += 1
                    logger.debug(
                        "Normalization failed for upload_id=%s",
                        upload_id,
                        exc_info=True,
                    )

            normalize_seconds = time.perf_counter() - normalize_start
            if normalized_batch:
                annotate_behavioral_network_events(normalized_batch)
                persist_start = time.perf_counter()
                log_ids = _persist_log_batch(db, upload_id, normalized_batch)
                if len(log_ids) != len(normalized_batch):
                    raise RuntimeError("Database returned an unexpected number of log IDs")
                db.commit()
                persist_seconds = time.perf_counter() - persist_start

                saved += len(log_ids)

                # Rule-based detection.
                rule_started = time.perf_counter()
                rule_alerts = rule_engine_service.evaluate_batch(
                    normalized_batch,
                    log_ids,
                    correlation_scope=correlation_scope,
                    include_incident_events=False,
                )
                rule_seconds = time.perf_counter() - rule_started

                already_flagged = {
                    alert["log_id"]
                    for alert in rule_alerts
                }
                correlated_ids = correlate_batch(db, upload_id, normalized_batch, log_ids)
                incident_event_ids = {
                    log_id for row, log_id in zip(normalized_batch, log_ids)
                    if row.get("event_type") in INCIDENT_TYPES
                }

                # ML detection only for logs without a rule-based alert.
                ml_started = time.perf_counter()
                ml_alerts = ml_service.evaluate_batch(
                    normalized_batch,
                    log_ids,
                    skip_ids=already_flagged | incident_event_ids,
                )
                ml_seconds = time.perf_counter() - ml_started

                custom_alerts = rule_engine_service.evaluate_custom_rules(db, normalized_batch, log_ids)
                all_alerts = rule_alerts + ml_alerts + custom_alerts
                logger.info(
                    "Detection timing upload_id=%s batch_rows=%s "
                    "parse_seconds=%.3f normalize_seconds=%.3f postgres_seconds=%.3f "
                    "rule_seconds=%.3f ml_seconds=%.3f",
                    upload_id, len(normalized_batch), parse_batch_seconds, normalize_seconds,
                    persist_seconds, rule_seconds, ml_seconds,
                )

                # Validate alert-to-log references before insertion.
                valid_log_ids = set(log_ids)

                for alert in all_alerts:
                    if alert.get("log_id") not in valid_log_ids:
                        raise ValueError(
                            "Generated alert references a log outside "
                            f"the current batch: {alert.get('log_id')!r}"
                        )

                if all_alerts:
                    inserted_alerts = db.execute(
                        insert(Alert).returning(Alert.id, Alert.log_id),
                        [
                            {**alert, "upload_id": upload_id}
                            for alert in all_alerts
                        ],
                    )

                    alert_rows = list(inserted_alerts)
                    alert_ids = [result[0] for result in alert_rows]
                    db.execute(insert(GraphSyncOutbox), [
                        {"sync_key": f"alert:{alert_id}", "log_id": log_id, "alert_id": alert_id}
                        for alert_id, log_id in alert_rows
                    ])

                    alerts_created += len(alert_ids)
                    investigation_ids.extend(alert_ids)
                if correlated_ids:
                    alerts_created += len(correlated_ids)
                    investigation_ids.extend(correlated_ids)

            # Persist progress even if every row in this batch failed
            # normalization.
            db.execute(
                update(Upload)
                .where(Upload.id == upload_id)
                .values(
                    logs_parsed=saved,
                    logs_failed=failed,
                    alerts_created=alerts_created,
                )
            )

            db.commit()

            try:
                ttl_cache.invalidate_prefix("summary:")
            except Exception:
                logger.warning(
                    "Could not invalidate summary cache for upload_id=%s",
                    upload_id,
                    exc_info=True,
                )

            logger.info(
                "Upload %s progress: processed=%s saved=%s failed=%s alerts=%s elapsed=%.3fs",
                upload_id, total_parsed, saved, failed, alerts_created, time.perf_counter() - parse_started,
            )

        if total_parsed == 0:
            raise ValueError("No parseable log records were found in this file.")
        if saved == 0:
            raise ValueError(
                "No valid log records could be normalized and saved."
            )

        # Record successful ingestion.
        db.add(
            AuditLog(
                user=username,
                action="upload_logs",
                target=filename,
            )
        )

        db.execute(
            update(Upload)
            .where(Upload.id == upload_id)
            .values(
                status="completed",
                error_message=None,
                staging_path=None,
                logs_parsed=saved,
                logs_failed=failed,
                alerts_created=alerts_created,
            )
        )

        db.commit()
        completed = True

        graph_sync_worker.notify()
        try:
            ttl_cache.invalidate_prefix("summary:")
        except Exception:
            logger.warning(
                "Could not invalidate summary cache after completion "
                "for upload_id=%s",
                upload_id,
                exc_info=True,
            )

        # Schedule investigations after the ingestion transaction commits.
        for batch_number, start in enumerate(
            range(0, len(investigation_ids), INVESTIGATION_BATCH_SIZE),
            start=1,
        ):
            alert_batch = investigation_ids[
                start:start + INVESTIGATION_BATCH_SIZE
            ]

            investigation_worker.enqueue(alert_batch)

        logger.info(
            "UPLOAD COMPLETE upload_id=%s filename=%s "
            "parsed=%s saved=%s failed=%s alerts=%s",
            upload_id,
            filename,
            total_parsed,
            saved,
            failed,
            alerts_created,
        )

        return True

    except Exception as exc:
        db.rollback()
        if completed:
            logger.exception("Post-processing scheduling failed for completed upload_id=%s", upload_id)
            return True

        logger.exception(
            "Background processing failed for upload_id=%s filename=%s",
            upload_id,
            filename,
        )

        # Remove all committed logs and alerts associated with this upload.
        try:
            incident_ids = select(CorrelationIncidentEvidence.incident_id).join(
                LogEntry, LogEntry.id == CorrelationIncidentEvidence.log_id,
            ).where(LogEntry.upload_id == upload_id)
            correlated_alerts = select(CorrelationIncident.alert_id).where(
                CorrelationIncident.id.in_(incident_ids), CorrelationIncident.alert_id.is_not(None),
            )
            db.execute(delete(Alert).where(Alert.id.in_(correlated_alerts)))
            db.execute(delete(CorrelationIncident).where(CorrelationIncident.id.in_(incident_ids)))
            db.execute(
                delete(Alert).where(
                    (Alert.upload_id == upload_id)
                    | Alert.log_id.in_(
                        select(LogEntry.id).where(
                            LogEntry.upload_id == upload_id
                        )
                    )
                )
            )

            db.execute(
                delete(LogEntry).where(
                    LogEntry.upload_id == upload_id
                )
            )

            db.execute(
                update(Upload)
                .where(Upload.id == upload_id)
                .values(
                    status="failed",
                    staging_path=None,
                    logs_parsed=0,
                    logs_failed=failed,
                    alerts_created=0,
                    error_message=str(exc)[:2000],
                )
            )

            db.commit()

            try:
                ttl_cache.invalidate_prefix("summary:")
            except Exception:
                logger.warning(
                    "Could not invalidate summary cache after failure",
                    exc_info=True,
                )

        except Exception:
            db.rollback()
            logger.exception(
                "Could not clean up failed upload_id=%s",
                upload_id,
            )
            _mark_upload_failed(
                upload_id,
                str(exc)[:2000],
                logs_failed=failed,
            )

        return False

    finally:
        if records is not None:
            records.close()
        db.close()
        if owns_staged_file:
            try:
                Path(stored_path).unlink(missing_ok=True)
            except OSError:
                logger.warning("Could not remove staged upload %s", stored_path)


def _mark_upload_failed(
    upload_id: int,
    error_message: str,
    logs_failed: int = 0,
) -> None:
    """Best-effort update for an upload that could not be processed."""
    db: Session = SessionLocal()

    try:
        db.execute(
            update(Upload)
            .where(Upload.id == upload_id)
            .values(
                status="failed",
                staging_path=None,
                error_message=error_message[:2000],
                logs_failed=logs_failed,
            )
        )
        db.commit()
    except Exception:
        db.rollback()
        logger.exception(
            "Could not mark upload_id=%s as failed",
            upload_id,
        )
    finally:
        db.close()


