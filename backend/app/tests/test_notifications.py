import json
from time import monotonic, sleep

from fastapi.testclient import TestClient

from app.config import settings
from app.db.postgres import engine
from app.main import app
from app.services import graph_sync_worker
from app.services.ai_investigation import InvestigationResult
from app.services import log_processing_service
from app.graph import graph_client
from app.tests.helpers import API, GOOD_PW, bearer, login, make_user

FEED = "/api/v1/notifications"
UPLOAD = "/api/v1/logs/upload/batch"


def _file(name, event):
    raw = json.dumps([{"event_type": event, "raw_log": f"Test log for {event} in {name}"}])
    return "files", (name, raw, "application/json")


def test_upload_notifications_and_read_state_are_durable_and_private(client, monkeypatch, tmp_path):
    monkeypatch.setattr(settings, "UPLOAD_STAGING_DIR", str(tmp_path))
    # Keep the automatically detected alerts available for manual resolution in this test.
    monkeypatch.setattr(log_processing_service.investigation_worker, "enqueue", lambda ids: None)
    owner = make_user("notice-owner")
    other = make_user("notice-other")
    owner_token = login(client, owner.username, GOOD_PW).json()["access_token"]
    headers = bearer(owner_token)
    other_headers = bearer(login(client, other.username, GOOD_PW).json()["access_token"])

    first = [_file("mail.json", "spam_detected"), _file("network.json", "ddos")]
    second = [_file("access.json", "sql_injection"), ("files", ("empty-records.json", "[]", "application/json"))]
    for batch in (first, second):
        response = client.post(UPLOAD, headers=headers, files=batch)
        assert response.status_code == 202
        assert all(file["status"] == "queued" for file in response.json()["file_results"])
    replay = client.post(UPLOAD, headers=headers, files=first)
    assert all(file["status"] == "duplicate" for file in replay.json()["file_results"])

    until = monotonic() + 20
    while True:
        feed = client.get(FEED, headers=headers).json()
        titles = [item["title"] for item in feed["items"]]
        if titles.count("Log analysis completed") == 2 and "Critical alerts detected" in titles and "Log processing failures" in titles:
            break
        assert monotonic() < until, titles
        sleep(0.15)
    assert titles.count("Log upload received") == 2
    assert "Spam detected" in titles and "Threats detected" in titles
    critical = feed["popups"][0]
    assert critical["severity"] == "critical"
    assert client.get(FEED, headers=other_headers).json()["unread_count"] == 0
    base = f"{FEED}/{critical['id']}"
    assert client.get(base, headers=other_headers).status_code == 404
    assert client.post(f"{base}/read", headers=other_headers).status_code == 404
    assert client.post(f"{base}/dismiss", headers=other_headers).status_code == 404
    assert client.post(f"{base}/dismiss", headers=headers).status_code == 204
    dismissed = client.get(FEED, headers=headers).json()
    assert dismissed["unread_count"] == feed["unread_count"]
    assert all(item["id"] != critical["id"] for item in dismissed["popups"])
    assert client.get(base, headers=headers).json()["read"] is False

    alert_id = int(critical["to"].rsplit("=", 1)[1])
    assert client.put(f"/api/v1/alerts/{alert_id}/action", headers=headers, json={"action": "RESOLVED"}).status_code == 200
    # Exercise the graph worker's completion path with a successful Neo4j adapter.
    monkeypatch.setattr(graph_sync_worker.graph_sync_service, "sync_event_to_graph", lambda log, upload: True)
    monkeypatch.setattr(graph_sync_worker.graph_sync_service, "sync_alert_to_graph", lambda alert, log, upload: True)
    while (projection := graph_sync_worker._claim_one()) is not None:
        graph_sync_worker._process(*projection)
    assert [item["title"] for item in client.get(FEED, headers=headers).json()["items"]].count("Neo4j graph synchronized") == 2

    from app.api.v1 import alerts
    monkeypatch.setattr(alerts, "investigate", lambda *args, **kwargs: InvestigationResult(
        model="test-model", provider="test", analysis="Verified result", execution_time_seconds=0, evidence_count=1,
    ))
    for _ in range(2):
        assert client.post(f"/api/v1/alerts/{alert_id}/investigate", headers=headers).status_code == 200
    assert [item["title"] for item in client.get(FEED, headers=headers).json()["items"]].count("AI analysis completed") == 1

    assert client.post(f"{base}/read", headers=headers).status_code == 204
    logout_status = client.post(f"{API}/logout", headers=headers).status_code
    assert logout_status == 204
    assert client.get(FEED, headers=headers).status_code == 401
    engine.dispose()
    monkeypatch.setattr(graph_client, "request_local_startup", lambda: None)
    with TestClient(app, raise_server_exceptions=True) as restarted:
        new_headers = bearer(login(restarted, owner.username, GOOD_PW).json()["access_token"])
        reloaded = restarted.get(FEED, headers=new_headers).json()
        assert not reloaded["popups"]
        assert reloaded["unread_count"] > 0
        assert len({item["id"] for item in reloaded["items"]}) == len(reloaded["items"])
        assert any(item["title"] == "Security alert resolved" for item in reloaded["items"])
        assert restarted.get(base, headers=new_headers).json()["read"] is True
        assert restarted.get(f"/api/v1/alerts/{alert_id}", headers=new_headers).status_code == 200
        assert restarted.post(f"{FEED}/read-all", headers=new_headers).status_code == 204
        assert restarted.get(FEED, headers=new_headers).json()["unread_count"] == 0
