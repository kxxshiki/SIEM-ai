from datetime import datetime, timedelta
from uuid import uuid4

from app.config import settings
from app.core.scope import DataScope
from app.db.postgres import SessionLocal
from app.graph import graph_client, postgres_graph_service
from app.ml.models.user import UserRole
from app.models.alert import Alert
from app.models.graph_sync_outbox import GraphSyncOutbox
from app.models.log_entry import LogEntry
from app.models.mitre_technique import MitreTechnique
from app.models.upload import Upload
from app.services import ai_investigation, graph_sync_worker
from app.services.neo4j_service import get_graph_context
from app.tests.helpers import GOOD_PW, bearer, login_portal, make_user


def _records(owner_name="postgres-graph-owner"):
    owner = make_user(owner_name)
    with SessionLocal() as db:
        upload = Upload(username=owner.username, owner_id=owner.id, session_id="pg-graph-session",
                        filename="graph-fixture.log", status="completed", logs_parsed=2, alerts_created=1)
        db.add(upload)
        db.flush()
        technique = MitreTechnique(technique_id=f"T9999.{uuid4().hex}", name="Synthetic test technique",
                                   tactic="execution", description="Test-only fixture")
        db.add(technique)
        db.flush()
        at = datetime(2026, 1, 1, 12)
        first = LogEntry(upload_id=upload.id, timestamp=at, event_type="brute_force", severity="high",
                         username="shared-user", ip_address="192.0.2.44", device="shared-host",
                         platform="Linux", raw_log='{"dst_ip":"203.0.113.44"}')
        second = LogEntry(upload_id=upload.id, timestamp=at + timedelta(minutes=2),
                          event_type="brute_force", severity="medium", username="shared-user",
                          ip_address="192.0.2.44", device="shared-host", platform="Linux", raw_log="synthetic")
        db.add_all([first, second])
        db.flush()
        alert = Alert(log_id=first.id, upload_id=upload.id, alert_type="Brute Force Incident",
                      rule_name="synthetic_rule", severity="high", risk_score=88, status="NEW",
                      mitre_technique_fk=technique.id)
        db.add(alert)
        db.commit()
        return owner, upload.id, first.id, second.id, alert.id


def test_postgres_graph_payload_preserves_node_edge_contract_and_scope(monkeypatch):
    monkeypatch.setattr(settings, "GRAPH_BACKEND", "postgres")
    owner, upload_id, first_id, second_id, alert_id = _records()
    scope = DataScope(mode="user", upload_ids=[upload_id], logs=2, alerts=1, key="pg-graph-fixture")

    with SessionLocal() as db:
        graph = postgres_graph_service.visualization(db, scope, limit=100, edge_limit=500)
        correlations = postgres_graph_service.correlation(db, "ip", "192.0.2.44")
    context = get_graph_context(limit=100)

    node_labels = {label for node in graph["nodes"] for label in node["labels"]}
    edge_types = {edge["type"] for edge in graph["edges"]}
    event_ids = {node["properties"].get("log_id") for node in graph["nodes"] if "Event" in node["labels"]}
    assert event_ids == {first_id, second_id}
    assert {"Event", "Alert", "IP", "User", "Device", "MitreTechnique", "MitreTactic"} <= node_labels
    assert {"GENERATED", "SENT_TO", "PERFORMED", "INVOLVED_IN", "TRIGGERED", "MAPPED_TO", "BELONGS_TO"} <= edge_types
    assert graph["links"] == graph["edges"]
    assert correlations[0]["alert_id"] == alert_id
    assert correlations[0]["technique_id"].startswith("T9999.")
    assert context["relationship_count"] > 0
    assert all("owner_id" not in node["properties"] and "session_id" not in node["properties"]
               for node in graph["nodes"])

    # Empty/foreign scopes return no graph entities even when an entity key overlaps.
    foreign_scope = DataScope(mode="user", upload_ids=[], logs=0, alerts=0, key=f"empty:{owner.id}")
    with SessionLocal() as db:
        hidden = postgres_graph_service.visualization(db, foreign_scope)
    assert hidden["nodes"] == [] and hidden["edges"] == []


def test_postgres_graph_and_ai_context_do_not_call_neo4j(monkeypatch):
    monkeypatch.setattr(settings, "GRAPH_BACKEND", "postgres")
    monkeypatch.setattr(graph_client, "run_read", lambda *_: (_ for _ in ()).throw(AssertionError("Neo4j called")))
    _, _, first_id, second_id, _ = _records("postgres-ai-graph-owner")
    evidence = [
        ai_investigation.Evidence(first_id, "brute_force", None, False),
        ai_investigation.Evidence(second_id, "brute_force", None, False),
    ]
    with SessionLocal() as db:
        result, status = ai_investigation._verify_graph_context(db, evidence)
    assert status == "verified"
    assert all(item.graph_correlated for item in result)


def test_postgres_graph_routes_remain_authenticated_and_available_without_neo4j(client, monkeypatch):
    monkeypatch.setattr(settings, "GRAPH_BACKEND", "postgres")
    monkeypatch.setattr(graph_client, "run_read", lambda *_: (_ for _ in ()).throw(AssertionError("Neo4j called")))
    assert client.get("/api/v1/graph/health").status_code == 401
    _, _, _, _, alert_id = _records("postgres-graph-route-owner")
    admin = make_user("postgres-graph-admin", role=UserRole.admin)
    token = login_portal(client, admin.username, GOOD_PW, "admin").json()["access_token"]
    headers = bearer(token)

    health = client.get("/api/v1/graph/health", headers=headers)
    view = client.get("/api/v1/graph/visualization", headers=headers)
    assert health.status_code == 200, health.text
    assert health.json()["available"] is True
    assert health.json()["database"] == "postgres"
    assert view.status_code == 200, view.text
    assert "nodes" in view.json() and "edges" in view.json()
    assert client.get("/api/v1/graph/correlation/ip/192.0.2.44", headers=headers).json()["count"] == 1
    sync = client.post(f"/api/v1/graph/sync/{alert_id}", headers=headers)
    backfill = client.post("/api/v1/graph/backfill", headers=headers)
    assert sync.status_code == 200 and sync.json()["synced"] is True
    assert backfill.status_code == 200 and backfill.json()["failed"] == 0


def test_postgres_graph_worker_completes_projection_and_deletion_receipts(monkeypatch):
    monkeypatch.setattr(settings, "GRAPH_BACKEND", "postgres")
    monkeypatch.setattr(graph_client, "run_write", lambda *_: (_ for _ in ()).throw(AssertionError("Neo4j called")))
    _, upload_id, log_id, _, _ = _records("postgres-graph-worker-owner")
    with SessionLocal() as db:
        job = GraphSyncOutbox(sync_key=f"pg-test:{log_id}", log_id=log_id,
                              status="processing", locked_at=datetime.utcnow())
        deletion = GraphSyncOutbox(
            sync_key="pg-delete:test", deletion_batch="a" * 32,
            deletion={"log_ids": [log_id], "alert_ids": []},
            postgres_deletion={"log_ids": [log_id], "alert_ids": []},
            status="processing", locked_at=datetime.utcnow(),
        )
        db.add_all([job, deletion])
        db.commit()
        job_id, deletion_id = job.id, deletion.id

    with SessionLocal() as db:
        job = db.get(GraphSyncOutbox, job_id)
        job.locked_at = datetime.utcnow()
        db.commit()
        generation = job.generation
    graph_sync_worker._process(job_id, generation)

    with SessionLocal() as db:
        assert db.get(GraphSyncOutbox, job_id).status == "synced"
    with SessionLocal() as db:
        row = db.get(GraphSyncOutbox, deletion_id)
        row.status = "processing"
        row.locked_at = datetime.utcnow()
        db.commit()
        generation = row.generation
    graph_sync_worker._process(deletion_id, generation)
    with SessionLocal() as db:
        assert db.get(GraphSyncOutbox, deletion_id).status == "synced"
        assert db.get(LogEntry, log_id) is None
        assert db.get(Upload, upload_id) is not None
