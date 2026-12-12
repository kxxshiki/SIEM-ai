from datetime import datetime, timedelta, timezone

from app.db.postgres import SessionLocal
from app.ml.models.user import UserRole
from app.models.alert import Alert
from app.models.log_entry import LogEntry
from app.tests.helpers import GOOD_PW, bearer, login, login_portal, make_user


def sessions(client):
    admin = make_user("rule-admin", role=UserRole.admin)
    member = make_user("rule-member")
    return (
        bearer(login_portal(client, admin.username, GOOD_PW, "admin").json()["access_token"]),
        bearer(login(client, member.username, GOOD_PW).json()["access_token"]),
    )


def test_custom_rule_lifecycle_and_ingestion(client):
    admin, member = sessions(client)
    base = "/api/v1/detection-rules"
    payload = {"title": "Test syslog match", "description": "Test description", "severity": "high",
               "category": "Operations", "field": "severity", "value": "low"}
    assert client.post(base, headers=member, json=payload).status_code == 403
    assert client.post(base, headers=admin, json={**payload, "field": "raw_log"}).status_code == 422
    created = client.post(base, headers=admin, json=payload)
    assert created.status_code == 201, created.text
    assert created.json()["active"] is False
    id_ = created.json()["id"]
    target = f"{base}/{id_}"
    assert client.patch(target, headers=admin, json={"active": True}).json()["active"]
    assert client.put(target, headers=admin, json={**payload, "title": "Updated rule"}).status_code == 200
    ingest = client.post("/api/v1/logs/upload", headers=member, files={
        "file": ("app.log", "<14>Dec 09 12:00:00 host application: Application started\n", "text/plain"),
    })
    assert ingest.status_code == 200, ingest.text
    with SessionLocal() as db:
        # Choose a normalized matcher known to occur in the real ingest path.
        record = db.query(LogEntry).one()
        custom = db.query(Alert).filter_by(rule_name=f"custom:{id_}").first()
        assert record.severity == "low"
        assert custom is not None and custom.alert_type == "Updated rule"
    assert client.patch(target, headers=admin, json={"active": False}).json()["active"] is False
    assert client.delete(target, headers=admin).status_code == 204
    assert client.patch(target, headers=admin, json={"active": True}).status_code == 404
    events = client.get(f"{base}/timeline", headers=admin, params={"rule_name": f"custom:{id_}"}).json()["events"]
    assert {event["action"] for event in events} == {
        "created", "activated", "modified", "detected", "deactivated", "deleted",
    }


def test_admin_report_uses_one_date_window_for_evidence_and_records(client):
    admin, member = sessions(client)
    base = "/api/v1/reports/admin"
    assert client.get(base, headers=member).status_code == 403
    assert client.get(base, headers=admin, params={"time_range": "custom"}).status_code == 422
    now = datetime.now(timezone.utc)
    with SessionLocal() as db:
        for index, timestamp in enumerate((now - timedelta(minutes=1), now - timedelta(days=8))):
            row = LogEntry(created_at=timestamp.replace(tzinfo=None), source="test")
            db.add(row)
            db.flush()
            db.add(Alert(log_id=row.id, alert_type="test alert", rule_name="test", severity="low", created_at=timestamp,
                         status="RESOLVED" if index == 0 else "NEW",
                         resolved_at=now if index == 0 else None))
        db.commit()
    recent = client.get(base, headers=admin)
    assert recent.status_code == 200, recent.text
    report = recent.json()
    assert report["summary"]["total_logs"] == report["summary"]["total_alerts"] == 1
    assert len(report["alerts"]) == len(report["logs"]) == 1
    assert sum(point["count"] for point in report["summary"]["threat_trend"]) == 1
    assert sum(point["low"] for point in report["summary"]["remediation_activity"]) == 1
    assert any(item["status"] == "Not Assessed" for item in report["compliance"])
    all_time = client.get(base, headers=admin, params={"time_range": "all"}).json()
    assert all_time["summary"]["total_alerts"] == 2
    old_date = (now - timedelta(days=8)).date().isoformat()
    custom = client.get(base, headers=admin, params={
        "time_range": "custom", "date_from": old_date, "date_to": old_date,
    }).json()
    assert custom["summary"]["total_alerts"] == 1
    assert custom["alerts"][0]["id"] != report["alerts"][0]["id"]
