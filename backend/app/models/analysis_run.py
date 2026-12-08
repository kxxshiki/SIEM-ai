from sqlalchemy import JSON, Column, DateTime, ForeignKey, Index, Integer, String, func

from app.db.base import Base


class AnalysisRun(Base):
    __tablename__ = "analysis_runs"
    __table_args__ = (Index("ix_analysis_runs_account_time", "account_id", "created_at", "id"),)

    id = Column(Integer, primary_key=True)
    account_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    # Keep the recorded reference when separately managed source alerts are removed.
    alert_id = Column(Integer)
    focus = Column(String(32), nullable=False)
    result = Column(JSON, nullable=False)
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())
