import logging
from types import SimpleNamespace

import pytest
import sqlalchemy
from alembic import command
from fastapi.testclient import TestClient

from app import main
from app.config import settings
from app.ml.models.user import User, UserRole


@pytest.fixture
def production_startup(monkeypatch):
    monkeypatch.setattr(settings, "ENV", "production")
    monkeypatch.setattr(settings, "ADMIN_USERNAME", "ci-bootstrap")
    monkeypatch.setattr(settings, "ADMIN_EMAIL", "ci-bootstrap@example.com")
    monkeypatch.setattr(settings, "ADMIN_PASSWORD", "Bootstrap!7abcdef0123456789")
    original_inspect = sqlalchemy.inspect
    monkeypatch.setattr(
        sqlalchemy, "inspect",
        lambda target, *args, **kwargs: (
            SimpleNamespace(has_table=lambda name: name == "alembic_version")
            if target is main.engine else original_inspect(target, *args, **kwargs)
        ),
    )
    checked = []
    error_logger = logging.getLogger("uvicorn.error")
    monkeypatch.setattr(error_logger, "disabled", False)

    def check(config):
        checked.append(True)
        error_logger.disabled = True  # Alembic fileConfig disables existing loggers.
        logging.root.setLevel(logging.DEBUG)

    monkeypatch.setattr(command, "check", check)
    monkeypatch.setattr(main.graph_sync_worker, "start", lambda: None)
    monkeypatch.setattr(main.graph_sync_worker, "stop", lambda: None)
    monkeypatch.setattr(main.upload_worker, "recover_queued", lambda: None)
    monkeypatch.setattr(main.upload_worker, "stop", lambda: None)
    monkeypatch.setattr(main.investigation_worker, "stop", lambda: None)
    return checked


def test_fresh_production_startup_requires_first_admin(production_startup, monkeypatch):
    root_level = logging.root.level
    monkeypatch.setattr(settings, "ADMIN_PASSWORD", "")
    with pytest.raises(RuntimeError, match="First startup requires"):
        with TestClient(main.app):
            pass
    assert production_startup == [True]
    assert not logging.getLogger("uvicorn.error").disabled
    assert logging.root.level == root_level


def test_fresh_production_startup_bootstraps_admin_and_serves_health(production_startup):
    root_level = logging.root.level
    with TestClient(main.app) as client:
        assert client.get("/health").status_code == 200
        with main.SessionLocal() as db:
            admin = db.query(User).filter(User.role == UserRole.admin).one()
            assert admin.username == "ci-bootstrap"
            assert admin.hashed_password != settings.ADMIN_PASSWORD
    assert production_startup == [True]
    assert not logging.getLogger("uvicorn.error").disabled
    assert logging.root.level == root_level


def test_failed_schema_check_restores_error_logging(production_startup, monkeypatch):
    def fail_check(config):
        logging.getLogger("uvicorn.error").disabled = True
        raise RuntimeError("schema check failed")

    monkeypatch.setattr(command, "check", fail_check)
    with pytest.raises(RuntimeError, match="schema check failed"):
        with TestClient(main.app):
            pass
    assert not logging.getLogger("uvicorn.error").disabled
