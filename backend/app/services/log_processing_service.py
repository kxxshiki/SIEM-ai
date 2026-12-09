
"""
Log Processing Service.

Processes uploaded log files, normalizes records, stores logs, generates
rule-based and ML alerts, and schedules alert investigations.
"""

import logging
import os
from pathlib import Path
import tempfile
import time
from typing import Any, Sequence

from sqlalchemy import delete, insert, select, update
from sqlalchemy.orm import Session

from app.core import ttl_cache
from app.db.postgres import SessionLocal
from app.ml.models.audit_log import AuditLog
from app.models.alert import Alert
from app.models.log_entry import LogEntry
from app.models.upload import Upload
from app.models.graph_sync_outbox import GraphSyncOutbox
from app.services import ml_service, rule_engine_service
from app.services import investigation_worker
from app.services.log_parser_service import parse_file_content
from app.services.normalization_service import normalize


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

    try:
        upload = (
            db.query(Upload)
            .filter(Upload.id == upload_id)
            .first()
        )

        if upload is None:
            logger.error("Upload record %s was not found", upload_id)
            return False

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

        # Read from the staged file after acknowledgement, keeping request
        # handling independent of parsing and detection work.
        content_bytes = Path(stored_path).read_bytes()

        try:
            content = content_bytes.decode("utf-8-sig")
        except UnicodeDecodeError:
            content = content_bytes.decode("latin-1")

        # Parse the file.
        parse_started = time.perf_counter()
        parsed_lines = parse_file_content(content, filename)
        parse_seconds = time.perf_counter() - parse_started
        total_parsed = len(parsed_lines)

        if not parsed_lines:
            raise ValueError(
                "No parseable log records were found in this file."
            )

        logger.info(
            "Parsed %s records from upload_id=%s filename=%s",
            total_parsed,
            upload_id,
            filename,
        )

        # Normalize and persist records in batches.
        for batch_start in range(0, total_parsed, BATCH_SIZE):
            parsed_batch = parsed_lines[
                batch_start:batch_start + BATCH_SIZE
            ]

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

            if normalized_batch:
                # Keep returned IDs aligned with the inserted row order.
                inserted_logs = db.execute(
                    insert(LogEntry).returning(
                        LogEntry.id,
                        sort_by_parameter_order=True,
                    ),
                    [
                        {**row, "upload_id": upload_id}
                        for row in normalized_batch
                    ],
                )

                log_ids = [result[0] for result in inserted_logs]

                if len(log_ids) != len(normalized_batch):
                    raise RuntimeError(
                        "Database returned an unexpected number of log IDs"
                    )

                # Release the connection while CPU-bound detection runs.
                db.commit()

                db.add_all([
                    GraphSyncOutbox(sync_key=f"log:{log_id}", log_id=log_id)
                    for log_id in log_ids
                ])

                saved += len(log_ids)

                # Rule-based detection.
                rule_started = time.perf_counter()
                rule_alerts = rule_engine_service.evaluate_batch(
                    normalized_batch,
                    log_ids,
                    correlation_scope=upload.username,
                )
                rule_seconds = time.perf_counter() - rule_started

                already_flagged = {
                    alert["log_id"]
                    for alert in rule_alerts
                }

                # ML detection only for logs without a rule-based alert.
                ml_started = time.perf_counter()
                ml_alerts = ml_service.evaluate_batch(
                    normalized_batch,
                    log_ids,
                    skip_ids=already_flagged,
                )
                ml_seconds = time.perf_counter() - ml_started

                custom_alerts = rule_engine_service.evaluate_custom_rules(db, normalized_batch, log_ids)
                all_alerts = rule_alerts + ml_alerts + custom_alerts
                logger.info(
                    "Detection timing upload_id=%s batch_rows=%s "
                    "rule_seconds=%.3f ml_seconds=%.3f",
                    upload_id,
                    len(normalized_batch),
                    rule_seconds,
                    ml_seconds,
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
                    db.add_all([
                        GraphSyncOutbox(sync_key=f"alert:{alert_id}", log_id=log_id, alert_id=alert_id)
                        for alert_id, log_id in alert_rows
                    ])

                    alerts_created += len(alert_ids)
                    investigation_ids.extend(alert_ids)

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
                "Upload %s progress: processed=%s/%s saved=%s "
                "failed=%s alerts=%s parse_seconds=%.3f",
                upload_id,
                min(batch_start + BATCH_SIZE, total_parsed),
                total_parsed,
                saved,
                failed,
                alerts_created,
                parse_seconds if batch_start == 0 else 0.0,
            )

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

        logger.exception(
            "Background processing failed for upload_id=%s filename=%s",
            upload_id,
            filename,
        )

        # Remove all committed logs and alerts associated with this upload.
        try:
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


