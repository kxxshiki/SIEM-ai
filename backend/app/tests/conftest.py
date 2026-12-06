import os
import re

import pytest
from sqlalchemy.engine import make_url

_TEST_DB = os.environ.get("TEST_DATABASE_URL", "")
if not _TEST_DB:
    pytest.exit(
        "Set TEST_DATABASE_URL to a PostgreSQL database whose name contains 'test'.",
        returncode=2,
    )

_db_name = _TEST_DB.rsplit("/", 1)[-1].split("?")[0].lower()
_test_schema = os.environ.get("TEST_DATABASE_SCHEMA", "")

if _test_schema:
    if not re.fullmatch(r"siem_test_[a-f0-9]{12}", _test_schema):
        pytest.exit("TEST_DATABASE_SCHEMA must be a fresh siem_test_<12 hex digits> schema.", returncode=2)
    url = make_url(_TEST_DB).update_query_dict({"options": f"-csearch_path={_test_schema},pg_catalog"})
    _TEST_DB = url.render_as_string(hide_password=False)
elif "test" not in _db_name:
    pytest.exit(
        f"Refusing to run: database '{_db_name}' must contain 'test' "
        "(these tests drop tables).",
        returncode=2,
    )

# Real environment variables beat .env, so this isolates the tests from your dev config.
os.environ.update({
    "DATABASE_URL": _TEST_DB,
    "ENV": "development",
    "REDIS_ENABLED": "false",
    "SECRET_KEY": "test-secret-key-0123456789abcdef0123456789",
    "SEED_DEFAULT_USERS": "false",
    "DEV_CONSOLE_DELIVERY": "false",
    "FRONTEND_URL": "http://testserver",
    "NEO4J_URI": "bolt://127.0.0.1:7687",
    "REQUIRE_ADMIN_APPROVAL": "true",
    "LOGIN_MAX_ATTEMPTS": "5",
    "OTP_MAX_ATTEMPTS": "5",
})

from fastapi.testclient import TestClient  # noqa: E402
from passlib.context import CryptContext  # noqa: E402
from sqlalchemy import text  # noqa: E402

from app.core import limiter, security  # noqa: E402
from app.db.base import Base  # noqa: E402
from app.db.postgres import engine  # noqa: E402
from app.main import app  # noqa: E402 (also registers every model)
from app.services import delivery_service as delivery  # noqa: E402
from app.tests.helpers import Outbox  # noqa: E402
from app.tests import helpers
import sys
sys.modules.setdefault("tests", sys.modules["app.tests"])
sys.modules["tests.helpers"] = helpers


@pytest.fixture(scope="session", autouse=True)
def _schema():
    if _test_schema:
        with engine.connect() as conn:
            assert conn.execute(text("SELECT current_schema()")).scalar_one() == _test_schema
            assert conn.execute(text("SELECT count(*) FROM information_schema.tables WHERE table_schema = :schema"),
                                {"schema": _test_schema}).scalar_one() == 0
    Base.metadata.drop_all(bind=engine)
    Base.metadata.create_all(bind=engine)
    yield
    Base.metadata.drop_all(bind=engine)


@pytest.fixture(scope="session", autouse=True)
def _fast_hashing():
    """Argon2id with tiny cost so the suite is fast. Production settings stay in security.py."""
    mp = pytest.MonkeyPatch()

    mp.setattr(
        security,
        "pwd_context",
        CryptContext(
            schemes=["argon2", "bcrypt"],
            deprecated=["bcrypt"],
            argon2__type="ID",
            argon2__memory_cost=512,
            argon2__time_cost=1,
            argon2__parallelism=1,
        ),
    )

    yield
    mp.undo()


@pytest.fixture(autouse=True)
def _clean(monkeypatch):
    from app.core import ttl_cache

    with engine.begin() as conn:
        conn.execute(text(
            "TRUNCATE TABLE auth_challenges, signup_email_codes, uploads, alerts, "
            "log_entries, users RESTART IDENTITY CASCADE"
        ))

    limiter._mem.clear()
    limiter._client = None
    limiter._down_until = 0.0

    ttl_cache.clear()

    box = Outbox()

    def fake_email(to, subject, text_body, html_body):
        if box.fail_email:
            raise delivery.DeliveryError("simulated failure")
        box.emails.append({"to": to, "subject": subject, "text": text_body})

    monkeypatch.setattr(delivery, "send_email", fake_email)
    helpers.ACTIVE_OUTBOX = box

    yield
    helpers.ACTIVE_OUTBOX = None


@pytest.fixture
def client():
    return TestClient(app)  # no `with`: startup seeding / Neo4j setup do not run


@pytest.fixture
def outbox(monkeypatch):
    box = Outbox()

    def fake_email(to, subject, text_body, html_body):
        if box.fail_email:
            raise delivery.DeliveryError("simulated failure")

        box.emails.append({
            "to": to,
            "subject": subject,
            "text": text_body,
        })

    monkeypatch.setattr(delivery, "send_email", fake_email)

    helpers.ACTIVE_OUTBOX = box

    yield box

    helpers.ACTIVE_OUTBOX = None
