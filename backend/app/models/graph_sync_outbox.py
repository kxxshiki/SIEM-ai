from datetime import datetime

from sqlalchemy import Column, DateTime, ForeignKey, Index, Integer, String, Text, UniqueConstraint

from app.db.base import Base


class GraphSyncOutbox(Base):
    """Durable PostgreSQL work queue for idempotent Neo4j projections."""

    __tablename__ = "graph_sync_outbox"
    __table_args__ = (
        UniqueConstraint("sync_key", name="uq_graph_sync_outbox_sync_key"),
        Index("ix_graph_sync_outbox_pending", "status", "next_attempt_at"),
    )

    id = Column(Integer, primary_key=True)
    sync_key = Column(String(80), nullable=False)
    log_id = Column(Integer, ForeignKey("log_entries.id", ondelete="CASCADE"), nullable=False)
    alert_id = Column(Integer, ForeignKey("alerts.id", ondelete="CASCADE"), nullable=True)
    status = Column(String(16), nullable=False, default="queued", server_default="queued")
    attempts = Column(Integer, nullable=False, default=0, server_default="0")
    generation = Column(Integer, nullable=False, default=1, server_default="1")
    next_attempt_at = Column(DateTime, nullable=False, default=datetime.utcnow, index=True)
    locked_at = Column(DateTime, nullable=True)
    synced_at = Column(DateTime, nullable=True)
    last_error = Column(Text, nullable=True)
    created_at = Column(DateTime, nullable=False, default=datetime.utcnow)
