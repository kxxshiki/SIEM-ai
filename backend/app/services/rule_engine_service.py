
"""
Rule Engine — Phase 4.

Evaluates normalized logs against signature and threshold-correlation
rules and builds alert dictionaries compatible with the Alert model.
"""

import logging
from collections import defaultdict
from datetime import datetime, timedelta
from typing import Any, Dict, List, Optional, Tuple
from sqlalchemy import select

from app.models.detection_rule import DetectionRule
from app.config import settings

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
    },
    "sql_injection": {
        "alert_type": "SQL Injection Attempt",
        "base_score": 80,
    },
    "xss": {"alert_type": "Cross-Site Scripting Attempt", "base_score": 80},
    "command_injection": {"alert_type": "Command Injection Attempt", "base_score": 90},
    "exploit_attempt": {"alert_type": "Exploit Attempt", "base_score": 85},
    "credential_stuffing": {"alert_type": "Credential Stuffing Activity", "base_score": 80},
    "c2": {"alert_type": "Command and Control Activity", "base_score": 95},
    "ddos": {
        "alert_type": "DDoS Activity",
        "base_score": 90,
    },
    "malware": {
        "alert_type": "Malware Signature",
        "base_score": 95,
    },
    "unauthorized_access": {
        "alert_type": "Unauthorized Access",
        "base_score": 75,
    },
    "powershell_activity": {
        "alert_type": "Suspicious PowerShell Activity",
        "base_score": 65,
    },
    "process_creation": {
        "alert_type": "Suspicious Process Creation",
        "base_score": 60,
    },
}

THRESHOLD_RULES: Dict[str, Dict[str, Any]] = {
    "brute_force": {
        "count": settings.BRUTE_FORCE_THRESHOLD,
        "window_seconds": settings.BRUTE_FORCE_WINDOW_SECONDS,
        "escalated_score": 95,
    },
    "port_scan": {
        "count": settings.PORT_SCAN_THRESHOLD,
        "window_seconds": settings.PORT_SCAN_WINDOW_SECONDS,
        "escalated_score": 85,
    },
}


def annotate_behavioral_network_events(rows: List[Dict[str, Any]]) -> set[int]:
    """Label only rows participating in a configured multi-port scan window.

    The existing port-count and time-window settings are used unchanged. The
    helper is applied before persistence so PostgreSQL correlation and graph
    projection observe the same event classification as the detector.
    """
    threshold = THRESHOLD_RULES["port_scan"]["count"]
    window = timedelta(seconds=THRESHOLD_RULES["port_scan"]["window_seconds"])
    by_source = defaultdict(list)
    for index, row in enumerate(rows):
        source = row.get("src_ip") or row.get("ip_address")
        port = row.get("dst_port")
        timestamp = row.get("timestamp")
        if source and isinstance(port, int) and isinstance(timestamp, datetime):
            by_source[str(source)].append((timestamp, index, port))

    marked = set()
    for events in by_source.values():
        events.sort(key=lambda item: (item[0], item[1]))
        left = 0
        for right, (timestamp, _, _) in enumerate(events):
            while left < right and timestamp - events[left][0] > window:
                left += 1
            window_events = events[left:right + 1]
            unique_ports = {}
            for event_time, row_index, port in window_events:
                unique_ports.setdefault(port, row_index)
            if len(unique_ports) >= threshold:
                marked.update(unique_ports.values())
    for index in marked:
        rows[index]["event_type"] = "port_scan"
        if str(rows[index].get("severity") or "").lower() == "low":
            rows[index]["severity"] = "medium"
    return marked


def _match_signature(row: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    event_type = row.get("event_type")
    # These event categories produce an incident only after the database-backed
    # time-window correlator reaches its configured threshold.
    if event_type in THRESHOLD_RULES:
        return None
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
        "confidence": None,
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
) -> Tuple[Optional[float], str, Optional[str]]:
    """Return escalation details when a correlation threshold is reached."""
    threshold_rule = THRESHOLD_RULES.get(event_type)

    if not threshold_rule or not ip or ip == "0.0.0.0":
        return None, "signature_match", None

    if count < threshold_rule["count"]:
        return None, "signature_match", None

    description = (
        f"{count} '{event_type}' events from {ip} within "
        f"{threshold_rule['window_seconds']} seconds — "
        "pattern confirmed, not a one-off."
    )

    return (
        float(threshold_rule["escalated_score"]),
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
            escalated_rule,
            escalated_description,
        ) = _evaluate_threshold(event_type, ip, count)

        if escalated_score is not None:
            base_score = escalated_score
            rule_name = escalated_rule
            description = escalated_description or description

    return _build_alert(
        normalized,
        log_id,
        base_score=base_score,
        rule_name=rule_name,
        description=description,
    )


def evaluate_batch(
    rows: List[Dict[str, Any]],
    log_ids: List[int],
    *,
    correlation_scope: str = "system",
    count_thresholds: bool = True,
    include_incident_events: bool = True,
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

        if not include_incident_events and event_type in THRESHOLD_RULES:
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
        rule_name = "signature_match"
        description = _make_description(event_type, ip)

        threshold_rule = THRESHOLD_RULES.get(event_type)

        if threshold_rule and redis_key:
            count = redis_count_by_row[row_index]

            (
                escalated_score,
                escalated_rule,
                escalated_description,
            ) = _evaluate_threshold(event_type, ip, count)

            if escalated_score is not None:
                base_score = escalated_score
                rule_name = escalated_rule
                description = escalated_description or description

        alerts.append(
            _build_alert(
                row,
                log_id,
                base_score=base_score,
                rule_name=rule_name,
                description=description,
            )
        )

    return alerts
