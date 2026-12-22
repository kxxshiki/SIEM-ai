from datetime import datetime
from types import SimpleNamespace

from app.services import ai_investigation


class FakeDB:
    def __init__(self, rows):
        self.rows = rows

    def rollback(self):
        pass

    def execute(self, _query):
        return self

    def all(self):
        return self.rows


def _evidence():
    return [
        ai_investigation.Evidence(1, "brute_force", None, False),
        ai_investigation.Evidence(2, "brute_force", None, False),
    ]


def test_graph_relationships_are_verified_against_scoped_postgres_evidence(monkeypatch):
    now = datetime(2026, 1, 1, 12)
    rows = [
        SimpleNamespace(id=1, ip_address="192.0.2.8", username="alice", device="host-a", event_time=now),
        SimpleNamespace(id=2, ip_address="192.0.2.8", username="bob", device="host-b", event_time=now),
    ]
    monkeypatch.setattr(ai_investigation.graph_client, "run_read", lambda *_: [{
        "seed_id": 1, "other_id": 2, "entity_labels": ["IP"],
        "entity_value": "192.0.2.8",
        "seed_relationship": "GENERATED", "other_relationship": "GENERATED",
    }])
    result, status = ai_investigation._verify_graph_context(FakeDB(rows), _evidence())
    assert status == "verified"
    assert [item.graph_correlated for item in result] == [True, True]


def test_stale_graph_edges_are_not_used(monkeypatch):
    now = datetime(2026, 1, 1, 12)
    rows = [
        SimpleNamespace(id=1, ip_address="192.0.2.8", username="alice", device="host-a", event_time=now),
        SimpleNamespace(id=2, ip_address="198.51.100.7", username="bob", device="host-b", event_time=now),
    ]
    monkeypatch.setattr(ai_investigation.graph_client, "run_read", lambda *_: [{
        "seed_id": 1, "other_id": 2, "entity_labels": ["IP"],
        "entity_value": "203.0.113.99",
        "seed_relationship": "GENERATED", "other_relationship": "GENERATED",
    }])
    result, status = ai_investigation._verify_graph_context(FakeDB(rows), _evidence())
    assert status == "stale_or_unverified"
    assert not any(item.graph_correlated for item in result)


def test_graph_context_outbound_is_pseudonymous():
    signal = ai_investigation.Signal(reference=1, correlated=True, mapped=False, graph_verified=True)
    assert signal.model_dump() == {"reference": 1, "correlated": True, "mapped": False, "graph_verified": True}


def test_graph_mode_status_survives_workflow_state_and_unavailable_graph(monkeypatch):
    from pydantic import SecretStr
    from app.config import settings
    from app.core.scope import DataScope
    from app.db.postgres import SessionLocal
    from app.models.alert import Alert
    from app.models.log_entry import LogEntry
    from app.models.upload import Upload
    from app.tests.helpers import make_user

    user = make_user("graph-mode-status")
    with SessionLocal() as db:
        upload = Upload(username=user.username, owner_id=user.id, session_id="graph-status",
                        filename="synthetic.log", status="completed", logs_parsed=1, alerts_created=1)
        db.add(upload)
        db.flush()
        event = LogEntry(upload_id=upload.id, event_type="brute_force", ip_address="192.0.2.45",
                         username="synthetic-user", raw_log="SYNTHETIC-PRIVATE-CANARY")
        db.add(event)
        db.flush()
        alert = Alert(log_id=event.id, upload_id=upload.id, alert_type="test", rule_name="test",
                      severity="high", risk_score=75, status="NEW")
        db.add(alert)
        db.commit()
        alert_id, upload_id = alert.id, upload.id

    monkeypatch.setattr(ai_investigation.graph_client, "run_read", lambda *_: None)
    monkeypatch.setattr(settings, "GEMINI_API_KEY", SecretStr("synthetic-test-key"))
    outbound = []

    def provider(request):
        outbound.append(request.model_dump())
        return ai_investigation.ProviderAnswer(recommendations=[
            ai_investigation.Recommendation(step="review_source", references=[1]),
        ])

    monkeypatch.setattr(ai_investigation, "_provider_request", provider)
    scope = DataScope(mode="user", upload_ids=[upload_id], logs=1, alerts=1, key="graph-status-test")
    with SessionLocal() as db:
        result = ai_investigation.investigate(
            db, scope, user.id, alert_id=alert_id, evidence_mode="postgres_graph",
        )

    assert result.evidence_mode == "postgres_graph"
    assert result.graph_context_status == "unavailable"
    assert outbound[0]["signals"] == [{
        "reference": 1, "correlated": False, "mapped": False, "graph_verified": False,
    }]
    assert "SYNTHETIC-PRIVATE-CANARY" not in str(outbound)
