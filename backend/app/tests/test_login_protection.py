import os
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from threading import Barrier
from time import time

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import func, select

from app.config import settings
from app.db.postgres import SessionLocal
from app.graph import graph_client, graph_schema
from app.main import app
from app.ml.models.user import UserRole
from app.models.alert import Alert
from app.models.graph_sync_outbox import GraphSyncOutbox
from app.models.log_entry import LogEntry
from app.models.login_limit import LoginLimit
from app.services import graph_sync_worker, login_protection as risk
from app.tests.helpers import API, GOOD_PW, bearer, get_user, login_portal, make_user, wrong_code

WRONG = "wrong-password-never-store-this"


@pytest.fixture
def clock(monkeypatch):
    current = time()

    def advance(seconds):
        nonlocal current
        current += seconds

    monkeypatch.setattr(risk, "_now", lambda db: current)
    return advance


def _begin(client, ident, password=WRONG, portal=""):
    return client.post(f"{API}/{portal}login", data={"username": ident, "password": password})


def _verify(client, challenge, code, portal=""):
    return client.post(f"{API}/{portal}login/verify", json={"code": code},
                       headers={"X-Login-Challenge": challenge.json()["challenge_token"]})


def _client_at(ip):
    async def app_with_source(scope, receive, send):
        await app({**scope, "client": (ip, 1234)}, receive, send)

    return closing(TestClient(app_with_source))


def _failures(db):
    return db.scalar(select(func.count()).select_from(LogEntry).where(LogEntry.source == "siem_auth"))


@pytest.mark.parametrize("role", [UserRole.user, UserRole.admin])
def test_repeated_successful_sign_ins(client, outbox, role):
    user = make_user("repeated", role=role)
    for _ in range(12):
        assert login_portal(client, user.username, GOOD_PW, role.value).status_code == 200
    assert len(outbox.emails_to(user.email)) == (0 if role == UserRole.admin else 12)
    with SessionLocal() as db:
        assert _failures(db) == 0
        assert not db.scalar(select(LoginLimit.key).where(LoginLimit.key.like("auth:account:%")))


def test_progressive_delay_and_expiration(client, clock, outbox):
    make_user("target")
    for position in range(1, 11):
        attempt = _begin(client, "target")
        assert attempt.status_code == 401
        if 5 <= position < 10:
            throttled = _begin(client, "target")
            seconds = 2 ** (position - 5)
            assert throttled.status_code == 429
            assert int(throttled.headers["Retry-After"]) == seconds
            clock(seconds)
    denied = _begin(client, "target", GOOD_PW)
    assert denied.status_code == 429 and denied.headers["Retry-After"] == "900"
    assert outbox.emails == []
    clock(899)
    assert _begin(client, "target").headers["Retry-After"] == "1"
    clock(1)
    assert _begin(client, "target").status_code == 401
    with SessionLocal() as db:
        assert _failures(db) == 11
        assert db.scalar(select(Alert.alert_type)) == "authentication_brute_force"


def test_restriction_expires_even_if_window_is_longer(client, clock, monkeypatch):
    monkeypatch.setattr(settings, "LOGIN_RESTRICTION_SECONDS", 10)
    make_user("target")
    for count in range(1, 11):
        assert _begin(client, "target").status_code == 401
        if 5 <= count < 10:
            clock(2 ** (count - 5))
    assert _begin(client, "target").headers["Retry-After"] == "10"
    clock(10)
    assert _begin(client, "target").status_code == 401
    assert _begin(client, "target").status_code == 401


def test_failure_window_is_rolling(client, clock):
    make_user("rolling")
    for _ in range(4):
        assert _begin(client, "rolling").status_code == 401
    clock(890)
    assert _begin(client, "rolling").status_code == 401
    clock(10)
    for _ in range(4):
        assert _begin(client, "rolling").status_code == 401
    assert _begin(client, "rolling").status_code == 429


def test_only_mfa_completion_resets_streak_and_preserves_logs(client, outbox, clock):
    user = make_user("target")
    for _ in range(4):
        assert _begin(client, user.username).status_code == 401
    assert _begin(client, user.email).status_code == 401
    assert _begin(client, user.username, GOOD_PW).status_code == 200
    with SessionLocal() as db:
        assert len(db.get(LoginLimit, risk.account_key("", user.id)).failures) == 5
    pending = _begin(client, user.username, GOOD_PW)
    code = outbox.login_code(user.email)
    assert _verify(client, pending, wrong_code(code)).status_code == 400
    assert _verify(client, pending, code).status_code == 200
    for _ in range(5):
        assert _begin(client, user.email).status_code == 401
    assert _begin(client, user.email).status_code == 429
    with SessionLocal() as db:
        assert _failures(db) == 11


def test_unknown_and_known_restriction_responses_match(client, clock):
    make_user("known")
    for ident in ("known", "unknown"):
        for _ in range(5):
            assert _begin(client, ident).status_code == 401
    known, unknown = [_begin(client, ident) for ident in ("known", "unknown")]
    assert known.status_code == unknown.status_code == 429
    assert known.json() == unknown.json()
    assert known.headers["Retry-After"] == unknown.headers["Retry-After"]


def test_alias_rotation_uses_the_same_account_source_budget(client, clock):
    user = make_user("target", role=UserRole.admin)
    for index in range(10):
        assert _begin(client, user.email if index % 2 else user.username, portal="admin/").status_code == 401
    for identifier in (user.username, user.email, "unknown-account"):
        denied = _begin(client, identifier, portal="admin/")
        assert denied.status_code == 429 and denied.headers["Retry-After"] == "900"
    with SessionLocal() as db:
        assert db.scalars(select(Alert.alert_type)).all() == ["authentication_brute_force"]


def test_distributed_attack_does_not_lock_admin_across_sources(outbox):
    user = make_user("administrator", role=UserRole.admin)
    for index in range(10):
        with _client_at(f"192.0.2.{index + 1}") as attacker:
            # Alternate aliases and portals to exercise canonical account aggregation.
            assert _begin(attacker, user.email if index % 2 else user.username,
                          portal="admin/" if index % 2 else "").status_code == 401
    with _client_at("198.51.100.1") as owner:
        assert login_portal(owner, user.username, GOOD_PW, "admin").status_code == 200
    with SessionLocal() as db:
        assert db.scalar(select(Alert.alert_type)) == "authentication_distributed_attack"
        assert _failures(db) == 10


def test_admin_spray_recovery_on_same_source_still_requires_password(client, outbox, clock):
    user = make_user("target", role=UserRole.admin)
    for index in range(10):
        assert _begin(client, f"spray-{index}").status_code == 401
        if 4 <= index < 9:
            clock(2 ** (index - 4))
    assert _begin(client, user.username, GOOD_PW, "admin/").status_code == 429
    endpoint = f"{API}/login/recovery"
    assert client.post(endpoint, json={"token": "untrusted" * 5}).status_code == 400
    assert client.post(f"{API}/forgot-password", json={"email": user.email}).status_code == 200
    proof = {"token": outbox.reset_token(user.email)}
    recovery = client.post(endpoint, json=proof)
    assert recovery.status_code == 200 and "HttpOnly" in recovery.headers["Set-Cookie"]
    assert recovery.json() == {"portal": "admin"}
    assert client.post(endpoint, json=proof).status_code == 400
    assert _begin(client, user.username, WRONG, "admin/").status_code == 401
    result = _begin(client, user.username, GOOD_PW, "admin/")
    assert result.status_code == 200 and result.json()["access_token"]
    assert len(outbox.emails_to(user.email)) == 1  # Recovery email only.
    assert get_user(user.username).hashed_password == user.hashed_password
    assert _begin(client, "fresh-target").status_code == 429
    with SessionLocal() as db:
        assert db.scalar(select(Alert.alert_type)) == "authentication_password_spray"


def test_security_events_project_through_outbox_and_staff_dashboard(client, outbox, clock, monkeypatch):
    admin = make_user("staff", role=UserRole.admin)
    target = make_user("target")
    token = login_portal(client, admin.username, GOOD_PW, "admin").json()["access_token"]
    owner = bearer(login_portal(client, target.username, GOOD_PW, "user").json()["access_token"])
    for position in range(1, 11):
        assert _begin(client, target.username).status_code == 401
        if 5 <= position < 10:
            clock(2 ** (position - 5))
    headers = bearer(token)
    feed = client.get("/api/v1/notifications", headers=owner).json()
    assert [item["title"] for item in feed["popups"]] == ["Suspicious sign-in activity"]
    assert feed["popups"][0]["to"] == "/settings/sessions"
    assert client.get("/api/v1/notifications", headers=headers).json()["items"] == []
    dashboard = client.get("/api/v1/dashboard/summary?refresh=true", headers=headers)
    assert dashboard.json()["total_logs"] == 10
    assert dashboard.json()["attack_types"] == [{"name": "authentication_brute_force", "count": 1}]
    assert client.get("/api/v1/alerts/admin", headers=headers).json()["total"] == 1
    live_graph = os.environ.get("SIEM_TEST_LIVE_GRAPH") == "1"
    writes = []
    if live_graph:
        assert graph_schema.setup_constraints()
    else:
        monkeypatch.setattr(graph_client, "is_available", lambda: True)
        monkeypatch.setattr(graph_client, "run_write", lambda query, params: writes.append((query, params)) or True)
    while item := graph_sync_worker._claim_one():
        graph_sync_worker._process(*item)
    if live_graph:
        assert graph_client.run_read(
            "MATCH (e:Event)-[:TRIGGERED]->(a:Alert {alert_type: 'authentication_brute_force'}) "
            "WHERE e.event_type = 'authentication_password_failed' RETURN count(a) AS alerts", {},
        ) == [{"alerts": 1}]
        assert graph_client.run_read(
            "MATCH (e:Event {event_type: 'authentication_password_failed'}) RETURN count(e) AS events", {},
        ) == [{"events": 10}]
    else:
        assert len(writes) == 11
        assert any(params.get("alert_type") == "authentication_brute_force" for _, params in writes)
        assert all(WRONG not in str(params) and token not in str(params) for _, params in writes)
    with SessionLocal() as db:
        statuses = db.scalars(select(GraphSyncOutbox.status)).all()
        assert statuses == ["synced"] * 11
        assert all(WRONG not in raw for raw in db.scalars(select(LogEntry.raw_log)))


def test_request_budget_counts_malformed_and_successful_requests(client, outbox, monkeypatch):
    monkeypatch.setattr(settings, "LOGIN_REQUEST_LIMIT", 2)
    user = make_user("target")
    assert client.post(f"{API}/admin/login").status_code == 422
    pending = _begin(client, user.username, GOOD_PW)
    limited = client.post(f"{API}/login", data={"username": user.username, "password": GOOD_PW},
                          headers={"Origin": settings.FRONTEND_URL})
    assert limited.status_code == 429
    assert "retry-after" in limited.headers["Access-Control-Expose-Headers"].lower()
    assert _verify(client, pending, outbox.login_code(user.email)).status_code == 200


def test_concurrent_failures_and_single_use_otp(client, outbox, clock):
    user = make_user("target")
    barrier = Barrier(10)

    def attempt(_):
        barrier.wait(timeout=10)
        return _begin(client, user.username).status_code

    with ThreadPoolExecutor(max_workers=10) as pool:
        statuses = list(pool.map(attempt, range(10)))
    assert sorted(statuses) == [401] * 5 + [429] * 5
    with SessionLocal() as db:
        assert _failures(db) == 5
    clock(1)
    with ThreadPoolExecutor(max_workers=4) as pool:
        starts = list(pool.map(lambda _: _begin(client, user.username, GOOD_PW), range(4)))
    assert all(start.status_code == 200 for start in starts)
    assert len(outbox.emails_to(user.email)) == 1
    code = outbox.login_code(user.email)
    with ThreadPoolExecutor(max_workers=4) as pool:
        assert sorted(pool.map(lambda start: _verify(client, start, code).status_code, starts)) == [200, 400, 400, 400]


@pytest.mark.parametrize("portal,role", [("", UserRole.user), ("admin/", UserRole.admin)])
def test_swagger_openapi_flow(client, outbox, portal, role):
    user = make_user("swagger", role=role)
    assert "SwaggerUIBundle" in client.get("/docs").text
    schema = client.get("/openapi.json").json()
    assert schema["components"]["securitySchemes"]["HTTPBearer"]["scheme"] == "bearer"
    pending = _begin(client, user.username, GOOD_PW, portal)
    if role == UserRole.admin:
        assert schema["paths"][f"{API}/admin/login"]["post"]["responses"]["200"]["content"]["application/json"]["schema"]["$ref"].endswith("/Token")
        token = pending.json()["access_token"]
    else:
        assert schema["paths"][f"{API}/login/verify"]["post"]["parameters"][0]["name"] == "X-Login-Challenge"
        challenge = pending.json()["challenge_token"]
        assert client.get(f"{API}/me", headers=bearer(challenge)).status_code == 401
        token = _verify(client, pending, outbox.login_code(user.email)).json()["access_token"]
    assert client.get(f"{API}/me", headers=bearer(token)).json()["role"] == role.value
