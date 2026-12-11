from typing import List
from pydantic import BaseModel, Field

class CountItem(BaseModel):
    name: str
    count: int

class DayCount(BaseModel):
    date: str   # "YYYY-MM-DD"
    count: int

class SeverityBucket(BaseModel):
    date: str
    critical: int = 0
    high: int = 0
    medium: int = 0
    low: int = 0
    other: int = 0
    count: int = 0

class DashboardSummary(BaseModel):
    total_logs: int
    total_alerts: int
    active_alerts: int
    threats_today: int
    critical_open_alerts: int
    confirmed_threats: int
    threat_trend: List[DayCount]       # alerts per day, last 7 days
    log_volume: List[DayCount]         # logs per day, last 7 days
    attack_types: List[CountItem]
    status_breakdown: List[CountItem]
    severity_breakdown: List[CountItem]
    top_ips: List[CountItem]
    top_countries: List[CountItem]
    generated_at: str
    severity_trend: List[SeverityBucket] = Field(default_factory=list)
    bucket: str | None = None
