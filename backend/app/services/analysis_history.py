from datetime import timezone

from sqlalchemy import JSON, String, cast, func, literal, select, union_all

from app.core.time_range import range_start
from app.models.alert import Alert
from app.models.analysis_run import AnalysisRun


def record_run(db, account_id, focus, alert_id, result):
    db.add(AnalysisRun(account_id=account_id, alert_id=alert_id, focus=focus, result=result.model_dump(mode="json")))
    db.commit()


def history_page(db, account_id, scope, window, skip, limit):
    runs = select(AnalysisRun.id.label("id"), literal("ai").label("kind"), AnalysisRun.alert_id,
                  AnalysisRun.focus, AnalysisRun.created_at.label("recorded_at"),
                  AnalysisRun.result, cast(literal(None), String).label("notes"),
                  cast(literal(None), String).label("findings"),
                  cast(literal(None), String).label("recommendation")).where(AnalysisRun.account_id == account_id)
    notes = select(Alert.id, literal("recorded"), Alert.id, literal("overview"),
                   func.coalesce(Alert.investigated_at, Alert.created_at), cast(literal(None), JSON),
                   Alert.investigation_reason, Alert.investigation_result, Alert.recommended_action).where(
                       Alert.investigation_reason.is_not(None), Alert.investigation_reason != "",
                   )
    if not scope.unrestricted:
        notes = notes.where(Alert.upload_id.in_(scope.upload_ids))
        runs = runs.where(AnalysisRun.alert_id.in_(select(Alert.id).where(Alert.upload_id.in_(scope.upload_ids))))
    start = range_start(window)
    if start:
        start = start.replace(tzinfo=timezone.utc)
        runs = runs.where(AnalysisRun.created_at >= start)
        notes = notes.where(func.coalesce(Alert.investigated_at, Alert.created_at) >= start)
    needed = skip + limit + 1
    runs = runs.order_by(AnalysisRun.created_at.desc(), AnalysisRun.id.desc()).limit(needed)
    notes = notes.order_by(func.coalesce(Alert.investigated_at, Alert.created_at).desc(), Alert.id.desc()).limit(needed)
    history = union_all(runs, notes).subquery()
    rows = db.execute(select(history).order_by(history.c.recorded_at.desc(), history.c.kind, history.c.id.desc())
                      .offset(skip).limit(limit + 1)).mappings().all()
    return {"records": [dict(row) for row in rows[:limit]], "has_more": len(rows) > limit}
