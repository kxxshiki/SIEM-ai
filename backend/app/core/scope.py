from dataclasses import dataclass
from datetime import datetime, timezone
from typing import List, Optional

from fastapi import Depends
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.config import settings
from app.core.security import get_current_user, get_session_started
from app.db.postgres import get_db
from app.ml.models.user import User
from app.models.upload import Upload


@dataclass(frozen=True)
class DataScope:
    mode: str
    upload_ids: Optional[List[int]]  # None means no filter (mode "all")
    logs: int
    alerts: int
    key: str

    @property
    def unrestricted(self) -> bool:
        return self.upload_ids is None

    @property
    def is_empty(self) -> bool:
        return self.upload_ids is not None and len(self.upload_ids) == 0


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
        Upload.username == user.username,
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
