"""Single, reconnectable Neo4j driver shared by all graph features."""

import logging
import os
import socket
import ssl
import subprocess
import threading
import time
from typing import Any, Dict, List, Optional
from urllib.parse import urlsplit

from neo4j import GraphDatabase, Query, basic_auth, unit_of_work
from neo4j.exceptions import AuthError, Neo4jError, ServiceUnavailable, SessionExpired

from app.config import settings

logger = logging.getLogger("siem.graph")
connection_logger = logging.getLogger("siem.graph.connection")
DATABASE = settings.NEO4J_DATABASE or "neo4j"
_driver = None
_lock = threading.RLock()
_probe_lock = threading.Lock()
_last_check = 0.0
_retry_after = 0.0
_available = False
_last_error: Optional[str] = None
_last_success_at: Optional[float] = None
_retry_delay = 0
RETRY_SECONDS = 5
MAX_RETRY_SECONDS = 30
_last_start_request = float("-inf")


def _uri_label() -> str:
    parsed = urlsplit(settings.NEO4J_URI)
    return f"{parsed.scheme}://{parsed.hostname or 'unset'}:{parsed.port or 7687}"


def request_local_startup() -> None:
    """Ask Windows to start the provisioned local instance, if installed."""
    global _last_start_request
    if os.name != "nt" or not settings.NEO4J_START_TASK:
        return
    uri = urlsplit(settings.NEO4J_URI)
    if uri.hostname not in {"127.0.0.1", "localhost", "::1"}:
        return
    now = time.monotonic()
    if now - _last_start_request < 30:
        return
    try:
        with socket.create_connection((uri.hostname, uri.port or 7687), timeout=0.5):
            return
    except OSError:
        _last_start_request = now
    try:
        result = subprocess.run(
            [os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "System32", "schtasks.exe"),
             "/Run", "/TN", settings.NEO4J_START_TASK],
            capture_output=True, timeout=5, creationflags=subprocess.CREATE_NO_WINDOW,
        )
        if result.returncode:
            logger.warning("Could not start the configured Neo4j Desktop task (exit %s).", result.returncode)
    except (OSError, subprocess.TimeoutExpired):
        logger.warning("Could not request the Windows Neo4j startup task.")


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
            uri = settings.NEO4J_URI
            tls_options = {}
            if settings.NEO4J_CA_CERT:
                if not uri.startswith(("bolt+s://", "neo4j+s://")):
                    raise ValueError("A Neo4j CA requires a verified TLS URI")
                uri = uri.replace("+s://", "://", 1)
                tls_options["ssl_context"] = ssl.create_default_context(cafile=settings.NEO4J_CA_CERT)
            _driver = GraphDatabase.driver(
                uri,
                auth=basic_auth(settings.NEO4J_USER, settings.NEO4J_PASSWORD),
                **tls_options,
                max_connection_pool_size=20,
                connection_timeout=settings.NEO4J_CONNECT_TIMEOUT_SECONDS,
                connection_acquisition_timeout=2 * settings.NEO4J_CONNECT_TIMEOUT_SECONDS,
                max_transaction_retry_time=5,
            )
            return _driver
        except Exception as exc:
            _last_error = f"Could not create Neo4j driver ({type(exc).__name__})."
            logger.warning("Neo4j driver creation failed: %s", type(exc).__name__)
            return None


def check_connectivity(force: bool = False) -> bool:
    """Check Bolt and allow retries after outages without rebuilding the driver."""
    global _last_check, _retry_after, _available, _last_error, _last_success_at, _retry_delay
    with _probe_lock:
        now = time.monotonic()
        if not force and now < _retry_after:
            return _available
        if not force and _available and now - _last_check < RETRY_SECONDS:
            return True
        previous_error = _last_error
        driver = get_driver()
        if driver is None:
            _available = False
            _last_check = now
            _retry_after = now + RETRY_SECONDS
            if previous_error != _last_error:
                connection_logger.info("Neo4j unavailable; retry will run automatically.")
            return False
        try:
            with driver.session(database=DATABASE) as session:
                session.run(Query("RETURN 1", timeout=settings.NEO4J_READINESS_TIMEOUT_SECONDS)).consume()
            newly_available = not _available
            _available = True
            _last_error = None
            _last_check = now
            _retry_after = 0.0
            _retry_delay = 0
            _last_success_at = time.time()
            if newly_available:
                connection_logger.info("Neo4j connected (%s, database %s).", _uri_label(), DATABASE)
            return True
        except Exception as exc:
            if _available and _last_check > now:
                return True  # A concurrent query already confirmed connectivity.
            was_available = _available
            previous_error = _last_error
            _available = False
            _last_check = now
            _retry_delay = min(MAX_RETRY_SECONDS, max(RETRY_SECONDS, _retry_delay * 2))
            _retry_after = time.monotonic() + _retry_delay
            detail = str(exc).partition("\n")[0][:240]
            _last_error = f"{type(exc).__name__}: {detail}"
            if isinstance(exc, AuthError):
                logger.error("Neo4j authentication failed at %s (%s).", _uri_label(), type(exc).__name__)
            elif previous_error is None or was_available:
                connection_logger.info("Neo4j unavailable at %s; automatic retry is active (%s).", _uri_label(), type(exc).__name__)
            return False


def is_available() -> bool:
    return check_connectivity()


def status(probe: bool = True) -> dict[str, Any]:
    if probe:
        check_connectivity()
    available = _available
    return {
        "available": available,
        "checked": bool(_last_check or _last_success_at),
        "message": "Connected to Neo4j" if available else (_last_error or "Neo4j is unavailable."),
        "uri": _uri_label(),
        "database": DATABASE,
        "last_success_at": _last_success_at,
    }


def _record_success() -> None:
    global _available, _last_error, _retry_after, _last_check, _last_success_at, _retry_delay
    with _lock:
        _available, _last_error, _retry_after, _retry_delay = True, None, 0.0, 0
        _last_check = time.monotonic()
        _last_success_at = time.time()


def _record_query_failure(exc: Exception) -> str:
    global _available, _last_error, _retry_after
    message = str(exc).partition("\n")[0][:240]
    detail = f"{type(exc).__name__}: {message}"
    unavailable = isinstance(exc, (AuthError, ServiceUnavailable, SessionExpired)) or (
        isinstance(exc, Neo4jError) and (exc.code or "").endswith((".DatabaseNotFound", ".DatabaseUnavailable"))
    )
    if unavailable:
        with _lock:
            _available = False
            _last_error = detail
            _retry_after = time.monotonic() + RETRY_SECONDS
    return detail


def run_write(query: str, params: Optional[Dict[str, Any]] = None) -> bool:
    driver = get_driver()
    if driver is None:
        return False
    try:
        @unit_of_work(timeout=settings.NEO4J_QUERY_TIMEOUT_SECONDS)
        def write(tx):
            tx.run(query, params or {}).consume()

        with driver.session(database=DATABASE) as session:
            session.execute_write(write)
        _record_success()
        return True
    except Exception as exc:
        logger.warning("Neo4j write failed: %s", _record_query_failure(exc))
        return False


def run_read(query: str, params: Optional[Dict[str, Any]] = None) -> Optional[List[Dict[str, Any]]]:
    driver = get_driver()
    if driver is None:
        return None
    try:
        @unit_of_work(timeout=settings.NEO4J_QUERY_TIMEOUT_SECONDS)
        def read(tx):
            return tx.run(query, params or {}).data()

        with driver.session(database=DATABASE) as session:
            result = session.execute_read(read)
        _record_success()
        return result
    except Exception as exc:
        logger.warning("Neo4j read failed: %s", _record_query_failure(exc))
        return None


def close_driver() -> None:
    global _driver, _available, _last_error, _last_check, _retry_after, _retry_delay, _last_success_at
    with _probe_lock, _lock:
        driver, _driver = _driver, None
        _available = False
        _last_error = None
        _last_check = _retry_after = 0.0
        _retry_delay = 0
        _last_success_at = None
    if driver is not None:
        driver.close()
