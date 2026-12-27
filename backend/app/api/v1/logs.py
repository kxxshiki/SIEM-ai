import hashlib
import logging
import os
import shutil
import tempfile
import threading
import time
from datetime import date, datetime, timedelta, timezone
from uuid import uuid4
from pathlib import Path, PurePath
from typing import Annotated, Any, Dict, List

from fastapi import (
    APIRouter,
    BackgroundTasks,
    Depends,
    File,
    Form,
    HTTPException,
    Query,
    Response,
    UploadFile,
)
from fastapi.responses import JSONResponse
from sqlalchemy import delete, func, insert, literal_column, or_, select, text, tuple_, union
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.orm import Session

from app.api.deps import get_db, get_current_user
from app.config import settings
from app.core import ttl_cache
from app.core.scope import DataScope, TimeBasis, Timeline, build_timeline_scope, get_data_scope, get_previous_session, get_timeline_scope, timeline_filters, upload_owner
from app.core.security import get_access_session_id, get_session_started
from app.core.security import require_admin
from app.core.time_range import TimeRange, range_start
from app.models.log_entry import LogEntry
from app.models.alert import Alert
from app.models.upload import Upload, UploadFingerprint
from app.models.graph_sync_outbox import GraphSyncOutbox
from app.models.correlation_incident import CorrelationIncident, CorrelationIncidentEvidence
from app.ml.models.audit_log import AuditLog
from app.ml.models.user import User, UserRole
from app.schemas.log import LogListResponse, UploadHistoryItem
from app.services.log_parser_service import parse_file_content
from app.services.log_processing_service import MAX_FILES_PER_BATCH
from app.services.normalization_service import normalize
from app.services import rule_engine_service, ml_service, upload_worker, graph_sync_worker, log_processing_service
from app.services.correlation_incident_service import correlate_batch, INCIDENT_TYPES
from app.services.notifications import register_batch
from app.services.alert_investigation_service import investigate_alerts_batch

router = APIRouter(prefix="/logs", tags=["Logs"])
logger = logging.getLogger("siem.upload")

LOG_BATCH_SIZE = 10000
INVESTIGATION_BATCH_SIZE = 500
ALLOWED_EXTENSIONS = (".csv", ".json", ".jsonl", ".txt", ".log", ".syslog")
MAX_UPLOAD_BATCH_BYTES = 256 * 1024 * 1024
_staging_lock = threading.Lock()
_staging_reservations = 0


def _decode_file(content_bytes: bytes) -> str:
    try:
        return content_bytes.decode("utf-8-sig")
    except UnicodeDecodeError:
        return content_bytes.decode("latin-1")


def _log_entry_mapping(event: Dict[str, Any]) -> Dict[str, Any]:
    """Keep only fields defined by the current SQLAlchemy LogEntry model."""
    allowed_columns = {column.name for column in LogEntry.__table__.columns}
    return {key: value for key, value in event.items() if key in allowed_columns}


def _process_normalized_events(
    events: List[Dict[str, Any]],
    db: Session,
    background_tasks: BackgroundTasks,
    upload_id: int,
    owner: str,
) -> Dict[str, int]:
    """Persist a batch and run the existing Rule/ML/alert pipeline."""
    saved = 0
    alerts_created = 0

    for batch_start in range(0, len(events), LOG_BATCH_SIZE):
        event_batch = events[batch_start:batch_start + LOG_BATCH_SIZE]
        db_batch = [
            {**_log_entry_mapping(event), "upload_id": upload_id}
            for event in event_batch
        ]

        try:
            result = db.execute(
                insert(LogEntry).returning(LogEntry.id, sort_by_parameter_order=True),
                db_batch,
            )
            log_ids = [row[0] for row in result]
            db.add_all([
                GraphSyncOutbox(sync_key=f"log:{log_id}", log_id=log_id)
                for log_id in log_ids
            ])

            rule_alerts = rule_engine_service.evaluate_batch(
                event_batch, log_ids, correlation_scope=owner, include_incident_events=False,
            )
            already_flagged = {
                alert["log_id"]
                for alert in rule_alerts
                if "log_id" in alert
            }
            correlated_ids = correlate_batch(db, upload_id, event_batch, log_ids)
            incident_event_ids = {
                log_id for event, log_id in zip(event_batch, log_ids)
                if event.get("event_type") in INCIDENT_TYPES
            }
            ml_alerts = ml_service.evaluate_batch(
                event_batch,
                log_ids,
                skip_ids=already_flagged | incident_event_ids,
            )

            custom_alerts = rule_engine_service.evaluate_custom_rules(db, event_batch, log_ids)
            all_alerts = [
                {**alert, "upload_id": upload_id}
                for alert in rule_alerts + ml_alerts + custom_alerts
            ]
            new_alert_ids = list(correlated_ids)
            if all_alerts:
                result = db.execute(
                    insert(Alert).returning(Alert.id, Alert.log_id),
                    all_alerts,
                )
                alert_rows = list(result)
                new_alert_ids.extend(row[0] for row in alert_rows)
                db.add_all([
                    GraphSyncOutbox(sync_key=f"alert:{alert_id}", log_id=log_id, alert_id=alert_id)
                    for alert_id, log_id in alert_rows
                ])
            db.commit()
            saved += len(log_ids)
            alerts_created += len(new_alert_ids)

            for start in range(0, len(new_alert_ids), INVESTIGATION_BATCH_SIZE):
                background_tasks.add_task(
                    investigate_alerts_batch,
                    new_alert_ids[start:start + INVESTIGATION_BATCH_SIZE],
                )

        except Exception:
            db.rollback()
            logger.exception(
                "Failed processing normalized batch starting at index %s",
                batch_start,
            )
            raise

    return {"logs_saved": saved, "alerts_created": alerts_created}


def _claim_upload(db: Session, user_id: int, upload: Upload, digest: str) -> bool:
    fingerprint = pg_insert(UploadFingerprint).values(
        user_id=user_id, format=PurePath(upload.filename).suffix.lower(),
        digest=digest, upload_id=upload.id,
    )
    return db.execute(_fingerprint_claim(fingerprint)).scalar_one_or_none() is not None


def _fingerprint_claim(fingerprint, retry_failed: bool = True,
                   session_id: str | None = None):
    if not retry_failed:
        return fingerprint.on_conflict_do_nothing().returning(UploadFingerprint.upload_id)
    return fingerprint.on_conflict_do_update(
        index_elements=[UploadFingerprint.user_id, UploadFingerprint.format, UploadFingerprint.digest],
        set_={"upload_id": fingerprint.excluded.upload_id},
        where=select(Upload.id).where(
            Upload.id == literal_column("upload_fingerprints.upload_id"), Upload.status == "failed"
        ).exists(),
    ).returning(UploadFingerprint.upload_id)


@router.post("/admin/upload", status_code=202)
def queue_admin_upload(
    background_tasks: BackgroundTasks,
    file: Annotated[UploadFile, File()],
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    """Stage an admin upload and acknowledge it before parsing."""
    result = _queue_uploads([file], db, admin, background_tasks)[0]
    if result["status"] == "failed":
        raise HTTPException(400, result["message"])
    return result


@router.post("/upload/batch", status_code=202)
def queue_log_batch(
    background_tasks: BackgroundTasks,
    files: Annotated[list[UploadFile], File()],
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
    retry_failed: Annotated[bool, Form()] = True,
    session_id: str | None = Depends(get_access_session_id),
):
    """Accept up to 20 files in one request and process them in the background."""
    if not 1 <= len(files) <= MAX_FILES_PER_BATCH:
        raise HTTPException(400, f"Select between 1 and {MAX_FILES_PER_BATCH} files.")
    return {"file_results": _queue_uploads(files, db, user, background_tasks, retry_failed, session_id)}


def _queue_uploads(files: list[UploadFile], db: Session, user: User, background_tasks: BackgroundTasks, retry_failed: bool = True,
                   session_id: str | None = None):
    global _staging_reservations
    started = time.perf_counter()
    staging_dir = Path(settings.UPLOAD_STAGING_DIR).resolve()
    cleanup_paths: set[str] = set()
    candidates = {}
    results: list[dict[str, Any]] = []
    jobs = []
    owner = user.username
    session_id = session_id
    bytes_read = 0
    fingerprint_results = []
    reserved_bytes = 0

    if sum(file.size or 0 for file in files) > MAX_UPLOAD_BATCH_BYTES:
        raise HTTPException(413, "Upload requests can contain up to 256 MiB.")

    try:
        if _database_upload_budget_reached(db):
            raise HTTPException(507, "Database storage is temporarily unavailable for new uploads.")
        staging_dir.mkdir(parents=True, exist_ok=True)
        incoming = sum(file.size if file.size is not None else MAX_UPLOAD_BATCH_BYTES for file in files)
        incoming = min(incoming, MAX_UPLOAD_BATCH_BYTES)
        with _staging_lock:
            staged_bytes = 0
            with os.scandir(staging_dir) as entries:
                for entry in entries:
                    try:
                        if entry.is_file(follow_symlinks=False):
                            staged_bytes += entry.stat(follow_symlinks=False).st_size
                    except FileNotFoundError:
                        continue  # The upload worker finished and removed its payload.
            free_bytes = shutil.disk_usage(staging_dir).free
            requested = _staging_reservations + incoming
            if staged_bytes + requested > settings.UPLOAD_STAGING_MAX_BYTES or (
                free_bytes - requested < settings.UPLOAD_MIN_FREE_BYTES
            ):
                logger.warning("Upload staging storage limit reached (staged=%s, free=%s bytes)", staged_bytes, free_bytes)
                raise HTTPException(507, "Upload storage is temporarily unavailable. Try again after pending uploads finish.")
            reserved_bytes = incoming
            _staging_reservations += reserved_bytes
        for file in files:
            filename = file.filename or "unnamed_file"
            result = {"filename": filename, "upload_id": 0, "logs_parsed": 0, "logs_failed": 0,
                      "alerts_created": 0, "status": "failed", "message": "Unsupported file format."}
            results.append(result)
            if not filename.lower().endswith(ALLOWED_EXTENSIONS):
                continue

            digest = hashlib.sha256()
            size = 0
            with tempfile.NamedTemporaryFile(dir=staging_dir, prefix="siem-upload-", suffix=".stage", delete=False) as staged:
                path = staged.name
                cleanup_paths.add(path)
                while chunk := file.file.read(1024 * 1024):
                    bytes_read += len(chunk)
                    if bytes_read > MAX_UPLOAD_BATCH_BYTES:
                        raise HTTPException(413, "Upload requests can contain up to 256 MiB.")
                    staged.write(chunk)
                    digest.update(chunk)
                    size += len(chunk)
            if not size:
                result["message"] = "File is empty."
                continue

            result.update(status="duplicate", message="This exact file is already uploaded or being processed.")
            key = (PurePath(filename).suffix.lower(), digest.hexdigest())
            fingerprint_results.append((key, result))
            if key not in candidates:
                candidates[key] = (result, dict(username=owner, owner_id=user.id, session_id=session_id,
                                                filename=filename, size_bytes=size,
                                                status="queued", staging_path=path))

        if candidates:
            # Claim overlapping fingerprints in a consistent order across requests.
            ordered = sorted(candidates.items())
            rows = [row for _, (_, row) in ordered]
            staged_at = time.perf_counter()
            ids_by_path = {
                path: upload_id for upload_id, path in db.execute(
                    insert(Upload).values(rows).returning(Upload.id, Upload.staging_path)
                )
            }
            upload_ids = [ids_by_path[row["staging_path"]] for row in rows]
            claim = pg_insert(UploadFingerprint).values([
                dict(user_id=user.id, format=key[0], digest=key[1], upload_id=upload_id)
                for (key, _), upload_id in zip(ordered, upload_ids)
            ])
            accepted = set(db.scalars(_fingerprint_claim(claim, retry_failed)).all())
            rejected = set(upload_ids) - accepted
            if rejected:
                db.execute(delete(Upload).where(Upload.id.in_(rejected)))
            for (_, (result, row)), upload_id in zip(ordered, upload_ids):
                if upload_id in accepted:
                    result.update(upload_id=upload_id, size_bytes=row["size_bytes"], status="queued",
                                  message="Processing continues in the background.")
                    jobs.append((upload_id, row["staging_path"], row["filename"], owner))
            # A browser refresh may replay a request whose response was lost.
            # Return the existing upload ID so the client can resume monitoring it.
            duplicates = [(key, result) for key, result in fingerprint_results if result["status"] == "duplicate"]
            if duplicates:
                existing = {
                    (format, digest): upload for format, digest, upload in db.execute(
                        select(UploadFingerprint.format, UploadFingerprint.digest, Upload)
                        .join(Upload, Upload.id == UploadFingerprint.upload_id)
                        .where(UploadFingerprint.user_id == user.id,
                               tuple_(UploadFingerprint.format, UploadFingerprint.digest).in_({key for key, _ in duplicates}))
                    )
                }
                for key, result in duplicates:
                    upload = existing.get(key)
                    if upload:
                        result["upload_id"] = upload.id
                        result["duplicate_upload"] = {
                            "id": upload.id, "filename": upload.filename, "size_bytes": upload.size_bytes,
                            "created_at": upload.created_at, "status": upload.status,
                        }
            logger.info("Staged upload batch files=%s queued=%s staging=%.3fs database=%.3fs",
                        len(files), len(jobs), staged_at - started, time.perf_counter() - staged_at)
        register_batch(db, user, [job[0] for job in jobs], sum(result["status"] == "failed" for result in results),
                       session_id=session_id)
        db.commit()
        if jobs:
            cleanup_paths.difference_update(path for _, path, _, _ in jobs)
            background_tasks.add_task(upload_worker.enqueue, jobs)
        return results
    finally:
        for path in cleanup_paths:
            try:
                os.unlink(path)
            except OSError:
                logger.exception("Could not remove an unqueued upload from staging")
        with _staging_lock:
            _staging_reservations -= reserved_bytes


def _database_upload_budget_reached(db: Session) -> bool:
    def usage():
        database = db.scalar(text("SELECT pg_database_size(current_database())")) if settings.POSTGRES_UPLOAD_BUDGET_BYTES else 0
        wal = db.scalar(text("SELECT COALESCE(sum(size), 0) FROM pg_ls_waldir()")) if settings.POSTGRES_WAL_BUDGET_BYTES else 0
        return database, wal

    if not (settings.POSTGRES_UPLOAD_BUDGET_BYTES or settings.POSTGRES_WAL_BUDGET_BYTES):
        return False
    database, wal = ttl_cache.cached("upload-database-disk-usage", 5, usage)
    for label, used, limit in (
        ("database including indexes", database, settings.POSTGRES_UPLOAD_BUDGET_BYTES),
        ("WAL", wal, settings.POSTGRES_WAL_BUDGET_BYTES),
    ):
        if limit and used >= limit:
            logger.warning("PostgreSQL upload budget reached for %s (%s/%s bytes)", label, used, limit)
            return True
    return False


@router.post("/upload")
async def upload_logs(
    background_tasks: BackgroundTasks,
    files: Annotated[
        List[UploadFile] | None,
        File(description="Select one or more log files to upload."),
    ] = None,
    single_file: Annotated[
        UploadFile | None,
        File(alias="file", description="Select one log file to upload."),
    ] = None,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    session_id: str | None = Depends(get_access_session_id),
):
    """Upload one or multiple log files."""
    files = [*(files or []), *([single_file] if single_file is not None else [])]
    if not files:
        raise HTTPException(
            status_code=400,
            detail="Please upload at least one log file.",
        )
    if _database_upload_budget_reached(db):
        raise HTTPException(507, "Database storage is temporarily unavailable for new uploads.")

    started_at = time.perf_counter()
    file_results = []
    errors = []
    total_parsed = 0
    total_saved = 0
    total_failed = 0
    total_alerts = 0

    for uploaded_file in files:
        filename = uploaded_file.filename or "unnamed_file"
        file_started_at = time.perf_counter()
        parsed_count = 0
        normalization_failures = 0
        upload: Upload | None = None

        try:
            if not filename.lower().endswith(ALLOWED_EXTENSIONS):
                upload = Upload(
                    username=current_user.username, owner_id=current_user.id, session_id=session_id,
                    filename=filename,
                    size_bytes=uploaded_file.size,
                    status="failed",
                    error_message="Unsupported file format.",
                )
                db.add(upload)
                db.commit()
                db.refresh(upload)
                file_results.append({
                    "upload_id": upload.id,
                    "filename": filename,
                    "status": "failed",
                    "logs_parsed": 0,
                    "logs_saved": 0,
                    "logs_failed": 0,
                    "alerts_created": 0,
                    "error": (
                        "Unsupported file format. Supported: "
                        "CSV, JSON, JSONL, TXT, LOG, SYSLOG."
                    ),
                })
                total_failed += 1
                continue

            content_bytes = await uploaded_file.read()
            upload = Upload(
                username=current_user.username, owner_id=current_user.id, session_id=session_id,
                filename=filename,
                size_bytes=len(content_bytes),
                status="processing",
            )
            db.add(upload)
            db.flush()
            if not _claim_upload(db, current_user.id, upload, hashlib.sha256(content_bytes).hexdigest()):
                db.rollback()
                file_results.append({
                    "filename": filename, "status": "duplicate", "logs_parsed": 0,
                    "logs_saved": 0, "logs_failed": 0, "alerts_created": 0,
                    "error": "This exact file is already uploaded or is being processed.",
                })
                continue
            db.commit()
            db.refresh(upload)

            if not content_bytes:
                upload.status = "failed"
                upload.error_message = "File is empty."
                db.commit()
                file_results.append({
                    "upload_id": upload.id,
                    "filename": filename,
                    "status": "failed",
                    "logs_parsed": 0,
                    "logs_saved": 0,
                    "logs_failed": 0,
                    "alerts_created": 0,
                    "error": "File is empty.",
                })
                total_failed += 1
                continue

            content = _decode_file(content_bytes)
            parse_started = time.perf_counter()
            parsed_records = parse_file_content(content, filename)
            parse_seconds = time.perf_counter() - parse_started

            if not parsed_records:
                upload.status = "failed"
                upload.error_message = "No parseable log records found."
                db.commit()
                file_results.append({
                    "upload_id": upload.id,
                    "filename": filename,
                    "status": "failed",
                    "logs_parsed": 0,
                    "logs_saved": 0,
                    "logs_failed": 0,
                    "alerts_created": 0,
                    "parse_seconds": round(parse_seconds, 3),
                    "error": "No parseable log records found.",
                })
                total_failed += 1
                continue

            parsed_count = len(parsed_records)
            total_parsed += parsed_count
            normalized_events = []

            for record in parsed_records:
                try:
                    record = dict(record)
                    record["source_file"] = record.get("source_file") or filename
                    normalized_events.append(normalize(record))
                except Exception:
                    normalization_failures += 1
                    logger.exception(
                        "Failed to normalize a record from %s",
                        filename,
                    )

            if not normalized_events:
                upload.status = "failed"
                upload.logs_parsed = parsed_count
                upload.logs_failed = parsed_count
                upload.error_message = "No valid logs could be normalized."
                db.commit()
                file_results.append({
                    "upload_id": upload.id,
                    "filename": filename,
                    "status": "failed",
                    "logs_parsed": parsed_count,
                    "logs_saved": 0,
                    "logs_failed": parsed_count,
                    "alerts_created": 0,
                    "error": "No valid logs could be normalized.",
                })
                total_failed += parsed_count
                continue

            processing_result = _process_normalized_events(
                normalized_events,
                db,
                background_tasks,
                upload.id,
                current_user.username,
            )

            saved = processing_result["logs_saved"]
            alerts = processing_result["alerts_created"]
            failed = normalization_failures + max(
                0,
                len(normalized_events) - saved,
            )

            total_saved += saved
            total_alerts += alerts
            total_failed += failed

            status = "success" if saved == parsed_count else "partial"
            upload.logs_parsed = saved
            upload.logs_failed = failed
            upload.alerts_created = alerts
            upload.status = "completed" if saved else "failed"
            if failed:
                upload.error_message = f"{failed} record(s) could not be processed."
            db.commit()
            file_results.append({
                "upload_id": upload.id,
                "filename": filename,
                "status": status,
                "logs_parsed": parsed_count,
                "logs_saved": saved,
                "logs_failed": failed,
                "alerts_created": alerts,
                "parse_seconds": round(parse_seconds, 3),
                "processing_seconds": round(
                    time.perf_counter() - file_started_at,
                    3,
                ),
            })

            try:
                db.add(AuditLog(
                    user=current_user.username,
                    action="upload_logs",
                    target=filename,
                ))
                db.commit()
            except Exception:
                db.rollback()
                logger.exception(
                    "Could not save audit log for %s",
                    filename,
                )
                errors.append({
                    "filename": filename,
                    "stage": "audit_log",
                    "error": (
                        "Logs were processed, but the audit record "
                        "could not be saved."
                    ),
                })

        except Exception as exc:
            db.rollback()
            if upload is not None:
                saved_upload = db.get(Upload, upload.id)
                if saved_upload is not None:
                    db.query(Alert).filter(Alert.upload_id == upload.id).delete(synchronize_session=False)
                    db.query(LogEntry).filter(LogEntry.upload_id == upload.id).delete(synchronize_session=False)
                    saved_upload.status = "failed"
                    saved_upload.error_message = str(exc)[:2000]
                    saved_upload.logs_parsed = 0
                    saved_upload.logs_failed = parsed_count
                    saved_upload.alerts_created = 0
                    db.commit()
            logger.exception(
                "Failed processing uploaded file %s",
                filename,
            )
            file_results.append({
                "upload_id": upload.id if upload is not None else 0,
                "filename": filename,
                "status": "failed",
                "logs_parsed": parsed_count,
                "logs_saved": 0,
                "logs_failed": parsed_count,
                "alerts_created": 0,
                "error": str(exc),
            })
            errors.append({
                "filename": filename,
                "error": str(exc),
            })
            total_failed += parsed_count
        finally:
            await uploaded_file.close()

    total_seconds = time.perf_counter() - started_at
    logger.info(
        "UPLOAD COMPLETE files=%s parsed=%s saved=%s failed=%s alerts=%s total=%.2fs",
        len(files),
        total_parsed,
        total_saved,
        total_failed,
        total_alerts,
        total_seconds,
    )

    register_batch(db, current_user, [
        item["upload_id"] for item in file_results if item.get("upload_id") and item["status"] != "duplicate"
    ], sum(item["status"] != "duplicate" and not item.get("upload_id") for item in file_results), finished=True, session_id=session_id)
    db.commit()
    if total_saved:
        graph_sync_worker.notify()

    if total_saved == 0 and not any(item["status"] == "duplicate" for item in file_results):
        raise HTTPException(
            status_code=400,
            detail={
                "message": "No logs were saved. Check file_results and errors.",
                "file_results": file_results,
                "errors": errors,
            },
        )

    return {
        "upload_id": file_results[0].get("upload_id", 0) if len(file_results) == 1 else 0,
        "filename": file_results[0].get("filename", "") if len(file_results) == 1 else "multiple files",
        "status": file_results[0].get("status", "failed") if len(file_results) == 1 else "completed",
        "message": (
            "This exact file is already uploaded or is being processed."
            if not total_saved else "Upload processing completed. Successfully normalized logs were saved to "
            "PostgreSQL and evaluated by the existing Rule/ML pipeline. Alert investigations "
            "were scheduled in the background."
        ),
        "total_files": len(files),
        "files_succeeded": sum(
            1 for item in file_results if item["status"] == "success"
        ),
        "files_partial_or_failed": sum(
            1 for item in file_results if item["status"] != "success"
        ),
        "logs_parsed": total_parsed,
        "logs_saved": total_saved,
        "logs_failed": total_failed,
        "alerts_created": total_alerts,
        "processing_seconds": round(total_seconds, 3),
        "file_results": file_results,
        "errors": errors,
    }


@router.get("/admin/summary")
def admin_log_summary(
    db: Session = Depends(get_db),
    _: User = Depends(require_admin),
):
    """Aggregate ingestion totals for the administrator log workspace."""
    today = datetime.now(timezone.utc).date()
    start = datetime.combine(today, datetime.min.time())
    total_logs, logs_today = db.query(
        func.count(), func.count().filter(LogEntry.created_at >= start),
    ).select_from(LogEntry).one()
    upload_count, parsed, failed = db.query(
        func.count(), func.coalesce(func.sum(Upload.logs_parsed), 0), func.coalesce(func.sum(Upload.logs_failed), 0),
    ).one()
    processed = parsed + failed
    return {
        "total_logs": int(total_logs),
        "logs_today": int(logs_today),
        "success_percent": round(parsed * 100 / processed, 1) if processed else 0.0,
        "failure_percent": round(failed * 100 / processed, 2) if processed else 0.0,
        "total_uploads": int(upload_count),
    }


@router.get("/uploads", response_model=List[UploadHistoryItem])
def list_uploads(
    limit: int = Query(default=100, ge=1, le=500),
    time_range: TimeRange = "all",
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    ids: Annotated[list[int] | None, Query(max_length=512)] = None,
    timeline: Timeline | None = None,
    date_from: date | None = None,
    date_to: date | None = None,
    session_started: datetime = Depends(get_session_started),
    session_id: str | None = Depends(get_access_session_id),
):
    query = db.query(Upload)
    query = query.filter(Upload.status.notin_(("deleting", "deleted")))
    role = getattr(current_user.role, "value", current_user.role)
    if role not in {"admin", "analyst"}:
        query = query.filter(upload_owner(current_user))
    if timeline is not None:
        timeline_scope = build_timeline_scope(timeline, date_from, date_to, current_user,
            session_started, session_id, db)
        if timeline_scope.upload_ids is not None:
            query = query.filter(Upload.id.in_(timeline_scope.upload_ids))
    start = range_start(time_range)
    if start:
        query = query.filter(Upload.created_at >= start)
    if ids:
        return query.filter(Upload.id.in_(ids)).all()
    return query.order_by(Upload.created_at.desc(), Upload.id.desc()).limit(limit).all()


@router.get("/uploads/{upload_id}/operation-status")
def upload_operation_status(
    upload_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Return authoritative ingestion, detection, graph, and dashboard stages."""
    role = getattr(current_user.role, "value", current_user.role)
    query = select(Upload).where(Upload.id == upload_id)
    if role not in {"admin", "analyst"}:
        query = query.where(upload_owner(current_user))
    upload = db.scalar(query)
    if upload is None:
        raise HTTPException(404, "Upload not found.")

    graph_jobs = db.query(GraphSyncOutbox.status, GraphSyncOutbox.last_error).join(
        LogEntry, GraphSyncOutbox.log_id == LogEntry.id,
    ).filter(LogEntry.upload_id == upload_id, GraphSyncOutbox.deletion_batch.is_(None)).all()
    if not graph_jobs:
        graph_state, graph_detail = "complete", None
    elif any(job.status == "retry" for job in graph_jobs):
        retry = next(job for job in graph_jobs if job.status == "retry")
        graph_state, graph_detail = "retrying", retry.last_error
    elif all(job.status == "synced" for job in graph_jobs):
        graph_state, graph_detail = "complete", None
    elif any(job.status == "processing" for job in graph_jobs):
        graph_state, graph_detail = "processing", None
    else:
        graph_state, graph_detail = "pending", None

    ingestion = "complete" if upload.status == "completed" else "failed" if upload.status == "failed" else "processing"
    detection = "complete" if upload.status == "completed" else "failed" if upload.status == "failed" else "pending"
    dashboard = "complete" if upload.status in {"completed", "failed"} else "pending"
    steps = [
        {"label": "Upload receipt", "status": "complete"},
        {"label": "PostgreSQL ingestion", "status": ingestion, "detail": upload.error_message if ingestion == "failed" else None},
        {"label": "Threat detection", "status": detection},
        {"label": ("PostgreSQL graph view" if settings.GRAPH_BACKEND == "postgres"
                    else "Neo4j graph synchronization"), "status": graph_state, "detail": graph_detail},
        {"label": "Dashboard synchronization", "status": dashboard},
    ]
    if upload.status == "failed":
        state = "failure"
        message = upload.error_message or "Log ingestion failed."
    elif graph_state == "retrying":
        state = "warning"
        message = "Ingestion and detection completed; graph synchronization is retrying in the background."
    elif upload.status == "completed" and graph_state == "complete":
        state = "success"
        message = f"Ingestion and threat detection completed: {upload.logs_parsed:,} logs and {upload.alerts_created:,} alerts."
    else:
        state = "processing"
        message = "Log ingestion, threat detection, or graph synchronization is still processing."
    return {"status": state, "message": message, "steps": steps,
            "logs_parsed": upload.logs_parsed, "alerts_created": upload.alerts_created,
            "logs_failed": upload.logs_failed, "graph_backend": settings.GRAPH_BACKEND}


def _queue_upload_graph_deletions(db: Session, ids: list[int], batch: str, queued_at: datetime, *, include_postgres: bool = True) -> bool:
    if not ids:
        return False
    # Build bounded graph deletion receipts in PostgreSQL. Materializing every
    # log and alert ID in Python held the exclusive projection lock while large
    # result sets crossed the DB connection and could block all graph workers.
    receipt_insert = db.execute(text("""
        WITH log_rows AS (
            SELECT id, ((row_number() OVER (ORDER BY id) - 1) / 1000)::integer AS batch_no
            FROM log_entries WHERE upload_id = ANY(CAST(:upload_ids AS integer[]))
        ), log_batches AS (
            SELECT batch_no, array_agg(id ORDER BY id)::integer[] AS ids
            FROM log_rows GROUP BY batch_no
        ), alert_source AS (
            SELECT id FROM alerts WHERE upload_id = ANY(CAST(:upload_ids AS integer[]))
            UNION
            SELECT a.id FROM alerts AS a JOIN log_entries AS l ON l.id = a.log_id
            WHERE l.upload_id = ANY(CAST(:upload_ids AS integer[]))
            UNION
            SELECT ci.alert_id FROM correlation_incidents AS ci
            JOIN correlation_incident_evidence AS ce ON ce.incident_id = ci.id
            JOIN log_entries AS l ON l.id = ce.log_id
            WHERE l.upload_id = ANY(CAST(:upload_ids AS integer[])) AND ci.alert_id IS NOT NULL
        ), alert_rows AS (
            SELECT id, ((row_number() OVER (ORDER BY id) - 1) / 1000)::integer AS batch_no
            FROM alert_source
        ), alert_batches AS (
            SELECT batch_no, array_agg(id ORDER BY id)::integer[] AS ids
            FROM alert_rows GROUP BY batch_no
        ), batch_numbers AS (
            SELECT batch_no FROM log_batches UNION SELECT batch_no FROM alert_batches
        )
        INSERT INTO graph_sync_outbox (sync_key, deletion_batch, deletion, postgres_deletion, next_attempt_at, created_at)
        SELECT 'delete:' || :batch || ':' || n.batch_no::text, :batch,
               json_build_object(
                   'log_ids', COALESCE(l.ids, ARRAY[]::integer[]),
                   'alert_ids', COALESCE(a.ids, ARRAY[]::integer[])
               ),
               CASE WHEN :include_postgres THEN
                   json_build_object('log_ids', COALESCE(l.ids, ARRAY[]::integer[]),
                                     'alert_ids', COALESCE(a.ids, ARRAY[]::integer[]))
                    ELSE NULL END,
               :queued_at, :queued_at
        FROM batch_numbers AS n
        LEFT JOIN log_batches AS l USING (batch_no)
        LEFT JOIN alert_batches AS a USING (batch_no)
    """), {"upload_ids": ids, "batch": batch, "queued_at": queued_at,
           "include_postgres": include_postgres})
    if include_postgres:
        db.execute(text("""
            INSERT INTO graph_sync_outbox
                (sync_key, deletion_batch, deletion, postgres_deletion, next_attempt_at, created_at)
            VALUES (:key, :batch, '{"log_ids": [], "alert_ids": []}'::json,
                    json_build_object('upload_ids', CAST(:upload_ids AS integer[]), 'finalize', true),
                    :queued_at, :queued_at)
        """), {"key": f"delete:{batch}:finalize", "batch": batch,
               "upload_ids": ids, "queued_at": queued_at})
    return bool(receipt_insert.rowcount) or include_postgres


def _delete_upload_records(db: Session, uploads: list[Upload], actor: str, *, bulk: bool) -> dict:
    ids = [upload.id for upload in uploads]
    if not ids:
        return {"deleted_ids": [], "graph_batch": None}
    batch = uuid4().hex
    queued_at = datetime.utcnow()
    graph_batch = batch if _queue_upload_graph_deletions(db, ids, batch, queued_at) else None
    for upload in uploads:
        upload.status = "deleting"
    # Release the exact-file de-duplication key at acceptance so a deliberate
    # re-upload can be accepted while the old rows are being physically purged.
    db.execute(delete(UploadFingerprint).where(UploadFingerprint.upload_id.in_(ids)))
    db.add_all([
        AuditLog(user=actor, action="delete_log_upload", target=f"{upload.filename or 'Upload'} [#{upload.id}]")
        for upload in uploads
    ])
    if bulk:
        db.add(AuditLog(user=actor, action="delete_log_uploads", target=f"{len(ids)} uploads"))
    db.commit()
    ttl_cache.invalidate_prefix("summary:")
    ttl_cache.invalidate_prefix("graph-health:")
    if graph_batch:
        graph_sync_worker.notify()
    return {"deleted_ids": ids, "graph_batch": graph_batch}


def _stage_overwrite_file(file: UploadFile, db: Session) -> tuple[str, int, str]:
    global _staging_reservations
    filename = file.filename or "unnamed_file"
    extension = PurePath(filename).suffix.lower()
    if extension not in ALLOWED_EXTENSIONS:
        raise HTTPException(400, "Unsupported file format.")
    incoming = file.size if file.size is not None else MAX_UPLOAD_BATCH_BYTES
    if incoming <= 0:
        raise HTTPException(400, "File is empty.")
    if incoming > MAX_UPLOAD_BATCH_BYTES:
        raise HTTPException(413, "Upload requests can contain up to 256 MiB.")
    staging_dir = Path(settings.UPLOAD_STAGING_DIR).resolve()
    if _database_upload_budget_reached(db):
        raise HTTPException(507, "Database storage is temporarily unavailable for new uploads.")
    staging_dir.mkdir(parents=True, exist_ok=True)
    with _staging_lock:
        staged_bytes = 0
        with os.scandir(staging_dir) as entries:
            for entry in entries:
                try:
                    if entry.is_file(follow_symlinks=False):
                        staged_bytes += entry.stat(follow_symlinks=False).st_size
                except FileNotFoundError:
                    continue
        requested = _staging_reservations + incoming
        if staged_bytes + requested > settings.UPLOAD_STAGING_MAX_BYTES or shutil.disk_usage(staging_dir).free - requested < settings.UPLOAD_MIN_FREE_BYTES:
            raise HTTPException(507, "Upload storage is temporarily unavailable. Try again after pending uploads finish.")
        _staging_reservations += incoming
    path: str | None = None
    try:
        digest = hashlib.sha256()
        size = 0
        with tempfile.NamedTemporaryFile(dir=staging_dir, prefix="siem-upload-", suffix=".stage", delete=False) as staged:
            path = staged.name
            while chunk := file.file.read(1024 * 1024):
                size += len(chunk)
                if size > MAX_UPLOAD_BATCH_BYTES:
                    os.unlink(path)
                    raise HTTPException(413, "Upload requests can contain up to 256 MiB.")
                staged.write(chunk)
                digest.update(chunk)
        if not size:
            os.unlink(path)
            raise HTTPException(400, "File is empty.")
        assert path is not None
        return path, size, digest.hexdigest()
    except Exception:
        if path:
            try:
                os.unlink(path)
            except OSError:
                pass
        raise
    finally:
        with _staging_lock:
            _staging_reservations -= incoming


@router.post("/uploads/{upload_id}/overwrite", status_code=202)
def overwrite_upload(
    upload_id: int,
    background_tasks: BackgroundTasks,
    file: Annotated[UploadFile, File()],
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    session_id: str | None = Depends(get_access_session_id),
):
    """Replace one exact duplicate while retaining an audit receipt and shared graph entities."""
    role = getattr(current_user.role, "value", current_user.role)
    target = db.scalar(select(Upload).where(Upload.id == upload_id))
    if target is None or (role != "admin" and not db.scalar(select(Upload.id).where(Upload.id == upload_id, upload_owner(current_user)))):
        raise HTTPException(404, "Duplicate upload not found.")
    if target.status in {"queued", "processing", "deleting"}:
        raise HTTPException(409, "The matching upload is still processing.")
    if db.scalar(select(UploadFingerprint.user_id).where(
        UploadFingerprint.user_id == current_user.id, UploadFingerprint.upload_id == upload_id,
    )) is None:
        raise HTTPException(404, "Duplicate upload not found.")
    path, size, digest = _stage_overwrite_file(file, db)
    filename = file.filename or "unnamed_file"
    extension = PurePath(filename).suffix.lower()
    try:
        graph_sync_worker.lock_graph_projection(db, exclusive=True)
        fingerprint = db.scalar(select(UploadFingerprint).where(
            UploadFingerprint.user_id == current_user.id,
            UploadFingerprint.format == extension,
            UploadFingerprint.digest == digest,
        ).with_for_update())
        upload = db.scalar(select(Upload).where(Upload.id == upload_id).with_for_update())
        if fingerprint is None or fingerprint.upload_id != upload_id or upload is None:
            raise HTTPException(404, "Duplicate upload not found.")
        if role != "admin" and not db.scalar(select(Upload.id).where(Upload.id == upload_id, upload_owner(current_user))):
            raise HTTPException(404, "Duplicate upload not found.")
        if upload.status in {"queued", "processing", "deleting"}:
            raise HTTPException(409, "The matching upload is still processing.")
        batch, queued_at = uuid4().hex, datetime.utcnow()
        graph_batch = batch if _queue_upload_graph_deletions(db, [upload_id], batch, queued_at, include_postgres=False) else None
        incident_ids = select(CorrelationIncident.id).join(
            CorrelationIncidentEvidence,
            CorrelationIncidentEvidence.incident_id == CorrelationIncident.id,
        ).join(LogEntry, LogEntry.id == CorrelationIncidentEvidence.log_id).where(LogEntry.upload_id == upload_id)
        alert_ids = union(
            select(Alert.id).where(Alert.upload_id == upload_id),
            select(Alert.id).join(LogEntry, Alert.log_id == LogEntry.id).where(LogEntry.upload_id == upload_id),
            select(CorrelationIncident.alert_id).where(
                CorrelationIncident.id.in_(incident_ids), CorrelationIncident.alert_id.is_not(None),
            )
        )
        db.execute(delete(CorrelationIncident).where(CorrelationIncident.id.in_(incident_ids)).execution_options(synchronize_session=False))
        db.execute(delete(Alert).where(Alert.id.in_(alert_ids)).execution_options(synchronize_session=False))
        db.execute(delete(LogEntry).where(LogEntry.upload_id == upload_id).execution_options(synchronize_session=False))
        upload.filename = filename
        upload.size_bytes = size
        upload.owner_id = current_user.id
        upload.session_id = session_id
        upload.logs_parsed = upload.logs_failed = upload.alerts_created = 0
        upload.status = "queued"
        upload.error_message = None
        upload.staging_path = path
        upload.created_at = queued_at
        upload.graph_compacted_at = None
        db.add(AuditLog(user=current_user.username, action="overwrite_log_upload", target=f"{filename} [#{upload_id}]"))
        register_batch(db, current_user, [upload_id], session_id=session_id)
        db.commit()
        ttl_cache.invalidate_prefix("summary:")
        ttl_cache.invalidate_prefix("graph-")
        if graph_batch:
            graph_sync_worker.notify()
        background_tasks.add_task(upload_worker.enqueue, [(upload_id, path, filename, current_user.username)])
        return {"upload_id": upload_id, "filename": filename, "size_bytes": size, "status": "queued",
                "logs_parsed": 0, "logs_failed": 0, "alerts_created": 0,
                "message": "The previous upload was replaced and analysis has been queued.",
                "graph_batch": graph_batch}
    except Exception:
        db.rollback()
        try:
            os.unlink(path)
        except OSError:
            pass
        raise


@router.post("/uploads/{upload_id}/reprocess", status_code=202)
def reprocess_upload(
    upload_id: int,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Rerun detection over existing log rows without inserting duplicate logs or alerts."""
    role = getattr(current_user.role, "value", current_user.role)
    upload = db.scalar(select(Upload).where(Upload.id == upload_id).with_for_update())
    if upload is None or (role != "admin" and not db.scalar(select(Upload.id).where(Upload.id == upload_id, upload_owner(current_user)))):
        raise HTTPException(404, "Upload not found.")
    if upload.status in {"queued", "processing"}:
        raise HTTPException(409, "The upload is still processing.")
    if upload.status != "completed":
        raise HTTPException(409, "Only completed uploads can be reprocessed.")
    if not db.scalar(select(LogEntry.id).where(LogEntry.upload_id == upload_id).limit(1)):
        raise HTTPException(409, "This upload has no stored log records to reprocess.")
    upload.status = "processing"
    upload.error_message = None
    db.add(AuditLog(user=current_user.username, action="reprocess_log_upload_started", target=f"{upload.filename or 'Upload'} [#{upload_id}]"))
    db.commit()
    background_tasks.add_task(log_processing_service.reprocess_existing_upload, upload_id, current_user.username)
    return {"upload_id": upload_id, "filename": upload.filename, "status": "processing",
            "logs_parsed": upload.logs_parsed, "logs_failed": upload.logs_failed,
            "alerts_created": upload.alerts_created, "message": "Analysis is rerunning over the existing log records."}


@router.delete("/admin/uploads")
def delete_uploads(
    confirm: bool = Query(False),
    time_range: TimeRange = "all",
    before: datetime = Query(...),
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    if not confirm:
        raise HTTPException(400, "Bulk deletion requires confirmation.")
    upper = before.astimezone(timezone.utc).replace(tzinfo=None) if before.tzinfo else before
    upper = min(upper, datetime.utcnow())
    graph_sync_worker.lock_graph_projection(db, exclusive=True)
    scope = select(Upload).where(Upload.created_at <= upper, Upload.status.in_(("completed", "failed")))
    if time_range != "all":
        scope = scope.where(Upload.created_at >= upper - timedelta(days={"24h": 1, "7d": 7, "30d": 30}[time_range]))
    uploads = list(db.scalars(scope.order_by(Upload.id).with_for_update()))
    return _delete_upload_records(db, uploads, admin.username, bulk=True)


@router.get("/upload-deletions/{batch}")
def upload_deletion_status(
    batch: str, db: Session = Depends(get_db), _: User = Depends(get_current_user),
):
    if len(batch) != 32 or any(character not in "0123456789abcdef" for character in batch):
        raise HTTPException(404, "Deletion operation not found.")
    receipts = db.query(GraphSyncOutbox.status, GraphSyncOutbox.deletion,
                        GraphSyncOutbox.postgres_deletion, GraphSyncOutbox.last_error).filter(
        GraphSyncOutbox.deletion_batch == batch
    ).all()
    if not receipts:
        raise HTTPException(404, "Deletion operation not found.")

    def stage_status(payload_name: str) -> tuple[str, str | None]:
        pending = [row for row in receipts if getattr(row, payload_name) is not None]
        if not pending:
            return "complete", None
        retrying = next((row for row in pending if row.status == "retry"), None)
        if retrying:
            return "retrying", retrying.last_error
        if any(row.status == "processing" for row in pending):
            return "processing", None
        return "pending", None

    postgres, postgres_detail = stage_status("postgres_deletion")
    neo4j, neo4j_detail = stage_status("deletion")
    complete = all(row.status == "synced" for row in receipts)
    retrying = postgres == "retrying" or neo4j == "retrying"
    return {
        "graph_backend": settings.GRAPH_BACKEND,
        "complete": complete,
        "status": "success" if complete else "warning" if retrying else "processing",
        "message": "Deletion and cleanup completed." if complete else
                   "Cleanup is retrying in the background; records remain hidden." if retrying else
                   "Deletion was accepted; records are hidden while cleanup runs.",
        "postgresql": postgres,
        "postgresql_detail": postgres_detail,
        "neo4j": neo4j,
        "neo4j_detail": neo4j_detail,
        # The acceptance transaction marks uploads as deleting and invalidates
        # server dashboard caches before this receipt can be polled.
        "dashboard": "complete",
        "dashboard_detail": "Deleted records are excluded from dashboard and evidence queries.",
    }


@router.delete("/uploads/{upload_id}", status_code=204)
def delete_upload(
    upload_id: int,
    receipt: bool = False,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    graph_sync_worker.lock_graph_projection(db, exclusive=True)
    upload = db.scalar(select(Upload).where(Upload.id == upload_id).with_for_update())
    role = getattr(current_user.role, "value", current_user.role)
    if upload is None or (role != "admin" and not db.scalar(select(Upload.id).where(Upload.id == upload_id, upload_owner(current_user)))):
        raise HTTPException(status_code=404, detail="Upload not found")
    if upload.status in {"queued", "processing"}:
        raise HTTPException(status_code=409, detail="Upload is still processing")
    if upload.status in {"deleting", "deleted"}:
        raise HTTPException(status_code=409, detail="Upload deletion is already queued.")
    result = _delete_upload_records(db, [upload], current_user.username, bulk=False)
    if receipt:
        return JSONResponse(result)
    return Response(status_code=204)


@router.get("/admin/directory-filters")
def directory_filters(db: Session = Depends(get_db), _: User = Depends(require_admin), refresh: bool = False):
    def distinct(column):
        return list(db.scalars(select(column).where(column.isnot(None), column != "").distinct().order_by(column)))
    return ttl_cache.cached("summary:log-directory-filters", settings.SUMMARY_CACHE_SECONDS, lambda: {
        "sources": distinct(LogEntry.source), "event_types": distinct(LogEntry.event_type),
        "severities": distinct(LogEntry.severity), "uploaders": distinct(Upload.username),
    }, force=refresh)


@router.get("", response_model=LogListResponse)
def get_logs(
    skip: int = Query(default=0, ge=0),
    limit: int = Query(default=100, ge=1, le=500),
    severity: str = None,
    platform: str = None,
    source: str = None,
    event_type: str = None,
    time_range: TimeRange = "all",
    uploader: str = Query("", max_length=255),
    search: str = Query(default="", max_length=200),
    timeline: Timeline | None = None,
    time_basis: TimeBasis = "upload",
    date_from: date | None = None,
    date_to: date | None = None,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    scope: DataScope = Depends(get_timeline_scope),
):
    """Retrieve paginated logs with optional filters."""
    if timeline is not None and scope.is_empty:
        return LogListResponse(total=0, logs=[])
    query = db.query(LogEntry)
    deleting_upload = select(Upload.id).where(Upload.status.in_(("deleting", "deleted")))
    query = query.filter(or_(LogEntry.upload_id.is_(None), ~LogEntry.upload_id.in_(deleting_upload)))

    if timeline is not None and not scope.unrestricted:
        query = query.filter(LogEntry.upload_id.in_(scope.upload_ids))

    # Session views are tied to the upload session so historical event
    # timestamps cannot hide files uploaded in the current session. Other
    # timelines honor event-time selection when requested.
    if timeline not in {None, "session", "previous_session"} and time_basis == "event":
        if scope.start_at is not None:
            query = query.filter(LogEntry.timestamp >= scope.start_at)
        if scope.end_at is not None:
            query = query.filter(LogEntry.timestamp < scope.end_at)

    start = range_start(time_range)
    if start and timeline in {None, "24h"}:
        query = query.filter(func.coalesce(LogEntry.timestamp, LogEntry.created_at) >= start)
    if uploader:
        query = query.filter(LogEntry.upload_id.in_(select(Upload.id).where(Upload.username == uploader)))
    if severity:
        query = query.filter(LogEntry.severity == severity)
    if platform:
        query = query.filter(LogEntry.platform == platform)
    if source:
        query = query.filter(LogEntry.source == source)
    if event_type:
        query = query.filter(LogEntry.event_type == event_type)
    if search.strip():
        query = query.filter(or_(
            LogEntry.source.icontains(search.strip(), autoescape=True),
            LogEntry.event_type.icontains(search.strip(), autoescape=True),
            LogEntry.username.icontains(search.strip(), autoescape=True),
            LogEntry.ip_address.icontains(search.strip(), autoescape=True),
            LogEntry.raw_log.icontains(search.strip(), autoescape=True),
        ))

    total = query.with_entities(func.count(LogEntry.id)).scalar()
    logs = (
        query.order_by(LogEntry.created_at.desc().nulls_last(), LogEntry.id.desc())
        .offset(skip)
        .limit(limit)
        .all()
    )
    return LogListResponse(total=total, logs=logs)
