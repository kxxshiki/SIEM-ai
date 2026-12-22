import os
import re

import pytest
from dotenv import dotenv_values
from sqlalchemy.engine import make_url

_app_env = dotenv_values(".env")
_TEST_DB = (os.environ.get("TEST_DATABASE_URL") or _app_env.get("TEST_DATABASE_URL") or "").strip()
if not _TEST_DB:
    pytest.exit(
        "Set TEST_DATABASE_URL to a PostgreSQL database whose name contains 'test'.",
        returncode=2,
    )

_test_url = make_url(_TEST_DB)
_db_name = (_test_url.database or "").lower()
_app_db = os.environ.get("DATABASE_URL") or _app_env.get("DATABASE_URL")
_app_db_name = (make_url(_app_db).database or "").lower() if _app_db else ""
if _test_url.get_backend_name() != "postgresql" or "test" not in _db_name or _db_name == _app_db_name:
    pytest.exit(
        "Provide a separate PostgreSQL database with 'test' in its name.",
        returncode=2,
    )

_test_graph_name = os.environ.get("SIEM_TEST_NEO4J_DATABASE", "")
_live_graph = os.environ.get("SIEM_TEST_LIVE_GRAPH") == "1"
if _live_graph and (
    not re.fullmatch(r"siem-test-[0-9a-f]{12}", _test_graph_name)
    or _test_graph_name == (os.environ.get("NEO4J_DATABASE") or _app_env.get("NEO4J_DATABASE"))
    or not all(os.environ.get(key) for key in ("SIEM_TEST_NEO4J_URI", "SIEM_TEST_NEO4J_USER", "SIEM_TEST_NEO4J_PASSWORD"))
):
    pytest.exit("Live graph integration requires an explicit, separate siem-test-<12 hex digits> Neo4j database.", returncode=2)

# Real environment variables beat .env, so this isolates the tests from your dev config.
os.environ.update({
    "DATABASE_URL": _TEST_DB,
    "ENV": "development",
    "REDIS_ENABLED": "false",
    "SECRET_KEY": "test-secret-key-0123456789abcdef0123456789",
    "SEED_DEFAULT_USERS": "false",
    "DEV_CONSOLE_DELIVERY": "false",
    "AI_PROVIDER": "gemini",
    "GEMINI_API_KEY": "",
    "FRONTEND_URL": "http://testserver",
    "NEO4J_URI": os.environ["SIEM_TEST_NEO4J_URI"] if _live_graph else "bolt://127.0.0.1:1",
    "NEO4J_USER": os.environ["SIEM_TEST_NEO4J_USER"] if _live_graph else "neo4j",
    "NEO4J_PASSWORD": os.environ["SIEM_TEST_NEO4J_PASSWORD"] if _live_graph else "",
    "NEO4J_DATABASE": _test_graph_name if _live_graph else "siem-unavailable-test",
    "REQUIRE_ADMIN_APPROVAL": "true",
    "LOGIN_FAILURE_LIMIT": "10",
    "LOGIN_FAILURE_WINDOW_SECONDS": "900",
    "LOGIN_THROTTLE_AFTER": "5",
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
    schema_managed = False
    try:
        with engine.connect() as conn:
            if conn.execute(text("SELECT current_database()")).scalar_one().lower() != _db_name:
                pytest.exit("Connected PostgreSQL database differs from the requested test database.", returncode=2)
            tables = conn.scalar(text(
                "SELECT count(*) FROM information_schema.tables "
                "WHERE table_schema = 'public' AND table_type = 'BASE TABLE'"
            ))
            if tables:
                pytest.exit("Use an empty isolated PostgreSQL test database.", returncode=2)
        schema_managed = True
        Base.metadata.create_all(bind=engine)
        yield
    finally:
        try:
            if schema_managed:
                Base.metadata.drop_all(bind=engine)
        finally:
            engine.dispose()


@pytest.fixture(scope="session", autouse=True)
def _live_graph_database():
    """Create a unique opt-in Neo4j test DB and drop only the DB this run created."""
    if not _live_graph:
        yield
        return

    from neo4j import GraphDatabase
    from app.graph import graph_client

    driver = GraphDatabase.driver(
        os.environ["SIEM_TEST_NEO4J_URI"],
        auth=(os.environ["SIEM_TEST_NEO4J_USER"], os.environ["SIEM_TEST_NEO4J_PASSWORD"]),
        connection_timeout=5,
    )
    created = False
    try:
        driver.verify_connectivity()
        with driver.session(database="system") as admin:
            existing = admin.run("SHOW DATABASES YIELD name RETURN name").value()
            if _test_graph_name in existing:
                pytest.exit(
                    "Use a fresh siem-test-<12 hex digits> Neo4j database name; existing databases are never reused.",
                    returncode=2,
                )
            admin.run(f"CREATE DATABASE `{_test_graph_name}` WAIT 60 SECONDS").consume()
            created = True

        with driver.session(database=_test_graph_name) as test_db:
            if test_db.run("MATCH (n) RETURN count(n) AS n").single()["n"]:
                pytest.exit("New Neo4j test database was not empty.", returncode=2)

        yield
    finally:
        graph_client.close_driver()
        try:
            if created:
                with driver.session(database="system") as admin:
                    admin.run(f"DROP DATABASE `{_test_graph_name}` IF EXISTS WAIT 60 SECONDS").consume()
        finally:
            driver.close()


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
            "TRUNCATE TABLE login_limits, auth_challenges, signup_email_codes, uploads, alerts, "
            "log_entries, users, audit_logs, detection_rules RESTART IDENTITY CASCADE"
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
