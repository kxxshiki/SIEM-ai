from sqlalchemy import Column, DateTime, ForeignKey, Index, Integer, String, Text, text
from sqlalchemy.orm import relationship
from datetime import datetime
from app.db.base import Base


class LogEntry(Base):
    __tablename__ = "log_entries"
    __table_args__ = (
        Index("ix_log_entries_ip_created", "ip_address", "created_at"),
        Index("ix_log_entries_device", "device"),
        Index("ix_log_entries_time_id", text("created_at DESC NULLS LAST"), text("id DESC")).ddl_if(dialect="postgresql"),
        Index("ix_log_entries_event_time", text("COALESCE(timestamp, created_at)")).ddl_if(dialect="postgresql"),
        Index("ix_log_entries_source_time", "source", text("created_at DESC NULLS LAST"), text("id DESC")).ddl_if(dialect="postgresql"),
        Index("ix_log_entries_severity_time", "severity", text("created_at DESC NULLS LAST"), text("id DESC")).ddl_if(dialect="postgresql"),
    )

    id = Column(Integer, primary_key=True)
    upload_id = Column(Integer, ForeignKey("uploads.id", ondelete="SET NULL"), nullable=True, index=True)
    timestamp = Column(DateTime, index=True)
    source = Column(String, index=True)          # e.g. "linux_auth", "apache", "firewall"
    event_type = Column(String, index=True)      # normalized event category
    username = Column(String, index=True)
    ip_address = Column(String, index=True)
    device = Column(String, nullable=True)
    severity = Column(String, index=True)        # critical / high / medium / low
    platform = Column(String, nullable=True)      # Linux / Windows / Apache / Nginx
    country = Column(String, nullable=True)
    raw_log = Column(Text)
    source_file = Column(String, nullable=True)
    created_at = Column(DateTime, default=datetime.utcnow)
    upload = relationship("Upload", lazy="joined")
