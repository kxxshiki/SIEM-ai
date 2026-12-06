
import re
from datetime import datetime, timedelta

import pytest
from jose import jwt
from passlib.context import CryptContext

from app.config import settings
from app.core.security import create_access_token
from app.main import app
from app.tests.helpers import (
    API,
    GOOD_PW,
    bearer,
    get_user,
    login,
    login_portal,
    make_user,
    register,
    set_user,
)


def test_admin_can_soft_delete_a_user_and_revoke_access(client):
    from app.ml.models.user import UserRole

    admin = make_user("directory-admin", role=UserRole.admin)
    member = make_user("directory-member")
    admin_headers = bearer(login_portal(client, admin.username, GOOD_PW, "admin").json()["access_token"])
    member_headers = bearer(login(client, member.username, GOOD_PW).json()["access_token"])
    directory = f"{API}/admin/users"
    target = f"{directory}/{member.id}"

    assert client.delete(target, headers=member_headers).status_code == 403
    assert client.delete(f"{directory}/{admin.id}", headers=admin_headers).status_code == 409
    assert client.delete(target, headers=admin_headers).status_code == 204
    assert get_user(member.username).status == "deleted"
    assert client.get(f"{API}/me", headers=member_headers).status_code == 401
    assert login(client, member.username, GOOD_PW).status_code == 403
    assert client.post(f"{target}/status", params={"status": "active"}, headers=admin_headers).status_code == 404
    assert all(row["id"] != member.id for row in client.get(directory, headers=admin_headers).json())
    events = client.get(f"{API}/admin/audit-log", headers=admin_headers).json()
    assert any(event["action"] == "user_deleted" and event["user"] == admin.username
               and event["target"] == member.username for event in events)
    assert any(event["action"] == "login" and event["user"] == member.username for event in events)

ME = f"{API}/me"


def _token(client, user="bob", pw=GOOD_PW):
    r = login(client, user, pw)
    assert r.status_code == 200, r.text
    return r.json()["access_token"]


def test_valid_login_returns_token_with_version(client):
    make_user("bob")
    r = login(client, "bob", GOOD_PW)
    assert r.status_code == 200 and r.json()["username"] == "bob"
    claims = jwt.decode(
        r.json()["access_token"],
        settings.SECRET_KEY,
        algorithms=[settings.ALGORITHM],
    )
    assert claims["tv"] == 0 and claims["sub"] == "bob"


def test_login_by_email(client):
    make_user("bob", email="bob@example.com")
    assert login(client, "bob@example.com", GOOD_PW).status_code == 200


def test_wrong_password_and_unknown_user_look_identical(client):
    make_user("bob")
    a = login(client, "bob", "Wrong#Pass12345")
    b = login(client, "nobody", "Wrong#Pass12345")
    assert a.status_code == b.status_code == 401 and a.json() == b.json()


def test_pending_account_cannot_login(client, outbox):
    register(client)
    r = login(client, "alice", GOOD_PW)
    assert r.status_code == 403
    d = r.json()["detail"]
    assert d["code"] == "approval_required"
    assert "administrator approval" in d["message"].lower()
    assert "verification_token" not in d


def test_awaiting_and_disabled_accounts_cannot_login(client):
    make_user("bob", status="awaiting_approval")
    make_user("carl", status="disabled")
    assert login(client, "bob", GOOD_PW).json()["detail"]["code"] == "approval_required"
    assert login(client, "carl", GOOD_PW).json()["detail"]["code"] == "account_disabled"


def test_me_requires_a_valid_token(client):
    make_user("bob")
    assert client.get(ME).status_code == 401
    assert client.get(ME, headers=bearer("garbage")).status_code == 401
    assert client.get(
        ME, headers=bearer(_token(client))
    ).json()["username"] == "bob"


def test_expired_wrong_secret_and_unknown_user_tokens_rejected(client):
    make_user("bob")
    expired = create_access_token(
        {"sub": "bob", "tv": 0}, timedelta(minutes=-1)
    )
    forged = jwt.encode(
        {
            "sub": "bob",
            "tv": 0,
            "exp": datetime.utcnow() + timedelta(minutes=5),
        },
        "some-other-secret",
        algorithm=settings.ALGORITHM,
    )
    ghost = create_access_token(
        {"sub": "ghost", "tv": 0}, timedelta(minutes=5)
    )
    for token in (expired, forged, ghost):
        assert client.get(ME, headers=bearer(token)).status_code == 401


def test_token_types_are_not_interchangeable(client):
    make_user("bob")
    access = _token(client)
    assert client.get(
        f"{API}/verification-status", headers=bearer(access)
    ).status_code == 401


def test_version_bump_revokes_old_tokens(client):
    make_user("bob")
    token = _token(client)
    set_user("bob", token_version=5)
    assert client.get(ME, headers=bearer(token)).status_code == 401


def test_logout_revokes_all_tokens(client):
    make_user("bob")
    t1, t2 = _token(client), _token(client)
    assert client.post(
        f"{API}/logout", headers=bearer(t1)
    ).status_code == 204
    assert client.get(ME, headers=bearer(t1)).status_code == 401
    assert client.get(ME, headers=bearer(t2)).status_code == 401
    assert login(client, "bob", GOOD_PW).status_code == 200


def test_disabling_user_kills_existing_token(client):
    make_user("bob")
    token = _token(client)
    set_user("bob", status="disabled")
    assert client.get(ME, headers=bearer(token)).status_code == 401


def test_changing_username_case_does_not_bypass_limit(client):
    make_user("bob")
    for name in ("bob", "BOB", "Bob", "bOb", "boB"):
        login(client, name, "Wrong#Pass12345")
    response = login(client, "BOB", "Wrong#Pass12345")
    assert response.status_code == 429 and "Retry-After" in response.headers


def test_success_resets_failure_counter(client):
    make_user("bob")
    for _ in range(4):
        login(client, "bob", "Wrong#Pass12345")
    assert login(client, "bob", GOOD_PW).status_code == 200
    for _ in range(4):
        login(client, "bob", "Wrong#Pass12345")
    assert login(client, "bob", GOOD_PW).status_code == 200


def test_legacy_bcrypt_user_logs_in_and_is_upgraded(client):
    legacy = CryptContext(schemes=["bcrypt"]).hash("admin123")
    make_user("old", hashed=legacy)
    assert get_user("old").hashed_password.startswith("$2")
    assert login(client, "old", "admin123").status_code == 200
    assert get_user("old").hashed_password.startswith("$argon2id$")
    assert login(client, "old", "admin123").status_code == 200


def test_every_get_route_requires_authentication(client):
    """Sweep GET routes under /api/v1, excluding intentionally public routes."""
    PUBLIC = {
        "/api/v1/auth/options",
        "/api/v1/auth/oauth/providers",
        "/api/v1/auth/oauth/{provider}/start",
        "/api/v1/auth/oauth/{provider}/callback",
    }
    open_routes = []

    for route in app.routes:
        path = getattr(route, "path", "")
        methods = getattr(route, "methods", None) or set()

        if (
            not path.startswith("/api/v1")
            or "GET" not in methods
            or path in PUBLIC
        ):
            continue

        response = client.get(re.sub(r"\{[^}]+\}", "1", path))
        if response.status_code not in (401, 403):
            open_routes.append((path, response.status_code))

    assert not open_routes, (
        f"routes reachable without a token: {open_routes}"
    )


def test_active_legacy_user_can_login_without_prior_email_verification(
    client, outbox
):
    """Legacy-style user: active, no phone, never verified anything."""
    make_user("old")
    set_user("old", email_verified_at=None)
    response = login(client, "old", GOOD_PW)
    assert response.status_code == 200
    assert outbox.login_code("old@example.com").isdigit()
    assert "verify-email" not in outbox.emails[-1]["text"]


def test_numeric_username_still_logs_in(client):
    make_user("123456789")
    assert login(client, "123456789", GOOD_PW).status_code == 200
