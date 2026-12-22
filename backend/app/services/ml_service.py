
"""
ML Service — Batch anomaly and threat classification.

Evaluates normalized log entries and returns alert dictionaries compatible
with the Alert SQLAlchemy model.
"""

import logging
import math
from typing import Any, Dict, List, Set

from app.ml.feature_engineering import build_feature_matrix
from app.ml import predict as ml_predict
from app.services import mitre_mapping_service
from app.services.normalization_service import EXECUTION_AUDIT_TYPES, classify_event_type, has_suspicious_execution, recover_network_fields


logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# ML LABELS
# ---------------------------------------------------------------------------

LABELS = [
    "Normal",
    "brute_force",
    "ddos",
    "sql_injection",
    "port_scan",
    "xss",
    "command_injection",
    "credential_stuffing",
    "exploit_attempt",
    "c2",
    "other_attack",
]


# ---------------------------------------------------------------------------
# SCORE TO SEVERITY
# ---------------------------------------------------------------------------

def score_to_severity(score: float) -> str:
    """Convert a numeric risk score into a severity label."""
    if score >= 85:
        return "critical"
    if score >= 65:
        return "high"
    if score >= 40:
        return "medium"
    return "low"


# ---------------------------------------------------------------------------
# CONFIDENCE NORMALIZATION
# ---------------------------------------------------------------------------

def _normalize_confidence(value: Any) -> float:
    """Normalize model confidence to a finite value between 0 and 1."""
    try:
        confidence = float(value)
    except (TypeError, ValueError) as exc:
        raise ValueError(
            f"Invalid ML confidence value: {value!r}"
        ) from exc

    if not math.isfinite(confidence):
        raise ValueError(
            f"ML confidence must be finite, received {value!r}"
        )

    # Support models that return percentages, such as 85 instead of 0.85.
    if 1.0 < confidence <= 100.0:
        confidence /= 100.0

    return min(max(confidence, 0.0), 1.0)


def _has_detection_context(row: Dict[str, Any]) -> bool:
    row = {**recover_network_fields(row.get("raw_log", "")), **row}
    event_type = str(row.get("event_type") or "general").strip().lower().replace("_", " ").replace("-", " ")
    raw_log = row.get("raw_log", "")
    # Generic and descriptive network event types are not threat labels.
    # A network record needs a concrete high-severity or denied signal before
    # an anomaly score can create an alert.
    generic_network_types = {
        "general", "general network traffic", "connection", "network",
        "tcp network traffic", "udp network traffic", "remote access traffic",
        "file sharing traffic", "database traffic", "web authentication traffic",
    }
    if event_type in generic_network_types:
        action = str(row.get("action") or row.get("outcome") or "").lower()
        # A complete flow is valid model input even when its source has no
        # preassigned severity/action. Sparse generic records remain gated.
        structured_flow = (
            bool(row.get("src_ip")) and bool(row.get("dst_ip"))
            and str(row.get("protocol") or "").upper() in {"TCP", "UDP", "ICMP", "ICMPV6"}
            and isinstance(row.get("src_port"), int)
            and isinstance(row.get("dst_port"), int)
            and (isinstance(row.get("bytes_sent"), int) or isinstance(row.get("bytes_received"), int))
        )
        return structured_flow or (
            bool(row.get("src_ip") and row.get("dst_ip")) and (
                str(row.get("severity") or "").lower() in {"high", "critical"}
                or action in {"blocked", "denied", "rejected"}
            )
        )
    if event_type.replace(" ", "_") in EXECUTION_AUDIT_TYPES:
        return has_suspicious_execution(raw_log)
    return not (
        event_type.replace(" ", "_") == "login_success"
        and row.get("severity") in {"low", "info"}
        and classify_event_type(raw_log) == "login_success"
    ) and (
        event_type.replace(" ", "_") in {"brute_force", "sql_injection", "port_scan", "ddos", "malware", "unauthorized_access", "xss", "command_injection", "credential_stuffing", "exploit_attempt", "c2"}
        or str(row.get("severity") or "").lower() in {"high", "critical"}
    )


# ---------------------------------------------------------------------------
# BATCH ML EVALUATION
# ---------------------------------------------------------------------------

def evaluate_batch(
    rows: List[Dict[str, Any]],
    log_ids: List[int],
    skip_ids: Set[int],
) -> List[Dict[str, Any]]:
    """
    Evaluate normalized logs through the ML prediction pipeline.

    Logs already flagged by signature rules are skipped to reduce duplicate
    alerts. Each generated alert retains its corresponding database log ID.
    """
    if len(rows) != len(log_ids):
        raise ValueError(
            "rows and log_ids must contain the same number of items"
        )

    if not rows:
        return []

    if skip_ids is None:
        raise ValueError("skip_ids must be a set of log IDs")

    # Validate IDs before running feature engineering or prediction.
    for log_id in log_ids:
        if isinstance(log_id, bool) or not isinstance(log_id, int):
            raise ValueError(
                f"Invalid log ID supplied to ML evaluation: {log_id!r}"
            )

    if not isinstance(skip_ids, set):
        raise TypeError("skip_ids must be a set")

    for row in rows:
        if not isinstance(row, dict):
            raise TypeError(
                "Every normalized log row must be a dictionary"
            )

    candidates = [(row, log_id) for row, log_id in zip(rows, log_ids)
                  if log_id not in skip_ids and _has_detection_context(row)]
    if not candidates:
        return []

    # Keep prediction positions paired with their original database IDs.
    X = build_feature_matrix([row for row, _ in candidates])

    # Step 2: Run batch predictions.
    is_anomaly, predicted_class, confidence = ml_predict.predict_batch(X)

    if not (
        len(is_anomaly)
        == len(predicted_class)
        == len(confidence)
        == len(candidates)
    ):
        raise ValueError(
            "ML prediction outputs must match the number of input rows"
        )

    alerts: List[Dict[str, Any]] = []

    # Step 3: Process each prediction without changing row/ID alignment.
    for index, (row, log_id) in enumerate(candidates):
        is_anom = bool(is_anomaly[index])

        try:
            pred_class = int(predicted_class[index])
        except (TypeError, ValueError, OverflowError) as exc:
            raise ValueError(
                f"Invalid predicted class at row {index}: "
                f"{predicted_class[index]!r}"
            ) from exc

        # Skip ordinary normal predictions.
        if not is_anom and pred_class == 0:
            continue

        label = (
            LABELS[pred_class]
            if 0 <= pred_class < len(LABELS)
            else "Unknown"
        )

        conf = _normalize_confidence(confidence[index])

        # Step 4: Calculate a bounded risk score.
        base_score = (conf * 70.0) + (20.0 if is_anom else 0.0)
        base_score = round(min(max(base_score, 0.0), 100.0), 2)

        # Step 5: Determine alert type and detection method.
        if label == "Normal" and is_anom:
            alert_type = "Anomalous Behavior"
        elif label == "Unknown":
            alert_type = "Unknown ML Classification"
        else:
            alert_type = label

        rule_name = (
            "ml_isolation_forest"
            if is_anom
            else "ml_random_forest"
        )

        # Step 6: Map known threat labels to MITRE techniques.
        mitre_technique_fk = None

        if label in LABELS[1:]:
            mitre_technique_fk = (
                mitre_mapping_service.get_db_id_for_event_type(label)
            )

        # Step 7: Create the database-compatible alert dictionary.
        if label == "Normal" and is_anom:
            detection_description = (
                "an anomaly despite a normal classification"
            )
        elif label == "Unknown":
            detection_description = "an unknown threat pattern"
        else:
            detection_description = f"a {label} pattern"

        alerts.append(
            {
                "log_id": log_id,
                "alert_type": alert_type,
                "rule_name": rule_name,
                "severity": score_to_severity(base_score),
                "risk_score": base_score,
                "confidence": round(conf, 3),
                "ip_address": row.get("ip_address"),
                "description": (
                    f"ML flagged this as {detection_description} "
                    f"(confidence {conf:.0%}) — "
                    "not caught by signature rules."
                ),
                "mitre_technique_fk": mitre_technique_fk,
            }
        )

    return alerts
