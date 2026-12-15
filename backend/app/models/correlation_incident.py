from datetime import datetime

from sqlalchemy import Column, DateTime, ForeignKey, Index, Integer, String, UniqueConstraint

from app.db.base import Base


class CorrelationIncident(Base):
    """A thresholded, deduplicated correlation event with PostgreSQL evidence."""

    __tablename__ = "correlation_incidents"
    __table_args__ = (
        Index("ix_correlation_incidents_active", "owner_id", "session_id", "event_type", "source_ip", "last_seen"),
        UniqueConstraint("alert_id", name="uq_correlation_incidents_alert"),
    )

    id = Column(Integer, primary_key=True)
    owner_id = Column(Integer, ForeignKey("users.id", ondelete="SET NULL"), nullable=True, index=True)
    session_id = Column(String(64), nullable=True)
    event_type = Column(String(40), nullable=False)
    source_ip = Column(String(100), nullable=False)
    first_seen = Column(DateTime, nullable=False)
    last_seen = Column(DateTime, nullable=False)
    event_count = Column(Integer, nullable=False)
    threshold = Column(Integer, nullable=False)
    window_seconds = Column(Integer, nullable=False)
    alert_id = Column(Integer, ForeignKey("alerts.id", ondelete="SET NULL"), nullable=True)
    status = Column(String(20), nullable=False, default="active", server_default="active")
    created_at = Column(DateTime, nullable=False, default=datetime.utcnow)


class CorrelationIncidentEvidence(Base):
    """Links an incident to the individual log records that support it."""

    __tablename__ = "correlation_incident_evidence"
    __table_args__ = (
        UniqueConstraint("incident_id", "log_id", name="uq_incident_evidence_log"),
        Index("ix_incident_evidence_log", "log_id"),
    )

    id = Column(Integer, primary_key=True)
    incident_id = Column(Integer, ForeignKey("correlation_incidents.id", ondelete="CASCADE"), nullable=False)
    log_id = Column(Integer, ForeignKey("log_entries.id", ondelete="CASCADE"), nullable=False)
    event_timestamp = Column(DateTime, nullable=False)
