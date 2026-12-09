from datetime import datetime, timezone
import hashlib
import re

from sqlalchemy import func, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session

from app.ml.models.user import User, UserRole
from app.models.alert import Alert
from app.models.graph_sync_outbox import GraphSyncOutbox
from app.models.log_entry import LogEntry
from app.models.notification import Notification, NotificationBatch
from app.models.upload import Upload

UPLOADS = "/upload-logs#uploaded-files"
SPAM = re.compile(r"\bspam\b", re.IGNORECASE)


def record(db: Session, user_id: int, key: str, kind: str, title: str, description: str,
           destination: str, action: str, *, category: str = "System", severity: str | None = None,
           timestamp: datetime | None = None, popup_session_id: str | None = None) -> None:
    db.execute(insert(Notification).values(
        user_id=user_id, event_key=key, kind=kind, title=title, description=description,
        destination=destination, action=action, severity=severity, category=category,
        popup_session_id=popup_session_id, created_at=timestamp or datetime.now(timezone.utc),
    ).on_conflict_do_nothing(index_elements=["user_id", "event_key"]))


def register_batch(db: Session, user: User, upload_ids: list[int], rejected: int = 0,
                   *, finished: bool = False, session_id: str | None = None) -> None:
    if user.role != UserRole.user or not (upload_ids or rejected):
        return
    batch = NotificationBatch(user_id=user.id, upload_ids=upload_ids)
    db.add(batch)
    db.flush()
    if upload_ids:
        record(db, user.id, f"batch:{batch.id}:received", "upload", "Log upload received",
               f"{len(upload_ids)} file(s) accepted for analysis.", UPLOADS, "View uploads")
    if rejected:
        record(db, user.id, f"batch:{batch.id}:rejected", "alert", "Some files were rejected" if upload_ids else "Log upload failed",
               f"{rejected} file(s) could not be accepted. Check the upload results for details.",
               UPLOADS, "View uploads", severity="high", popup_session_id=session_id)
    if finished or not upload_ids:
        _reconcile_batch(db, batch)


def record_alert_event(db: Session, alert: Alert, key: str, kind: str, title: str, description: str) -> None:
    owner = db.scalar(select(User.id).join(Upload, Upload.owner_id == User.id)
                      .where(Upload.id == alert.upload_id, User.role == UserRole.user))
    if owner is not None:
        record(db, owner, f"alert:{alert.id}:{key}", kind, title, description,
               f"/alerts?alert={alert.id}", "View alert", category="Security")


def _reconcile_batch(db: Session, batch: NotificationBatch) -> None:
    uploads = db.execute(select(Upload.id, Upload.status, Upload.logs_parsed, Upload.logs_failed, Upload.session_id, Upload.alerts_created)
                         .where(Upload.id.in_(batch.upload_ids))).all()
    key = f"batch:{batch.id}"
    if any(upload.status in {"queued", "processing"} for upload in uploads):
        if any(upload.status == "processing" for upload in uploads):
            record(db, batch.user_id, f"{key}:processing", "upload", "Log processing in progress",
                   "Log analysis is running. Upload Logs shows the current progress.", UPLOADS, "View uploads")
        return
    completed = [upload for upload in uploads if upload.status == "completed"]
    sessions = {upload.session_id for upload in uploads}
    popup_session = next(iter(sessions)) if len(sessions) == 1 else None
    if not batch.analysis_done:
        if completed:
            logs = sum(upload.logs_parsed for upload in completed)
            record(db, batch.user_id, f"{key}:analysis", "upload", "Log analysis completed",
                   f"{logs:,} log records processed across {len(completed)} file(s).", UPLOADS, "View uploads",
                   popup_session_id=popup_session)
        failed = sum(upload.status == "failed" for upload in uploads)
        partial = sum(upload.logs_failed for upload in completed)
        if failed or partial:
            record(db, batch.user_id, f"{key}:failed", "alert", "Log processing failures",
                   f"{failed} file(s) failed. {partial:,} record(s) in completed files could not be processed.",
                   UPLOADS, "View uploads", severity="high", popup_session_id=popup_session)

        grouped = db.execute(select(Alert.alert_type, Alert.severity, func.count(), func.min(Alert.id))
                             .where(Alert.upload_id.in_([upload.id for upload in completed]))
                             .group_by(Alert.alert_type, Alert.severity)).all()
        threats = [row for row in grouped if not SPAM.search(row[0]) and row[1].lower() != "critical"]
        threat_levels = {row[1].lower() for row in threats}
        threat_severity = next((level for level in ("high", "medium", "low") if level in threat_levels), None)
        for slug, title, matches, severity in (
            ("threat", "Threats detected", threats, threat_severity),
            ("critical", "Critical alerts detected", [row for row in grouped if row[1].lower() == "critical"], "critical"),
            ("spam", "Spam detected", [row for row in grouped if SPAM.search(row[0])], "medium"),
        ):
            if matches:
                count = sum(row[2] for row in matches)
                alert_id = min(row[3] for row in matches)
                record(db, batch.user_id, f"{key}:{slug}", "alert", title,
                       f"Analysis identified {count:,} matching alert(s) in this batch.",
                       f"/alerts?alert={alert_id}", "View alerts", category="Security", severity=severity, popup_session_id=popup_session)
        batch.analysis_done = True

    total, pending, synced_at = db.execute(
        select(func.count(), func.count().filter(GraphSyncOutbox.status != "synced"), func.max(GraphSyncOutbox.synced_at))
        .select_from(GraphSyncOutbox).join(LogEntry, LogEntry.id == GraphSyncOutbox.log_id)
        .where(LogEntry.upload_id.in_([upload.id for upload in completed]))
    ).one()
    expected = sum(upload.logs_parsed + upload.alerts_created for upload in completed)
    if pending or total < expected:
        record(db, batch.user_id, f"{key}:graph-pending", "upload", "Neo4j synchronization pending",
               "Graph projection is still in progress. Check Graph Visualization for its status.",
               "/threat-graph", "View graph")
    else:
        if total:
            record(db, batch.user_id, f"{key}:graph", "resolved", "Neo4j graph synchronized",
                   f"{total:,} graph records synchronized for this upload batch.", "/threat-graph", "View graph",
                   timestamp=synced_at.replace(tzinfo=timezone.utc) if synced_at and not synced_at.tzinfo else synced_at)
        batch.graph_done = True


def reconcile_batches(db: Session, user_id: int) -> None:
    batches = db.scalars(select(NotificationBatch)
                         .where(NotificationBatch.user_id == user_id, NotificationBatch.graph_done.is_(False))
                         .order_by(NotificationBatch.id).with_for_update(skip_locked=True)).all()
    for batch in batches:
        _reconcile_batch(db, batch)
    db.commit()


def record_ai_result(db: Session, user: User, focus: str, alert_id: int | None, result) -> None:
    if user.role != UserRole.user or not result.success or not result.evidence_count:
        return
    digest = hashlib.sha256(repr((focus, alert_id, result.model, result.analysis)).encode()).hexdigest()
    record(db, user.id, f"ai:{digest}", "investigation", "AI analysis completed",
           f"{result.model} reviewed {result.evidence_count} security evidence record(s).",
           f"/alerts?alert={alert_id}" if alert_id else "/reports", "View evidence", category="Security")
    db.commit()
