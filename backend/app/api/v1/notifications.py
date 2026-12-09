import asyncio
from datetime import datetime, timezone
import json

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import StreamingResponse
from sqlalchemy import and_, func, or_, select, update
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from app.core.security import _bearer_token, _user_from_access_token, get_access_session_id, get_current_user, get_session_started
from app.db.postgres import SessionLocal, get_db
from app.ml.models.user import User, UserRole
from app.models.notification import Notification
from app.models.user_session import UserSession
from app.services.notifications import reconcile_batches

router = APIRouter(prefix="/notifications", tags=["Notifications"])
PAGE_SIZE = 50


def _recipient(user: User = Depends(get_current_user)) -> User:
    if user.role not in {UserRole.user, UserRole.admin}:
        raise HTTPException(403, "Notifications are unavailable for this role.")
    return user


def _scope(user: User):
    admin_feedback = Notification.kind == "feedback_admin"
    return Notification.user_id == user.id, (admin_feedback if user.role == UserRole.admin else ~admin_feedback)


def _item(row: Notification) -> dict:
    return {
        "id": row.id, "kind": row.kind, "category": row.category, "title": row.title,
        "description": row.description, "severity": row.severity, "to": row.destination,
        "action": row.action, "timestamp": row.created_at.isoformat(),
        "read": row.read_at is not None,
    }


def _page(db: Session, user: User, before: int | None = None) -> dict:
    query = select(Notification).where(*_scope(user))
    if before is not None:
        query = query.where(Notification.id < before)
    rows = db.scalars(query.order_by(Notification.id.desc()).limit(PAGE_SIZE + 1)).all()
    return {
        "items": [_item(row) for row in rows[:PAGE_SIZE]],
        "next_before": rows[PAGE_SIZE - 1].id if len(rows) > PAGE_SIZE else None,
    }


def _snapshot(db: Session, user: User, token: str) -> dict:
    if user.role == UserRole.user:
        reconcile_batches(db, user.id)
    unread = (*_scope(user), Notification.read_at.is_(None))
    result = {
        **_page(db, user),
        "unread_count": db.scalar(select(func.count()).select_from(Notification).where(*unread)),
        "popups": [],
    }
    if user.role == UserRole.admin:
        return result
    session_id = get_access_session_id(token)
    session = db.get(UserSession, session_id) if session_id else None
    started = session.created_at.replace(tzinfo=timezone.utc) if session else get_session_started(token)
    important = Notification.severity.in_(("critical", "high"))
    direct = or_(
        Notification.kind == "feedback_reply",
        and_(Notification.category == "Security", important, ~Notification.event_key.like("batch:%")),
    )
    eligible = or_(direct, and_(important, Notification.popup_session_id == session_id)) if session_id else direct
    popups = db.scalars(select(Notification).where(
        *unread, Notification.dismissed_at.is_(None), Notification.created_at >= started, eligible,
    ).order_by((Notification.severity == "critical").desc().nullslast(), Notification.id).limit(PAGE_SIZE)).all()
    result["popups"] = [_item(popup) for popup in popups]
    return result


@router.get("")
def feed(before: int | None = Query(None, gt=0), user: User = Depends(_recipient),
         db: Session = Depends(get_db), token: str = Depends(_bearer_token)):
    return _snapshot(db, user, token) if before is None else _page(db, user, before)


@router.get("/events")
def events(token: str = Depends(_bearer_token), _: User = Depends(_recipient), db: Session = Depends(get_db)):
    db.close()  # Each streaming iteration uses a short-lived, independently authenticated session.

    def snapshot() -> dict:
        with SessionLocal() as session:
            user = _recipient(_user_from_access_token(token, session))
            return _snapshot(session, user, token)

    async def stream():
        previous = ""
        for _ in range(15):
            try:
                data = json.dumps(await run_in_threadpool(snapshot), separators=(",", ":"))
            except HTTPException:
                return
            if data != previous:
                yield f"data: {data}\n\n"
                previous = data
            else:
                yield ": keepalive\n\n"
            await asyncio.sleep(2)

    return StreamingResponse(stream(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"})


@router.post("/read-all", status_code=204)
def read_all(user: User = Depends(_recipient), db: Session = Depends(get_db)):
    db.execute(update(Notification).where(*_scope(user), Notification.read_at.is_(None))
               .values(read_at=datetime.now(timezone.utc)))
    db.commit()


@router.get("/{notification_id}")
def detail(notification_id: int, user: User = Depends(_recipient), db: Session = Depends(get_db)):
    row = db.scalar(select(Notification).where(Notification.id == notification_id, *_scope(user)))
    if not row:
        raise HTTPException(404, "Notification not found.")
    return _item(row)


def _set_timestamp(db: Session, user: User, notification_id: int, field: str) -> None:
    column = getattr(Notification, field)
    updated = db.scalar(update(Notification)
                        .where(Notification.id == notification_id, *_scope(user))
                        .values({column: func.coalesce(column, datetime.now(timezone.utc))})
                        .returning(Notification.id))
    if updated is None:
        raise HTTPException(404, "Notification not found.")
    db.commit()


@router.post("/{notification_id}/read", status_code=204)
def read(notification_id: int, user: User = Depends(_recipient), db: Session = Depends(get_db)):
    _set_timestamp(db, user, notification_id, "read_at")


@router.post("/{notification_id}/dismiss", status_code=204)
def dismiss(notification_id: int, user: User = Depends(_recipient), db: Session = Depends(get_db)):
    _set_timestamp(db, user, notification_id, "dismissed_at")
