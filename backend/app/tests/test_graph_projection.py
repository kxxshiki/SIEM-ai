from types import SimpleNamespace

from app.graph import graph_client, graph_sync_service


def test_neo4j_driver_retries_after_a_failed_check(monkeypatch):
    class RecoveringDriver:
        def __init__(self):
            self.checks = 0

        def verify_connectivity(self):
            self.checks += 1
            if self.checks == 1:
                raise OSError("temporarily unavailable")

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
