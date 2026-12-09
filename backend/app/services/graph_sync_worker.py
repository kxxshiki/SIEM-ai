"""Durable PostgreSQL outbox worker for idempotent Neo4j projections."""

import logging
import threading
from datetime import datetime, timedelta

from sqlalchemy import or_, select, text
from sqlalchemy.dialects.postgresql import insert

from app.db.postgres import SessionLocal
from app.graph import graph_client, graph_schema, graph_sync_service
from app.models.alert import Alert
from app.models.graph_sync_outbox import GraphSyncOutbox
from app.models.log_entry import LogEntry
from app.models.upload import Upload

logger = logging.getLogger("siem.graph")
_stop = threading.Event()
_wake = threading.Event()
_thread: threading.Thread | None = None
_constraints_ready = False
_lock = threading.Lock()
POLL_SECONDS = 2
STALE_LOCK_SECONDS = 120


def _claim_one() -> tuple[int, int] | None:
    db = SessionLocal()
    try:
        now = datetime.utcnow()
        stale = now - timedelta(seconds=STALE_LOCK_SECONDS)
        # User uploads commit in chunks. Wait for the final successful commit so
        # a later parse failure cannot leave Neo4j nodes for rolled-back uploads.
        uncommitted_upload = (
            select(LogEntry.id).join(Upload, Upload.id == LogEntry.upload_id)
            .where(LogEntry.id == GraphSyncOutbox.log_id, Upload.session_id.isnot(None),
                   Upload.status != "completed").exists()
        )
        row = db.execute(
            select(GraphSyncOutbox).where(~uncommitted_upload)
            .where(or_(
                ((GraphSyncOutbox.status.in_(("queued", "retry"))) &
                 (GraphSyncOutbox.next_attempt_at <= now)),
                ((GraphSyncOutbox.status == "processing") & (GraphSyncOutbox.locked_at < stale)),
            ))
            .order_by(GraphSyncOutbox.id)
            .limit(1)
            .with_for_update(skip_locked=True)
        ).scalar_one_or_none()
        if row is None:
            db.rollback()
            return None
        row.status = "processing"
        row.locked_at = now
        row.attempts += 1
        db.commit()
        return row.id, row.generation
    except Exception:
        db.rollback()
        logger.exception("Could not claim Neo4j outbox work")
        return None
    finally:
        db.close()


def lock_graph_projection(db, *, exclusive: bool = False) -> None:
    # A projection already in flight must finish before its PostgreSQL source can be deleted.
    db.execute(text("SELECT pg_advisory_xact_lock(18429, 1)" if exclusive else
                    "SELECT pg_advisory_xact_lock_shared(18429, 1)"))


def _process(outbox_id: int, generation: int) -> None:
    with SessionLocal() as db:
        deletion = db.scalar(select(GraphSyncOutbox.log_id.is_(None)).where(GraphSyncOutbox.id == outbox_id))
        if deletion is None:
            return
        lock_graph_projection(db, exclusive=deletion)
        # Serialize writes to the same projection, including stale-claim recovery.
        db.execute(text("SELECT pg_advisory_xact_lock(18430, :id)"), {"id": outbox_id})
        row = db.get(GraphSyncOutbox, outbox_id)
        if row is None or row.status != "processing" or row.generation != generation:
            return
        attempts = row.attempts
        claimed_at = row.locked_at
        error = None
        try:
            if row.deletion is not None:
                synced = graph_sync_service.delete_projection(row.deletion)
            else:
                log = db.get(LogEntry, row.log_id)
                alert = db.get(Alert, row.alert_id) if row.alert_id is not None else None
                upload = db.get(Upload, log.upload_id) if log and log.upload_id else None
                if log is None or (row.alert_id is not None and alert is None):
                    synced = False
                    error = "PostgreSQL source record no longer exists."
                elif alert is None:
                    synced = graph_sync_service.sync_event_to_graph(log, upload)
                else:
                    synced = graph_sync_service.sync_alert_to_graph(alert, log, upload)
            if not synced and error is None:
                error = "Neo4j write failed or Neo4j is unavailable."
        except Exception as exc:
            synced = False
            detail = str(exc).partition("\n")[0][:240]
            error = f"{type(exc).__name__}: {detail}" if detail else type(exc).__name__

        row = db.scalar(select(GraphSyncOutbox).where(GraphSyncOutbox.id == outbox_id)
                        .execution_options(populate_existing=True).with_for_update())
        if row is None or row.locked_at != claimed_at:
            return
        row.locked_at = None
        if row.generation != generation:
            row.status = "queued"
            row.next_attempt_at = datetime.utcnow()
            row.last_error = None
        elif synced:
            row.status = "synced"
            row.synced_at = datetime.utcnow()
            row.last_error = None
            # Retain the operation receipt without retaining the deleted identifiers.
            row.deletion = None
        else:
            row.status = "retry"
            row.last_error = error
            row.next_attempt_at = datetime.utcnow() + timedelta(seconds=min(300, 2 ** min(attempts, 8)))
        db.commit()


def _run() -> None:
    global _constraints_ready
    while not _stop.is_set():
        if not graph_client.is_available():
            _wake.wait(POLL_SECONDS)
            _wake.clear()
            continue
        if not _constraints_ready:
            _constraints_ready = graph_schema.setup_constraints()
            if not _constraints_ready:
                _wake.wait(POLL_SECONDS)
                _wake.clear()
                continue
        item = _claim_one()
        if item is None:
            _wake.wait(POLL_SECONDS)
            _wake.clear()
            continue
        try:
            _process(*item)
        except Exception:
            logger.exception("Graph projection interrupted for outbox id=%s", item[0])
            _wake.wait(POLL_SECONDS)
            _wake.clear()


def start() -> None:
    global _thread
    with _lock:
        if _thread is not None and _thread.is_alive():
            return
        _stop.clear()
        _thread = threading.Thread(target=_run, name="neo4j-outbox-worker", daemon=True)
        _thread.start()


def notify() -> None:
    _wake.set()


def enqueue(db, alert: Alert) -> None:
    """Schedule projection in the same transaction as the alert update."""
    job = insert(GraphSyncOutbox).values(
        sync_key=f"alert:{alert.id}", log_id=alert.log_id, alert_id=alert.id,
    )
    db.execute(job.on_conflict_do_update(
        index_elements=[GraphSyncOutbox.sync_key],
        set_=dict(status="queued", generation=GraphSyncOutbox.generation + 1,
                  next_attempt_at=datetime.utcnow(), locked_at=None, last_error=None),
    ))


def stop() -> None:
    global _thread, _constraints_ready
    _stop.set()
    _wake.set()
    with _lock:
        thread, _thread = _thread, None
    if thread is not None:
        thread.join(timeout=5)
    graph_client.close_driver()
    _constraints_ready = False
