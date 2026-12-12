from datetime import datetime

from sqlalchemy import JSON, Column, DateTime, ForeignKey, Index, Integer, String, Text, UniqueConstraint, text

from app.db.base import Base


class GraphSyncOutbox(Base):
    """Durable PostgreSQL work queue for idempotent Neo4j projections."""

    __tablename__ = "graph_sync_outbox"
    __table_args__ = (
        UniqueConstraint("sync_key", name="uq_graph_sync_outbox_sync_key"),
        Index("ix_graph_sync_outbox_pending", "status", "next_attempt_at"),
        Index("ix_graph_sync_outbox_active_id", "id",
              postgresql_where=text("status IN ('queued', 'retry', 'processing')")),
        Index("ix_graph_sync_outbox_deletion_batch", "deletion_batch"),
        Index("ix_graph_sync_outbox_log", "log_id"),
        Index("ix_graph_sync_outbox_alert", "alert_id"),
    )

    id = Column(Integer, primary_key=True)
    sync_key = Column(String(80), nullable=False)
    log_id = Column(Integer, ForeignKey("log_entries.id", ondelete="CASCADE"), nullable=True)
    alert_id = Column(Integer, ForeignKey("alerts.id", ondelete="CASCADE"), nullable=True)
    deletion_batch = Column(String(32), nullable=True)
    deletion = Column(JSON(none_as_null=True), nullable=True)
    postgres_deletion = Column(JSON(none_as_null=True), nullable=True)
    status = Column(String(16), nullable=False, default="queued", server_default="queued")
    attempts = Column(Integer, nullable=False, default=0, server_default="0")
    generation = Column(Integer, nullable=False, default=1, server_default="1")
    next_attempt_at = Column(DateTime, nullable=False, default=datetime.utcnow, index=True)
    locked_at = Column(DateTime, nullable=True)
    synced_at = Column(DateTime, nullable=True)
    last_error = Column(Text, nullable=True)
    created_at = Column(DateTime, nullable=False, default=datetime.utcnow)
