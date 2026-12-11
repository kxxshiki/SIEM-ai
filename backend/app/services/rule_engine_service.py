
"""
Rule Engine — Phase 4.

Evaluates normalized logs against signature and threshold-correlation
rules and builds alert dictionaries compatible with the Alert model.
"""

import logging
from collections import defaultdict
from typing import Any, Dict, List, Optional, Tuple
from sqlalchemy import select

from app.models.detection_rule import DetectionRule

from app.core.redis_client import (
    increment_and_get_count,
    increment_and_get_counts_batch_per_item,
    get_counts_batch_per_item,
)
from app.services import mitre_mapping_service
from app.services.normalization_service import EXECUTION_AUDIT_TYPES, has_suspicious_execution


logger = logging.getLogger(__name__)


def evaluate_custom_rules(db, rows, log_ids):
    """Evaluate active administrator-defined exact matches on normalized event fields."""
    rules = db.scalars(select(DetectionRule).where(DetectionRule.active.is_(True))).all()
    by_field = defaultdict(lambda: defaultdict(list))
    for rule in rules:
        by_field[rule.field][rule.value.casefold()].append(rule)
    scores = {"low": 25, "medium": 50, "high": 75, "critical": 90}
    return [
        {
            "log_id": log_id,
            "alert_type": rule.title,
            "rule_name": f"custom:{rule.id}",
            "severity": rule.severity,
            "risk_score": scores[rule.severity],
            "ip_address": row.get("ip_address"),
            "description": rule.description,
            "detected_by": "rule_engine",
        }
        for row, log_id in zip(rows, log_ids)
        for field, matches in by_field.items()
        for rule in matches.get(str(row.get(field) or "").strip().casefold(), ())
    ]


SIGNATURE_RULES: Dict[str, Dict[str, Any]] = {
    "spam": {
        "alert_type": "Spam Detected",
        "base_score": 55,
        "confidence": 0.80,
    },
    "brute_force": {
        "alert_type": "Brute Force Attempt",
        "base_score": 70,
        "confidence": 0.75,
    },
    "sql_injection": {
        "alert_type": "SQL Injection Attempt",
        "base_score": 80,
        "confidence": 0.85,
    },
    "port_scan": {
        "alert_type": "Port Scan Detected",
        "base_score": 55,
        "confidence": 0.70,
    },
    "ddos": {
        "alert_type": "DDoS Activity",
        "base_score": 90,
        "confidence": 0.80,
    },
    "malware": {
        "alert_type": "Malware Signature",
        "base_score": 95,
        "confidence": 0.90,
    },
    "unauthorized_access": {
        "alert_type": "Unauthorized Access",
        "base_score": 75,
        "confidence": 0.75,
    },
    "powershell_activity": {
        "alert_type": "Suspicious PowerShell Activity",
        "base_score": 65,
        "confidence": 0.70,
    },
    "process_creation": {
        "alert_type": "Suspicious Process Creation",
        "base_score": 60,
        "confidence": 0.60,
    },
}

THRESHOLD_RULES: Dict[str, Dict[str, Any]] = {
    "brute_force": {
        "count": 5,
        "window_seconds": 300,
        "escalated_score": 95,
    },
    "port_scan": {
        "count": 10,
        "window_seconds": 120,
        "escalated_score": 85,
    },
}


def _match_signature(row: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    event_type = row.get("event_type")
    if event_type in EXECUTION_AUDIT_TYPES and not has_suspicious_execution(row.get("raw_log", "")):
        return None
    return SIGNATURE_RULES.get(event_type)


def score_to_severity(score: float) -> str:
    """Convert a numeric risk score into a severity label."""
    if score >= 85:
        return "critical"
    if score >= 65:
        return "high"
    if score >= 40:
        return "medium"
    return "low"


def _build_alert(
    normalized: Dict[str, Any],
    log_id: int,
    *,
    base_score: float,
    confidence: float,
    rule_name: str,
    description: str,
) -> Dict[str, Any]:
    """Build an alert dictionary compatible with the Alert model."""
    event_type = normalized.get("event_type")
    signature = SIGNATURE_RULES.get(event_type)

    if signature is None:
        raise ValueError(
            f"Cannot build an alert for unsupported event type: "
            f"{event_type!r}"
        )

    mitre_technique_fk = (
        mitre_mapping_service.get_db_id_for_event_type(event_type)
    )

    return {
        "log_id": log_id,
        "alert_type": signature["alert_type"],
        "rule_name": rule_name,
        "severity": score_to_severity(base_score),
        "risk_score": float(base_score),
        "confidence": float(confidence),
        "ip_address": normalized.get("ip_address"),
        "description": description,
        "mitre_technique_fk": mitre_technique_fk,
    }


def _make_description(
    event_type: str,
    ip: Optional[str],
) -> str:
    """Create a human-readable description for a detected event."""
    return (
        f"Detected '{event_type}' pattern from {ip} "
        "via signature matching."
    )


def _evaluate_threshold(
    event_type: str,
    ip: Optional[str],
    count: int,
) -> Tuple[Optional[float], Optional[float], str, Optional[str]]:
    """Return escalation details when a correlation threshold is reached."""
    threshold_rule = THRESHOLD_RULES.get(event_type)

    if not threshold_rule or not ip or ip == "0.0.0.0":
        return None, None, "signature_match", None

    if count < threshold_rule["count"]:
        return None, None, "signature_match", None

    signature = SIGNATURE_RULES[event_type]
    confidence = min(signature["confidence"] + 0.15, 0.99)

    description = (
        f"{count} '{event_type}' events from {ip} within "
        f"{threshold_rule['window_seconds']} seconds — "
        "pattern confirmed, not a one-off."
    )

    return (
        float(threshold_rule["escalated_score"]),
        confidence,
        "threshold_correlation",
        description,
    )


def evaluate(
    normalized: Dict[str, Any],
    log_id: int,
) -> Optional[Dict[str, Any]]:
    """Evaluate a single normalized log entry."""
    event_type = normalized.get("event_type")
    signature = _match_signature(normalized)

    if signature is None:
        return None

    ip = normalized.get("ip_address")
    base_score = float(signature["base_score"])
    confidence = float(signature["confidence"])
    rule_name = "signature_match"
    description = _make_description(event_type, ip)

    threshold_rule = THRESHOLD_RULES.get(event_type)

    if threshold_rule and ip and ip != "0.0.0.0":
        redis_key = f"corr:{event_type}:{ip}"

        count = increment_and_get_count(
            redis_key,
            threshold_rule["window_seconds"],
        )

        (
            escalated_score,
            escalated_confidence,
            escalated_rule,
            escalated_description,
        ) = _evaluate_threshold(event_type, ip, count)

        if escalated_score is not None:
            base_score = escalated_score
            confidence = escalated_confidence
            rule_name = escalated_rule
            description = escalated_description or description

    return _build_alert(
        normalized,
        log_id,
        base_score=base_score,
        confidence=confidence,
        rule_name=rule_name,
        description=description,
    )


def evaluate_batch(
    rows: List[Dict[str, Any]],
    log_ids: List[int],
    *,
    correlation_scope: str = "system",
    count_thresholds: bool = True,
) -> List[Dict[str, Any]]:
    """
    Evaluate normalized logs in a batch.

    Each generated alert retains the ID of its corresponding database log.
    Redis counters are incremented during ingestion and read without mutation
    when reprocessing existing log rows.
    """
    if not rows:
        if log_ids:
            raise ValueError(
                "log_ids must be empty when rows is empty"
            )
        return []

    if len(rows) != len(log_ids):
        raise ValueError(
            "rows and log_ids must contain the same number of items"
        )

    matched_rows = []
    redis_items = []

    for row, log_id in zip(rows, log_ids):
        if not isinstance(row, dict):
            raise TypeError("Each normalized row must be a dictionary")

        event_type = row.get("event_type")
        signature = _match_signature(row)

        if signature is None:
            continue

        ip = row.get("ip_address")
        threshold_rule = THRESHOLD_RULES.get(event_type)
        redis_key = None

        if threshold_rule and ip and ip != "0.0.0.0":
            redis_key = f"corr:{correlation_scope}:{event_type}:{ip}"
            redis_items.append(
                (redis_key, threshold_rule["window_seconds"])
            )

        matched_rows.append(
            (row, log_id, signature, redis_key)
        )

    if not matched_rows:
        return []

    # Retrieve one counter result for each threshold-eligible row.
    if redis_items:
        redis_counts = (increment_and_get_counts_batch_per_item(redis_items) if count_thresholds
                        else get_counts_batch_per_item(redis_items))

        if redis_counts is None or len(redis_counts) != len(redis_items):
            raise RuntimeError(
                "Redis batch counter returned an unexpected number "
                "of results: expected "
                f"{len(redis_items)}, received "
                f"{0 if redis_counts is None else len(redis_counts)}"
            )
    else:
        redis_counts = []

    # Map each matched row to its own Redis counter result.
    redis_count_by_row = {}
    redis_index = 0

    for row_index, (
        row,
        log_id,
        signature,
        redis_key,
    ) in enumerate(matched_rows):
        if redis_key is not None:
            redis_count_by_row[row_index] = int(
                redis_counts[redis_index]
            )
            redis_index += 1

    alerts = []

    for row_index, (
        row,
        log_id,
        signature,
        redis_key,
    ) in enumerate(matched_rows):
        event_type = row["event_type"]
        ip = row.get("ip_address")

        base_score = float(signature["base_score"])
        confidence = float(signature["confidence"])
        rule_name = "signature_match"
        description = _make_description(event_type, ip)

        threshold_rule = THRESHOLD_RULES.get(event_type)

        if threshold_rule and redis_key:
            count = redis_count_by_row[row_index]

            (
                escalated_score,
                escalated_confidence,
                escalated_rule,
                escalated_description,
            ) = _evaluate_threshold(event_type, ip, count)

            if escalated_score is not None:
                base_score = escalated_score
                confidence = escalated_confidence
                rule_name = escalated_rule
                description = escalated_description or description

        alerts.append(
            _build_alert(
                row,
                log_id,
                base_score=base_score,
                confidence=confidence,
                rule_name=rule_name,
                description=description,
            )
        )

    return alerts
