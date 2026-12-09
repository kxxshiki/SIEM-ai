"""PostgreSQL-backed authentication protection and SIEM event ingestion."""

import hashlib
import hmac
import math

from fastapi import HTTPException
from sqlalchemy import delete, select, text
from sqlalchemy.orm import Session

from app.config import settings
from app.models.alert import Alert
from app.models.graph_sync_outbox import GraphSyncOutbox
from app.models.log_entry import LogEntry
from app.models.login_limit import LoginLimit
from app.services import graph_sync_worker
from app.services.notifications import record


def _now(db: Session) -> float:
    return float(db.scalar(text("SELECT extract(epoch FROM clock_timestamp())")))


def _digest(value: str) -> str:
    return hmac.digest(settings.SECRET_KEY.encode(), value.encode(), "sha256").hex()


def account_key(identifier: str, user_id: int | None = None) -> str:
    value = f"user:{user_id}" if user_id is not None else f"identifier:{identifier.strip().lower()}"
    return f"auth:account:{_digest(value)}"


def _pair_prefix(identifier: str) -> str:
    return f"auth:pair:{_digest(identifier.strip().lower())}:"


def _keys(identifier: str, ip: str) -> tuple[str, str]:
    source = _digest(f"ip:{ip}")
    return f"auth:source:{source}", f"{_pair_prefix(identifier)}{source}"


def _lock(db: Session, *keys: str) -> None:
    lock_ids = {int.from_bytes(hashlib.sha256(key.encode()).digest()[:8], "big", signed=True)
                for key in keys}
    for lock_id in sorted(lock_ids):
        db.execute(text("SELECT pg_advisory_xact_lock(:id)"), {"id": lock_id})


def _get(db: Session, key: str, *, for_update: bool = False) -> LoginLimit | None:
    return db.get(LoginLimit, key, with_for_update=for_update)


def _state(db: Session, key: str, now: float) -> LoginLimit:
    row = _get(db, key, for_update=True)
    if row is None:
        row = LoginLimit(key=key, failures=[], peers=[], requests=0, until=0, expires_at=now)
        db.add(row)
    elif row.expires_at <= now:
        row.failures, row.peers, row.requests, row.until = [], [], 0, 0
    return row


def rate_limited(seconds: float) -> HTTPException:
    return HTTPException(
        429, "Too many sign-in attempts. Wait before retrying or use password recovery.",
        headers={"Retry-After": str(max(1, math.ceil(seconds)))},
    )


def request_limit(db: Session, ip: str, phase: str) -> None:
    """Count all requests independently of authentication results and recovery."""
    key = f"auth:requests:{phase}:{_digest(ip)}"
    _lock(db, key)
    now = _now(db)
    row = _state(db, key, now)
    if row.expires_at <= now:
        row.expires_at = now + settings.LOGIN_REQUEST_WINDOW_SECONDS
    if row.requests >= settings.LOGIN_REQUEST_LIMIT:
        raise rate_limited(row.expires_at - now)
    row.requests += 1
    first_request = row.requests == 1
    db.commit()
    # The first request in a source's window also retires a bounded batch of
    # expired state. SKIP LOCKED leaves concurrent authentication untouched.
    if first_request:
        expired = (select(LoginLimit.key).where(LoginLimit.expires_at <= now)
                   .order_by(LoginLimit.expires_at).limit(128).with_for_update(skip_locked=True))
        db.execute(delete(LoginLimit).where(LoginLimit.key.in_(expired)))
        db.commit()


def _wait(now: float, *rows: LoginLimit | None) -> float:
    return max((row.until - now for row in rows if row is not None), default=0)


def check_password_attempt(db: Session, identifier: str, ip: str) -> None:
    source, pair = _keys(identifier, ip)
    wait = _wait(_now(db), _get(db, source), _get(db, pair))
    if wait > 0:
        raise rate_limited(wait)


def _advance(row: LoginLimit, now: float, peer: str) -> tuple[int, int, int, int]:
    start = now - settings.LOGIN_FAILURE_WINDOW_SECONDS
    recent = [(at, value) for at, value in row.failures if at > start]
    distinct = [(at, value) for at, value in row.peers if at > start]
    updated_peers = [(at, value) for at, value in distinct if value != peer]
    peer_limit = max(settings.LOGIN_SPRAY_DISTINCT_ACCOUNTS, settings.LOGIN_DISTRIBUTED_DISTINCT_IPS)
    row.peers = (updated_peers + [(now, peer)])[-peer_limit:]
    row.failures = (recent + [(now, peer)])[-settings.LOGIN_FAILURE_LIMIT:]
    row.expires_at = max(now + settings.LOGIN_FAILURE_WINDOW_SECONDS, row.until)
    return len(recent), len(distinct), len(row.failures), len(row.peers)


def _throttle(row: LoginLimit, count: int, now: float) -> None:
    if count >= settings.LOGIN_FAILURE_LIMIT:
        row.until = now + settings.LOGIN_RESTRICTION_SECONDS
    elif count >= settings.LOGIN_THROTTLE_AFTER:
        seconds = settings.LOGIN_THROTTLE_BASE_SECONDS * 2 ** (count - settings.LOGIN_THROTTLE_AFTER)
        row.until = now + min(settings.LOGIN_THROTTLE_MAX_SECONDS, seconds)
    row.expires_at = max(row.expires_at, row.until)


def failure(db: Session, account: str, identifier: str, ip: str, portal: str, phase: str,
            username: str | None = None, *, recovered: bool = False, notify_user_id: int | None = None) -> None:
    source, pair = _keys(identifier, ip)
    combined = f"{account}:{_digest(f'ip:{ip}')}"
    _lock(db, account, source, pair, combined)
    now = _now(db)
    account_row, source_row, pair_row, combined_row = (
        _state(db, key, now) for key in (account, source, pair, combined)
    )
    wait = _wait(now, source_row, pair_row)
    if wait > 0 and phase == "password" and not recovered:
        raise rate_limited(wait)

    categories = []
    if wait <= 0:
        # A completed restriction starts a new streak even if the configured
        # restriction is shorter than the observation window.
        for row in (source_row, pair_row, combined_row):
            if row.until and row.until <= now and len(row.failures) >= settings.LOGIN_FAILURE_LIMIT:
                row.failures = []
                row.peers = []
                row.until = 0
        _, _, pair_count, _ = _advance(pair_row, now, account)
        _, _, combined_count, _ = _advance(combined_row, now, account)
        previous, previous_peers, source_count, source_peers = _advance(source_row, now, account)
        _throttle(pair_row, pair_count, now)
        if max(combined_count, pair_count) == settings.LOGIN_FAILURE_LIMIT:
            categories.append("authentication_brute_force")
            if combined_count == settings.LOGIN_FAILURE_LIMIT:
                _throttle(combined_row, combined_count, now)
                if pair_count < settings.LOGIN_FAILURE_LIMIT:
                    # Rotating aliases from this source cannot extend the
                    # guessing budget or reveal which aliases share an account.
                    _throttle(source_row, settings.LOGIN_FAILURE_LIMIT, now)
        spray = settings.LOGIN_SPRAY_DISTINCT_ACCOUNTS
        if source_peers >= spray:
            _throttle(source_row, source_count, now)
            if source_count >= settings.LOGIN_FAILURE_LIMIT and (
                previous < settings.LOGIN_FAILURE_LIMIT or previous_peers < spray
            ):
                categories.append("authentication_password_spray")

    previous, previous_peers, count, peers = _advance(account_row, now, ip)
    distributed = settings.LOGIN_DISTRIBUTED_DISTINCT_IPS
    if count >= settings.LOGIN_FAILURE_LIMIT and peers >= distributed and (
        previous < settings.LOGIN_FAILURE_LIMIT or previous_peers < distributed
    ):
        categories.append("authentication_distributed_attack")

    event = LogEntry(
        source="siem_auth", platform="SIEM", event_type=f"authentication_{phase}_failed",
        severity="high" if categories else "low", ip_address=ip,
        username=username or "unknown",
        raw_log=f"Failed {phase} authentication at the {portal} portal. Account reference: {account}.",
    )
    db.add(event)
    db.flush()
    db.add(GraphSyncOutbox(sync_key=f"log:{event.id}", log_id=event.id))
    descriptions = {
        "authentication_brute_force": "Repeated failed sign-in attempts for one account from one source.",
        "authentication_password_spray": "One source attempted sign-in across multiple accounts.",
        "authentication_distributed_attack": "Multiple sources attempted sign-in against one account.",
    }
    for category in categories:
        alert = Alert(log_id=event.id, ip_address=ip, alert_type=category, rule_name=category,
                      severity="high", detected_by="authentication", description=descriptions[category])
        db.add(alert)
        db.flush()
        db.add(GraphSyncOutbox(sync_key=f"alert:{alert.id}", log_id=event.id, alert_id=alert.id))
    if categories and notify_user_id is not None:
        record(db, notify_user_id, f"auth-risk:{event.id}", "alert", "Suspicious sign-in activity",
               "Sign-in protection detected suspicious attempts involving your account. Review your active sessions.",
               "/settings/sessions", "Review sessions", category="Security", severity="high")


def reset(db: Session, account: str, ip: str, username: str, email: str) -> None:
    source, _ = _keys("", ip)
    _lock(db, account, source)
    db.execute(delete(LoginLimit).where(
        (LoginLimit.key == account) |
        LoginLimit.key.startswith(f"{account}:") |
        LoginLimit.key.startswith(_pair_prefix(username)) |
        LoginLimit.key.startswith(_pair_prefix(email))
    ))
    source_row = _get(db, source, for_update=True)
    if source_row:
        # A verified sign-in cannot erase failures against other accounts.
        source_row.failures = [(at, peer) for at, peer in source_row.failures if peer != account]
        source_row.peers = [(at, peer) for at, peer in source_row.peers if peer != account]
        if not source_row.failures:
            source_row.until = 0


def commit_failure(db: Session) -> None:
    db.commit()
    graph_sync_worker.notify()
