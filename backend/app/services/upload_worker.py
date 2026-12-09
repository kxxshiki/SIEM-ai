"""Bounded in-process queue for staged log upload jobs."""

import logging
import queue
import threading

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
_STOP = object()
_WORKER_COUNT = 2


def _run() -> None:
    while True:
        job = _jobs.get()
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
            _jobs.task_done()


def start() -> None:
    with _lock:
        while len(_workers) < _WORKER_COUNT:
            worker = threading.Thread(
                target=_run,
                name=f"log-upload-worker-{len(_workers) + 1}",
                daemon=True,
            )
            worker.start()
            _workers.append(worker)


def enqueue(upload_jobs: list[tuple[int, str, str, str]]) -> None:
    """Queue a complete request batch, blocking when capacity is exhausted."""
    if not _workers:
        start()
    _jobs.put(list(upload_jobs))


def recover_queued() -> int:
    """Requeue durable upload rows left queued by a prior process exit."""
    db = SessionLocal()
    try:
        db.execute(
            update(Upload)
            .where(Upload.status == "queued", Upload.staging_path.is_(None))
            .values(
                status="failed",
                error_message="Queued upload has no staged payload to resume.",
            )
        )
        db.commit()
        jobs = [
            (upload.id, upload.staging_path, upload.filename or "uploaded-log", upload.username)
            for upload in db.query(Upload)
            .filter(Upload.status == "queued", Upload.staging_path.is_not(None))
            .order_by(Upload.id)
            .all()
        ]
    finally:
        db.close()

    for job in jobs:
        enqueue([job])
    return len(jobs)


def stop() -> None:
    """Drain accepted jobs and stop workers during a graceful shutdown."""
    with _lock:
        workers = list(_workers)
        _workers.clear()
    for _ in workers:
        _jobs.put(_STOP)
    for worker in workers:
        worker.join()
