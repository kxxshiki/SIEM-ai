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


def _user_portal(user: User = Depends(get_current_user)) -> User:
    if user.role != UserRole.user:
        raise HTTPException(403, "Notifications are available in the User Portal.")
    return user


def _item(row: Notification) -> dict:
    return {
        "id": row.id, "kind": row.kind, "category": row.category, "title": row.title,
        "description": row.description, "severity": row.severity, "to": row.destination,
        "action": row.action, "timestamp": row.created_at.isoformat(),
        "read": row.read_at is not None,
    }


def _page(db: Session, user_id: int, before: int | None = None) -> dict:
    query = select(Notification).where(Notification.user_id == user_id)
    if before is not None:
        query = query.where(Notification.id < before)
    rows = db.scalars(query.order_by(Notification.id.desc()).limit(PAGE_SIZE + 1)).all()
    return {
        "items": [_item(row) for row in rows[:PAGE_SIZE]],
        "next_before": rows[PAGE_SIZE - 1].id if len(rows) > PAGE_SIZE else None,
    }


def _snapshot(db: Session, user_id: int, token: str) -> dict:
    session_id = get_access_session_id(token)
    session = db.get(UserSession, session_id) if session_id else None
    started = session.created_at.replace(tzinfo=timezone.utc) if session else get_session_started(token)
    reconcile_batches(db, user_id)
    unread = Notification.user_id == user_id, Notification.read_at.is_(None)
    recent_security = and_(
        Notification.category == "Security", Notification.kind.in_(("alert", "resolved")),
        ~Notification.event_key.like("batch:%"),
    )
    eligible = or_(recent_security, Notification.popup_session_id == session_id) if session_id else recent_security
    popups = db.scalars(select(Notification).where(
        *unread, Notification.dismissed_at.is_(None), Notification.created_at >= started, eligible,
    ).order_by((Notification.severity == "critical").desc().nullslast(), Notification.id).limit(PAGE_SIZE)).all()
    return {
        **_page(db, user_id),
        "unread_count": db.scalar(select(func.count()).select_from(Notification).where(*unread)),
        "popups": [_item(popup) for popup in popups],
    }


@router.get("")
def feed(before: int | None = Query(None, gt=0), user: User = Depends(_user_portal),
         db: Session = Depends(get_db), token: str = Depends(_bearer_token)):
    return _snapshot(db, user.id, token) if before is None else _page(db, user.id, before)


@router.get("/events")
def events(token: str = Depends(_bearer_token), _: User = Depends(_user_portal), db: Session = Depends(get_db)):
    db.close()  # Each streaming iteration uses a short-lived, independently authenticated session.

    def snapshot() -> dict:
        with SessionLocal() as session:
            user = _user_portal(_user_from_access_token(token, session))
            return _snapshot(session, user.id, token)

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
def read_all(user: User = Depends(_user_portal), db: Session = Depends(get_db)):
    db.execute(update(Notification).where(Notification.user_id == user.id, Notification.read_at.is_(None))
               .values(read_at=datetime.now(timezone.utc)))
    db.commit()


@router.get("/{notification_id}")
def detail(notification_id: int, user: User = Depends(_user_portal), db: Session = Depends(get_db)):
    row = db.scalar(select(Notification).where(Notification.id == notification_id, Notification.user_id == user.id))
    if not row:
        raise HTTPException(404, "Notification not found.")
    return _item(row)


def _set_timestamp(db: Session, user_id: int, notification_id: int, field: str) -> None:
    column = getattr(Notification, field)
    updated = db.scalar(update(Notification)
                        .where(Notification.id == notification_id, Notification.user_id == user_id)
                        .values({column: func.coalesce(column, datetime.now(timezone.utc))})
                        .returning(Notification.id))
    if updated is None:
        raise HTTPException(404, "Notification not found.")
    db.commit()


@router.post("/{notification_id}/read", status_code=204)
def read(notification_id: int, user: User = Depends(_user_portal), db: Session = Depends(get_db)):
    _set_timestamp(db, user.id, notification_id, "read_at")


@router.post("/{notification_id}/dismiss", status_code=204)
def dismiss(notification_id: int, user: User = Depends(_user_portal), db: Session = Depends(get_db)):
    _set_timestamp(db, user.id, notification_id, "dismissed_at")
