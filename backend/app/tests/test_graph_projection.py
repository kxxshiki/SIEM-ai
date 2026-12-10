from types import SimpleNamespace
from contextlib import nullcontext

from app.graph import graph_client, graph_sync_service
from app.api.v1.graph import _admin_graph_projection_query


def test_admin_visualization_keeps_bounded_seed_neighborhood_relationships():
    query = _admin_graph_projection_query()
    assert "WHERE e.log_id IN $log_ids" in query
    assert "OPTIONAL MATCH (e)-[near]-(neighbor)" in query
    assert "neighbor.alert_id IN $alert_ids" in query
    assert "OPTIONAL MATCH (neighbor:Alert)-[mapped:MAPPED_TO]->(technique:MitreTechnique)" in query
    assert "collect(DISTINCT near) + collect(DISTINCT mapped)" in query
    assert "startNode(r)" in query and "endNode(r)" in query
    assert "LIMIT $limit" not in query


def test_neo4j_driver_retries_after_a_failed_check(monkeypatch):
    class RecoveringDriver:
        def __init__(self):
            self.checks = 0

        def session(self, **_kwargs):
            return nullcontext(self)

        def run(self, _query):
            self.checks += 1
            if self.checks == 1:
                raise OSError("temporarily unavailable")
            return SimpleNamespace(consume=lambda: None)

    driver = RecoveringDriver()
    monkeypatch.setattr(graph_client, "_driver", driver)
    monkeypatch.setattr(graph_client, "_available", False)
    monkeypatch.setattr(graph_client, "_retry_after", 0)
    monkeypatch.setattr(graph_client, "_last_check", 0)

    assert graph_client.check_connectivity(force=True) is False
    assert graph_client.check_connectivity(force=True) is True
    assert driver.checks == 2


def test_event_projection_uses_postgres_id_and_merges_entities(monkeypatch):
    captured = {}

    def write(query, params):
        captured["query"] = query
        captured["params"] = params
        return True

    monkeypatch.setattr(graph_client, "run_write", write)
    log = SimpleNamespace(
        id=42,
        upload_id=17,
        event_type="authentication_failure",
        severity="high",
        timestamp=None,
        platform="Linux",
        ip_address="192.0.2.42",
        username="analyst",
        device="host-42",
    )

    assert graph_sync_service.sync_event_to_graph(log) is True
    assert "MERGE (e:Event {log_id: $log_id})" in captured["query"]
    assert "MERGE (ip:IP {address: $ip_address})" in captured["query"]
    assert "MERGE (u:User {username: $username})" in captured["query"]
    assert "SET d:Host" in captured["query"]
    assert captured["params"]["log_id"] == 42
    assert captured["params"]["source"]["upload_id"] == 17


def test_bulk_projection_binds_properties_from_each_row(monkeypatch):
    observed = {}
    def capture(query, params):
        observed.update(query=query, params=params)
        return True
    monkeypatch.setattr(graph_client, "run_write", capture)
    log = SimpleNamespace(id=4, upload_id=None, event_type="authentication_failure", severity="high",
                          timestamp=None, platform="Linux", ip_address=None, username=None, device=None)
    assert graph_sync_service.sync_batch([(log, None, None)])
    assert "UNWIND $rows0 AS row" in observed["query"]
    assert "log_id: row.log_id" in observed["query"]
    assert "$log_id" not in observed["query"]
    assert observed["params"]["rows0"][0]["log_id"] == 4
