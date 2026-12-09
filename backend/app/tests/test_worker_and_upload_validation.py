from datetime import datetime, timedelta

import pytest

from app.db.postgres import SessionLocal
from app.models.graph_sync_outbox import GraphSyncOutbox
from app.models.log_entry import LogEntry
from app.models.upload import Upload
from app.services import graph_sync_worker as worker
from app.tests.helpers import GOOD_PW, bearer, login, make_user


def _queued_event(upload_id=None):
    with SessionLocal() as db:
        event = LogEntry(event_type="login_success", raw_log="Accepted publickey", upload_id=upload_id)
        db.add(event)
        db.flush()
        job = GraphSyncOutbox(sync_key=f"log:{event.id}", log_id=event.id)
        db.add(job)
        db.commit()
        return job.id


def test_worker_retries_an_empty_exception_and_recovers(monkeypatch):
    outbox_id = _queued_event()

    def disconnected(_, upload):
        raise OSError()

    monkeypatch.setattr(worker.graph_sync_service, "sync_event_to_graph", disconnected)
    worker._process(*worker._claim_one())
    assert worker._claim_one() is None
    with SessionLocal() as db:
        row = db.get(GraphSyncOutbox, outbox_id)
        assert row.status == "retry"
        assert row.last_error == "OSError"
        assert row.locked_at is None
        row.next_attempt_at = datetime.utcnow() - timedelta(seconds=1)
        db.commit()

    monkeypatch.setattr(worker.graph_sync_service, "sync_event_to_graph", lambda _, upload: True)
    worker._process(*worker._claim_one())
    with SessionLocal() as db:
        row = db.get(GraphSyncOutbox, outbox_id)
        assert row.status == "synced"
        assert row.attempts == 2 and row.synced_at is not None
        assert row.last_error is None


def test_worker_requeues_a_newer_generation_written_during_projection(monkeypatch):
    outbox_id = _queued_event()

    def project(_, upload):
        with SessionLocal() as db:
            db.get(GraphSyncOutbox, outbox_id).generation += 1
            db.commit()
        return True

    monkeypatch.setattr(worker.graph_sync_service, "sync_event_to_graph", project)
    worker._process(*worker._claim_one())
    with SessionLocal() as db:
        row = db.get(GraphSyncOutbox, outbox_id)
        assert (row.status, row.generation, row.synced_at) == ("queued", 2, None)


def test_projection_waits_for_user_upload_completion(monkeypatch):
    with SessionLocal() as db:
        upload = Upload(username="portal-user", session_id="test-session", status="processing")
        db.add(upload)
        db.commit()
        upload_id = upload.id

    outbox_id = _queued_event(upload_id)
    assert worker._claim_one() is None
    with SessionLocal() as db:
        db.get(Upload, upload_id).status = "completed"
        db.commit()

    writes = []
    monkeypatch.setattr(worker.graph_sync_service, "sync_event_to_graph",
                        lambda log, upload: writes.append((log.upload_id, upload.session_id)) or True)
    claimed = worker._claim_one()
    assert claimed[0] == outbox_id
    worker._process(*claimed)
    worker._process(*claimed)
    assert writes == [(upload_id, "test-session")]


@pytest.mark.parametrize("filename, content, message", [
    ("excluded.bin", b"content", "Unsupported file format"),
    ("empty.log", b"", "File is empty"),
    ("empty.json", b"[]", "No parseable log records"),
])
def test_upload_rejects_invalid_files_without_creating_events_or_jobs(client, filename, content, message):
    make_user("upload-test")
    headers = bearer(login(client, "upload-test", GOOD_PW).json()["access_token"])
    response = client.post("/api/v1/logs/upload", headers=headers, files={"file": (filename, content)})
    assert response.status_code == 400
    assert message in response.json()["detail"]["file_results"][0]["error"]
    with SessionLocal() as db:
        assert db.query(LogEntry).count() == 0
        assert db.query(GraphSyncOutbox).count() == 0
