import json
import os
from datetime import datetime, timezone
from pathlib import Path
from threading import Event
from time import perf_counter

from app.db.postgres import SessionLocal
from app.graph import graph_client, graph_schema
from app.models.alert import Alert
from app.models.graph_sync_outbox import GraphSyncOutbox
from app.models.log_entry import LogEntry
from app.models.upload import Upload
from app.ml.models.audit_log import AuditLog
from app.config import settings
from app.ml.models.user import UserRole
from app.services import graph_sync_worker, log_processing_service, upload_worker
from app.tests.helpers import GOOD_PW, bearer, login, login_portal, make_user

SUMMARY = "/api/v1/dashboard/summary"


def test_ingested_spam_alert_is_visible_to_its_owner_and_admin_only(client, monkeypatch):
    from app.api.v1 import logs

    monkeypatch.setattr(logs, "investigate_alerts_batch", lambda ids: None)
    owner = make_user("spam-owner")
    other = make_user("spam-other")
    admin = make_user("spam-admin", role=UserRole.admin)
    owner_headers = bearer(login(client, owner.username, GOOD_PW).json()["access_token"])
    other_headers = bearer(login(client, other.username, GOOD_PW).json()["access_token"])
    admin_headers = bearer(login_portal(client, admin.username, GOOD_PW, "admin").json()["access_token"])
    source = json.dumps([{"event_type": "spam_detected", "raw_log": "Mail gateway blocked a message as spam"}])
    assert client.post("/api/v1/logs/upload", headers=owner_headers,
                       files={"file": ("mail.json", source, "application/json")}).status_code == 200
    endpoint = "/api/v1/alerts/spam"
    owner_alerts = client.get(endpoint, headers=owner_headers).json()["alerts"]
    assert [alert["alert_type"] for alert in owner_alerts] == ["Spam Detected"]
    assert client.get(endpoint, headers=other_headers).json()["alerts"] == []
    assert client.get(endpoint, headers=admin_headers).json()["alerts"][0]["id"] == owner_alerts[0]["id"]
    assert client.get(endpoint).status_code == 401


def test_user_uploads_20_files_in_one_request(client, monkeypatch, tmp_path):
    monkeypatch.setattr(settings, "UPLOAD_STAGING_DIR", str(tmp_path))
    jobs = []
    monkeypatch.setattr(upload_worker, "enqueue", jobs.extend)
    user = make_user("batch-user")
    headers = bearer(login(client, user.username, GOOD_PW).json()["access_token"])
    files = [
        ("files", (f"log-{index}.log", bytes([index]) * (32 * 1024), "text/plain"))
        for index in range(20)
    ]
    endpoint = "/api/v1/logs/upload/batch"

    started = perf_counter()
    response = client.post(endpoint, headers=headers, files=files)
    print(f"20-file user batch (640 KiB) acknowledgment: {(perf_counter() - started) * 1000:.1f} ms")
    assert response.status_code == 202
    results = response.json()["file_results"]
    assert len(jobs) == len(results) == 20
    assert [row["filename"] for row in results] == [entry[1][0] for entry in files]
    assert all(row["status"] == "queued" for row in results)
    with SessionLocal() as db:
        assert db.query(Upload).filter_by(username=user.username, status="queued").count() == 20
    payloads = {name: payload for _, (name, payload, _) in files}
    assert all(Path(path).read_bytes() == payloads[name] for _, path, name, _ in jobs)

    duplicate = client.post(endpoint, headers=headers, files=[files[0], files[0], ("files", ("empty.log", b""))])
    replayed = duplicate.json()["file_results"]
    assert [row["status"] for row in replayed] == ["duplicate", "duplicate", "failed"]
    assert replayed[0]["upload_id"] == replayed[1]["upload_id"] == results[0]["upload_id"]
    assert len(list(tmp_path.iterdir())) == 20

    with SessionLocal() as db:
        db.get(Upload, results[1]["upload_id"]).status = "failed"
        db.commit()
    resumed = client.post(endpoint, headers=headers, files=files[:2], data={"retry_failed": "false"})
    assert [row["upload_id"] for row in resumed.json()["file_results"]] == [row["upload_id"] for row in results[:2]]
    retried = client.post(endpoint, headers=headers, files=files[:2])
    assert [row["status"] for row in retried.json()["file_results"]] == ["duplicate", "queued"]


def test_async_user_upload_reports_saved_counts_and_duplicate_attempt_accurately(client, monkeypatch, tmp_path):
    monkeypatch.setattr(settings, "UPLOAD_STAGING_DIR", str(tmp_path))
    monkeypatch.setattr(graph_sync_worker, "notify", lambda: None)
    monkeypatch.setattr(log_processing_service.investigation_worker, "enqueue", lambda ids: None)
    jobs = []
    monkeypatch.setattr(upload_worker, "enqueue", jobs.extend)
    user = make_user("async-counts")
    headers = bearer(login(client, user.username, GOOD_PW).json()["access_token"])
    content = b"".join(
        f"Dec  7 11:05:0{index} host sshd[{41 + index}]: Failed password for invalid user backup from 203.0.113.77 port 22 ssh2\n".encode()
        for index in range(1, 6)
    ) + b"Dec  7 11:05:06 host sshd[47]: Accepted publickey for backup from 203.0.113.77 port 53022 ssh2\n"

    accepted = client.post("/api/v1/logs/upload/batch", headers=headers,
                           files={"files": ("auth.log", content, "text/plain")})
    assert accepted.status_code == 202
    result = accepted.json()["file_results"][0]
    assert result["status"] == "queued"
    assert result["logs_parsed"] == result["logs_failed"] == result["alerts_created"] == 0
    assert len(jobs) == 1

    log_processing_service.process_uploaded_logs_batch(jobs)
    current = client.get("/api/v1/logs/uploads", headers=headers, params={"ids": result["upload_id"]})
    assert current.status_code == 200
    saved = current.json()[0]
    assert (saved["status"], saved["logs_parsed"], saved["logs_failed"], saved["alerts_created"]) == (
        "completed", 6, 0, 1,
    )
    with SessionLocal() as db:
        assert db.query(LogEntry).filter_by(upload_id=result["upload_id"]).count() == 6
        assert db.query(Alert).filter_by(upload_id=result["upload_id"]).count() == 1
        assert db.query(GraphSyncOutbox).filter(GraphSyncOutbox.log_id.in_(
            db.query(LogEntry.id).filter_by(upload_id=result["upload_id"]),
        )).count() == 7

    duplicate = client.post("/api/v1/logs/upload/batch", headers=headers,
                            files={"files": ("auth.log", content, "text/plain")})
    repeated = duplicate.json()["file_results"][0]
    assert repeated["status"] == "duplicate"
    assert repeated["upload_id"] == result["upload_id"]
    assert "already uploaded" in repeated["message"].lower()
    assert repeated["logs_parsed"] == repeated["alerts_created"] == 0
    assert repeated["duplicate_upload"]["id"] == result["upload_id"]
    assert repeated["duplicate_upload"]["filename"] == "auth.log"
    assert repeated["duplicate_upload"]["size_bytes"] == len(content)
    assert repeated["duplicate_upload"]["status"] == "completed"


def test_duplicate_overwrite_replaces_only_upload_records_and_keeps_graph_receipt_and_audit(client, monkeypatch, tmp_path):
    monkeypatch.setattr(settings, "UPLOAD_STAGING_DIR", str(tmp_path))
    monkeypatch.setattr(graph_sync_worker, "notify", lambda: None)
    monkeypatch.setattr(log_processing_service.investigation_worker, "enqueue", lambda ids: None)
    jobs = []
    monkeypatch.setattr(upload_worker, "enqueue", jobs.extend)
    user = make_user("overwrite-owner")
    headers = bearer(login(client, user.username, GOOD_PW).json()["access_token"])
    content = b"".join(
        f"Dec  7 11:05:0{index} host sshd[{41 + index}]: Failed password for invalid user backup from 203.0.113.77 port 22 ssh2\n".encode()
        for index in range(1, 6)
    )
    first = client.post("/api/v1/logs/upload/batch", headers=headers,
                        files={"files": ("auth.log", content, "text/plain")}).json()["file_results"][0]
    log_processing_service.process_uploaded_logs_batch(jobs[:])
    jobs.clear()
    duplicate = client.post("/api/v1/logs/upload/batch", headers=headers,
                            files={"files": ("auth.log", content, "text/plain")}).json()["file_results"][0]
    assert duplicate["status"] == "duplicate"

    other = make_user("overwrite-other")
    other_headers = bearer(login(client, other.username, GOOD_PW).json()["access_token"])
    denied = client.post(f"/api/v1/logs/uploads/{first['upload_id']}/overwrite", headers=other_headers,
                         files={"file": ("auth.log", content, "text/plain")})
    assert denied.status_code == 404

    response = client.post(f"/api/v1/logs/uploads/{first['upload_id']}/overwrite", headers=headers,
                           files={"file": ("auth.log", content, "text/plain")})
    assert response.status_code == 202, response.text
    assert response.json()["status"] == "queued"
    assert len(jobs) == 1
    with SessionLocal() as db:
        assert db.query(LogEntry).filter_by(upload_id=first["upload_id"]).count() == 0
        assert db.query(Alert).filter_by(upload_id=first["upload_id"]).count() == 0
        assert db.query(Upload).filter_by(id=first["upload_id"], status="queued").count() == 1
        assert db.query(GraphSyncOutbox).filter(GraphSyncOutbox.deletion_batch.isnot(None)).count() == 1
        assert db.query(AuditLog).filter_by(action="overwrite_log_upload").count() == 1

    log_processing_service.process_uploaded_logs_batch(jobs)
    with SessionLocal() as db:
        assert db.query(LogEntry).filter_by(upload_id=first["upload_id"]).count() == 5
        assert db.query(Alert).filter_by(upload_id=first["upload_id"]).count() == 1
        assert db.query(AuditLog).filter_by(action="overwrite_log_upload").count() == 1

    deleted = client.delete(f"/api/v1/logs/uploads/{first['upload_id']}", headers=headers)
    assert deleted.status_code == 204
    fresh = client.post("/api/v1/logs/upload/batch", headers=headers,
                        files={"files": ("auth.log", content, "text/plain")}).json()["file_results"][0]
    assert fresh["status"] == "queued"
    assert fresh["upload_id"] != first["upload_id"]
    with SessionLocal() as db:
        assert db.query(AuditLog).filter_by(action="overwrite_log_upload").count() == 1


def test_reprocess_is_repeat_safe_and_does_not_duplicate_logs_alerts_or_graph_rows(client, monkeypatch):
    monkeypatch.setattr(graph_sync_worker, "notify", lambda: None)
    monkeypatch.setattr(log_processing_service.investigation_worker, "enqueue", lambda ids: None)
    jobs = []
    monkeypatch.setattr(upload_worker, "enqueue", jobs.extend)
    threshold_modes = []
    evaluate = log_processing_service.rule_engine_service.evaluate_batch
    def observe_reprocess_mode(rows, ids, **kwargs):
        threshold_modes.append(kwargs.get("count_thresholds", True))
        return evaluate(rows, ids, **kwargs)
    monkeypatch.setattr(log_processing_service.rule_engine_service, "evaluate_batch", observe_reprocess_mode)
    user = make_user("reprocess-owner")
    headers = bearer(login(client, user.username, GOOD_PW).json()["access_token"])
    content = b'[{"event_type":"spam_detected","raw_log":"Mail gateway blocked a message as spam"}]'
    accepted = client.post("/api/v1/logs/upload/batch", headers=headers,
                           files={"files": ("auth.log", content, "text/plain")}).json()["file_results"][0]
    log_processing_service.process_uploaded_logs_batch(jobs[:])
    endpoint = f"/api/v1/logs/uploads/{accepted['upload_id']}/reprocess"
    other = make_user("reprocess-other")
    denied = client.post(endpoint, headers=bearer(login(client, other.username, GOOD_PW).json()["access_token"]))
    assert denied.status_code == 404
    before = client.post(endpoint, headers=headers)
    assert before.status_code == 202, before.text
    assert before.json()["status"] == "processing"
    assert threshold_modes[-1] is False
    with SessionLocal() as db:
        counts = (db.query(LogEntry).filter_by(upload_id=accepted["upload_id"]).count(),
                  db.query(Alert).filter_by(upload_id=accepted["upload_id"]).count(),
                  db.query(GraphSyncOutbox).count())
        assert counts == (1, 1, 2)
        assert db.query(AuditLog).filter_by(action="reprocess_log_upload").count() == 1
    repeated = client.post(endpoint, headers=headers)
    assert repeated.status_code == 202
    with SessionLocal() as db:
        assert db.query(LogEntry).filter_by(upload_id=accepted["upload_id"]).count() == 1
        assert db.query(Alert).filter_by(upload_id=accepted["upload_id"]).count() == 1
        assert db.query(GraphSyncOutbox).count() == 2
        assert db.query(AuditLog).filter_by(action="reprocess_log_upload").count() == 2


def test_admin_upload_acknowledges_before_processing_and_keeps_deduplication(client, monkeypatch, tmp_path):
    monkeypatch.setattr(settings, "UPLOAD_STAGING_DIR", str(tmp_path))
    monkeypatch.setattr(log_processing_service.investigation_worker, "enqueue", lambda ids: None)
    admin = make_user("upload-admin", role=UserRole.admin)
    member = make_user("upload-member")
    headers = bearer(login_portal(client, admin.username, GOOD_PW, "admin").json()["access_token"])
    member_headers = bearer(login(client, member.username, GOOD_PW).json()["access_token"])
    entered, release = Event(), Event()
    parse = log_processing_service.iter_file_records
    file = ("access.log", b"Dec  7 11:05:01 host sshd[42]: Accepted publickey for demo from 192.0.2.80 port 53022 ssh2")
    endpoint = "/api/v1/logs/admin/upload"

    def blocked_parser(*args):
        entered.set()
        assert release.wait(10), "Upload was not acknowledged before processing"
        return parse(*args)

    monkeypatch.setattr(log_processing_service, "iter_file_records", blocked_parser)
    assert client.post(endpoint, headers=member_headers, files={"file": file}).status_code == 403
    try:
        started = perf_counter()
        response = client.post(endpoint, headers=headers, files={"file": file})
        print(f"Admin upload acknowledgment for {len(file[1])} bytes: {(perf_counter() - started) * 1000:.1f} ms")
        assert response.status_code == 202
        assert response.json()["status"] == "queued"
        upload_id = response.json()["upload_id"]
        assert entered.wait(5)
        with SessionLocal() as db:
            assert db.get(Upload, upload_id).status == "processing"
            assert db.query(LogEntry).filter_by(upload_id=upload_id).count() == 0
        assert client.post(endpoint, headers=headers, files={"file": file}).json()["status"] == "duplicate"
    finally:
        release.set()
        upload_worker.stop()

    with SessionLocal() as db:
        assert db.get(Upload, upload_id).status == "completed"
        log = db.query(LogEntry).filter_by(upload_id=upload_id).one()
        assert log.source_file == "access.log"
        assert db.query(GraphSyncOutbox).filter_by(log_id=log.id, alert_id=None).count() == 1
    assert list(tmp_path.iterdir()) == []


def test_real_log_upload_flows_through_detection_and_projection_outbox(client, monkeypatch):
    monkeypatch.setattr(settings, "DATA_SCOPE", "all")
    make_user("ingest-user")
    headers = bearer(login(client, "ingest-user", GOOD_PW).json()["access_token"])
    payload = [{
        "timestamp": "2026-12-06T10:00:00Z",
        "username": "backup",
        "ip_address": "203.0.113.77",
        "platform": "Linux",
        "raw_log": "GET /search?q=1 UNION SELECT username,password FROM accounts",
    }, {
        "timestamp": "2026-12-06T10:00:01Z",
        "username": "backup",
        "ip_address": "192.0.2.80",
        "platform": "Linux",
        "raw_log": "Accepted publickey for backup from 192.0.2.80 port 53022 ssh2",
    }]

    response = client.post(
        "/api/v1/logs/upload",
        headers=headers,
        files={"file": ("auth.json", json.dumps(payload), "application/json")},
    )

    assert response.status_code == 200, response.text
    result = response.json()["file_results"][0]
    assert result["logs_saved"] == 2
    assert result["alerts_created"] == 1
    summary = client.get(SUMMARY, headers=headers).json()
    assert summary["total_logs"] == 2 and summary["total_alerts"] == 1
    assert client.get("/api/v1/logs", params={"timeline": "session", "time_basis": "event"},
                      headers=headers).json()["total"] == 2
    assert client.get("/api/v1/logs", params={"timeline": "24h", "time_basis": "event"},
                      headers=headers).json()["total"] == 0
    visible_alerts = client.get("/api/v1/alerts", headers=headers).json()
    assert visible_alerts["total"] == 1
    assert visible_alerts["alerts"][0]["rule_name"] == "signature_match"
    assert visible_alerts["alerts"][0]["severity"] == "high"

    params = {"timeline": "session", "severity": "HIGH",
              "attack_type": visible_alerts["alerts"][0]["alert_type"],
              "status": visible_alerts["alerts"][0]["status"], "search": "auth.json", "limit": 1}
    assert client.get("/api/v1/alerts", params=params, headers=headers).json()["total"] == 1
    paged = client.get("/api/v1/alerts", params={**params, "skip": 1}, headers=headers).json()
    assert paged["total"] == 1 and paged["alerts"] == []
    assert client.get("/api/v1/alerts", params={**params, "search": "auth%.json"}, headers=headers).json()["total"] == 0

    duplicate = client.post(
        "/api/v1/logs/upload",
        headers=headers,
        files={"file": ("renamed.json", json.dumps(payload), "application/json")},
    )
    assert duplicate.status_code == 200
    assert duplicate.json()["file_results"][0]["status"] == "duplicate"
    assert duplicate.json()["alerts_created"] == 0

    alert_id = visible_alerts["alerts"][0]["id"]
    alert_path = f"/api/v1/alerts/{alert_id}"
    graph_path = "/api/v1/graph"
    make_user("other-user")
    other = bearer(login(client, "other-user", GOOD_PW).json()["access_token"])
    assert client.get(alert_path, headers=headers).status_code == 200
    assert client.get(alert_path, headers=other).status_code == 404
    assert client.post(f"{alert_path}/investigate", headers=other).status_code == 404
    assert client.put(f"{alert_path}/action", headers=other, json={"action": "RESOLVED"}).status_code == 404
    assert client.post(f"{graph_path}/sync/{alert_id}", headers=other).status_code == 404
    assert client.get(f"{graph_path}/correlation/ip/203.0.113.77", headers=other).status_code == 403
    assert client.get(SUMMARY, headers=other).json()["total_logs"] == 0
    make_user("review-admin", role=UserRole.admin)
    admin = bearer(login_portal(client, "review-admin", GOOD_PW, "admin").json()["access_token"])
    assert client.get(alert_path, headers=admin).status_code == 200

    with SessionLocal() as db:
        assert db.query(Upload).count() == 1
        assert db.query(LogEntry).count() == 2
        assert db.query(Alert).count() == 1
        assert db.query(GraphSyncOutbox).count() == 3

    if os.environ.get("SIEM_TEST_LIVE_GRAPH") == "1":
        _verify_live_projection(client, monkeypatch, headers, other, admin)


def _verify_live_projection(client, monkeypatch, owner, other, admin):
    uri = settings.NEO4J_URI
    monkeypatch.setattr(settings, "NEO4J_URI", "bolt://127.0.0.1:1")
    graph_client.close_driver()
    try:
        response = client.get("/api/v1/graph/visualization", headers=owner)
        assert response.status_code == 503
    finally:
        monkeypatch.setattr(settings, "NEO4J_URI", uri)
        graph_client.close_driver()
    from time import monotonic, sleep
    deadline = monotonic() + 60
    while not graph_client.check_connectivity(force=True):
        assert monotonic() < deadline, graph_client.status(probe=False)["message"]
        sleep(1)
    assert graph_schema.setup_constraints()
    with SessionLocal() as db:
        log_ids = [row[0] for row in db.query(LogEntry.id).all()]
        alert_ids = [row[0] for row in db.query(Alert.id).all()]
    assert graph_client.run_read("MATCH (n:Event) WHERE n.log_id IN $ids RETURN count(n) AS n", {"ids": log_ids}) == [{"n": 0}]
    assert graph_client.run_read("MATCH (n:Alert) WHERE n.alert_id IN $ids RETURN count(n) AS n", {"ids": alert_ids}) == [{"n": 0}]

    while item := graph_sync_worker._claim_one():
        graph_sync_worker._process(*item)
    with SessionLocal() as db:
        assert db.query(GraphSyncOutbox).filter_by(status="synced").count() == 3
    body = client.get("/api/v1/graph/visualization", headers=owner).json()
    assert sum("Event" in node["labels"] for node in body["nodes"]) == 2
    assert sum("Alert" in node["labels"] for node in body["nodes"]) == 1
    edges = {(edge["source"], edge["target"], edge["type"]) for edge in body["edges"]}
    assert len(edges) == len(body["edges"])
    assert client.get("/api/v1/graph/visualization", headers=other).json()["nodes"] == []

    report = client.get("/api/v1/reports/admin", params={"timeline": "all", "time_range": "all"}, headers=admin).json()
    assert report["summary"]["total_logs"] == 2 and report["summary"]["total_alerts"] == 1
    mitre = client.get("/api/v1/mitre/detections", params={"timeline": "all", "time_range": "all"}, headers=admin)
    assert mitre.status_code == 200

    now = datetime.now(timezone.utc).isoformat()
    deleted = client.delete("/api/v1/logs/admin/uploads", params={"confirm": True, "time_range": "all", "before": now}, headers=admin)
    assert deleted.status_code == 200, deleted.text
    assert client.get("/api/v1/logs", params={"timeline": "all"}, headers=owner).json()["total"] == 0
    assert client.get("/api/v1/alerts", params={"timeline": "all"}, headers=owner).json()["total"] == 0
    for _ in range(10):
        items = graph_sync_worker._claim_jobs(100, deletion_only=True)
        if not items:
            break
        graph_sync_worker._process_batch(items)
    deletion_status = client.get(
        f"/api/v1/logs/upload-deletions/{deleted.json()['graph_batch']}", headers=admin,
    ).json()
    assert deletion_status["complete"] is True
    assert deletion_status["postgresql"] == deletion_status["neo4j"] == deletion_status["dashboard"] == "complete"
    assert graph_client.run_read("MATCH (n) RETURN count(n) AS n") == [{"n": 0}]

    payload = [{"timestamp": "2026-12-06T10:00:00Z", "username": "backup", "ip_address": "203.0.113.77",
                "platform": "Linux", "raw_log": "Failed password for invalid user backup from 203.0.113.77 port 22 ssh2"},
               {"timestamp": "2026-12-06T10:00:01Z", "username": "backup", "ip_address": "192.0.2.80",
                "platform": "Linux", "raw_log": "Accepted publickey for backup from 192.0.2.80 port 53022 ssh2"}]
    reupload = client.post("/api/v1/logs/upload", headers=owner,
                           files={"file": ("auth.json", json.dumps(payload), "application/json")})
    assert reupload.status_code == 200, reupload.text
    assert reupload.json()["file_results"][0]["logs_saved"] == 2
    session_summary = client.get(SUMMARY, headers=owner).json()
    assert session_summary["total_logs"] == 2 and session_summary["total_alerts"] == 1
    while item := graph_sync_worker._claim_one():
        graph_sync_worker._process(*item)
    counts = graph_client.run_read("MATCH (e:Event) RETURN count(e) AS n")
    assert counts == [{"n": 2}]
    alert_counts = graph_client.run_read("MATCH (a:Alert) RETURN count(a) AS n")
    with SessionLocal() as db:
        persisted_logs = db.query(LogEntry).count()
        persisted_alerts = db.query(Alert).count()
    assert persisted_logs == 2 and persisted_alerts == 1
    assert counts == [{"n": persisted_logs}] and alert_counts == [{"n": persisted_alerts}]
