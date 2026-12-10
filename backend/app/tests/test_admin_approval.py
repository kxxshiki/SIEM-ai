import pytest

from app.config import settings
from app.core.security import get_password_hash, verify_password
from app.core.security import create_access_token
from app.db.postgres import SessionLocal
from app.main import ensure_default_admin
from app.ml.models.user import User, UserRole
from app.tests.helpers import API, GOOD_PW, bearer, complete_signup, get_user, login, login_portal, make_user

PENDING = f"{API}/admin/pending-users"


def _admin(client):
    make_user("root", role=UserRole.admin)
    return bearer(login_portal(client, "root", GOOD_PW, "admin").json()["access_token"])


def test_approval_flow(client, outbox):
    complete_signup(client, outbox)
    assert login(client, "alice", GOOD_PW).json()["detail"]["code"] == "approval_required"
    h = _admin(client)
    r = client.get(PENDING, headers=h)
    assert r.status_code == 200 and [u["username"] for u in r.json()] == ["alice"]
    assert "hashed_password" not in r.text
    uid = get_user("alice").id
    assert client.post(f"{API}/admin/users/{uid}/approve", headers=h).status_code == 200
    assert login(client, "alice", GOOD_PW).status_code == 200


def test_reject_disables_and_revokes(client, outbox):
    vtok = complete_signup(client, outbox)
    h = _admin(client)
    uid = get_user("alice").id
    assert client.post(f"{API}/admin/users/{uid}/reject", headers=h).status_code == 200
    assert get_user("alice").status == "rejected"
    assert login(client, "alice", GOOD_PW).json()["detail"]["code"] == "account_rejected"
    assert client.get(f"{API}/verification-status", headers=bearer(vtok)).status_code == 401


def test_wrong_state_and_unknown_user(client):
    make_user("bob")                                   # already active
    h = _admin(client)
    assert client.post(f"{API}/admin/users/{get_user('bob').id}/approve", headers=h).status_code == 409
    assert client.post(f"{API}/admin/users/99999/approve", headers=h).status_code == 404


def test_only_admins_can_approve(client, outbox):
    complete_signup(client, outbox)
    uid = get_user("alice").id
    make_user("analyst1", role=UserRole.analyst)
    # Analysts have no public login portal; mint a test session to exercise RBAC.
    t = bearer(create_access_token({"sub": "analyst1", "role": "analyst", "tv": 0}))
    assert client.get(PENDING, headers=t).status_code == 403
    assert client.post(f"{API}/admin/users/{uid}/approve", headers=t).status_code == 403
    assert client.get(PENDING).status_code == 401
    assert client.post(f"{API}/admin/users/{uid}/approve").status_code == 401
    assert get_user("alice").status == "awaiting_approval"


def test_registration_requires_approval_even_if_legacy_setting_is_off(client, outbox, monkeypatch):
    monkeypatch.setattr(settings, "REQUIRE_ADMIN_APPROVAL", False)
    complete_signup(client, outbox)
    assert get_user("alice").status == "awaiting_approval"
    assert login(client, "alice", GOOD_PW).json()["detail"]["code"] == "approval_required"


def test_first_admin_uses_only_configured_credentials_and_password_is_hashed(monkeypatch):
    monkeypatch.setattr(settings, "ENV", "development")
    monkeypatch.setattr(settings, "ADMIN_USERNAME", "admin")
    monkeypatch.setattr(settings, "ADMIN_EMAIL", "admin@siem.local")
    monkeypatch.setattr(settings, "ADMIN_PASSWORD", GOOD_PW)
    with SessionLocal() as db:
        assert ensure_default_admin(db) is True
        admin = db.query(User).filter_by(username="admin").one()
        assert admin.role == UserRole.admin and admin.status == "active"
        assert admin.hashed_password != GOOD_PW
        assert verify_password(GOOD_PW, admin.hashed_password)
        admin.username = "renamed-admin"
        admin.hashed_password = get_password_hash(GOOD_PW)
        db.commit()
        assert ensure_default_admin(db) is False
        assert db.query(User).filter_by(username="admin").count() == 0


def test_first_admin_bootstrap_requires_explicit_credentials(monkeypatch):
    monkeypatch.setattr(settings, "ENV", "production")
    monkeypatch.setattr(settings, "ADMIN_USERNAME", "admin")
    monkeypatch.setattr(settings, "ADMIN_EMAIL", "")
    monkeypatch.setattr(settings, "ADMIN_PASSWORD", "")
    with SessionLocal() as db:
        with pytest.raises(RuntimeError, match="First startup requires"):
            ensure_default_admin(db)
        assert db.query(User).filter(User.role == UserRole.admin).count() == 0


def test_production_bootstrap_uses_one_time_configured_credentials(monkeypatch):
    monkeypatch.setattr(settings, "ENV", "production")
    monkeypatch.setattr(settings, "ADMIN_USERNAME", "release-root")
    monkeypatch.setattr(settings, "ADMIN_EMAIL", "release-root@security.example")
    monkeypatch.setattr(settings, "ADMIN_PASSWORD", "Violet!Raven9QuartzCloud#")
    with SessionLocal() as db:
        assert ensure_default_admin(db) is True
        admin = db.query(User).filter_by(username="release-root").one()
        assert admin.email == "release-root@security.example"
        assert admin.hashed_password != settings.ADMIN_PASSWORD
        assert verify_password(settings.ADMIN_PASSWORD, admin.hashed_password)
        assert ensure_default_admin(db) is False


def test_admin_can_create_admin_but_regular_user_cannot(client):
    h = _admin(client)
    payload = {
        "username": "second-admin", "email": "second-admin@example.com",
        "password": "River!Stone9Cloud", "confirm_password": "River!Stone9Cloud",
    }
    response = client.post(f"{API}/admin/users", headers=h, json=payload)
    assert response.status_code == 201, response.text
    assert response.json()["role"] == "admin"
    assert "hashed_password" not in response.text
    assert login_portal(client, "second-admin", payload["password"], "admin").status_code == 200

    make_user("regular")
    regular_token = bearer(login(client, "regular", GOOD_PW).json()["access_token"])
    assert client.post(f"{API}/admin/users", headers=regular_token, json={**payload, "username": "third-admin"}).status_code == 403


def test_username_and_password_changes_rotate_sessions(client):
    make_user("profile-user")
    old_token = bearer(login(client, "profile-user", GOOD_PW).json()["access_token"])
    renamed = client.post(f"{API}/account/username", headers=old_token, json={
        "username": "profile-renamed", "current_password": GOOD_PW,
    })
    assert renamed.status_code == 200, renamed.text
    new_token = bearer(renamed.json()["access_token"])
    assert client.get(f"{API}/me", headers=new_token).json()["username"] == "profile-renamed"
    assert client.get(f"{API}/me", headers=old_token).status_code == 401

    updated_password = "Bright!NewPassphrase907"
    changed = client.post(f"{API}/account/password", headers=new_token, json={
        "current_password": GOOD_PW,
        "new_password": updated_password,
        "confirm_password": updated_password,
    })
    assert changed.status_code == 200, changed.text
    assert client.get(f"{API}/me", headers=new_token).status_code == 401
    assert login(client, "profile-renamed", updated_password).status_code == 200
