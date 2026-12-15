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
