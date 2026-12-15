
from datetime import datetime, timezone
from hashlib import sha256
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session
from app.config import settings
from app.core import ttl_cache
from app.core.scope import DataScope, get_data_scope, get_timeline_scope, upload_owner
from app.core.security import require_admin
from app.api.deps import get_db, get_current_user
from app.models.alert import Alert
from app.models.correlation_incident import CorrelationIncident, CorrelationIncidentEvidence
from app.models.mitre_technique import MitreTechnique
from app.models.notification import Notification
from app.models.upload import Upload
from app.ml.models.audit_log import AuditLog
from app.ml.models.user import User, UserRole
from app.schemas.alert import (
    AlertListResponse,
    AlertAction,
    AlertOut,
    AlertStatus,
    TimelineAlertListResponse,
)
from app.services.ai_investigation import EvidenceMode, InvestigationResult, investigate
from app.services import analysis_history, graph_sync_worker, security_evidence
from app.services.notifications import record_ai_result, record_alert_event

router = APIRouter(
    prefix="/alerts",
    tags=["Alerts"],
)


@router.get("", response_model=TimelineAlertListResponse, response_model_exclude_unset=True)
def get_alerts(
    skip: int = Query(default=0, ge=0),
    limit: int = Query(default=100, ge=1, le=500),
    alert_id: Optional[int] = Query(default=None),
    severity: Optional[str] = Query(default=None),
    status: Optional[str] = Query(default=None),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    scope: DataScope = Depends(get_timeline_scope),
    refresh: bool = False,
    attack_type: str = Query("", max_length=100),
    search: str = Query("", max_length=200),
):
    if not scope.unrestricted and scope.alerts == 0:
        return TimelineAlertListResponse(total=0, alerts=[])

    query = db.query(Alert)

    if not scope.unrestricted:
        query = query.filter(Alert.upload_id.in_(scope.upload_ids))

    if alert_id is not None:
        query = query.filter(Alert.id == alert_id)

    if severity:
        predicate = Alert.severity == severity if scope.unrestricted else func.lower(Alert.severity) == severity.lower()
        query = query.filter(predicate)

    if status:
        query = query.filter(Alert.status == status)

    if attack_type:
        query = query.filter(func.lower(Alert.alert_type) == attack_type.strip().lower())
    if search.strip():
        query = query.filter(or_(
            *(column.icontains(search.strip(), autoescape=True) for column in (
                Alert.alert_type, Alert.rule_name, Alert.severity, Alert.status, Alert.ip_address,
                Alert.description, Alert.investigation_reason,
            )),
            Alert.upload.has(Upload.filename.icontains(search.strip(), autoescape=True)),
            Alert.mitre_technique.has(MitreTechnique.name.icontains(search.strip(), autoescape=True)),
        ))
    filtered = alert_id is not None or bool(severity or status or attack_type or search.strip())

    if not scope.unrestricted and not filtered:
        total = scope.alerts
    else:
        total = ttl_cache.cached(
            f"alerts-count:{scope.key}:{sha256(repr((alert_id, severity, status, attack_type, search)).encode()).hexdigest()}",
            settings.SUMMARY_CACHE_SECONDS,
            query.count,
            force=refresh,
        )

    alerts = (
        query.order_by(Alert.id.desc())
        .offset(skip)
        .limit(limit)
        .all()
    )

    response = TimelineAlertListResponse(total=total, alerts=alerts)
    if not scope.unrestricted and total:
        count = func.count(Alert.id)
        high, investigating, resolved = query.with_entities(
            count.filter(func.lower(Alert.severity).in_(("high", "critical"))),
            count.filter(Alert.status == AlertStatus.UNDER_INVESTIGATION.value),
            count.filter(Alert.status == AlertStatus.RESOLVED.value),
        ).one()
        response.counts = {"high": high, "investigating": investigating, "resolved": resolved}
    return response


@router.get("/admin", response_model=AlertListResponse)
def get_admin_alerts(
    skip: int = Query(default=0, ge=0),
    limit: int = Query(default=100, ge=1, le=500),
    severity: Optional[str] = Query(default=None),
    status: Optional[str] = Query(default=None),
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    """System-wide alert directory for administrators; regular data scope does not apply."""
    query = db.query(Alert)
    deleting_upload = db.query(Upload.id).filter(Upload.status.in_(("deleting", "deleted")))
    query = query.filter(or_(Alert.upload_id.is_(None), ~Alert.upload_id.in_(deleting_upload)))
    if severity:
        query = query.filter(Alert.severity == severity)
    if status:
        query = query.filter(Alert.status == status)
    total = query.count()
    alerts = query.order_by(Alert.id.desc()).offset(skip).limit(limit).all()
    return AlertListResponse(total=total, alerts=alerts)


@router.get("/admin/workspace")
def admin_workspace(
    filters=Depends(security_evidence.evidence_filters),
    skip: int = Query(0, ge=0),
    limit: int = Query(25, ge=1, le=100),
    table_only: bool = False,
    db: Session = Depends(get_db),
    _: User = Depends(require_admin),
    scope: DataScope = Depends(get_timeline_scope),
    refresh: bool = False,
):
    query = security_evidence.evidence_query(
        filters, upload_ids=scope.upload_ids if filters[8] in {"session", "previous_session"} else None,
    )
    rows = security_evidence.alert_page(db, query, skip, limit + 1, detection_order=True)
    options = ttl_cache.cached("summary:admin-alert-types", settings.SUMMARY_CACHE_SECONDS, lambda: [
        value for value, in db.query(Alert.alert_type).distinct().order_by(Alert.alert_type)
    ], force=refresh)
    result = {"alerts": rows[:limit], "has_more": len(rows) > limit, "threat_types": options}
    if not table_only:
        result["summary"] = _monitor_summary(db, filters, refresh, scope if filters[8] in {"session", "previous_session"} else None)
    return result


def _monitor_summary(db, filters, refresh=False, scope=None):
    signature = sha256(repr(filters).encode()).hexdigest()
    ttl = 45 if filters[0] in ("30d", "all") else 15
    return ttl_cache.cached(f"summary:admin-monitor:{signature}", ttl,
                            lambda: security_evidence.monitor_summary(
                                db, security_evidence.evidence_query(filters, upload_ids=scope.upload_ids if scope and filters[8] in {"session", "previous_session"} else None), filters[0],
                            ), force=refresh)


@router.get("/admin/monitoring")
def admin_monitoring(
    filters=Depends(security_evidence.evidence_filters),
    db: Session = Depends(get_db),
    _: User = Depends(require_admin),
    scope: DataScope = Depends(get_timeline_scope),
    refresh: bool = False,
):
    return _monitor_summary(db, filters, refresh)


@router.get("/spam", response_model=AlertListResponse)
def get_spam_alerts(
    db: Session = Depends(get_db),
    scope: DataScope = Depends(get_data_scope),
):
    """Recent open spam alerts within the caller's normal alert visibility."""
    query = db.query(Alert).filter(
        Alert.alert_type.op("~*")(r"\mspam\M"),
        Alert.status.in_((AlertStatus.NEW.value, AlertStatus.UNDER_INVESTIGATION.value,
                          AlertStatus.CONFIRMED_THREAT.value)),
    )
    if not scope.unrestricted:
        query = query.filter(Alert.upload_id.in_(scope.upload_ids))
    alerts = query.order_by(Alert.id.desc()).limit(50).all()
    return AlertListResponse(total=len(alerts), alerts=alerts)


@router.get("/{alert_id}", response_model=AlertOut)
def get_alert_by_id(
    alert_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    scope: DataScope = Depends(get_data_scope),
):
    alert = _scoped_alert(db, alert_id, scope)

    if alert is None and current_user.role == UserRole.user:
        has_notice = db.query(Notification.id).filter(
            Notification.user_id == current_user.id,
            Notification.destination == f"/alerts?alert={alert_id}",
        ).first()
        if has_notice:
            alert = db.query(Alert).join(Upload, Upload.id == Alert.upload_id).filter(
                Alert.id == alert_id, upload_owner(current_user),
            ).first()

    if alert is None:
        raise HTTPException(
            status_code=404,
            detail=f"Alert with ID {alert_id} not found",
        )

    return alert


def _scoped_alert(db: Session, alert_id: int, scope: DataScope):
    query = db.query(Alert).filter(Alert.id == alert_id)
    if not scope.unrestricted:
        query = query.filter(Alert.upload_id.in_(scope.upload_ids))
    return query.first()


@router.get("/{alert_id}/evidence")
def correlation_evidence(
    alert_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    scope: DataScope = Depends(get_data_scope),
):
    """Return bounded, authorized source records attached to a correlation incident."""
    alert = _scoped_alert(db, alert_id, scope)
    if alert is None:
        raise HTTPException(404, f"Alert with ID {alert_id} not found")
    incident = db.scalar(select(CorrelationIncident).where(CorrelationIncident.alert_id == alert_id))
    if incident is None:
        return {"incident_id": None, "event_count": 0, "evidence": []}
    query = select(
        LogEntry.id, LogEntry.event_type, LogEntry.severity,
        LogEntry.ip_address, CorrelationIncidentEvidence.event_timestamp,
    ).join(CorrelationIncidentEvidence, CorrelationIncidentEvidence.log_id == LogEntry.id).where(
        CorrelationIncidentEvidence.incident_id == incident.id,
    ).order_by(CorrelationIncidentEvidence.event_timestamp, LogEntry.id).limit(500)
    if not scope.unrestricted:
        query = query.where(LogEntry.upload_id.in_(scope.upload_ids))
    evidence = db.execute(query).mappings().all()
    return {"incident_id": incident.id, "event_count": len(evidence), "truncated": len(evidence) == 500,
            "evidence": [dict(row) for row in evidence]}


@router.post("/{alert_id}/investigate", response_model=InvestigationResult)
def investigate_alert(
    alert_id: int,
    evidence_mode: EvidenceMode = Query(default="postgres"),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    scope: DataScope = Depends(get_data_scope),
):
    account_id = current_user.id
    result = investigate(db, scope, account_id, alert_id=alert_id, evidence_mode=evidence_mode)
    if scope.unrestricted and current_user.role in (UserRole.admin, UserRole.analyst):
        analysis_history.record_run(db, account_id, "overview", alert_id, result)
    record_ai_result(db, current_user, "overview", alert_id, result)
    return result


@router.put("/{alert_id}/action", response_model=AlertOut)
def take_action(
    alert_id: int,
    payload: AlertAction,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    scope: DataScope = Depends(get_data_scope),
):
    alert = _scoped_alert(db, alert_id, scope)

    if alert is None:
        raise HTTPException(
            status_code=404,
            detail=f"Alert with ID {alert_id} not found",
        )

    new_status = payload.action.value

    if alert.status == AlertStatus.RESOLVED.value:
        raise HTTPException(
            status_code=400,
            detail="Resolved alerts cannot be modified",
        )

    alert.status = new_status

    if new_status in [
        AlertStatus.UNDER_INVESTIGATION.value,
        AlertStatus.CONFIRMED_THREAT.value,
        AlertStatus.FALSE_POSITIVE.value,
        AlertStatus.RESOLVED.value,
    ]:
        alert.investigated_by = current_user.username

    if new_status == AlertStatus.UNDER_INVESTIGATION.value:
        alert.investigated_at = datetime.now(timezone.utc)

    if new_status == AlertStatus.RESOLVED.value:
        alert.resolved_at = datetime.now(timezone.utc)
        record_alert_event(db, alert, "resolved", "resolved", "Security alert resolved",
                           f"{alert.alert_type} was marked resolved.")

    db.add(
        AuditLog(
            user=current_user.username,
            action=f"alert_{new_status.lower()}",
            target=f"alert:{alert_id}",
        )
    )

    graph_sync_worker.enqueue(db, alert)
    db.commit()
    graph_sync_worker.notify()
    ttl_cache.invalidate_prefix("summary:")
    ttl_cache.invalidate_prefix("alerts-count:")
    db.refresh(alert)

    return alert
