"""Durable PostgreSQL outbox worker for idempotent Neo4j projections."""

import logging
import os
import shutil
import threading
import time
from datetime import datetime, timedelta
from pathlib import Path

from sqlalchemy import and_, case, delete, func, or_, select, text, tuple_, update
from sqlalchemy.dialects.postgresql import insert

from app.db.postgres import SessionLocal
from app.core import ttl_cache
from app.config import settings
from app.graph import graph_client, graph_schema, graph_sync_service
from app.models.alert import Alert
from app.models.correlation_incident import CorrelationIncident, CorrelationIncidentEvidence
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
PROJECTION_BATCH_SIZE = 500
FRESH_PROJECTION_BATCH_SIZE = 100
REPAIR_BATCH_SIZE = 500


def _projection_storage_available() -> bool:
    if not settings.NEO4J_DATA_DIRECTORY:
        return True
    directory = Path(settings.NEO4J_DATA_DIRECTORY)
    if not directory.is_dir():
        logger.error("Configured Neo4j data directory is unavailable.")
        return False
    if shutil.disk_usage(directory).free < settings.UPLOAD_MIN_FREE_BYTES:
        logger.warning("Pausing graph projections to preserve disk headroom.")
        return False
    used = 0
    for root, _, names in os.walk(directory):
        for name in names:
            try:
                used += (Path(root) / name).lstat().st_size
            except FileNotFoundError:
                continue
    if used >= settings.NEO4J_PROJECTION_BUDGET_BYTES:
        logger.warning("Pausing graph projections at the Neo4j store budget (%s bytes).", used)
        return False
    return True


def _expire_deletion_receipts() -> None:
    days = settings.GRAPH_DELETE_RECEIPT_RETENTION_DAYS
    if not days:
        return
    with SessionLocal() as db:
        expired = select(GraphSyncOutbox.id).where(
            GraphSyncOutbox.deletion_batch.is_not(None), GraphSyncOutbox.deletion.is_(None),
            GraphSyncOutbox.status == "synced", GraphSyncOutbox.synced_at < datetime.utcnow() - timedelta(days=days),
        ).limit(500).with_for_update(skip_locked=True)
        db.execute(delete(GraphSyncOutbox).where(GraphSyncOutbox.id.in_(expired)))
        db.commit()


def _compact_projection_receipts() -> int:
    hours = settings.GRAPH_PROJECTION_RECEIPT_RETENTION_HOURS
    if not hours:
        return 0
    cutoff = datetime.utcnow() - timedelta(hours=hours)
    with SessionLocal() as db:
        if not db.scalar(text("SELECT pg_try_advisory_xact_lock(18429, 2)")):
            return 0
        lock_graph_projection(db)
        db.execute(text("""
            UPDATE uploads AS u SET graph_compacted_at = eligible.synced_at
            FROM (
                SELECT a.id, max(q.synced_at) AS synced_at
                FROM uploads AS a JOIN log_entries AS l ON l.upload_id = a.id
                JOIN graph_sync_outbox AS q ON q.log_id = l.id
                WHERE a.status = 'completed' AND a.graph_compacted_at IS NULL
                  AND a.created_at < :cutoff
                GROUP BY a.id
                HAVING bool_and(q.status = 'synced' AND q.synced_at IS NOT NULL)
                  AND max(q.synced_at) < :cutoff
                  AND count(*) FILTER (WHERE q.alert_id IS NULL) =
                      (SELECT count(*) FROM log_entries WHERE upload_id = a.id)
                  AND count(*) FILTER (WHERE q.alert_id IS NOT NULL) =
                      (SELECT count(*) FROM alerts WHERE upload_id = a.id)
                ORDER BY a.id LIMIT 1
            ) AS eligible WHERE u.id = eligible.id
        """), {"cutoff": cutoff})
        result = db.execute(text("""
            WITH expired AS (
                SELECT q.id FROM uploads AS u JOIN log_entries AS l ON l.upload_id = u.id
                JOIN graph_sync_outbox AS q ON q.log_id = l.id
                WHERE u.graph_compacted_at IS NOT NULL AND q.status = 'synced'
                  AND q.synced_at < :cutoff AND q.deletion_batch IS NULL
                LIMIT 10000 FOR UPDATE OF q SKIP LOCKED
            ) DELETE FROM graph_sync_outbox AS q USING expired WHERE q.id = expired.id
        """), {"cutoff": cutoff})
        deleted = result.rowcount
        db.commit()
        if deleted:
            ttl_cache.invalidate_prefix("graph-health:")
        return deleted


def _claim_one() -> tuple[int, int] | None:
    return next(iter(_claim_jobs(1)), None)


def _claim_jobs(limit: int, *, newer_than: int | None = None, deletion_only: bool = False) -> list[tuple[int, int]]:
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
        query = select(GraphSyncOutbox.id).where(
            text("graph_sync_outbox.status IN ('queued', 'retry', 'processing')"),
            ~uncommitted_upload,
        )
        if deletion_only:
            query = query.where(GraphSyncOutbox.deletion_batch.isnot(None))
        if newer_than is not None:
            query = query.where(GraphSyncOutbox.id > newer_than)
        eligible = (
            query.where(or_(
                ((GraphSyncOutbox.status.in_(("queued", "retry"))) &
                 (GraphSyncOutbox.next_attempt_at <= now)),
                ((GraphSyncOutbox.status == "processing") &
                 or_(GraphSyncOutbox.locked_at.is_(None), GraphSyncOutbox.locked_at < stale)),
            ))
            .order_by(GraphSyncOutbox.id)
            .limit(limit)
            .with_for_update(skip_locked=True)
            .cte("eligible_graph_jobs")
        )
        claimed = db.execute(
            update(GraphSyncOutbox)
            .where(GraphSyncOutbox.id == eligible.c.id)
            .values(status="processing", locked_at=now, attempts=GraphSyncOutbox.attempts + 1)
            .returning(GraphSyncOutbox.id, GraphSyncOutbox.generation)
            .execution_options(synchronize_session=False)
        ).all()
        db.commit()
        return sorted((row.id, row.generation) for row in claimed)
    except Exception:
        db.rollback()
        logger.exception("Could not claim Neo4j outbox work")
        return []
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
            postgres_deletion = row.postgres_deletion
            if postgres_deletion and postgres_deletion.get("finalize"):
                pending_siblings = db.scalar(select(func.count()).select_from(GraphSyncOutbox).where(
                    GraphSyncOutbox.deletion_batch == row.deletion_batch,
                    GraphSyncOutbox.id != row.id,
                    GraphSyncOutbox.postgres_deletion.isnot(None),
                )) or 0
                if pending_siblings:
                    row.status = "retry"
                    row.locked_at = None
                    row.last_error = "Waiting for PostgreSQL and Neo4j deletion batches."
                    row.next_attempt_at = datetime.utcnow() + timedelta(seconds=1)
                    db.commit()
                    return
            if postgres_deletion:
                log_ids = postgres_deletion.get("log_ids", [])
                alert_ids = postgres_deletion.get("alert_ids", [])
                incident_ids = None
                if log_ids:
                    incident_ids = select(CorrelationIncidentEvidence.incident_id).where(
                        CorrelationIncidentEvidence.log_id.in_(log_ids)
                    )
                if alert_ids:
                    alert_incidents = select(CorrelationIncident.id).where(CorrelationIncident.alert_id.in_(alert_ids))
                    incident_ids = alert_incidents if incident_ids is None else incident_ids.union(alert_incidents)
                if incident_ids is not None:
                    incident_alerts = select(CorrelationIncident.alert_id).where(
                        CorrelationIncident.id.in_(incident_ids), CorrelationIncident.alert_id.is_not(None),
                    )
                    db.execute(delete(Alert).where(Alert.id.in_(incident_alerts)).execution_options(synchronize_session=False))
                    db.execute(delete(CorrelationIncident).where(CorrelationIncident.id.in_(incident_ids))
                               .execution_options(synchronize_session=False))
                if alert_ids or log_ids:
                    alert_filter = []
                    if alert_ids:
                        alert_filter.append(Alert.id.in_(alert_ids))
                    if log_ids:
                        alert_filter.append(Alert.log_id.in_(log_ids))
                    db.execute(delete(Alert).where(or_(*alert_filter)).execution_options(synchronize_session=False))
                if log_ids:
                    db.execute(delete(LogEntry).where(LogEntry.id.in_(log_ids)).execution_options(synchronize_session=False))
                if postgres_deletion.get("finalize"):
                    upload_ids = postgres_deletion.get("upload_ids", [])
                    if upload_ids:
                        db.execute(delete(Upload).where(Upload.id.in_(upload_ids)).execution_options(synchronize_session=False))
                row.postgres_deletion = None
                db.commit()
                ttl_cache.invalidate_prefix("summary:")
                ttl_cache.invalidate_prefix("graph-health:")
            if settings.GRAPH_BACKEND == "postgres":
                # Graph data is derived directly from the PostgreSQL records.
                # The PostgreSQL deletion stage above is the complete operation.
                synced = True
            elif row.deletion is not None:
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
            db.rollback()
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
            row.postgres_deletion = None
        else:
            row.status = "retry"
            row.last_error = error
            row.next_attempt_at = datetime.utcnow() + timedelta(seconds=min(300, 2 ** min(attempts, 8)))
        db.commit()
        ttl_cache.invalidate_prefix("graph-health:")


def _process_batch(items: list[tuple[int, int]]) -> None:
    claimed = dict(items)
    with SessionLocal() as db:
        deletions = db.scalars(select(GraphSyncOutbox.id).where(
            GraphSyncOutbox.id.in_(claimed), GraphSyncOutbox.deletion_batch.isnot(None),
        )).all()
    for job_id in deletions:
        _process(job_id, claimed.pop(job_id))
    if not claimed:
        return
    if settings.GRAPH_BACKEND == "postgres":
        for job_id, generation in claimed.items():
            _process(job_id, generation)
        return
    with SessionLocal() as db:
        lock_graph_projection(db)
        db.execute(text("SELECT pg_advisory_xact_lock(18430, id) FROM unnest(CAST(:ids AS integer[])) id ORDER BY id"),
                   {"ids": sorted(claimed)})
        ready = db.execute(
            select(GraphSyncOutbox, LogEntry, Alert, Upload)
            .join(LogEntry, GraphSyncOutbox.log_id == LogEntry.id)
            .outerjoin(Alert, GraphSyncOutbox.alert_id == Alert.id)
            .outerjoin(Upload, LogEntry.upload_id == Upload.id)
            .where(GraphSyncOutbox.id.in_(claimed), GraphSyncOutbox.status == "processing")
        ).unique().all()
        rows = [row for row in ready if row[0].generation == claimed[row[0].id]]
        if not rows:
            return
        synced = graph_sync_service.sync_batch([(log, alert, upload) for _, log, alert, upload in rows])
        if synced or not graph_client.status(probe=False)["available"]:
            now = datetime.utcnow()
            values = dict(status="synced", synced_at=now, last_error=None) if synced else dict(
                status="retry", last_error="Neo4j write failed or Neo4j is unavailable.",
                next_attempt_at=case(
                    {job.id: now + timedelta(seconds=min(300, 2 ** min(job.attempts, 8))) for job, *_ in rows},
                    value=GraphSyncOutbox.id,
                ),
            )
            db.execute(update(GraphSyncOutbox).where(
                tuple_(GraphSyncOutbox.id, GraphSyncOutbox.generation, GraphSyncOutbox.locked_at).in_(
                    [(job.id, job.generation, job.locked_at) for job, *_ in rows]
                ),
                GraphSyncOutbox.status == "processing",
            ).values(locked_at=None, **values).execution_options(synchronize_session=False))
            db.commit()
            ttl_cache.invalidate_prefix("graph-health:")
            return
    # A malformed projection must not keep healthy rows from being written.
    if len(items) == 1:
        _process(*items[0])
    else:
        active = [(job.id, claimed[job.id]) for job, *_ in rows]
        for item in active:
            _process(*item)


def _repair_page(kind: str, after: int) -> int | None:
    """Queue missing PostgreSQL jobs and check existing receipts against Neo4j."""
    with SessionLocal() as db:
        if kind == "log":
            query = select(LogEntry.id, LogEntry.id.label("log_id"), GraphSyncOutbox.status).select_from(LogEntry)
            identity = LogEntry.id
            job_filter = and_(GraphSyncOutbox.log_id == LogEntry.id, GraphSyncOutbox.alert_id.is_(None))
            cypher = "MATCH (e:Event) WHERE e.log_id IN $ids RETURN e.log_id AS id"
        else:
            query = select(Alert.id, Alert.log_id, GraphSyncOutbox.status).select_from(Alert).join(LogEntry, LogEntry.id == Alert.log_id)
            identity = Alert.id
            job_filter = GraphSyncOutbox.alert_id == Alert.id
            cypher = "MATCH (e:Event)-[:TRIGGERED]->(a:Alert) WHERE a.alert_id IN $ids RETURN a.alert_id AS id"
        rows = db.execute(query.outerjoin(Upload, LogEntry.upload_id == Upload.id)
                          .outerjoin(GraphSyncOutbox, job_filter)
                          .where(identity > after, or_(Upload.id.is_(None), Upload.status == "completed"),
                                 or_(GraphSyncOutbox.status.is_(None), GraphSyncOutbox.status == "synced"))
                          .order_by(identity).limit(REPAIR_BATCH_SIZE)).all()
        if not rows:
            return None
        synced_ids = [row.id for row in rows]
        observed = graph_client.run_read(cypher, {"ids": synced_ids}) if synced_ids else []
        if observed is None:
            return after
        present = {item["id"] for item in observed}
        missing = [dict(sync_key=f"{kind}:{row.id}", log_id=row.log_id,
                        alert_id=row.id if kind == "alert" else None)
                   for row in rows if row.id not in present]
        if missing:
            statement = insert(GraphSyncOutbox).values(missing)
            db.execute(statement.on_conflict_do_update(
                index_elements=[GraphSyncOutbox.sync_key],
                set_=dict(status="queued", generation=GraphSyncOutbox.generation + 1,
                          next_attempt_at=datetime.utcnow(), locked_at=None, last_error=None),
                where=GraphSyncOutbox.status == "synced",
            ))
            db.commit()
            ttl_cache.invalidate_prefix("graph-health:")
            logger.info("Queued %s missing %s graph projections.", len(missing), kind)
        return rows[-1].id


def _run() -> None:
    global _constraints_ready
    repair_type, repair_cursor = "log", 0
    historical_watermark = None
    new_batches = 0
    next_storage_check = next_receipt_cleanup = next_compaction = 0.0
    storage_available = True
    while not _stop.is_set():
        try:
            if settings.GRAPH_BACKEND == "postgres":
                now = time.monotonic()
                if now >= next_receipt_cleanup:
                    _expire_deletion_receipts()
                    next_receipt_cleanup = now + 3600
                if now >= next_compaction:
                    _compact_projection_receipts()
                    next_compaction = now + 3600
                items = _claim_jobs(FRESH_PROJECTION_BATCH_SIZE, deletion_only=True)
                if not items:
                    items = _claim_jobs(FRESH_PROJECTION_BATCH_SIZE)
                if items:
                    _process_batch(items)
                    continue
                _wake.wait(POLL_SECONDS)
                _wake.clear()
                continue
            graph_client.request_local_startup()
            graph_available = graph_client.is_available()
            if not graph_available:
                graph_client.request_local_startup()
                _constraints_ready = False
                repair_type, repair_cursor = "log", 0
            if historical_watermark is None:
                # Capture the queue boundary even while Neo4j is unavailable.
                with SessionLocal() as db:
                    historical_watermark = db.scalar(select(func.max(GraphSyncOutbox.id))) or 0
            now = time.monotonic()
            if now >= next_storage_check:
                storage_available = _projection_storage_available()
                next_storage_check = now + 60
            if now >= next_receipt_cleanup:
                _expire_deletion_receipts()
                next_receipt_cleanup = now + 3600
            if now >= next_compaction:
                _compact_projection_receipts()
                next_compaction = now + 3600
            if not graph_available or not storage_available:
                deletion_jobs = _claim_jobs(50, deletion_only=True)
                if deletion_jobs:
                    _process_batch(deletion_jobs)
                    continue
            if graph_available and storage_available and (_constraints_ready or graph_schema.setup_constraints()):
                _constraints_ready = True
                # Keep a lane open for new work without starving the historical queue.
                if new_batches < 3:
                    items = _claim_jobs(FRESH_PROJECTION_BATCH_SIZE, newer_than=historical_watermark)
                    if items:
                        _process_batch(items)
                        new_batches += 1
                        continue
                new_batches = 0
                items = _claim_jobs(PROJECTION_BATCH_SIZE)
                if items:
                    _process_batch(items)
                    continue
                if repair_type:
                    cursor = _repair_page(repair_type, repair_cursor)
                    if cursor is None:
                        repair_type, repair_cursor = ("alert" if repair_type == "log" else ""), 0
                    elif cursor != repair_cursor:
                        repair_cursor = cursor
                        continue
            else:
                _constraints_ready = False
        except Exception:
            logger.exception("Graph projection worker will retry")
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


def start_postgres() -> None:
    """Start only the PostgreSQL outbox/deletion coordinator for PostgreSQL graph mode."""
    if settings.GRAPH_BACKEND != "postgres":
        raise RuntimeError("PostgreSQL graph coordinator requires GRAPH_BACKEND=postgres")
    start()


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
    if settings.GRAPH_BACKEND == "neo4j":
        graph_client.close_driver()
    _constraints_ready = False
