"""Redis TLS defaults must apply to both independent application clients."""
import os
import subprocess
import sys

import pytest
from pydantic import ValidationError


def test_both_redis_clients_verify_certificates_and_hostnames():
    env = os.environ.copy()
    env.update(
        DATABASE_URL="postgresql://test:test@127.0.0.1/unused",
        REDIS_ENABLED="true",
        REDIS_URL="rediss://:test-password@redis.example:6379/0",
        ENV="development",
    )
    program = """
from app.core.limiter import _redis
from app.core.redis_client import redis_client
for client in (_redis(), redis_client):
    options = client.connection_pool.connection_kwargs
    assert options['ssl_cert_reqs'] == 'required'
    assert options['ssl_check_hostname'] is True
"""
    subprocess.run([sys.executable, "-c", program], env=env, check=True)


@pytest.mark.parametrize("query", ["ssl_cert_reqs=none", "ssl_cert_reqs=optional", "ssl_check_hostname=false", "ssl_check_hostname="])
def test_production_rejects_disabled_redis_verification(query, monkeypatch):
    monkeypatch.setenv("DATABASE_URL", "postgresql://test:test@127.0.0.1/unused")
    from app.config import Settings

    with pytest.raises(ValidationError):
        Settings(
            _env_file=None, ENV="production", SECRET_KEY="x" * 40,
            DATABASE_URL="postgresql://u:p@db.example.net/db?sslmode=verify-full",
            REDIS_ENABLED=True, REDIS_URL=f"rediss://:test@cache.example.net/0?{query}",
            NEO4J_URI="bolt+s://graph.example.net", NEO4J_USER="neo4j", NEO4J_PASSWORD="test",
            FRONTEND_URL="https://siem.example.net", BACKEND_URL="https://api.example.net",
            CORS_ORIGINS="https://siem.example.net", GEMINI_API_KEY="test", DEV_CONSOLE_DELIVERY=False,
        )
