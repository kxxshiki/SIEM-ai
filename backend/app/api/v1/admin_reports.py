from datetime import date, datetime, time, timedelta, timezone
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.api.deps import get_db
from app.core.security import require_admin
from app.core.time_range import range_start
from app.ml.models.audit_log import AuditLog
from app.ml.models.user import User
from app.models.alert import Alert
from app.models.log_entry import LogEntry
from app.models.upload import Upload

router = APIRouter(prefix="/reports", tags=["Admin Reports"])


def readiness(log_count, audit_count, alert_count, reviewed_count):
    controls = (
        ("ISO/IEC 27001:2022", "A.8.15", "Logging", log_count + audit_count,
         f"{log_count} ingested logs and {audit_count} application audit events",
         "Verify source coverage, log protection, retention and review procedures."),
        ("ISO/IEC 27001:2022", "A.8.16", "Monitoring activities", alert_count,
         f"{alert_count} recorded alerts",
         "Verify monitoring coverage, escalation procedures and response tests."),
        ("NIST CSF 2.0", "DE.AE-02", "Analysis of potentially adverse events", reviewed_count,
         f"{reviewed_count} alerts with recorded investigation findings",
         "Verify investigation quality and coverage across in-scope systems."),
        ("SOC 2", "CC7.2", "Anomaly monitoring and analysis", reviewed_count,
         f"{alert_count} recorded alerts and {reviewed_count} with recorded investigation findings",
         "Verify operating effectiveness and scope over the attestation period."),
        ("PCI DSS v4.0.1", "10", "Logging and monitoring access", 0,
         f"{audit_count} application audit events available as supplemental evidence",
         "Payment environment scope, audit coverage, retention and review evidence are unavailable."),
    )
    return [
        {"framework": framework, "control": control, "title": title,
         "status": "Evidence available" if evidence_count else "Not Assessed",
         "evidence": evidence, "gap": gap}
        for framework, control, title, evidence_count, evidence, gap in controls
    ]


@router.get("/admin")
def security_report(
    time_range: Literal["24h", "7d", "30d", "all", "custom"] = "24h",
    date_from: date | None = None,
    date_to: date | None = None,
    db: Session = Depends(get_db),
    _: User = Depends(require_admin),
):
    now = datetime.now(timezone.utc)
    if time_range == "custom":
        if not date_from or not date_to or date_from > date_to or date_to == date.max:
            raise HTTPException(422, "Select a valid start and end date.")
        start = datetime.combine(date_from, time.min)
        end = datetime.combine(date_to + timedelta(days=1), time.min)
    else:
        start = range_start(time_range)
        end = now.replace(tzinfo=None)
    duration = (end - start).days if start else None
    bucket = "hour" if time_range == "24h" else "day" if duration is not None and duration <= 90 else "month"

    def period(column, *, aware=False):
        lower = start.replace(tzinfo=timezone.utc) if start and aware else start
        upper = end.replace(tzinfo=timezone.utc) if aware else end
        return (column >= lower, column < upper) if lower else (column < upper,)

    alert_period = period(Alert.created_at, aware=True)
    log_period = period(LogEntry.created_at)
    open_status = Alert.status.in_(("NEW", "UNDER_INVESTIGATION", "CONFIRMED_THREAT"))
    alert_total, active, critical, confirmed, today = db.execute(select(
        func.count(Alert.id),
        func.count(Alert.id).filter(open_status),
        func.count(Alert.id).filter(open_status, Alert.severity == "critical"),
        func.count(Alert.id).filter(Alert.status == "CONFIRMED_THREAT"),
        func.count(Alert.id).filter(Alert.created_at >= datetime.combine(now.date(), time.min, timezone.utc)),
    ).where(*alert_period)).one()
    reviewed_count = db.scalar(select(func.count(Alert.id)).where(
        *period(Alert.investigated_at, aware=True), Alert.investigation_reason.is_not(None)
    ))
    audit_count = db.scalar(select(func.count(AuditLog.id)).where(*period(AuditLog.timestamp)))

    def series(column, filters, *, aware=False):
        clock = func.timezone("UTC", column) if aware else column
        point = func.date_trunc(bucket, clock)
        return [{"date": ts.isoformat(), "count": count} for ts, count in db.execute(
            select(point, func.count()).where(*filters).group_by(point).order_by(point)
        )]

    def groups(column, limit):
        count = func.count(Alert.id)
        return [{"name": name, "count": size} for name, size in db.execute(
            select(column, count).where(*alert_period).group_by(column).order_by(count.desc(), column).limit(limit)
        )]

    log_volume = series(LogEntry.created_at, log_period)
    log_total = sum(point["count"] for point in log_volume)
    logs = db.execute(select(
        LogEntry.id, func.coalesce(LogEntry.timestamp, LogEntry.created_at).label("timestamp"),
        LogEntry.source, LogEntry.event_type, LogEntry.ip_address, LogEntry.severity, LogEntry.source_file,
    ).where(*log_period).order_by(LogEntry.created_at.desc(), LogEntry.id.desc()).limit(10)).mappings().all()
    alerts = db.execute(select(
        Alert.id, Alert.created_at, Upload.filename.label("source_filename"), Alert.rule_name, Alert.alert_type,
        Alert.severity, Alert.risk_score, Alert.status, Alert.ip_address,
    ).outerjoin(Upload, Upload.id == Alert.upload_id).where(*alert_period)
        .order_by(Alert.created_at.desc(), Alert.id.desc()).limit(10)).mappings().all()
    uploads = db.execute(select(
        Upload.id, Upload.filename, Upload.created_at, Upload.logs_parsed, Upload.alerts_created, Upload.status,
        func.count(Upload.id).over().label("total_uploads"),
    ).where(*period(Upload.created_at)).order_by(Upload.created_at.desc(), Upload.id.desc()).limit(5)).mappings().all()
    return {
        "summary": {
            "total_logs": log_total, "total_alerts": alert_total, "active_alerts": active, "threats_today": today,
            "reviewed_alerts": reviewed_count,
            "critical_open_alerts": critical, "confirmed_threats": confirmed, "log_volume": log_volume,
            "threat_trend": series(Alert.created_at, alert_period, aware=True),
            "attack_types": groups(Alert.alert_type, 8), "status_breakdown": groups(Alert.status, 20),
            "severity_breakdown": groups(Alert.severity, 20), "generated_at": now, "has_data": bool(log_total or alert_total),
        },
        "alerts": [dict(row) for row in alerts],
        "logs": [dict(row) for row in logs],
        "uploads": [dict(row) for row in uploads],
        "total_uploads": uploads[0]["total_uploads"] if uploads else 0,
        "compliance": readiness(log_total, audit_count, alert_total, reviewed_count),
        "bucket": bucket,
        "generatedAt": now,
    }
