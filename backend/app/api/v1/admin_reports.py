from datetime import date, datetime, time, timedelta, timezone
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.api.deps import get_db
from app.core.scope import DataScope, Timeline, get_timeline_scope
from app.core.security import get_access_session_id, require_admin
from app.ml.models.audit_log import AuditLog
from app.ml.models.user import User
from app.models.alert import Alert
from app.models.log_entry import LogEntry
from app.models.upload import Upload
from app.models.user_session import UserSession

router = APIRouter(prefix="/reports", tags=["Admin Reports"])


def readiness(log_count, audit_count, alert_count, reviewed_count):
    controls = (
        ("ISO/IEC 27001:2022", "A.8.15", "Logging", log_count + audit_count,
         f"{log_count} ingested logs and {audit_count} application audit events",
         "Verify source coverage, log protection, retention and review procedures."),
        ("ISO/IEC 27001:2022", "A.8.16", "Monitoring activities", alert_count,
         f"{alert_count} recorded alerts", "Verify monitoring coverage, escalation procedures and response tests."),
        ("NIST CSF 2.0", "DE.AE-02", "Analysis of potentially adverse events", reviewed_count,
         f"{reviewed_count} alerts with recorded investigation findings", "Verify investigation quality and coverage across in-scope systems."),
        ("SOC 2", "CC7.2", "Anomaly monitoring and analysis", reviewed_count,
         f"{alert_count} recorded alerts and {reviewed_count} with recorded investigation findings", "Verify operating effectiveness and scope over the attestation period."),
        ("PCI DSS v4.0.1", "10", "Logging and monitoring access", 0,
         f"{audit_count} application audit events available as supplemental evidence", "Payment environment scope, audit coverage, retention and review evidence are unavailable."),
    )
    return [{"framework": f, "control": c, "title": t,
             "status": "Evidence available" if n else "Not Assessed", "evidence": e, "gap": g}
            for f, c, t, n, e, g in controls]


@router.get("/admin")
def security_report(
    time_range: Timeline = "24h",
    date_from: date | None = None,
    date_to: date | None = None,
    time_basis: Literal["upload", "event"] = "upload",
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
    scope: DataScope = Depends(get_timeline_scope),
    session_id: str | None = Depends(get_access_session_id),
):
    """PostgreSQL-backed report aggregates for one consistent timeline scope."""
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    start, end = scope.start_at, scope.end_at or now
    if time_range == "custom":
        if not date_from or not date_to or date_from > date_to or date_to == date.max:
            raise HTTPException(422, "Select a valid start and end date.")
        start, end = datetime.combine(date_from, time.min), datetime.combine(date_to + timedelta(days=1), time.min)
    elif time_range == "previous_session":
        previous = db.scalar(select(UserSession).where(
            UserSession.user_id == admin.id, UserSession.id != (session_id or ""),
        ).order_by(UserSession.created_at.desc()).limit(1))
        start = previous.created_at if previous else now
        end = min(previous.revoked_at or previous.expires_at, now) if previous else now
    elif time_range == "session":
        current = db.get(UserSession, session_id) if session_id else None
        start = current.created_at if current else now
        end = now
    elif time_range in {"24h", "7d", "30d"}:
        start, end = now - timedelta(days={"24h": 1, "7d": 7, "30d": 30}[time_range]), now
    elif time_range == "all":
        start = None

    if scope.unrestricted:
        upload_ids = None
    elif time_range in {"session", "previous_session"}:
        upload_ids = scope.upload_ids or []
    elif time_basis == "event":
        event_filter = [LogEntry.timestamp < end]
        if start:
            event_filter.append(LogEntry.timestamp >= start)
        event_uploads = select(LogEntry.upload_id).where(*event_filter, LogEntry.upload_id.is_not(None)).distinct()
        upload_ids = db.scalars(event_uploads).all()
        if scope.upload_ids is not None:
            upload_ids = list(set(upload_ids).intersection(scope.upload_ids))
    elif start is not None:
        upload_ids = db.scalars(select(Upload.id).where(
            Upload.created_at >= start, Upload.created_at < end,
            Upload.status == "completed",
            *( [Upload.id.in_(scope.upload_ids)] if scope.upload_ids is not None else [] ),
        )).all()
    else:
        upload_ids = scope.upload_ids

    upload_filter = [Upload.id.in_(upload_ids)] if upload_ids is not None else []
    log_filter = [LogEntry.upload_id.in_(upload_ids)] if upload_ids is not None else []
    alert_filter = [Alert.upload_id.in_(upload_ids)] if upload_ids is not None else []

    # Legacy system events may have no Upload row. Keep them in reports when
    # the API caller has no upload scope, using their persisted ingestion or
    # detection timestamps for the requested window.
    if scope.unrestricted and time_basis == "upload":
        if start is not None:
            log_filter.extend((LogEntry.created_at >= start, LogEntry.created_at < end))
            alert_start = start.replace(tzinfo=timezone.utc)
            alert_end = end.replace(tzinfo=timezone.utc)
            alert_filter.extend((Alert.created_at >= alert_start, Alert.created_at < alert_end))
        else:
            log_filter.append(LogEntry.created_at < end)
            alert_filter.append(Alert.created_at < end.replace(tzinfo=timezone.utc))

    # Event-time filters apply to the event rows directly and to their matching alerts.
    if time_basis == "event" and time_range not in {"session", "previous_session"}:
        event_log_ids = select(LogEntry.id).where(
            *([LogEntry.upload_id.in_(upload_ids)] if upload_ids is not None else []),
            LogEntry.timestamp < end,
            *([LogEntry.timestamp >= start] if start else []),
        )
        log_filter = [LogEntry.id.in_(event_log_ids)]
        alert_filter = [Alert.log_id.in_(event_log_ids)]

    severity_count = func.count(Alert.id)
    alert_total = db.scalar(select(severity_count).where(*alert_filter)) or 0
    active = db.scalar(select(severity_count).where(*alert_filter, Alert.status.in_(("NEW", "UNDER_INVESTIGATION", "CONFIRMED_THREAT")))) or 0
    critical = db.scalar(select(severity_count).where(*alert_filter, Alert.status.in_(("NEW", "UNDER_INVESTIGATION", "CONFIRMED_THREAT")), func.lower(Alert.severity) == "critical")) or 0
    confirmed = db.scalar(select(severity_count).where(*alert_filter, Alert.status == "CONFIRMED_THREAT")) or 0
    reviewed = db.scalar(select(severity_count).where(*alert_filter, Alert.investigation_reason.is_not(None))) or 0
    log_total = db.scalar(select(func.count(LogEntry.id)).where(*log_filter)) or 0

    duration = (end - start).days if start else (now - db.scalar(select(func.min(LogEntry.created_at))) or timedelta(days=3650)).days
    duration = max(duration, 0)
    bucket = "hour" if time_range == "24h" else "day" if duration <= 90 else "month"

    def series(column, filters, *, alert=False):
        clock = func.timezone("UTC", column) if alert else column
        point = func.date_trunc(bucket, clock)
        q = select(point, func.count()).select_from(Alert if alert else LogEntry).where(*filters)
        if time_basis == "event" and not alert:
            pass
        elif start is not None:
            lower = start.replace(tzinfo=timezone.utc) if alert else start
            upper = end.replace(tzinfo=timezone.utc) if alert else end
            q = q.where(column >= lower, column < upper)
        else:
            upper = end.replace(tzinfo=timezone.utc) if alert else end
            q = q.where(column < upper)
        rows = db.execute(q.group_by(point).order_by(point)).all()
        return [{"date": ts.isoformat(), "count": int(n)} for ts, n in rows]

    def groups(column):
        rows = db.execute(select(column, severity_count).where(*alert_filter)
                          .group_by(column).order_by(severity_count.desc(), column)).all()
        return [{"name": name or "Unclassified", "count": int(count)} for name, count in rows]

    trend_clock = func.timezone("UTC", Alert.created_at) if time_basis == "upload" else func.coalesce(LogEntry.timestamp, func.timezone("UTC", Alert.created_at))
    trend_date = func.date_trunc(bucket, trend_clock)
    trend_severity = func.lower(Alert.severity)
    trend_rows = db.execute(select(trend_date, trend_severity, severity_count)
                            .select_from(Alert).join(LogEntry, LogEntry.id == Alert.log_id)
                            .where(*alert_filter).group_by(trend_date, trend_severity).order_by(trend_date)).all()
    trend_map: dict[str, dict] = {}
    for timestamp, level, count in trend_rows:
        key = timestamp.isoformat()
        point = trend_map.setdefault(key, {"date": key, "critical": 0, "high": 0, "medium": 0, "low": 0, "other": 0})
        point[level if level in {"critical", "high", "medium", "low"} else "other"] += int(count)
    trend = sorted(trend_map.values(), key=lambda item: item["date"])
    log_volume = series(LogEntry.created_at if time_basis == "upload" else func.coalesce(LogEntry.timestamp, LogEntry.created_at), log_filter)
    status_rows = groups(Alert.status)
    severity_rows = groups(Alert.severity)
    attack_types = groups(Alert.alert_type)
    logs = db.execute(select(LogEntry.id, LogEntry.created_at.label("ingested_at"), LogEntry.timestamp.label("event_at"),
        LogEntry.source, LogEntry.event_type, LogEntry.ip_address, LogEntry.severity, LogEntry.source_file)
        .where(*log_filter).order_by(LogEntry.created_at.desc(), LogEntry.id.desc()).limit(10)).mappings().all()
    alerts = db.execute(select(Alert.id, Alert.created_at, Upload.filename.label("source_filename"), Alert.rule_name,
        Alert.alert_type, Alert.severity, Alert.risk_score, Alert.status, Alert.ip_address)
        .outerjoin(Upload, Upload.id == Alert.upload_id).where(*alert_filter)
        .order_by(Alert.created_at.desc(), Alert.id.desc()).limit(10)).mappings().all()
    upload_query = select(Upload.id, Upload.filename, Upload.created_at, Upload.logs_parsed, Upload.alerts_created, Upload.status).where(*upload_filter)
    if start is not None and time_range not in {"session", "previous_session"} and time_basis == "upload":
        upload_query = upload_query.where(Upload.created_at >= start, Upload.created_at < end)
    uploads = db.execute(upload_query.order_by(Upload.created_at.desc(), Upload.id.desc()).limit(5)).mappings().all()
    resolved_filter = [Alert.status == "RESOLVED", Alert.resolved_at.is_not(None), *alert_filter]
    resolution_clock = func.timezone("UTC", Alert.resolved_at)
    resolution_bucket = func.date_trunc(bucket, resolution_clock)
    resolution_severity = func.lower(Alert.severity)
    resolution_query = select(resolution_bucket, resolution_severity, func.count(Alert.id)).where(*resolved_filter)
    if start is not None:
        resolution_query = resolution_query.where(
            Alert.resolved_at >= start.replace(tzinfo=timezone.utc),
            Alert.resolved_at < end.replace(tzinfo=timezone.utc),
        )
    else:
        resolution_query = resolution_query.where(Alert.resolved_at < end.replace(tzinfo=timezone.utc))
    remediation_rows = db.execute(resolution_query.group_by(resolution_bucket, resolution_severity)
                                  .order_by(resolution_bucket)).all()
    remediation_map: dict[str, dict] = {}
    for timestamp, level, count in remediation_rows:
        key = timestamp.isoformat()
        point = remediation_map.setdefault(key, {
            "date": key, "critical": 0, "high": 0, "medium": 0, "low": 0, "other": 0,
        })
        point[level if level in {"critical", "high", "medium", "low"} else "other"] += int(count)
    remediation = [remediation_map[key] for key in sorted(remediation_map)]
    audit_count = db.scalar(select(func.count(AuditLog.id)).where(
        *([AuditLog.timestamp >= start] if start else []), AuditLog.timestamp < end,
    )) or 0
    now_aware = datetime.now(timezone.utc)
    return {
        "summary": {"total_logs": int(log_total), "total_alerts": int(alert_total), "active_alerts": int(active),
            "threats_today": 0, "reviewed_alerts": int(reviewed), "critical_open_alerts": int(critical),
            "confirmed_threats": int(confirmed), "threat_trend": [{"date": p["date"], "count": sum(p[k] for k in ("critical", "high", "medium", "low", "other"))} for p in trend],
            "severity_trend": trend, "log_volume": log_volume, "attack_types": attack_types,
            "status_breakdown": status_rows, "severity_breakdown": severity_rows,
            "remediation_activity": remediation,
            "generated_at": now_aware, "has_data": bool(log_total or alert_total)},
        "alerts": [dict(row) for row in alerts], "logs": [dict(row) for row in logs],
        "uploads": [dict(row) for row in uploads], "total_uploads": len(uploads),
        "compliance": readiness(log_total, audit_count, alert_total, reviewed), "bucket": bucket,
        "generatedAt": now_aware, "time_basis": time_basis,
    }
