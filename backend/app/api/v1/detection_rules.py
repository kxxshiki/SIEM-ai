from datetime import datetime, timezone
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict, StringConstraints, field_validator
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.api.deps import get_db
from app.core.security import require_admin
from app.core.time_range import TimeRange, range_start
from app.ml.models.audit_log import AuditLog
from app.ml.models.user import User
from app.models.alert import Alert
from app.models.detection_rule import DetectionRule

router = APIRouter(prefix="/detection-rules", tags=["Detection Rules"])


class RuleInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    title: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=100)]
    description: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=2000)]
    category: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=80)]
    severity: Literal["low", "medium", "high", "critical"]
    field: Literal["event_type", "source", "severity"]
    value: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]

    @field_validator("title", "description", "category", "value")
    @classmethod
    def reject_null_bytes(cls, value):
        if "\x00" in value:
            raise ValueError("Null bytes are invalid.")
        return value


class RuleOutput(RuleInput):
    model_config = ConfigDict(from_attributes=True)

    id: int
    active: bool
    deleted_at: datetime | None


class RuleStatus(BaseModel):
    active: bool


def get_rule(db, rule_id, *, lock=False):
    statement = select(DetectionRule).where(DetectionRule.id == rule_id)
    rule = db.scalar(statement.with_for_update() if lock else statement)
    if rule is None or (lock and rule.deleted_at is not None):
        raise HTTPException(404, "Rule not found.")
    return rule


def record(db, user, rule, action):
    db.add(AuditLog(user=user.username, action=action, target=f"custom:{rule.id}"))


@router.get("", response_model=list[RuleOutput])
def list_rules(db: Session = Depends(get_db), _: User = Depends(require_admin)):
    return db.scalars(select(DetectionRule).order_by(DetectionRule.id)).all()


@router.post("", response_model=RuleOutput, status_code=201)
def create_rule(payload: RuleInput, db: Session = Depends(get_db), user: User = Depends(require_admin)):
    rule = DetectionRule(**payload.model_dump(), active=False)
    db.add(rule)
    db.flush()
    record(db, user, rule, "rule_created")
    db.commit()
    return rule


@router.put("/{rule_id}", response_model=RuleOutput)
def edit_rule(rule_id: int, payload: RuleInput, db: Session = Depends(get_db), user: User = Depends(require_admin)):
    rule = get_rule(db, rule_id, lock=True)
    for field, value in payload.model_dump().items():
        setattr(rule, field, value)
    record(db, user, rule, "rule_modified")
    db.commit()
    return rule


@router.patch("/{rule_id}", response_model=RuleOutput)
def change_status(rule_id: int, payload: RuleStatus, db: Session = Depends(get_db), user: User = Depends(require_admin)):
    rule = get_rule(db, rule_id, lock=True)
    if rule.active != payload.active:
        rule.active = payload.active
        record(db, user, rule, "rule_activated" if rule.active else "rule_deactivated")
    db.commit()
    return rule


@router.delete("/{rule_id}", status_code=204)
def delete_rule(rule_id: int, db: Session = Depends(get_db), user: User = Depends(require_admin)):
    rule = get_rule(db, rule_id, lock=True)
    rule.active = False
    rule.deleted_at = datetime.now(timezone.utc)
    record(db, user, rule, "rule_deleted")
    db.commit()


@router.get("/activity")
def activity(time_range: TimeRange = "24h", db: Session = Depends(get_db), _: User = Depends(require_admin)):
    alerts = select(Alert.rule_name, Alert.alert_type, func.count(), func.max(Alert.created_at)).where(
        (Alert.rule_name.in_(("signature_match", "threshold_correlation"))) | Alert.rule_name.like("custom:%")
    )
    start = range_start(time_range)
    if start is not None:
        alerts = alerts.where(Alert.created_at >= start.replace(tzinfo=timezone.utc))
    return [
        {"rule_name": name, "alert_type": title, "count": count, "last_seen": latest}
        for name, title, count, latest in db.execute(alerts.group_by(Alert.rule_name, Alert.alert_type))
    ]


@router.get("/timeline")
def timeline(
    rule_name: Annotated[str, StringConstraints(max_length=40)],
    alert_type: Annotated[str, StringConstraints(max_length=100)] = "",
    time_range: TimeRange = "24h",
    db: Session = Depends(get_db),
    _: User = Depends(require_admin),
):
    alerts = select(Alert.id, Alert.created_at, Alert.severity, Alert.status).where(Alert.rule_name == rule_name)
    history = select(AuditLog).where(AuditLog.target == rule_name, AuditLog.action.in_(
        ("rule_created", "rule_modified", "rule_activated", "rule_deactivated", "rule_deleted")
    ))
    if not rule_name.startswith("custom:"):
        alerts = alerts.where(Alert.alert_type == alert_type)
    start = range_start(time_range)
    if start is not None:
        alerts = alerts.where(Alert.created_at >= start.replace(tzinfo=timezone.utc))
        history = history.where(AuditLog.timestamp >= start)
    matches = db.execute(alerts.order_by(Alert.created_at.desc(), Alert.id.desc()).limit(50)).all()
    changes = db.scalars(history.order_by(AuditLog.timestamp.desc(), AuditLog.id.desc()).limit(50))
    events = [
        {"id": f"alert:{id_}", "time": time, "action": "detected", "detail": f"Alert #{id_} · {severity} · {status}"}
        for id_, time, severity, status in matches
    ] + [
        {"id": f"audit:{row.id}", "time": row.timestamp.replace(tzinfo=timezone.utc),
         "action": row.action.removeprefix("rule_"), "detail": row.user}
        for row in changes
    ]
    bucket = func.date_trunc({"24h": "hour", "all": "month"}.get(time_range, "day"), Alert.created_at)
    counts = alerts.with_only_columns(bucket, func.count(Alert.id)).group_by(bucket).order_by(bucket)
    return {
        "events": sorted(events, key=lambda event: event["time"], reverse=True)[:50],
        "trend": [{"day": time.isoformat(), "alerts": count} for time, count in db.execute(counts)],
    }
