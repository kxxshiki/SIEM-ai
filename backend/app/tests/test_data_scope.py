from datetime import datetime, timedelta

from app.config import settings
from app.core.security import get_access_session_id
from app.models.user_session import UserSession
from app.db.postgres import SessionLocal
from app.models.upload import Upload
from tests.helpers import API, GOOD_PW, bearer, login, make_user

SUMMARY = "/api/v1/dashboard/summary"
ALERTS = "/api/v1/alerts"


def _add_upload(username, logs=5, alerts=0, age_minutes=0, headers=None):
    with SessionLocal() as db:
        session_id = get_access_session_id(headers["Authorization"].split()[1]) if headers else None
        session = db.get(UserSession, session_id) if session_id else None
        db.add(Upload(username=username, filename="t.log", logs_parsed=logs, alerts_created=alerts,
                      status="completed", session_id=session_id, owner_id=session.user_id if session else None,
                      created_at=datetime.utcnow() - timedelta(minutes=age_minutes)))
        db.commit()


def _login(client, name="bob"):
    return bearer(login(client, name, GOOD_PW).json()["access_token"])


def test_fresh_sign_in_is_empty(client):
    make_user("bob")
    h = _login(client)
    body = client.get(SUMMARY, headers=h).json()
    assert body["has_data"] is False and body["total_logs"] == 0 and body["threat_trend"] == []
    assert client.get(ALERTS, headers=h).json() == {"total": 0, "alerts": []}


def test_only_uploads_from_this_sign_in_are_shown(client):
    make_user("bob")
    previous = _login(client)
    _add_upload("bob", logs=9, age_minutes=60, headers=previous)
    h = _login(client)
    assert client.get(SUMMARY, headers=h).json()["has_data"] is False
    _add_upload("bob", logs=5, headers=h)
    body = client.get(SUMMARY, headers=h).json()
    assert body["has_data"] is True and body["total_logs"] == 5
    assert client.get(SUMMARY, headers=previous).json()["total_logs"] == 9
    for timeline in ("24h", "7d", "30d", "all"):
        assert client.get(SUMMARY, params={"timeline": timeline}, headers=h).json()["total_logs"] == 14
    today = datetime.utcnow().date().isoformat()
    custom = {"timeline": "custom", "date_from": today, "date_to": today}
    # Compare against the actual number of rows ingested today, including a midnight boundary.
    assert client.get(SUMMARY, params=custom, headers=h).json()["total_logs"] in (5, 14)
    assert client.get(SUMMARY, params={"timeline": "custom"}, headers=h).status_code == 422
    assert client.post(f"{API}/logout", headers=h).status_code == 204
    assert client.get(SUMMARY, headers=h).status_code == 401
    assert client.get(SUMMARY, headers=_login(client)).json()["total_logs"] == 0


def test_other_users_uploads_are_never_shown(client):
    make_user("bob")
    make_user("amy")
    h = _login(client, "bob")
    _add_upload("amy", headers=_login(client, "amy"))
    for timeline in ("session", "24h", "7d", "30d", "all", "custom"):
        params = {"timeline": timeline, "date_from": "2000-01-01", "date_to": "2100-01-01"}
        assert client.get(SUMMARY, headers=h, params=params).json()["total_logs"] == 0
        assert client.get(ALERTS, headers=h, params=params).json()["total"] == 0
        assert client.get("/api/v1/graph/visualization", headers=h, params=params).json()["nodes"] == []


def test_user_scope_includes_earlier_uploads(client, monkeypatch):
    monkeypatch.setattr(settings, "DATA_SCOPE", "user")
    make_user("bob")
    _add_upload("bob", logs=9, age_minutes=60)
    with SessionLocal() as db:
        from app.ml.models.user import User
        db.query(User).filter_by(username="bob").one().created_at -= timedelta(days=1)
        db.commit()
    h = _login(client)
    assert client.get(SUMMARY, headers=h).json()["total_logs"] == 0
    body = client.get(SUMMARY, params={"timeline": "all"}, headers=h).json()
    assert body["has_data"] is True and body["total_logs"] == 9


def test_summary_requires_login(client):
    assert client.get(SUMMARY).status_code == 401
