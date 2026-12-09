from datetime import datetime, timedelta, timezone
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import extract, func, or_, select
from sqlalchemy.orm import Session

from app.api.deps import get_db, get_current_user
from app.core.security import require_admin
from app.core.time_range import TimeRange, range_start
from app.ml.models.user import User
from app.models.feedback import Feedback, FeedbackHistory

router = APIRouter(prefix="/feedback", tags=["Feedback"])


class FeedbackCreate(BaseModel):
    username: str = Field(min_length=1, max_length=80)
    email: str = Field(pattern=r"^[^@\s]+@[^@\s]+\.[^@\s]+$", max_length=254)
    rating: int = Field(ge=1, le=5)
    category: str = Field(min_length=1, max_length=40)
    reason: str = Field(min_length=1, max_length=4000)


class FeedbackResponse(BaseModel):
    message: str
    id: int


FeedbackStatus = Literal["pending", "in_progress", "resolved"]
FeedbackPriority = Literal["low", "medium", "high"]


class FeedbackUpdate(BaseModel):
    status: FeedbackStatus
    priority: FeedbackPriority
    note: str = Field(default="", max_length=4000)


class FeedbackRecord(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    username: str
    email: str
    rating: int
    category: str
    reason: str
    status: FeedbackStatus
    priority: FeedbackPriority
    created_at: datetime
    resolved_at: datetime | None


class FeedbackHistoryRecord(FeedbackUpdate):
    model_config = ConfigDict(from_attributes=True)

    id: int
    feedback_id: int
    actor: str
    note: str | None
    created_at: datetime


class FeedbackCategoryCount(BaseModel):
    name: str
    count: int


class FeedbackRatingPoint(BaseModel):
    date: str
    value: float


class FeedbackAdminPage(BaseModel):
    records: list[FeedbackRecord]
    total: int
    has_feedback: bool
    counts: dict[str, int]
    average_rating: float | None
    average_resolution_days: float | None
    categories: list[FeedbackCategoryCount]
    rating_trend: list[FeedbackRatingPoint]
    history: list[FeedbackHistoryRecord]


@router.post("", response_model=FeedbackResponse, status_code=201)
def submit_feedback(
    payload: FeedbackCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    feedback = Feedback(
        user_id=current_user.id,
        username=payload.username.strip(),
        email=payload.email,
        rating=payload.rating,
        category=payload.category,
        reason=payload.reason.strip(),
    )
    db.add(feedback)
    db.commit()
    db.refresh(feedback)
    return FeedbackResponse(message="Feedback submitted successfully", id=feedback.id)


@router.get("/admin", response_model=FeedbackAdminPage)
def list_feedback(
    _: User = Depends(require_admin),
    db: Session = Depends(get_db),
    status: FeedbackStatus | None = None,
    category: str | None = Query(default=None, max_length=40),
    search: str = Query(default="", max_length=160),
    offset: int = Query(default=0, ge=0),
    limit: int = Query(default=25, ge=1, le=100),
    time_range: TimeRange = "24h",
):
    start = range_start(time_range)
    period = (Feedback.created_at >= start,) if start is not None else ()
    filters = list(period)
    if status:
        filters.append(Feedback.status == status)
    if category:
        filters.append(Feedback.category == category)
    if term := search.strip():
        filters.append(or_(*(column.icontains(term, autoescape=True)
                             for column in (Feedback.username, Feedback.email, Feedback.reason))))
    counts = dict(db.execute(select(Feedback.status, func.count()).where(*period).group_by(Feedback.status)).all())
    categories = db.execute(select(Feedback.category, func.count().label("count"))
                            .where(*period)
                            .group_by(Feedback.category).order_by(func.count().desc(), Feedback.category)).all()
    average_rating, average_resolution = db.execute(select(
        func.avg(Feedback.rating),
        func.avg(extract("epoch", Feedback.resolved_at - Feedback.created_at)) / 86400,
    ).where(*period)).one()
    day = func.date(Feedback.created_at)
    first_day = datetime.now(timezone.utc).date() - timedelta(days=13)
    trend = db.execute(select(day, func.avg(Feedback.rating)).where(*period, day >= first_day)
                       .group_by(day).order_by(day)).all()
    return {
        "records": db.scalars(select(Feedback).where(*filters)
                             .order_by(Feedback.created_at.desc(), Feedback.id.desc()).offset(offset).limit(limit)).all(),
        "total": db.scalar(select(func.count()).select_from(Feedback).where(*filters)),
        "has_feedback": bool(counts) or (start is not None and bool(db.scalar(select(Feedback.id).limit(1)))),
        "counts": counts,
        "average_rating": average_rating,
        "average_resolution_days": average_resolution,
        "categories": [{"name": name, "count": count} for name, count in categories],
        "rating_trend": [{"date": date.isoformat(), "value": round(float(value), 2)} for date, value in trend],
        "history": db.scalars(select(FeedbackHistory).join(Feedback).where(*period).order_by(
            FeedbackHistory.created_at.desc(), FeedbackHistory.id.desc()).limit(10)).all(),
    }


@router.patch("/admin/{feedback_id}", response_model=FeedbackRecord)
def update_feedback(
    feedback_id: int,
    payload: FeedbackUpdate,
    admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
):
    entry = db.scalar(select(Feedback).where(Feedback.id == feedback_id).with_for_update())
    if entry is None:
        raise HTTPException(404, "Feedback not found.")
    note = payload.note.strip()
    if (entry.status, entry.priority) == (payload.status, payload.priority) and not note:
        return entry
    if entry.status != payload.status:
        entry.resolved_at = (
            datetime.now(timezone.utc).replace(tzinfo=None) if payload.status == "resolved" else None
        )
    entry.status = payload.status
    entry.priority = payload.priority
    db.add(FeedbackHistory(feedback_id=entry.id, actor=admin.username, status=entry.status,
                           priority=entry.priority, note=note or None))
    db.commit()
    db.refresh(entry)
    return entry
