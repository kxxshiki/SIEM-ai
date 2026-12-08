from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict, PositiveInt
from sqlalchemy.orm import Session

from app.config import settings
from app.core.scope import DataScope, get_data_scope
from app.core.security import get_current_user, require_staff
from app.db.postgres import get_db
from app.ml.models.user import User, UserRole
from app.services.ai_investigation import Focus, InvestigationResult, investigate, provider_details
from app.services.notifications import record_ai_result

router = APIRouter(prefix="/ai", tags=["AI"])


class AnalysisRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    focus: Focus = "overview"
    alert_id: PositiveInt | None = None


@router.get("/health")
def health(_: User = Depends(require_staff)) -> dict[str, str]:
    provider, model = provider_details()
    status = "configured" if provider == "ollama" or settings.GEMINI_API_KEY.get_secret_value() else "missing_key"
    return {"status": status, "provider": provider, "model": model}


@router.post("/analyze", response_model=InvestigationResult)
def analyze(payload: AnalysisRequest, user: User = Depends(require_staff), scope: DataScope = Depends(get_data_scope),
            db: Session = Depends(get_db)):
    return investigate(db, scope, user.id, payload.focus, payload.alert_id)


@router.post("/assistant", response_model=InvestigationResult)
def assistant(payload: AnalysisRequest, user: User = Depends(get_current_user), scope: DataScope = Depends(get_data_scope),
              db: Session = Depends(get_db)):
    if user.role != UserRole.user or scope.unrestricted:
        raise HTTPException(403, "The User Portal assistant requires a user account.")
    result = investigate(db, scope, user.id, payload.focus, payload.alert_id)
    record_ai_result(db, user, payload.focus, payload.alert_id, result)
    return result
