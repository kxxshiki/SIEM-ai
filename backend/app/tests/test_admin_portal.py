from datetime import datetime, timedelta, timezone
from time import perf_counter
from unittest.mock import patch

from app.db.postgres import SessionLocal
from app.ml.models.audit_log import AuditLog
from app.ml.models.user import UserRole
from app.models.alert import Alert
from app.models.graph_sync_outbox import GraphSyncOutbox
from app.models.log_entry import LogEntry
from app.models.upload import Upload
from app.services import graph_sync_worker
from app.tests.helpers import GOOD_PW, bearer, login_portal, make_user


def headers(client, username, role):
    make_user(username, role=role)
    return bearer(login_portal(client, username, GOOD_PW, role.value).json()["access_token"])


def test_audit_pagination_and_exports_share_filters(client):
    admin = headers(client, "audit-admin", UserRole.admin)
    regular = headers(client, "audit-user", UserRole.user)
    now = datetime.utcnow()
    with SessionLocal() as db:
        db.add_all([
            AuditLog(user="actor", action="delete_log_upload", target="=unsafe", timestamp=now),
            AuditLog(user="actor", action="delete_log_upload", target="<tag>", timestamp=now - timedelta(hours=1)),
            AuditLog(user="actor", action="delete_log_upload", target="old", timestamp=now - timedelta(days=8)),
        ])
        db.commit()
    base = "/api/v1/auth/admin/audit-log"
    params = {"module": "Log Management", "status": "Success"}
    assert client.get(f"{base}/page", headers=regular).status_code == 403
    assert client.get(f"{base}/export", headers=regular).status_code == 403
    first = client.get(f"{base}/page", params={**params, "limit": 1}, headers=admin).json()
    assert first["has_more"] and first["events"][0]["target"] == "=unsafe"
    second = client.get(f"{base}/page", params={**params, "limit": 1, "skip": 1}, headers=admin).json()
    assert not second["has_more"] and second["events"][0]["target"] == "<tag>"
    csv = client.get(f"{base}/export", params=params, headers=admin).text
    assert "'=unsafe" in csv and "<tag>" in csv and "old" not in csv
    printable = client.get(f"{base}/export", params={**params, "format": "print"}, headers=admin).text
    assert "&lt;tag&gt;" in printable and "<tag>" not in printable
    all_time = client.get(f"{base}/page", params={**params, "time_range": "all"}, headers=admin).json()
    assert len(all_time["events"]) == 3


def test_bulk_delete_preserves_out_of_scope_records_and_retries_graph_cleanup(client):
    admin = headers(client, "delete-admin", UserRole.admin)
    regular = headers(client, "delete-user", UserRole.user)
    now = datetime.utcnow()
    with SessionLocal() as db:
        recent = Upload(username="delete-user", status="completed", filename="recent.log", created_at=now)
        old = Upload(username="delete-user", status="completed", filename="old.log", created_at=now - timedelta(days=8))
        active = Upload(username="delete-user", status="processing", filename="active.log", created_at=now)
        db.add_all([recent, old, active])
        db.flush()
        ids = [item.id for item in [recent, old, active]]
        log = LogEntry(upload_id=recent.id, source="syslog", severity="high", raw_log="recent", created_at=now)
        db.add(log)
        db.flush()
        alert = Alert(log_id=log.id, alert_type="test", rule_name="test", severity="high")
        db.add(alert)
        db.flush()
        log_id, alert_id = log.id, alert.id
        db.add(GraphSyncOutbox(sync_key=f"log:{log_id}", log_id=log_id))
        db.commit()

    params = {"time_range": "24h", "before": datetime.now(timezone.utc).isoformat()}
    base = "/api/v1/logs"
    assert client.delete(f"{base}/admin/uploads", params={**params, "confirm": True}, headers=regular).status_code == 403
    assert client.delete(f"{base}/admin/uploads", params=params, headers=admin).status_code == 400
    logs = client.get(base, params={"time_range": "24h", "uploader": "delete-user", "source": "syslog",
                                  "severity": "high", "search": "recent", "limit": 1}, headers=admin).json()
    assert logs["total"] == 1 and logs["logs"][0]["id"] == log_id
    acceptance_started = perf_counter()
    response = client.delete(f"{base}/admin/uploads", params={**params, "confirm": True}, headers=admin)
    acceptance_ms = (perf_counter() - acceptance_started) * 1000
    assert response.status_code == 200, response.text
    result = response.json()
    assert result["deleted_ids"] == ids[:1]
    status_url = f"{base}/upload-deletions/{result['graph_batch']}"
    status = client.get(status_url, headers=admin).json()
    assert status["complete"] is False
    assert status["status"] == "processing"
    assert status["postgresql"] == status["neo4j"] == "pending"
    assert status["dashboard"] == "complete"
    with SessionLocal() as db:
        assert db.get(LogEntry, log_id) is not None and db.get(Alert, alert_id) is not None
        assert db.get(Upload, ids[0]).status == "deleting"
        assert {row.id for row in db.query(Upload)} == set(ids)
        assert db.query(AuditLog).filter_by(user="delete-admin", action="delete_log_upload").count() == 1
        job = next(row for row in db.query(GraphSyncOutbox).filter_by(deletion_batch=result["graph_batch"])
                   if row.postgres_deletion and not row.postgres_deletion.get("finalize"))
        assert job.deletion == {"log_ids": [log_id], "alert_ids": [alert_id]}
        job_id = job.id

    with patch.object(graph_sync_worker.graph_sync_service, "delete_projection", return_value=False):
        cleanup_started = perf_counter()
        graph_sync_worker._process(*graph_sync_worker._claim_jobs(1, deletion_only=True)[0])
        postgres_cleanup_ms = (perf_counter() - cleanup_started) * 1000
    print(f"Delete acceptance: {acceptance_ms:.2f} ms; PostgreSQL chunk cleanup: {postgres_cleanup_ms:.2f} ms (Neo4j failure injected)")
    status = client.get(status_url, headers=admin).json()
    assert status["complete"] is False
    # The upload row remains until the durable finalizer has completed, so the
    # PostgreSQL stage must stay pending even after a chunk has been purged.
    assert status["postgresql"] == "pending" and status["neo4j"] == "retrying"
    assert status["dashboard"] == "complete"
    with SessionLocal() as db:
        job = db.get(GraphSyncOutbox, job_id)
        assert job.status == "retry"
        assert db.get(LogEntry, log_id) is None and db.get(Alert, alert_id) is None
    # The upload finalizer may complete independently once all PostgreSQL
    # partitions are purged, while the graph receipt continues to retry.
    with patch.object(graph_sync_worker.graph_sync_service, "delete_projection", return_value=True):
        graph_sync_worker._process(*graph_sync_worker._claim_jobs(1, deletion_only=True)[0])
    with SessionLocal() as db:
        assert db.get(Upload, ids[0]) is None
        job = db.get(GraphSyncOutbox, job_id)
        job.next_attempt_at = datetime.utcnow() - timedelta(seconds=1)
        db.commit()
    with patch.object(graph_sync_worker.graph_sync_service, "delete_projection", return_value=True):
        graph_sync_worker._process(*graph_sync_worker._claim_jobs(1, deletion_only=True)[0])
    status = client.get(status_url, headers=admin).json()
    assert status["complete"] is True
    assert status["postgresql"] == status["neo4j"] == status["dashboard"] == "complete"


def test_bulk_delete_large_upload_uses_bounded_receipts_and_purges_postgres_on_graph_failure(client):
    admin = headers(client, "large-delete-admin", UserRole.admin)
    now = datetime.utcnow()
    with SessionLocal() as db:
        upload = Upload(username="large-source", status="completed", filename="large.json", created_at=now)
        db.add(upload)
        db.flush()
        logs = [LogEntry(upload_id=upload.id, source="syslog", raw_log=f"event-{index}", created_at=now,
                         timestamp=now - timedelta(days=200) if index % 2 else now)
                for index in range(2401)]
        db.add_all(logs)
        db.flush()
        alerts = [Alert(upload_id=upload.id, log_id=event.id, alert_type="large-test", rule_name="test",
                        severity="high") for event in logs[::10]]
        db.add_all(alerts)
        db.commit()
        upload_id = upload.id

    started = perf_counter()
    response = client.delete("/api/v1/logs/admin/uploads", params={
        "confirm": True, "time_range": "all", "before": (now + timedelta(seconds=1)).isoformat(),
    }, headers=admin)
    acceptance_ms = (perf_counter() - started) * 1000
    assert response.status_code == 200, response.text
    batch = response.json()["graph_batch"]
    with SessionLocal() as db:
        receipt_count = db.query(GraphSyncOutbox).filter_by(deletion_batch=batch).count()
        assert receipt_count == 4  # three bounded event/alert partitions and a durable finalizer
        assert db.query(Upload).filter_by(id=upload_id, status="deleting").count() == 1

    started = perf_counter()
    with patch.object(graph_sync_worker.graph_sync_service, "delete_projection", return_value=False):
        jobs = graph_sync_worker._claim_jobs(100, deletion_only=True)
        assert len(jobs) == receipt_count
        graph_sync_worker._process_batch(jobs)
    cleanup_ms = (perf_counter() - started) * 1000
    with SessionLocal() as db:
        assert db.query(LogEntry).count() == 0
        assert db.query(Alert).count() == 0
        assert db.get(Upload, upload_id) is None
        assert db.query(AuditLog).filter_by(user="large-delete-admin", action="delete_log_uploads").count() == 1
        assert db.query(GraphSyncOutbox).filter_by(deletion_batch=batch, status="retry").count() == receipt_count
    status = client.get(f"/api/v1/logs/upload-deletions/{batch}", headers=admin).json()
    assert status["complete"] is False and status["neo4j"] == "retrying"
    assert status["postgresql"] == status["dashboard"] == "complete"
    print(f"Delete 2,401 logs + 241 alerts: accepted in {acceptance_ms:.2f} ms; PostgreSQL purge {cleanup_ms:.2f} ms (Neo4j unavailable)")


def test_upload_operation_status_reports_ingestion_detection_graph_and_scope(client):
    owner = headers(client, "operation-status-owner", UserRole.user)
    other = headers(client, "operation-status-other", UserRole.user)
    with SessionLocal() as db:
        upload = Upload(username="operation-status-owner", status="processing", filename="status.log")
        db.add(upload)
        db.flush()
        log = LogEntry(upload_id=upload.id, raw_log="failed password", created_at=datetime.utcnow())
        db.add(log)
        db.flush()
        job = GraphSyncOutbox(sync_key=f"status-log:{log.id}", log_id=log.id)
        db.add(job)
        db.commit()
        upload_id, job_id = upload.id, job.id

    path = f"/api/v1/logs/uploads/{upload_id}/operation-status"
    assert client.get(path, headers=other).status_code == 404
    status = client.get(path, headers=owner).json()
    assert status["status"] == "processing"
    assert {step["label"]: step["status"] for step in status["steps"]} == {
        "Upload receipt": "complete", "PostgreSQL ingestion": "processing",
        "Threat detection": "pending", "Neo4j graph synchronization": "pending",
        "Dashboard synchronization": "pending",
    }

    with SessionLocal() as db:
        upload = db.get(Upload, upload_id)
        upload.status = "completed"
        upload.logs_parsed = 1
        upload.alerts_created = 1
        graph_job = db.get(GraphSyncOutbox, job_id)
        graph_job.status = "retry"
        graph_job.last_error = "temporary test failure"
        db.commit()
    status = client.get(path, headers=owner).json()
    assert status["status"] == "warning"
    assert next(step for step in status["steps"] if step["label"] == "Neo4j graph synchronization")["status"] == "retrying"

    with SessionLocal() as db:
        graph_job = db.get(GraphSyncOutbox, job_id)
        graph_job.status = "synced"
        graph_job.last_error = None
        db.commit()
    status = client.get(path, headers=owner).json()
    assert status["status"] == "success"
    assert all(step["status"] == "complete" for step in status["steps"])
