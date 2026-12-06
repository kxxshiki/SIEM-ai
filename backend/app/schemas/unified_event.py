from datetime import datetime
from typing import Any, Dict, Optional

from pydantic import BaseModel, ConfigDict


class UnifiedEvent(BaseModel):
    """Common SIEM event schema. Fields beyond LogEntry are retained for graph/AI use."""

    model_config = ConfigDict(extra="allow")

    timestamp: Optional[datetime] = None
    source: str = "unknown"
    event_type: str = "general"
    username: Optional[str] = None
    ip_address: Optional[str] = None
    device: Optional[str] = None
    severity: str = "low"
    platform: Optional[str] = None
    country: Optional[str] = None
    raw_log: str = ""
    source_file: Optional[str] = None

    event_id: Optional[str] = None
    src_ip: Optional[str] = None
    dst_ip: Optional[str] = None
    src_port: Optional[int] = None
    dst_port: Optional[int] = None
    protocol: Optional[str] = None
    bytes_sent: Optional[int] = None
    bytes_received: Optional[int] = None
    user_agent: Optional[str] = None
    url: Optional[str] = None
    is_internal_traffic: Optional[bool] = None
    label: Optional[str] = None
    attack_type: Optional[str] = None
    action: Optional[str] = None
    outcome: Optional[str] = None
    hostname: Optional[str] = None
    extra_fields: Optional[Dict[str, Any]] = None
