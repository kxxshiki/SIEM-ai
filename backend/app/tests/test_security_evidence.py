from datetime import datetime, timedelta, timezone

from pydantic import SecretStr

from app.config import settings
from app.core.scope import DataScope
from app.db.postgres import SessionLocal
from app.ml.models.user import UserRole
from app.models.alert import Alert
from app.models.log_entry import LogEntry
from app.models.mitre_technique import MitreTechnique
from app.services import ai_investigation as ai
from app.services.log_parser_service import extract_common_fields, parse_line
from app.services.normalization_service import normalize
from app.tests.helpers import GOOD_PW, bearer, login_portal, make_user


def login(client, name, role):
    make_user(name, role=role)
    return bearer(login_portal(client, name, GOOD_PW, role.value).json()["access_token"])


def alerts_with_evidence():
    with SessionLocal() as db:
        technique = db.query(MitreTechnique).filter_by(technique_id="T9999").first()
        if technique is None:
            technique = MitreTechnique(technique_id="T9999", name="Test technique", tactic="Credential Access")
            db.add(technique)
            db.flush()
        now = datetime.utcnow()
        ids = []
        for index, when in enumerate((now - timedelta(days=15), now - timedelta(hours=2), None)):
            log = LogEntry(timestamp=when, ip_address="2001:db8::1" if when else None, event_type="brute_force")
            db.add(log)
            db.flush()
            alert = Alert(log_id=log.id, alert_type="brute_force", rule_name="matched-source", severity="high",
                          ip_address="192.0.2.15" if when is None else None, mitre_technique_fk=technique.id,
                          investigation_reason="Confirmed by recorded alerts.", recommended_action="Review access controls.",
                          investigated_at=now - timedelta(days=index), created_at=now.replace(tzinfo=timezone.utc))
            db.add(alert)
            db.flush()
            ids.append(alert.id)
        db.commit()
        return ids


def test_parser_prefers_explicit_source_and_keeps_unknown_time():
    record = extract_common_fields({"source": {"ip": "[2001:db8::a]:22"}, "destination": {"ip": "192.0.2.2"},
                                    "message": "Firewall blocked request"}, "firewall.json")
    assert normalize(record)["ip_address"] == "2001:db8::a"
    assert normalize(record)["timestamp"] is None
    assert normalize(parse_line("DST=192.0.2.2 SRC=2001:db8::a"))["ip_address"] == "2001:db8::a"
    assert normalize(parse_line("DENY DST=192.0.2.2"))["ip_address"] is None


def test_monitor_and_mitre_use_linked_event_times_and_ip(client):
    admin = login(client, "evidence-admin", UserRole.admin)
    regular = login(client, "evidence-user", UserRole.user)
    old_id, recent_id, fallback_id = alerts_with_evidence()
    base = "/api/v1/alerts/admin/workspace"
    assert client.get(base, headers=regular).status_code == 403
    recent = client.get(base, headers=admin).json()
    assert [item["id"] for item in recent["alerts"]] == [fallback_id, recent_id]
    assert recent["alerts"][0]["observed_at"] is None
    assert sum(point["count"] for point in recent["summary"]["timeline"]) == 2
    scoped = client.get(base, params={"time_range": "30d", "ip": "2001:db8::1", "severity": "high",
                                    "threat_type": "brute_force", "search": "matched-source", "limit": 1, "skip": 1},
                        headers=admin).json()
    assert scoped["alerts"][0]["id"] == old_id
    assert scoped["summary"]["sources"][0]["count"] == 2
    assert scoped["summary"]["sources"][0]["severities"] == {"high": 2}
    mitre = "/api/v1/mitre/detections"
    params = {"time_range": "all", "technique": "T9999", "severity": "high"}
    assert client.get(mitre, params=params, headers=regular).status_code == 403
    summary = client.get(mitre, params=params, headers=admin).json()
    assert summary["history"][0]["count"] == 3
    detail = client.get(f"{mitre}/evidence", params=params, headers=admin).json()["alerts"][-1]
    assert detail["id"] == old_id and detail["recommended_action"] == "Review access controls."

    alerts_with_evidence()
    refreshed = client.get(mitre, params={**params, "refresh": True}, headers=admin).json()
    assert refreshed["history"][0]["count"] == 6
    assert client.get(mitre, params={**params, "refresh": True}, headers=regular).status_code == 403


def test_staff_history_reads_stored_notes_and_only_own_provider_runs(client, monkeypatch):
    author = login(client, "history-author", UserRole.admin)
    other = login(client, "history-other", UserRole.admin)
    regular = login(client, "history-regular", UserRole.user)
    alerts_with_evidence()
    monkeypatch.setattr(settings, "GEMINI_API_KEY", SecretStr("test"))
    calls = []

    def provider(outbound):
        calls.append(outbound.model_dump())
        return ai.ProviderAnswer(recommendations=[ai.Recommendation(step="review_source", references=[1])])

    monkeypatch.setattr(ai, "_provider_request", provider)
    base = "/api/v1/ai/history"
    assert client.get(base, headers=regular).status_code == 403
    assert client.get(base, headers=author).json()["records"][0]["kind"] == "recorded"
    assert not calls
    result = client.post("/api/v1/ai/analyze", json={"focus": "brute_force"}, headers=author)
    assert result.status_code == 200, result.text
    assert calls[0]["focus"] == "brute_force"
    assert all(set(signal) == {"reference", "mapped", "correlated", "graph_verified"} for signal in calls[0]["signals"])
    assert all(signal["graph_verified"] is False for signal in calls[0]["signals"])
    first = client.get(base, params={"time_range": "7d", "limit": 1}, headers=author).json()
    assert first["records"][0]["kind"] == "ai" and first["has_more"]
    assert len(calls) == 1
    assert all(row["kind"] == "recorded" for row in client.get(base, headers=other).json()["records"])

    scope = DataScope(mode="all", upload_ids=None, logs=0, alerts=0, key="test-staff")
    with SessionLocal() as db:
        for focus in ("correlation", "recurring", "suspicious_ips", "risk"):
            result = ai._retrieve({"db": db, "scope": scope, "alert_id": None, "focus": focus})
            assert result["evidence"], focus
    assert len(calls) == 1
