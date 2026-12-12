from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from hashlib import sha256
from typing import Literal
from typing import List, Optional

from fastapi import Depends, HTTPException
from sqlalchemy import and_, func, or_, select
from sqlalchemy.orm import Session

from app.config import settings
from app.core.security import get_access_session_id, get_current_user, get_session_started
from app.db.postgres import get_db
from app.ml.models.audit_log import AuditLog
from app.ml.models.user import User
from app.models.log_entry import LogEntry
from app.models.alert import Alert
from app.models.upload import Upload
from app.models.user_session import UserSession


@dataclass(frozen=True)
class DataScope:
    mode: str
    upload_ids: Optional[List[int]]  # None means no filter (mode "all")
    logs: int
    alerts: int
    key: str
    start_at: datetime | None = None
    end_at: datetime | None = None

    @property
    def unrestricted(self) -> bool:
        return self.upload_ids is None

    @property
    def is_empty(self) -> bool:
        return self.upload_ids is not None and len(self.upload_ids) == 0


def upload_owner(user: User):
    renamed_after_upload = select(AuditLog.id).where(
        AuditLog.action == "username_changed", AuditLog.target == user.username,
        AuditLog.timestamp > Upload.created_at,
    ).exists()
    return or_(Upload.owner_id == user.id, and_(
        Upload.owner_id.is_(None), Upload.username == user.username,
        Upload.created_at >= user.created_at, ~renamed_after_upload,
    ))


def get_data_scope(
    user: User = Depends(get_current_user),
    started: datetime = Depends(get_session_started),
    db: Session = Depends(get_db),
) -> DataScope:
    """
    Determine which uploads the current user may access.

    session: uploads created during the current sign-in
    user:    all uploads belonging to the signed-in user
    all:     staff can access all uploads, other users can access their own
    """
    mode = getattr(settings, "DATA_SCOPE", "session")

    # Staff dashboards and investigations are system-wide. User accounts remain
    # constrained to their own uploads/session as configured below.
    role = getattr(user.role, "value", user.role)
    if role in {"admin", "analyst"}:
        return DataScope(
            mode="all",
            upload_ids=None,
            logs=0,
            alerts=0,
            key=f"all:{user.id}",
        )

    if mode not in {"session", "user", "all"}:
        raise ValueError(
            f"Invalid DATA_SCOPE value: {mode!r}. "
            "Expected 'session', 'user', or 'all'."
        )

    # Upload.created_at is stored as a naive UTC timestamp. Normalize the
    # signed token's aware UTC timestamp before comparing it in PostgreSQL;
    # otherwise the server timezone can shift the boundary and hide a user's
    # own uploads from the current session.
    if started.tzinfo is not None:
        started = started.astimezone(timezone.utc).replace(tzinfo=None)

    if mode == "all":
        mode = "user"

    stmt = select(
        Upload.id,
        Upload.logs_parsed,
        Upload.alerts_created,
    ).where(
        upload_owner(user),
        Upload.status != "deleting",
    )

    if mode == "session":
        stmt = stmt.where(Upload.created_at >= started)

    rows = db.execute(stmt.order_by(Upload.id)).all()

    upload_ids = [row.id for row in rows]

    total_logs = sum(row.logs_parsed or 0 for row in rows)
    total_alerts = sum(row.alerts_created or 0 for row in rows)

    return DataScope(
        mode=mode,
        upload_ids=upload_ids,
        logs=total_logs,
        alerts=total_alerts,
        key=f"{mode}:{user.id}:{','.join(map(str, upload_ids))}",
    )


Timeline = Literal["session", "previous_session", "24h", "7d", "30d", "all", "custom"]
TimeBasis = Literal["upload", "event"]


def get_previous_session(db: Session, user_id: int, current_session_id: str | None) -> UserSession | None:
    return db.scalar(
        select(UserSession).where(
            UserSession.user_id == user_id,
            UserSession.id != (current_session_id or ""),
        ).order_by(UserSession.created_at.desc(), UserSession.id.desc()).limit(1)
    )


def get_timeline_scope(
    timeline: Timeline | None = None,
    date_from: date | None = None,
    date_to: date | None = None,
    user: User = Depends(get_current_user),
    started: datetime = Depends(get_session_started),
    session_id: str | None = Depends(get_access_session_id),
    db: Session = Depends(get_db),
    time_basis: TimeBasis = "upload",
) -> DataScope:
    """Filter by ingestion time (UTC), using the same uploads for every portal view."""
    if timeline is None:
        role = getattr(user.role, "value", user.role)
        if role in {"admin", "analyst"}:
            return get_data_scope(user=user, started=started, db=db)
        timeline = "session"
    return build_timeline_scope(timeline, date_from, date_to, user, started, session_id, db, time_basis)


def build_timeline_scope(
    timeline: Timeline, date_from: date | None, date_to: date | None,
    user: User, started: datetime, session_id: str | None, db: Session,
    time_basis: TimeBasis = "upload",
) -> DataScope:
    now = datetime.utcnow()
    started_utc = started.astimezone(timezone.utc).replace(tzinfo=None)
    selected_session = None
    previous_session_id = None
    if timeline == "previous_session":
        selected_session = get_previous_session(db, user.id, session_id)
        previous_session_id = selected_session.id if selected_session else None
        start_at = selected_session.created_at if selected_session else None
        end_at = min(selected_session.revoked_at or selected_session.expires_at, now) if selected_session else None
    elif timeline == "session":
        selected_session = db.get(UserSession, session_id) if session_id else None
        start_at = selected_session.created_at if selected_session else started_utc
        end_at = now
    elif timeline == "custom":
        if not date_from or not date_to or date_to < date_from or date_to == date.max:
            raise HTTPException(422, "Select a valid start and end date.")
        start_at = datetime.combine(date_from, datetime.min.time())
        end_at = datetime.combine(date_to + timedelta(days=1), datetime.min.time())
    elif timeline in {"24h", "7d", "30d"}:
        days = {"24h": 1, "7d": 7, "30d": 30}[timeline]
        start_at, end_at = now - timedelta(days=days), now
    else:
        start_at, end_at = None, now

    role = getattr(user.role, "value", user.role)
    query = select(Upload.id, Upload.logs_parsed, Upload.alerts_created).where(Upload.status.notin_(("deleting", "deleted")))
    if role not in {"admin", "analyst"}:
        query = query.where(upload_owner(user))
    if timeline in {"session", "previous_session"}:
        selected_id = session_id if timeline == "session" else previous_session_id
        query = query.where(Upload.session_id == selected_id) if selected_id else query.where(Upload.id == -1)
    elif timeline == "custom":
        if time_basis == "event":
            end_at = datetime.combine(date_to + timedelta(days=1), datetime.min.time())
            query = query.where(Upload.id.in_(select(LogEntry.upload_id).where(
                LogEntry.timestamp >= datetime.combine(date_from, datetime.min.time()),
                LogEntry.timestamp < end_at,
                LogEntry.upload_id.is_not(None),
            ).distinct()))
        else:
            query = query.where(*timeline_filters(timeline, date_from, date_to, started, session_id))
    elif timeline != "all":
        days = {"24h": 1, "7d": 7, "30d": 30}[timeline]
        if time_basis == "event":
            start_at, end_at = now - timedelta(days=days), now
            query = query.where(Upload.id.in_(select(LogEntry.upload_id).where(
                LogEntry.timestamp >= start_at, LogEntry.timestamp < end_at,
                LogEntry.upload_id.is_not(None),
            ).distinct()))
        else:
            query = query.where(Upload.created_at >= now - timedelta(days=days), Upload.created_at < now)
    rows = db.execute(query.order_by(Upload.id)).all()
    ids = [row.id for row in rows]
    if time_basis == "event" and ids:
        log_count = db.scalar(select(func.count(LogEntry.id)).where(
            LogEntry.upload_id.in_(ids),
            *([LogEntry.timestamp >= start_at] if start_at else []),
            *([LogEntry.timestamp < end_at] if end_at else []),
        )) or 0
        alert_count = db.scalar(select(func.count(Alert.id)).where(
            Alert.upload_id.in_(ids),
            *([Alert.log_id.in_(select(LogEntry.id).where(
                LogEntry.upload_id.in_(ids),
                *([LogEntry.timestamp >= start_at] if start_at else []),
                *([LogEntry.timestamp < end_at] if end_at else []),
            ))]),
        )) or 0
    else:
        log_count = sum(row.logs_parsed or 0 for row in rows)
        alert_count = sum(row.alerts_created or 0 for row in rows)
    signature = sha256(repr((user.id, session_id or started, timeline, time_basis, date_from, date_to, rows)).encode()).hexdigest()
    if timeline == "session":
        current_session = db.get(UserSession, session_id) if session_id else None
        start_at = current_session.created_at if current_session else started_utc
    elif timeline == "previous_session":
        previous_session = get_previous_session(db, user.id, session_id)
        start_at = previous_session.created_at if previous_session else None
        end_at = min(previous_session.revoked_at or previous_session.expires_at, now) if previous_session else None
    return DataScope(timeline, ids, log_count,
                     alert_count, f"portal:{user.id}:{signature}",
                     start_at, end_at)


def timeline_filters(
    timeline: Timeline, date_from: date | None, date_to: date | None,
    started: datetime, session_id: str | None, previous_session_id: str | None = None,
):
    if timeline == "session":
        if session_id:
            return (Upload.session_id == session_id,)
        return (Upload.session_id.is_(None), Upload.created_at >= started.astimezone(timezone.utc).replace(tzinfo=None))
    if timeline == "previous_session":
        return (Upload.session_id == previous_session_id,) if previous_session_id else (Upload.id == -1,)
    if timeline == "custom":
        if not date_from or not date_to or date_to < date_from or date_to == date.max:
            raise HTTPException(422, "Select a valid start and end date.")
        return (Upload.created_at >= datetime.combine(date_from, datetime.min.time()),
                Upload.created_at < datetime.combine(date_to + timedelta(days=1), datetime.min.time()))
    if timeline == "all":
        return ()
    days = {"24h": 1, "7d": 7, "30d": 30}[timeline]
    return (Upload.created_at >= datetime.utcnow() - timedelta(days=days),)
