from datetime import datetime, timedelta

from jose import jwt

from app.config import settings
from app.ml.models.user import UserRole
from app.tests import helpers
from app.tests.helpers import API, GOOD_PW, bearer, login_portal, make_user
from app.db.postgres import SessionLocal
from app.models.auth_challenge import AuthChallenge


def _assert_token_role(client, response, username, role):
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["username"] == username
    assert payload["role"] == role.value
    assert payload["access_token"]

    claims = jwt.decode(
        payload["access_token"],
        settings.SECRET_KEY,
        algorithms=[settings.ALGORITHM],
    )
    assert claims["sub"] == username
    me = client.get(f"{API}/me", headers=bearer(payload["access_token"]))
    assert me.status_code == 200
    assert me.json()["role"] == role.value
    assert payload["email"] == me.json()["email"]
    assert payload.get("full_name") == me.json()["full_name"]


def test_admin_password_login_returns_admin_token_without_sending_otp(client, outbox):
    admin = make_user("staff-admin", role=UserRole.admin)
    response = client.post(f"{API}/admin/login", data={"username": admin.username, "password": GOOD_PW})
    _assert_token_role(client, response, "staff-admin", UserRole.admin)
    assert "dashboard_overview" not in response.json()
    assert outbox.emails_to(admin.email) == []


def test_admin_login_can_return_the_initial_dashboard_snapshot(client):
    admin = make_user("staff-admin", role=UserRole.admin)
    response = client.post(
        f"{API}/admin/login?include_dashboard=true",
        data={"username": admin.username, "password": GOOD_PW},
    )
    assert response.status_code == 200, response.text
    assert response.headers["Cache-Control"] == "no-store"
    payload = response.json()
    overview = client.get(
        "/api/v1/dashboard/command-overview", headers=bearer(payload["access_token"]),
    )
    assert overview.status_code == 200, overview.text
    assert payload["dashboard_overview"] == overview.json()


def test_admin_login_rejects_invalid_credentials(client):
    make_user("staff-admin", role=UserRole.admin)
    response = login_portal(client, "staff-admin", "Wrong#Pass12345", "admin")
    assert response.status_code == 401


def test_regular_user_cannot_login_through_admin_portal(client):
    make_user("regular")
    response = client.post(
        f"{API}/admin/login?include_dashboard=true",
        data={"username": "regular", "password": GOOD_PW},
    )
    assert response.status_code == 403
    assert response.json()["detail"]["code"] == "portal_mismatch"


def test_admin_cannot_login_through_user_portal(client):
    make_user("staff-admin", role=UserRole.admin)
    response = login_portal(client, "staff-admin", GOOD_PW, "user")
    assert response.status_code == 403
    assert response.json()["detail"]["code"] == "portal_mismatch"


def test_regular_user_login_returns_user_token(client):
    make_user("regular")
    response = login_portal(client, "regular", GOOD_PW, "user")
    _assert_token_role(client, response, "regular", UserRole.user)


def test_login_requires_email_otp_and_wrong_password_sends_none(client):
    user = make_user("otp-user")
    wrong = login_portal(client, "otp-user", "wrong")
    assert wrong.status_code == 401
    assert helpers.ACTIVE_OUTBOX.emails_to(user.email) == []

    start = client.post(f"{API}/login", data={"username": "otp-user", "password": GOOD_PW})
    assert start.status_code == 200
    challenge = start.json()
    assert challenge["email_masked"].endswith("@example.com")
    assert "access_token" not in challenge
    code = helpers.ACTIVE_OUTBOX.login_code(user.email)
    headers = {"X-Login-Challenge": challenge["challenge_token"]}
    bad = client.post(f"{API}/login/verify", json={"code": "000000" if code != "000000" else "111111"}, headers=headers)
    assert bad.status_code == 400
    ok = client.post(f"{API}/login/verify", json={"code": code}, headers=headers)
    assert ok.status_code == 200
    assert client.get(f"{API}/me", headers=bearer(ok.json()["access_token"])).status_code == 200
    reused = client.post(f"{API}/login/verify", json={"code": code}, headers=headers)
    assert reused.status_code == 400


def test_login_otp_resend_replaces_previous_code(client):
    user = make_user("otp-resend")
    start = client.post(f"{API}/login", data={"username": "otp-resend", "password": GOOD_PW})
    challenge = start.json()
    old_code = helpers.ACTIVE_OUTBOX.login_code(user.email)
    assert client.post(f"{API}/login/resend", json={"token": challenge["challenge_token"]}).status_code == 429
    with SessionLocal() as db:
        db.query(AuthChallenge).filter_by(user_id=user.id, purpose="login_otp").update(
            {AuthChallenge.created_at: datetime.utcnow() - timedelta(seconds=settings.OTP_RESEND_COOLDOWN_SECONDS + 1)}
        )
        db.commit()
    resend = client.post(f"{API}/login/resend", json={"token": challenge["challenge_token"]})
    assert resend.status_code == 200
    renewed_challenge = resend.json()["challenge_token"]
    new_code = helpers.ACTIVE_OUTBOX.login_code(user.email)
    # Resend returns a new token bound to the replacement OTP; the old token
    # must remain invalid even when the newly sent code is correct.
    headers = {"X-Login-Challenge": challenge["challenge_token"]}
    assert client.post(f"{API}/login/verify", json={"code": old_code}, headers=headers).status_code == 400
    renewed_headers = {"X-Login-Challenge": renewed_challenge}
    assert client.post(f"{API}/login/verify", json={"code": new_code}, headers=renewed_headers).status_code == 200


def test_login_rejects_expired_otp(client):
    user = make_user("otp-expired")
    start = client.post(f"{API}/login", data={"username": "otp-expired", "password": GOOD_PW})
    challenge = start.json()
    code = helpers.ACTIVE_OUTBOX.login_code(user.email)
    with SessionLocal() as db:
        db.query(AuthChallenge).filter_by(user_id=user.id, purpose="login_otp").update(
            {AuthChallenge.expires_at: datetime.utcnow() - timedelta(seconds=1)}
        )
        db.commit()
    response = client.post(f"{API}/login/verify", json={"code": code},
                           headers={"X-Login-Challenge": challenge["challenge_token"]})
    assert response.status_code == 400
    assert "expired" in response.json()["detail"].lower()


def test_duplicate_password_submission_reuses_pending_code(client):
    user = make_user("otp-bound")
    first = client.post(f"{API}/login", data={"username": "otp-bound", "password": GOOD_PW}).json()
    first_code = helpers.ACTIVE_OUTBOX.login_code(user.email)
    second = client.post(f"{API}/login", data={"username": "otp-bound", "password": GOOD_PW}).json()
    assert len(helpers.ACTIVE_OUTBOX.emails_to(user.email)) == 1
    response = client.post(f"{API}/login/verify", json={"code": first_code},
                           headers={"X-Login-Challenge": first["challenge_token"]})
    assert response.status_code == 200
    assert client.post(f"{API}/login/verify", json={"code": first_code},
                       headers={"X-Login-Challenge": second["challenge_token"]}).status_code == 400


def test_analyst_login_endpoint_is_removed(client):
    make_user("staff-analyst", role=UserRole.analyst)
    response = login_portal(client, "staff-analyst", GOOD_PW, "analyst")
    assert response.status_code == 404


def test_ai_api_is_restricted_to_staff_roles(client):
    make_user("regular")
    user_token = login_portal(client, "regular", GOOD_PW, "user").json()["access_token"]
    denied = client.get("/api/v1/ai/health", headers=bearer(user_token))
    assert denied.status_code == 403

    make_user("staff-admin", role=UserRole.admin)
    admin_token = login_portal(client, "staff-admin", GOOD_PW, "admin").json()["access_token"]
    allowed = client.get("/api/v1/ai/health", headers=bearer(admin_token))
    assert allowed.status_code == 200
