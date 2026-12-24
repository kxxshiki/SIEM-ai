import ssl

import certifi

from app.graph import graph_client


def test_custom_neo4j_ca_verifies_hostname_and_certificate(monkeypatch):
    calls = {}
    sentinel = object()

    def driver(uri, **kwargs):
        calls.update(uri=uri, **kwargs)
        return sentinel

    monkeypatch.setattr(graph_client, "_driver", None)
    monkeypatch.setattr(graph_client.settings, "NEO4J_URI", "bolt+s://neo4j:7687")
    monkeypatch.setattr(graph_client.settings, "NEO4J_USER", "neo4j")
    monkeypatch.setattr(graph_client.settings, "NEO4J_PASSWORD", "test-only")
    monkeypatch.setattr(graph_client.settings, "NEO4J_CA_CERT", certifi.where())
    monkeypatch.setattr(graph_client.GraphDatabase, "driver", driver)

    assert graph_client.get_driver() is sentinel
    assert calls["uri"] == "bolt://neo4j:7687"
    assert calls["ssl_context"].verify_mode == ssl.CERT_REQUIRED
    assert calls["ssl_context"].check_hostname
