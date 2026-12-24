from sqlalchemy import Column, Integer, String, DateTime, Index, text
from datetime import datetime
from app.db.base import Base


class AuditLog(Base):
    __tablename__ = "audit_logs"
    __table_args__ = (
        Index("ix_audit_logs_time_id", text('"timestamp" DESC NULLS LAST'), text('id DESC')).ddl_if(dialect="postgresql"),
        Index("ix_audit_logs_action_time_id", "action", text('"timestamp" DESC NULLS LAST'), text('id DESC')).ddl_if(dialect="postgresql"),
        Index("ix_audit_logs_rule_history", "target", text('"timestamp" DESC'), text('id DESC'),
              postgresql_where=text("action IN ('rule_created','rule_modified','rule_activated','rule_deactivated','rule_deleted')")).ddl_if(dialect="postgresql"),
    )

    id = Column(Integer, primary_key=True, index=True)
    user = Column(String, nullable=False)
    action = Column(String, nullable=False)
    target = Column(String, nullable=True)
    timestamp = Column(DateTime, default=datetime.utcnow)
