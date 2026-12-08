from datetime import datetime, timedelta, timezone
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
    response = client.delete(f"{base}/admin/uploads", params={**params, "confirm": True}, headers=admin)
    assert response.status_code == 200, response.text
    result = response.json()
    assert result["deleted_ids"] == ids[:1]
    status_url = f"{base}/admin/upload-deletions/{result['graph_batch']}"
    assert client.get(status_url, headers=admin).json() == {"complete": False}
    with SessionLocal() as db:
        assert db.get(LogEntry, log_id) is None and db.get(Alert, alert_id) is None
        assert {row.id for row in db.query(Upload)} == set(ids[1:])
        assert db.query(AuditLog).filter_by(user="delete-admin", action="delete_log_upload").count() == 1
        job = db.query(GraphSyncOutbox).one()
        assert job.deletion == {"log_ids": [log_id], "alert_ids": [alert_id]}
        job_id = job.id

    with patch.object(graph_sync_worker.graph_sync_service, "delete_projection", return_value=False):
        graph_sync_worker._process(*graph_sync_worker._claim_one())
    assert client.get(status_url, headers=admin).json() == {"complete": False}
    with SessionLocal() as db:
        job = db.get(GraphSyncOutbox, job_id)
        assert job.status == "retry"
        job.next_attempt_at = datetime.utcnow() - timedelta(seconds=1)
        db.commit()
    with patch.object(graph_sync_worker.graph_sync_service, "delete_projection", return_value=True):
        graph_sync_worker._process(*graph_sync_worker._claim_one())
    assert client.get(status_url, headers=admin).json() == {"complete": True}
