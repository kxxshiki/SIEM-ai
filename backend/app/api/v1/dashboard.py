
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import json
from typing import Any, Dict, List, Literal

from fastapi import APIRouter, Depends, Query
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.config import settings
from app.core import ttl_cache
from app.core.scope import DataScope, get_timeline_scope
from app.core.security import require_admin
from app.db.postgres import get_db
from app.ml.models.user import User
from app.models.alert import Alert
from app.models.log_entry import LogEntry
from app.models.upload import Upload
from app.models.mitre_technique import MitreTechnique
from app.schemas.dashboard import DashboardSummary

router = APIRouter(prefix="/dashboard", tags=["Dashboard"])

TREND_DAYS = 7
OPEN_STATUSES = ["NEW", "UNDER_INVESTIGATION", "CONFIRMED_THREAT"]


class DashboardView(DashboardSummary):
    has_data: bool = False


def _daily_counts(db: Session, column, start: datetime, days: int, filters: list) -> List[Dict[str, Any]]:
    """Rows per calendar day (UTC) for the requested period, zero-filled."""
    day_col = func.date(column)
    rows = (
        db.query(day_col.label("day"), func.count().label("cnt"))
        .filter(*filters, column >= start, column < start + timedelta(days=days))
        .group_by(day_col)
        .all()
    )
    by_day = {str(row.day): row.cnt for row in rows}
    return [
        {"date": (start.date() + timedelta(days=i)).isoformat(),
         "count": int(by_day.get((start.date() + timedelta(days=i)).isoformat(), 0))}
        for i in range(days)
    ]


def _group_counts(db: Session, column, filters: list, limit: int = 0) -> List[Dict[str, Any]]:
    query = (
        db.query(column, func.count().label("cnt"))
        .filter(*filters, column.isnot(None))
        .group_by(column)
        .order_by(func.count().desc())
    )
    if limit:
        query = query.limit(limit)
    return [{"name": str(name), "count": int(cnt)} for name, cnt in query.all()]


def _empty_summary() -> Dict[str, Any]:
    return {
        "total_logs": 0, "total_alerts": 0, "active_alerts": 0, "threats_today": 0, "critical_open_alerts": 0,
        "confirmed_threats": 0, "threat_trend": [], "severity_trend": [], "bucket": None,
        "log_volume": [], "attack_types": [],
        "status_breakdown": [], "severity_breakdown": [], "top_ips": [], "top_countries": [],
        "generated_at": datetime.utcnow().isoformat(), "has_data": False,
    }


def _floor_bucket(value: datetime, unit: str) -> datetime:
    if unit == "second":
        return value.replace(microsecond=0)
    if unit == "minute":
        return value.replace(second=0, microsecond=0)
    if unit == "hour":
        return value.replace(minute=0, second=0, microsecond=0)
    if unit == "day":
        return value.replace(hour=0, minute=0, second=0, microsecond=0)
    if unit == "year":
        return value.replace(month=1, day=1, hour=0, minute=0, second=0, microsecond=0)
    return value.replace(day=1, hour=0, minute=0, second=0, microsecond=0)


def _next_bucket(value: datetime, unit: str) -> datetime:
    if unit == "second":
        return value + timedelta(seconds=1)
    if unit == "minute":
        return value + timedelta(minutes=1)
    if unit == "hour":
        return value + timedelta(hours=1)
    if unit == "day":
        return value + timedelta(days=1)
    if unit == "year":
        return value.replace(year=value.year + 1)
    return (value.replace(day=28) + timedelta(days=4)).replace(day=1)


def _timeline_bucket(timeline: str, start: datetime, end: datetime) -> str:
    duration = max(timedelta(0), end - start)
    if timeline == "24h":
        return "hour"
    if timeline == "7d":
        return "hour"
    if timeline == "30d":
        return "day"
    if duration <= timedelta(minutes=10):
        return "second"
    if duration <= timedelta(hours=12):
        return "minute"
    if duration <= timedelta(days=45):
        return "hour"
    if duration <= timedelta(days=730):
        return "day"
    if duration <= timedelta(days=365 * 83):
        return "month"
    return "year"


def _scoped_chart_series(db: Session, scope: DataScope):
    """Aggregate only timeline-authorized uploads and zero-fill their UTC window."""
    end = scope.end_at or datetime.utcnow()
    start = scope.start_at
    if start is None and scope.upload_ids:
        start = db.query(func.min(Upload.created_at)).filter(Upload.id.in_(scope.upload_ids)).scalar()
    if start is None:
        start = end
    if start > end:
        start = end
    unit = _timeline_bucket(scope.mode, start, end)
    cursor = _floor_bucket(start, unit)
    points: dict[str, dict[str, int]] = {}
    # Bound the response size for very long sessions and unusual clock ranges.
    for _ in range(1500):
        if cursor >= end and points:
            break
        if cursor >= end and not points:
            points[cursor.isoformat()] = {"critical": 0, "high": 0, "medium": 0, "low": 0, "other": 0}
            break
        points[cursor.isoformat()] = {"critical": 0, "high": 0, "medium": 0, "low": 0, "other": 0}
        cursor = _next_bucket(cursor, unit)
    # If the requested period exceeds the chart cap, choose a coarser bucket.
    if cursor < end:
        unit = "year" if (end - start).days > 365 * 83 else "month" if (end - start).days > 730 else "day"
        cursor = _floor_bucket(start, unit)
        points.clear()
        for _ in range(1500):
            if cursor >= end and points:
                break
            points[cursor.isoformat()] = {"critical": 0, "high": 0, "medium": 0, "low": 0, "other": 0}
            cursor = _next_bucket(cursor, unit)

    if scope.upload_ids:
        alert_clock = func.timezone("UTC", Alert.created_at) if db.get_bind().dialect.name == "postgresql" else Alert.created_at
        alert_bucket = func.date_trunc(unit, alert_clock)
        alert_start = start.replace(tzinfo=timezone.utc) if start.tzinfo is None else start.astimezone(timezone.utc)
        alert_end = end.replace(tzinfo=timezone.utc) if end.tzinfo is None else end.astimezone(timezone.utc)
        rows = db.query(alert_bucket, func.lower(Alert.severity), func.count(Alert.id)).filter(
            Alert.upload_id.in_(scope.upload_ids),
            Alert.created_at >= alert_start,
            Alert.created_at < alert_end,
        ).group_by(alert_bucket, func.lower(Alert.severity)).all()
        for timestamp, severity, count in rows:
            key = _floor_bucket(timestamp, unit).isoformat()
            point = points.setdefault(key, {"critical": 0, "high": 0, "medium": 0, "low": 0, "other": 0})
            key_name = severity if severity in ("critical", "high", "medium", "low") else "other"
            point[key_name] += int(count)

        log_bucket = func.date_trunc(unit, LogEntry.created_at)
        log_rows = db.query(log_bucket, func.count(LogEntry.id)).filter(
            LogEntry.upload_id.in_(scope.upload_ids),
            LogEntry.created_at >= start,
            LogEntry.created_at < end,
        ).group_by(log_bucket).all()
        log_counts = {_floor_bucket(timestamp, unit).isoformat(): int(count) for timestamp, count in log_rows}
    else:
        log_counts = {}

    ordered = []
    for date_key in sorted(points):
        counts = points[date_key]
        ordered.append({"date": date_key, **counts, "count": sum(counts.values())})
    log_volume = [{"date": point["date"], "count": log_counts.get(point["date"], 0)} for point in ordered]
    return ordered, log_volume, unit


def _build_summary(db: Session, scope: DataScope, trend_days: int, chart_offset: int | None = None) -> Dict[str, Any]:
    log_f = [] if scope.unrestricted else [LogEntry.upload_id.in_(scope.upload_ids)]
    alert_f = [] if scope.unrestricted else [Alert.upload_id.in_(scope.upload_ids)]
    start_of_today = datetime.combine(datetime.utcnow().date(), datetime.min.time())
    chart_end = start_of_today + timedelta(days=1 - (chart_offset or 0))
    chart_start = chart_end - timedelta(days=trend_days)
    chart_alert_f = alert_f
    if chart_offset is not None:
        chart_alert_f = [*alert_f, Alert.created_at >= chart_start, Alert.created_at < chart_end]

    # Totals are stored at upload time, so no table scan is needed for a scoped view.
    total_logs = (scope.logs if not scope.unrestricted
                  else db.query(func.count(LogEntry.id)).scalar() or 0)
    total_alerts = (scope.alerts if not scope.unrestricted
                    else db.query(func.count(Alert.id)).scalar() or 0)
    active_alerts = (db.query(func.count(Alert.id))
                     .filter(*alert_f, Alert.status.in_(OPEN_STATUSES)).scalar() or 0)

    threats_today = (db.query(func.count(Alert.id))
                     .filter(*alert_f, Alert.created_at >= start_of_today).scalar() or 0)
    critical_open = (db.query(func.count(Alert.id))
                     .filter(*alert_f, Alert.severity == "critical", Alert.status.in_(OPEN_STATUSES))
                     .scalar() or 0)
    confirmed = (db.query(func.count(Alert.id))
                 .filter(*alert_f, Alert.status == "CONFIRMED_THREAT").scalar() or 0)

    country_rows = (
        db.query(LogEntry.country, func.count(Alert.id).label("cnt"))
        .join(Alert, Alert.log_id == LogEntry.id)
        .filter(*alert_f, LogEntry.country.isnot(None))
        .group_by(LogEntry.country)
        .order_by(func.count(Alert.id).desc())
        .limit(8)
        .all()
    )

    if scope.unrestricted:
        severity_trend = []
        bucket_unit = "day"
        log_volume = _daily_counts(db, LogEntry.created_at, chart_start, trend_days, log_f)
    else:
        severity_trend, log_volume, bucket_unit = _scoped_chart_series(db, scope)

    return {
        "total_logs": int(total_logs),
        "total_alerts": int(total_alerts),
        "active_alerts": int(active_alerts),
        "threats_today": int(threats_today),
        "critical_open_alerts": int(critical_open),
        "confirmed_threats": int(confirmed),
        "threat_trend": _daily_counts(db, Alert.created_at, chart_start, trend_days, alert_f)
        if scope.unrestricted else [{"date": point["date"], "count": point["count"]} for point in severity_trend],
        "severity_trend": severity_trend,
        "bucket": bucket_unit,
        "log_volume": log_volume,
        "attack_types": _group_counts(db, Alert.alert_type, chart_alert_f, limit=8),
        "status_breakdown": _group_counts(db, Alert.status, chart_alert_f),
        "severity_breakdown": _group_counts(db, Alert.severity, chart_alert_f),
        "top_ips": _group_counts(db, Alert.ip_address, alert_f, limit=10),
        "top_countries": [{"name": str(c), "count": int(n)} for c, n in country_rows],
        "generated_at": datetime.utcnow().isoformat(),
        "has_data": int(total_logs) > 0,
    }


@router.get("/summary", response_model=DashboardView)
def dashboard_summary(
    refresh: bool = False,
    days: int = Query(TREND_DAYS, ge=1, le=90),
    scope: DataScope = Depends(get_timeline_scope),   # also requires a valid login
    db: Session = Depends(get_db),
    chart_offset: int | None = Query(None, ge=0, le=89, description="UTC days to skip before the chart period. When supplied, it also scopes alert breakdowns to that period."),
):
    """`?refresh=true` skips the cache (the dashboard's Refresh button)."""
    if scope.is_empty or (not scope.unrestricted and scope.logs == 0):
        return _empty_summary()   # fresh sign-in: nothing to count, answers at once
    return ttl_cache.cached(
        f"summary:{scope.key}:{days}:{chart_offset}", settings.SUMMARY_CACHE_SECONDS,
        lambda: _build_summary(db, scope, days, chart_offset), force=refresh,
    )


def _command_overview(db: Session, days: int, threat_type: str, country: str, status: str) -> dict:
    now = datetime.utcnow()
    since = now - timedelta(days=days)
    logs = db.query(LogEntry.id).filter(LogEntry.created_at <= now)
    alerts = db.query(Alert.id).select_from(Alert).filter(
        Alert.created_at <= now.replace(tzinfo=timezone.utc),
    )
    if days:
        logs = logs.filter(LogEntry.created_at >= since)
        alerts = alerts.filter(Alert.created_at >= since.replace(tzinfo=timezone.utc))
    if country:
        logs = logs.filter(LogEntry.country == country)
        alerts = alerts.join(LogEntry, LogEntry.id == Alert.log_id).filter(LogEntry.country == country)
    if threat_type:
        alerts = alerts.filter(Alert.alert_type == threat_type)
    if status:
        alerts = alerts.filter(Alert.status.in_(OPEN_STATUSES) if status == "active" else Alert.status == status)

    count = func.count(Alert.id)
    total, pending, confirmed = alerts.with_entities(
        count, count.filter(Alert.status.in_(OPEN_STATUSES)), count.filter(Alert.status == "CONFIRMED_THREAT"),
    ).one()

    def counts(column, limit: int):
        rows = alerts.with_entities(column, count.label("count")).group_by(column).order_by(count.desc(), column).limit(limit)
        return [{"name": name, "count": value} for name, value in rows]

    utc_created = func.timezone("UTC", Alert.created_at) if db.get_bind().dialect.name == "postgresql" else Alert.created_at
    day = func.date(utc_created)
    hourly = days == 1
    hour = func.extract("hour", utc_created)
    step = timedelta(hours=1) if hourly else timedelta(days=1)
    start = since.replace(minute=0, second=0, microsecond=0) if hourly else datetime.combine(since.date(), datetime.min.time())
    trend = {}
    for index in range((25 if hourly else days + 1) if days else 0):
        bucket = start + index * step
        date = bucket.isoformat(timespec="minutes") if hourly else bucket.date().isoformat()
        trend[date] = {"date": date, "critical": 0, "high": 0, "medium": 0, "low": 0, "other": 0}
    bucket_columns = [day, hour] if hourly else [day if days else func.date_trunc("month", utc_created)]
    severity_totals: dict[str, int] = {}
    for *bucket, severity, value in alerts.with_entities(*bucket_columns, Alert.severity, count).group_by(*bucket_columns, Alert.severity):
        key = f"{bucket[0]}T{int(bucket[1]):02}:00" if hourly else str(bucket[0])[:10]
        point = trend.setdefault(key, {"date": key, "critical": 0, "high": 0, "medium": 0, "low": 0, "other": 0})
        level = severity.lower()
        point[level if level in ("critical", "high", "medium", "low") else "other"] += value
        severity_totals[severity] = severity_totals.get(severity, 0) + value

    users = (
        (alerts if country else alerts.join(LogEntry, LogEntry.id == Alert.log_id))
        .with_entities(LogEntry.username, count, func.max(Alert.risk_score))
        .filter(LogEntry.username.isnot(None), LogEntry.username != "")
        .group_by(LogEntry.username).order_by(count.desc(), LogEntry.username).limit(10)
    )
    mitre = (
        alerts.join(MitreTechnique, Alert.mitre_technique_fk == MitreTechnique.id)
        .with_entities(MitreTechnique.tactic, MitreTechnique.technique_id, MitreTechnique.name, count)
        .group_by(MitreTechnique.tactic, MitreTechnique.technique_id, MitreTechnique.name)
        .order_by(count.desc(), MitreTechnique.technique_id).limit(15)
    )
    recent = alerts.with_entities(
        Alert.id, Alert.created_at, Alert.severity, Alert.alert_type, Alert.ip_address, Alert.status,
    ).order_by(Alert.created_at.desc(), Alert.id.desc()).limit(10)

    return {
        "generated_at": now.isoformat(),
        "total_logs": logs.with_entities(func.count(LogEntry.id)).scalar() if not (threat_type or status) else alerts.with_entities(func.count(func.distinct(Alert.log_id))).scalar(),
        "total_alerts": total,
        "pending_alerts": pending,
        "confirmed_threats": confirmed,
        "severity": [{"name": name, "count": value} for name, value in
                     sorted(severity_totals.items(), key=lambda item: (-item[1], item[0]))[:12]],
        "threat_types": counts(Alert.alert_type, 5),
        "trend": [trend[key] for key in sorted(trend)],
        "users": [{"name": name, "count": value, "risk": risk} for name, value, risk in users],
        "mitre": [{"tactic": tactic, "id": technique, "name": name, "count": value} for tactic, technique, name, value in mitre],
        "recent": [dict(row._mapping) for row in recent],
    }


@router.get("/command-overview")
def command_overview(
    days: int = Query(1, ge=0, le=90),
    threat_type: str = Query("", max_length=100),
    country: str = Query("", max_length=150),
    status: Literal["", "active", "NEW", "UNDER_INVESTIGATION", "CONFIRMED_THREAT", "FALSE_POSITIVE", "RESOLVED"] = "",
    _: User = Depends(require_admin),
    db: Session = Depends(get_db),
    refresh: bool = False,
):
    if threat_type or country or status:
        signature = sha256(json.dumps([days, threat_type, country, status]).encode()).hexdigest()
        return ttl_cache.cached(
            f"summary:command-filtered:{signature}", min(settings.SUMMARY_CACHE_SECONDS, 15),
            lambda: _command_overview(db, days, threat_type, country, status),
            force=refresh,
        )
    return command_overview_snapshot(db, days, refresh)


def command_overview_snapshot(db: Session, days: int = 1, refresh: bool = False) -> dict:
    return ttl_cache.cached(
        f"summary:command-overview:{days}", settings.SUMMARY_CACHE_SECONDS,
        lambda: _command_overview(db, days, "", "", ""),
        force=refresh,
    )


@router.get("/command-filters")
def command_filters(_: User = Depends(require_admin), db: Session = Depends(get_db), refresh: bool = False):
    def values(column):
        return [value for (value,) in db.query(column).filter(column.isnot(None), column != "").distinct().order_by(column)]
    return ttl_cache.cached(
        "summary:command-filters", settings.SUMMARY_CACHE_SECONDS,
        lambda: {"threat_types": values(Alert.alert_type), "countries": values(LogEntry.country)},
        force=refresh,
    )
