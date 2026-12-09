from datetime import datetime, timezone

from sqlalchemy import Boolean, Column, DateTime, ForeignKey, Index, Integer, JSON, String, Text, UniqueConstraint

from app.db.base import Base


class Notification(Base):
    __tablename__ = "notifications"
    __table_args__ = (
        UniqueConstraint("user_id", "event_key", name="uq_notification_user_event"),
        Index("ix_notifications_user_unread", "user_id", "read_at", "id"),
    )

    id = Column(Integer, primary_key=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    event_key = Column(String(160), nullable=False)
    kind = Column(String(20), nullable=False)
    category = Column(String(12), nullable=False)
    title = Column(String(160), nullable=False)
    description = Column(Text, nullable=False)
    severity = Column(String(12), nullable=True)
    destination = Column(String(200), nullable=False)
    action = Column(String(50), nullable=False)
    created_at = Column(DateTime(timezone=True), nullable=False, default=lambda: datetime.now(timezone.utc))
    popup_session_id = Column(String(64), nullable=True)
    read_at = Column(DateTime(timezone=True), nullable=True)
    dismissed_at = Column(DateTime(timezone=True), nullable=True)


class NotificationBatch(Base):
    __tablename__ = "notification_batches"
    __table_args__ = (Index("ix_notification_batches_user_pending", "user_id", "graph_done", "id"),)

    id = Column(Integer, primary_key=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    upload_ids = Column(JSON, nullable=False)
    analysis_done = Column(Boolean, nullable=False, default=False)
    graph_done = Column(Boolean, nullable=False, default=False)
