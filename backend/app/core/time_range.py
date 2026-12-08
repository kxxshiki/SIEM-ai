from datetime import datetime, timedelta
from typing import Literal

TimeRange = Literal["24h", "7d", "30d", "all"]


def range_start(value: TimeRange) -> datetime | None:
    if value == "all":
        return None
    return datetime.utcnow() - timedelta(days={"24h": 1, "7d": 7, "30d": 30}[value])
