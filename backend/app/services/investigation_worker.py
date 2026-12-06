"""Bounded in-process queue for alert investigations."""

import logging
import queue
import threading

from app.services.alert_investigation_service import investigate_alerts_batch
from app.db.postgres import SessionLocal
from app.models.alert import Alert

logger = logging.getLogger("siem.investigation")
_QUEUE_CAPACITY = 1000
_WORKER_COUNT = 2
_STOP = object()
_jobs: queue.Queue = queue.Queue(maxsize=_QUEUE_CAPACITY)
_workers: list[threading.Thread] = []
_lock = threading.Lock()


def _run() -> None:
    while True:
        job = _jobs.get()
        try:
            if job is _STOP:
                return
            investigate_alerts_batch(job)
        except Exception:
            logger.exception("Investigation worker failed")
        finally:
            _jobs.task_done()


def start() -> None:
    """Start a fixed number of workers; safe to call more than once."""
    with _lock:
        while len(_workers) < _WORKER_COUNT:
            worker = threading.Thread(
                target=_run,
                name=f"alert-investigator-{len(_workers) + 1}",
                daemon=True,
            )
            worker.start()
            _workers.append(worker)


def enqueue(alert_ids: list[int]) -> None:
    """Queue a batch, applying backpressure when the bounded queue is full."""
    if not alert_ids:
        return
    if not _workers:
        start()
    _jobs.put(list(alert_ids))


def recover_pending() -> int:
    """Requeue alerts persisted before a previous process exited."""
    db = SessionLocal()
    try:
        alert_ids = [
            row[0]
            for row in db.query(Alert.id)
            .filter(Alert.status == "NEW", Alert.investigated_at.is_(None))
            .order_by(Alert.id)
            .all()
        ]
    finally:
        db.close()

    for offset in range(0, len(alert_ids), 500):
        enqueue(alert_ids[offset:offset + 500])
    return len(alert_ids)


def stop() -> None:
    """Drain queued investigations and stop workers during app shutdown."""
    with _lock:
        workers = list(_workers)
        _workers.clear()
    for _ in workers:
        _jobs.put(_STOP)
    for worker in workers:
        worker.join()
