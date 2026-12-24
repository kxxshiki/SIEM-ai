from datetime import datetime

from sqlalchemy import Column, DateTime, ForeignKey, Index, Integer, String, Text, UniqueConstraint, text

from app.db.base import Base


class Feedback(Base):
    __tablename__ = "feedback"
    __table_args__ = (
        UniqueConstraint("user_id", "submission_key", name="uq_feedback_user_submission"),
        Index("ix_feedback_created_id", text("created_at DESC"), text("id DESC")),
    )
    submission_key = Column(String(36), nullable=True)

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    username = Column(String(80), nullable=False)
    email = Column(String(254), nullable=False)
    rating = Column(Integer, nullable=False)
    category = Column(String(40), nullable=False)
    reason = Column(Text, nullable=False)
    created_at = Column(DateTime, nullable=False, default=datetime.utcnow)
    status = Column(String(20), nullable=False, server_default="pending")
    priority = Column(String(12), nullable=False, server_default="medium")
    resolved_at = Column(DateTime, nullable=True)


class FeedbackHistory(Base):
    __tablename__ = "feedback_history"

    id = Column(Integer, primary_key=True)
    feedback_id = Column(ForeignKey("feedback.id", ondelete="CASCADE"), nullable=False, index=True)
    actor = Column(String(80), nullable=False)
    status = Column(String(20), nullable=False)
    priority = Column(String(12), nullable=False)
    note = Column(Text, nullable=True)
    response = Column(Text, nullable=True)
    created_at = Column(DateTime, nullable=False, default=datetime.utcnow)
