"""Single, reconnectable Neo4j driver shared by all graph features."""

import logging
import threading
import time
from typing import Any, Dict, List, Optional
from urllib.parse import urlsplit

from neo4j import GraphDatabase, basic_auth

from app.config import settings

logger = logging.getLogger("siem.graph")
DATABASE = settings.NEO4J_DATABASE or "neo4j"
_driver = None
_lock = threading.RLock()
_last_check = 0.0
_retry_after = 0.0
_available = False
_last_error: Optional[str] = None
_last_success_at: Optional[float] = None
RETRY_SECONDS = 5


def _uri_label() -> str:
    parsed = urlsplit(settings.NEO4J_URI)
    return f"{parsed.scheme}://{parsed.hostname or 'unset'}:{parsed.port or 7687}"


def get_driver():
    """Create the process-wide driver once; transient server failure is retryable."""
    global _driver, _last_error
    with _lock:
        if _driver is not None:
            return _driver
        if not all((settings.NEO4J_URI, settings.NEO4J_USER, settings.NEO4J_PASSWORD)):
            _last_error = "Neo4j configuration is incomplete (URI, user, or password missing)."
            return None
        try:
            _driver = GraphDatabase.driver(
                settings.NEO4J_URI,
                auth=basic_auth(settings.NEO4J_USER, settings.NEO4J_PASSWORD),
                max_connection_pool_size=20,
                connection_acquisition_timeout=10,
            )
            return _driver
        except Exception as exc:
            _last_error = f"Could not create Neo4j driver ({type(exc).__name__})."
            logger.warning("Neo4j driver creation failed: %s", type(exc).__name__)
            return None


def check_connectivity(force: bool = False) -> bool:
    """Check Bolt and allow retries after outages without rebuilding the driver."""
    global _last_check, _retry_after, _available, _last_error, _last_success_at
    now = time.monotonic()
    with _lock:
        if not force and now < _retry_after:
            return _available
        if not force and _available and now - _last_check < RETRY_SECONDS:
            return True
        driver = get_driver()
        if driver is None:
            _available = False
            _last_check = now
            _retry_after = now + RETRY_SECONDS
            return False
        try:
            driver.verify_connectivity()
            _available = True
            _last_error = None
            _last_check = now
            _retry_after = 0.0
            _last_success_at = time.time()
            return True
        except Exception as exc:
            _available = False
            _last_check = now
            _retry_after = now + RETRY_SECONDS
            _last_error = f"{type(exc).__name__}: {str(exc).splitlines()[0][:240]}"
            logger.warning("Neo4j is unavailable at %s: %s", _uri_label(), _last_error)
            return False


def is_available() -> bool:
    return check_connectivity()


def status() -> dict[str, Any]:
    available = check_connectivity(force=True)
    return {
        "available": available,
        "message": "Connected to Neo4j" if available else (_last_error or "Neo4j is unavailable."),
        "uri": _uri_label(),
        "database": DATABASE,
        "last_success_at": _last_success_at,
    }


def run_write(query: str, params: Optional[Dict[str, Any]] = None) -> bool:
    global _available, _last_error, _retry_after, _last_success_at
    driver = get_driver()
    if driver is None:
        return False
    try:
        with driver.session(database=DATABASE) as session:
            session.execute_write(lambda tx: tx.run(query, params or {}).consume())
        with _lock:
            _available, _last_error, _retry_after = True, None, 0.0
            _last_success_at = time.time()
        return True
    except Exception as exc:
        with _lock:
            _available = False
            _last_error = f"{type(exc).__name__}: {str(exc).splitlines()[0][:240]}"
            _retry_after = time.monotonic() + RETRY_SECONDS
        logger.warning("Neo4j write failed: %s", _last_error)
        return False


def run_read(query: str, params: Optional[Dict[str, Any]] = None) -> Optional[List[Dict[str, Any]]]:
    global _available, _last_error, _retry_after, _last_success_at
    driver = get_driver()
    if driver is None:
        return None
    try:
        with driver.session(database=DATABASE) as session:
            result = session.execute_read(lambda tx: list(tx.run(query, params or {}).data()))
        with _lock:
            _available, _last_error, _retry_after = True, None, 0.0
            _last_success_at = time.time()
        return result
    except Exception as exc:
        with _lock:
            _available = False
            _last_error = f"{type(exc).__name__}: {str(exc).splitlines()[0][:240]}"
            _retry_after = time.monotonic() + RETRY_SECONDS
        logger.warning("Neo4j read failed: %s", _last_error)
        return None


def close_driver() -> None:
    global _driver, _available, _last_error, _last_check, _retry_after
    with _lock:
        driver, _driver = _driver, None
        _available = False
        _last_error = None
        _last_check = _retry_after = 0.0
    if driver is not None:
        driver.close()
