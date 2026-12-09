
from datetime import datetime

from sqlalchemy import (
    Column,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
)

from app.db.base import Base


class Upload(Base):
    """One row per uploaded file, tracking ingestion and processing status."""

    __tablename__ = "uploads"

    id = Column(Integer, primary_key=True)

    username = Column(String, nullable=False)
    owner_id = Column(Integer, ForeignKey("users.id"), nullable=True)
    session_id = Column(String(64), nullable=True)
    filename = Column(String, nullable=True)
    size_bytes = Column(Integer, nullable=True)

    logs_parsed = Column(Integer, nullable=False, default=0, server_default="0")
    alerts_created = Column(Integer, nullable=False, default=0, server_default="0")
    logs_failed = Column(Integer, nullable=False, default=0, server_default="0")

    # queued -> processing -> completed or failed
    status = Column(
        String(20),
        nullable=False,
        default="queued",
        server_default="queued",
        index=True,
    )

    error_message = Column(Text, nullable=True)
    # Local staged payload path used by the upload worker outbox.
    staging_path = Column(Text, nullable=True)
    graph_compacted_at = Column(DateTime, nullable=True)

    created_at = Column(
        DateTime,
        nullable=False,
        default=datetime.utcnow,
        index=True,
    )

    __table_args__ = (
        Index("ix_uploads_user_created", "username", "created_at"),
        Index("ix_uploads_owner_created", "owner_id", "created_at"),
        Index("ix_uploads_owner_session", "owner_id", "session_id"),
    )


class UploadFingerprint(Base):
    """An exact file already submitted by one account in the same format."""

    __tablename__ = "upload_fingerprints"
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), primary_key=True)
    format = Column(String(12), primary_key=True)
    digest = Column(String(64), primary_key=True)
    upload_id = Column(Integer, ForeignKey("uploads.id", ondelete="CASCADE"), nullable=False, index=True)
