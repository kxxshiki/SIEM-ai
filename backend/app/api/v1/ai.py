from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, ConfigDict, PositiveInt
from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from app.config import settings
from app.core import ttl_cache
from app.core.time_range import TimeRange
from datetime import date

from app.core.scope import DataScope, Timeline, TimeBasis, build_timeline_scope, get_data_scope, get_timeline_scope
from app.core.security import get_access_session_id, get_current_user, get_session_started, require_staff
from app.db.postgres import get_db
from app.ml.models.user import User, UserRole
from app.models.alert import Alert
from app.services import analysis_history, security_evidence
from app.services.ai_investigation import EvidenceMode, Focus, InvestigationResult, investigate, provider_details
from app.services.notifications import record_ai_result

router = APIRouter(prefix="/ai", tags=["AI"])


class AnalysisRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    focus: Focus = "overview"
    alert_id: PositiveInt | None = None
    evidence_mode: EvidenceMode = "postgres"
    timeline: Timeline | None = None
    time_basis: TimeBasis = "upload"
    date_from: date | None = None
    date_to: date | None = None


@router.get("/health")
def health(_: User = Depends(require_staff)) -> dict[str, str]:
    provider, model = provider_details()
    status = "configured" if provider == "ollama" or settings.GEMINI_API_KEY.get_secret_value() else "missing_key"
    return {"status": status, "provider": provider, "model": model}


@router.post("/analyze", response_model=InvestigationResult)
def analyze(payload: AnalysisRequest, user: User = Depends(require_staff), db: Session = Depends(get_db),
            session_id: str | None = Depends(get_access_session_id),
            started=Depends(get_session_started)):
    scope = (build_timeline_scope(payload.timeline, payload.date_from, payload.date_to,
                                  user, started, session_id, db, payload.time_basis)
             if payload.timeline else get_data_scope(user=user, started=started, db=db))
    account_id = user.id
    result = investigate(db, scope, account_id, payload.focus, payload.alert_id, payload.evidence_mode)
    analysis_history.record_run(db, account_id, payload.focus, payload.alert_id, result)
    return result


@router.get("/history")
def history(
    time_range: TimeRange = "all",
    skip: int = Query(0, ge=0),
    limit: int = Query(12, ge=1, le=50),
    user: User = Depends(require_staff),
    scope: DataScope = Depends(get_data_scope),
    db: Session = Depends(get_db),
):
    return analysis_history.history_page(db, user.id, scope, time_range, skip, limit)


@router.get("/workspace")
def workspace(
    search: str = Query("", max_length=160),
    _: User = Depends(require_staff),
    scope: DataScope = Depends(get_timeline_scope),
    db: Session = Depends(get_db),
    refresh: bool = False,
):
    query = security_evidence.evidence_query(("all", "", None, "", search.strip(), "", "", ""),
                                             upload_ids=scope.upload_ids)
    rows = security_evidence.alert_page(db, query, 0, 50, detection_order=True)

    def summary():
        query = select(
            func.count().filter(Alert.investigation_reason.is_not(None)),
            func.count().filter(or_(func.lower(Alert.severity).in_(("high", "critical")), Alert.risk_score >= 70)),
            func.count().filter(Alert.status.notin_(("FALSE_POSITIVE", "RESOLVED"))),
            func.count().filter(Alert.investigation_reason.is_(None)),
        ).select_from(Alert)
        if not scope.unrestricted:
            query = query.where(Alert.upload_id.in_(scope.upload_ids))
        reviewed, risky, open_alerts, pending = db.execute(query).one()
        recent = security_evidence.evidence_query(("7d", "", None, "", "", "", "", ""),
                                                  upload_ids=scope.upload_ids).subquery()
        return {"reviewed": reviewed, "risky": risky, "open": open_alerts, "pending": pending,
                "timeline": security_evidence.timeline(db, recent, "7d")}

    stats = ttl_cache.cached(f"summary:ai-workspace:{scope.key}:{time_basis}", 15, summary, force=refresh)
    return {"alerts": rows, "summary": stats}


@router.post("/assistant", response_model=InvestigationResult)
def assistant(payload: AnalysisRequest, user: User = Depends(get_current_user), scope: DataScope = Depends(get_data_scope),
              db: Session = Depends(get_db)):
    if user.role != UserRole.user or scope.unrestricted:
        raise HTTPException(403, "The User Portal assistant requires a user account.")
    if payload.focus not in ("overview", "correlation", "mitre"):
        raise HTTPException(422, "This analysis question is available in the staff workspace only.")
    result = investigate(db, scope, user.id, payload.focus, payload.alert_id, payload.evidence_mode)
    record_ai_result(db, user, payload.focus, payload.alert_id, result)
    return result
