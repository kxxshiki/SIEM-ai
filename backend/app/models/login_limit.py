from sqlalchemy import Column, Float, Integer, JSON, String

from app.db.base import Base


class LoginLimit(Base):
    __tablename__ = "login_limits"

    key = Column(String(160), primary_key=True)
    failures = Column(JSON, nullable=False, default=list)
    peers = Column(JSON, nullable=False, default=list)
    requests = Column(Integer, nullable=False, default=0)
    until = Column(Float, nullable=False, default=0)
    # Consecutive failure state and request limits expire independently of SIEM history.
    expires_at = Column(Float, nullable=False, index=True)
