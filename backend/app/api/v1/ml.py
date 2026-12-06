from fastapi import APIRouter, Depends

from app.api.deps import require_admin
from app.core.security import require_staff
from app.ml import predict as ml_predict
from app.schemas.ml import MLMetrics

router = APIRouter(prefix="/ml", tags=["Machine Learning"])


@router.get("/metrics", response_model=MLMetrics)
def get_metrics(current_user=Depends(require_staff)):
    return ml_predict.get_metrics()


@router.post("/retrain", response_model=MLMetrics)
def retrain(current_user=Depends(require_admin)):
    return ml_predict.retrain()
