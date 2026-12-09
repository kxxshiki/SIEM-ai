from datetime import datetime, timezone
from typing import Literal
from uuid import UUID

from fastapi import APIRouter, Depends, Header, HTTPException, Query
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import String, and_, cast, extract, func, literal, or_, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session

from app.api.deps import get_db, get_current_user
from app.core.security import require_admin
from app.core.time_range import TimeRange, range_start
from app.ml.models.user import User, UserRole, UserStatus
from app.models.feedback import Feedback, FeedbackHistory
from app.models.notification import Notification
from app.services.notifications import record

router = APIRouter(prefix="/feedback", tags=["Feedback"])


class FeedbackCreate(BaseModel):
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
    response: str = Field(default="", max_length=4000)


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
    response: str | None = None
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
    idempotency_key: UUID | None = Header(default=None),
):
    if current_user.role == UserRole.user and not current_user.email_verified_at:
        raise HTTPException(403, "Verify your registered email before submitting feedback.")
    reason, category = payload.reason.strip(), payload.category.strip()
    if not reason or not category:
        raise HTTPException(422, "Provide a category and describe your feedback.")
    key = str(idempotency_key) if idempotency_key else None
    submission = insert(Feedback).values(
        user_id=current_user.id, submission_key=key, username=current_user.username,
        email=current_user.email, rating=payload.rating, category=category, reason=reason,
    ).on_conflict_do_nothing(constraint="uq_feedback_user_submission").returning(Feedback.id)
    if current_user.role == UserRole.user:
        inserted = submission.cte("submitted")
        reference = cast(inserted.c.id, String)
        receipt = select(
            literal(current_user.id), literal("feedback:") + reference + literal(":submitted"),
            literal("feedback"), literal("System"), literal("Feedback submitted"),
            literal("Your feedback #") + reference + literal(" is available for administrator review."),
            literal("/feedback"), literal("View feedback"), func.now(),
        ).select_from(inserted)
        admins = select(
            User.id, literal("feedback:") + reference + literal(":new"),
            literal("feedback_admin"), literal("System"), literal("New feedback"),
            literal("Feedback #") + reference + literal(" is ready for review."),
            literal("/admin/feedback"), literal("Review feedback"), func.now(),
        ).select_from(inserted.join(User, and_(User.role == UserRole.admin, User.status == UserStatus.active.value)))
        deliveries = insert(Notification).from_select(
            ["user_id", "event_key", "kind", "category", "title", "description", "destination", "action", "created_at"],
            receipt.union_all(admins),
        ).on_conflict_do_nothing(index_elements=["user_id", "event_key"]).cte("delivered")
        feedback_id = db.scalar(select(inserted.c.id).add_cte(deliveries))
    else:
        feedback_id = db.scalar(submission)
    if feedback_id is None:
        existing = db.scalar(select(Feedback).where(
            Feedback.user_id == current_user.id, Feedback.submission_key == key,
        ))
        if (existing.rating, existing.category, existing.reason) != (payload.rating, category, reason):
            raise HTTPException(409, "The submission key was already used for different feedback.")
        return FeedbackResponse(message="Feedback submitted successfully", id=existing.id)

    db.commit()
    return FeedbackResponse(message="Feedback submitted successfully", id=feedback_id)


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
    bucket = func.date_trunc({"24h": "hour", "all": "month"}.get(time_range, "day"), Feedback.created_at)
    trend = db.execute(select(bucket, func.avg(Feedback.rating)).where(*period)
                       .group_by(bucket).order_by(bucket)).all()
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
    note, response = payload.note.strip(), payload.response.strip()
    status_changed = entry.status != payload.status
    if (entry.status, entry.priority) == (payload.status, payload.priority):
        if not note and not response:
            return entry
        latest = db.scalar(select(FeedbackHistory).where(FeedbackHistory.feedback_id == entry.id)
                           .order_by(FeedbackHistory.id.desc()).limit(1))
        if latest and latest.actor == admin.username and (latest.note or "", latest.response or "") == (note, response):
            return entry
    if status_changed:
        entry.resolved_at = (
            datetime.now(timezone.utc).replace(tzinfo=None) if payload.status == "resolved" else None
        )
    entry.status = payload.status
    entry.priority = payload.priority
    history = FeedbackHistory(feedback_id=entry.id, actor=admin.username, status=entry.status,
                              priority=entry.priority, note=note or None, response=response or None)
    db.add(history)
    if (status_changed or response) and db.scalar(select(User.id).where(
        User.id == entry.user_id, User.role == UserRole.user,
    )):
        db.flush()
        title = "Administrator replied to your feedback" if response else "Feedback status updated"
        description = f"Feedback #{entry.id} is {entry.status.replace('_', ' ')}."
        if response:
            description = f"{description} {response}"
        record(db, entry.user_id, f"feedback:review:{history.id}", "feedback_reply", title,
               description, "/feedback", "View feedback")
    db.commit()
    db.refresh(entry)
    return entry
