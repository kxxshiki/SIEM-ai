"""Bounded in-process queue for staged log upload jobs."""

import logging
import queue
import threading
import time
from pathlib import Path

from app.config import settings
from app.services.log_processing_service import process_uploaded_logs_batch
from app.db.postgres import SessionLocal
from app.models.upload import Upload
from app.ml.models.user import User, UserRole
from app.services.notifications import reconcile_batches
from app.services import graph_sync_worker
from sqlalchemy import select, update

logger = logging.getLogger("siem.upload")
_jobs: queue.Queue = queue.Queue(maxsize=40)
_workers: list[threading.Thread] = []
_lock = threading.Lock()
_reserved: set[int] = set()
_STOP = object()
_stopping = threading.Event()
_WORKER_COUNT = 2
_next_cleanup = 0.0


def _run() -> None:
    while True:
        try:
            job = _jobs.get(timeout=1)
        except queue.Empty:
            if not _stopping.is_set():
                _recover_available()
                _cleanup_staged_files()
            continue
        try:
            if job is _STOP:
                return
            process_uploaded_logs_batch(job)
            graph_sync_worker.notify()
            with SessionLocal() as db:
                owner = db.scalar(select(User.id).join(Upload, Upload.owner_id == User.id)
                                  .where(Upload.id == job[0][0], User.role == UserRole.user))
                if owner is not None:
                    reconcile_batches(db, owner)
        except Exception:
            logger.exception("Upload worker failed")
        finally:
            if job is not _STOP:
                with _lock:
                    _reserved.difference_update(item[0] for item in job)
            _jobs.task_done()


def start() -> None:
    with _lock:
        _stopping.clear()
        while len(_workers) < _WORKER_COUNT:
            worker = threading.Thread(
                target=_run,
                name=f"log-upload-worker-{len(_workers) + 1}",
                daemon=True,
            )
            worker.start()
            _workers.append(worker)


def enqueue(upload_jobs: list[tuple[int, str, str, str]]) -> None:
    """Wake workers without blocking a request on a full in-memory queue."""
    if _stopping.is_set():
        return
    if not _workers:
        start()
    with _lock:
        for job in upload_jobs:
            if job[0] in _reserved:
                continue
            try:
                _jobs.put_nowait([job])
            except queue.Full:
                break  # The PostgreSQL queue is durable and workers refill when idle.
            _reserved.add(job[0])


def _recover_available() -> None:
    try:
        with _lock:
            reserved = list(_reserved)
        with SessionLocal() as db:
            jobs = db.execute(
                select(Upload.id, Upload.staging_path, Upload.filename, Upload.username)
                .where(Upload.status == "queued", Upload.id.notin_(reserved))
                .order_by(Upload.id).limit(_WORKER_COUNT)
            ).all()
            missing = [id_ for id_, path, *_ in jobs if not path]
            if missing:
                db.execute(update(Upload).where(Upload.id.in_(missing), Upload.status == "queued", Upload.staging_path.is_(None))
                           .values(status="failed", error_message="Queued upload has no staged payload to resume."))
                db.commit()
        enqueue([(id_, path, filename or "uploaded-log", username) for id_, path, filename, username in jobs if path])
    except Exception:
        logger.exception("Could not refill upload work from PostgreSQL")


def recover_queued() -> None:
    """Start the durable queue consumer without delaying application readiness."""
    start()


def _cleanup_staged_files() -> None:
    global _next_cleanup
    with _lock:
        now = time.monotonic()
        if now < _next_cleanup:
            return
        _next_cleanup = now + 3600
    cutoff = time.time() - settings.UPLOAD_ORPHAN_RETENTION_HOURS * 3600
    staging = Path(settings.UPLOAD_STAGING_DIR).resolve()
    try:
        candidates = {}
        for path in staging.glob("siem-upload-*.stage"):
            try:
                if not path.is_symlink() and path.is_file() and path.stat().st_mtime < cutoff:
                    candidates[str(path)] = path
            except FileNotFoundError:
                continue
        if not candidates:
            return
        with SessionLocal() as db:
            referenced = set(db.scalars(select(Upload.staging_path).where(Upload.staging_path.is_not(None))))
        for name in candidates.keys() - referenced:
            candidates[name].unlink(missing_ok=True)
    except Exception:
        logger.exception("Could not clean orphaned upload staging files")


def stop() -> None:
    """Drain accepted jobs and stop workers during a graceful shutdown."""
    _stopping.set()
    with _lock:
        workers = list(_workers)
        _workers.clear()
    for _ in workers:
        _jobs.put(_STOP)
    for worker in workers:
        worker.join()
    _stopping.clear()
