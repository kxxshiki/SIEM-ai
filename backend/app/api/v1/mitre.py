from collections import Counter
from datetime import date
from hashlib import sha256

from fastapi import APIRouter, Depends, Query
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.api.deps import get_db
from app.core import ttl_cache
from app.core.scope import DataScope, Timeline, TimeBasis, get_timeline_scope
from app.core.security import require_staff
from app.models.mitre_technique import MitreTechnique
from app.schemas.mitre import MitreTechniqueListResponse
from app.ml.models.user import User
from app.services import security_evidence

router = APIRouter(prefix="/mitre", tags=["MITRE ATT&CK"])


@router.get("/techniques", response_model=MitreTechniqueListResponse)
def list_techniques(
    db: Session = Depends(get_db),
    current_user: User = Depends(require_staff),
):
    """
    Read-only reference list — useful for a frontend dropdown/legend later
    (Phase 8) and for verifying the seed data landed correctly.
    """
    techniques = db.query(MitreTechnique).order_by(MitreTechnique.technique_id).all()
    return {"total": len(techniques), "techniques": techniques}


@router.get("/detections")
def detections(
    filters=Depends(security_evidence.evidence_filters),
    db: Session = Depends(get_db),
    _: User = Depends(require_staff),
    scope: DataScope = Depends(get_timeline_scope),
    refresh: bool = False,
):
    key = sha256(repr((scope.key, scope.mode, scope.upload_ids, filters)).encode()).hexdigest()

    def build():
        evidence = security_evidence.evidence_query(
            filters, mapped_only=True,
            upload_ids=scope.upload_ids if filters[8] in {"session", "previous_session"} else None,
        ).subquery()
        e = evidence.c
        rows = db.execute(select(e.technique, e.tactic, func.count(), func.max(e.event_time))
                          .group_by(e.technique, e.tactic).order_by(func.max(e.event_time).desc(), e.technique)).all()
        tactics = Counter()
        history = []
        for technique, tactic, count, last_seen in rows:
            tactics[tactic] += count
            history.append({"technique": technique, "tactic": tactic, "count": count,
                            "last_seen": security_evidence.iso_utc(last_seen)})
        tactic_severity = {}
        for tactic, severity, count in db.execute(select(e.tactic, e.severity, func.count()).group_by(e.tactic, e.severity)):
            tactic_severity.setdefault(tactic, {})[severity] = count
        return {"history": history, "tactics": tactics, "total": sum(tactics.values()),
                "tactic_severity": tactic_severity,
                "timeline": security_evidence.timeline(db, evidence, filters[0])}

    return ttl_cache.cached(f"summary:mitre-detections:{key}", 15, build, force=refresh)


@router.get("/detections/evidence")
def detection_evidence(
    filters=Depends(security_evidence.evidence_filters),
    skip: int = Query(0, ge=0),
    limit: int = Query(10, ge=1, le=50),
    db: Session = Depends(get_db),
    _: User = Depends(require_staff),
    scope: DataScope = Depends(get_timeline_scope),
):
    query = security_evidence.evidence_query(
        filters, mapped_only=True,
        upload_ids=scope.upload_ids if filters[8] in {"session", "previous_session"} else None,
    )
    rows = security_evidence.alert_page(db, query, skip, limit + 1)
    return {"alerts": rows[:limit], "has_more": len(rows) > limit}
