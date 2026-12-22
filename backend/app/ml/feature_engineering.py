"""
ML Feature Engineering.

Converts normalized log dictionaries into numeric feature matrices.

Feature vectors include time, normalized severity and event type, sanitized
message size, structured endpoint/port/byte/protocol fields, URL and user-agent
lengths, and the internal-traffic flag. They never include labels, attack
categories, or endpoint identity.

The feature vocabulary MUST remain identical between model training
and prediction.
"""

import numpy as np
import math
from datetime import datetime
from typing import List, Dict, Any
from app.services.normalization_service import detection_text, recover_network_fields


# ---------------------------------------------------------------------------
# CONSTANTS
# ---------------------------------------------------------------------------

SEVERITY_SCORE = {
    "critical": 95,
    "high": 75,
    "medium": 50,
    "low": 20,
}


EVENT_TYPE_VOCAB = {
    "general": 0,
    "login": 1,
    "connection": 2,
    "brute_force": 3,
    "sql_injection": 4,
    "port_scan": 5,
    "ddos": 6,
    "malware": 7,
    "unauthorized_access": 8,
    "xss": 9,
    "command_injection": 10,
    "exploit_attempt": 11,
    "credential_stuffing": 12,
    "c2": 13,
}
FEATURE_COUNT = 17
FEATURE_SCHEMA_VERSION = 2


# ---------------------------------------------------------------------------
# EVENT TYPE ENCODING
# ---------------------------------------------------------------------------

def encode_event_type(event_type: str) -> int:
    return EVENT_TYPE_VOCAB.get(event_type, 0)


# ---------------------------------------------------------------------------
# FEATURE MATRIX
# ---------------------------------------------------------------------------

def build_feature_matrix(rows: List[Dict[str, Any]]) -> np.ndarray:
    count = len(rows)

    if count == 0:
        return np.empty((0, FEATURE_COUNT), dtype=np.float64)

    features = []

    for row in rows:
        recovered = recover_network_fields(row.get("raw_log", ""))
        row = {**recovered, **row}
        ts = row.get("timestamp") or datetime.utcnow()
        hour = ts.hour if hasattr(ts, "hour") else 12
        severity = row.get("severity", "low")
        event_type = row.get("event_type", "general")
        raw_log = row.get("raw_log", "") or ""
        protocol = str(row.get("protocol") or "").strip().upper()
        protocol_flags = [float(protocol == name) for name in ("TCP", "UDP", "ICMP")]
        internal = row.get("is_internal_traffic")
        if not isinstance(internal, bool):
            internal = str(internal or "").strip().lower() in {"1", "true", "yes", "internal"}

        def numeric(field):
            try:
                value = float(row.get(field))
                return max(value, 0.0) if math.isfinite(value) else 0.0
            except (TypeError, ValueError):
                return 0.0

        features.append([
            math.sin(2 * math.pi * hour / 24),
            math.cos(2 * math.pi * hour / 24),
            SEVERITY_SCORE.get(str(severity).lower(), 20) / 100.0,
            EVENT_TYPE_VOCAB.get(str(event_type).lower(), 0) / max(len(EVENT_TYPE_VOCAB) - 1, 1),
            math.log1p(len(detection_text(raw_log))),
            numeric("src_port") / 65535.0,
            numeric("dst_port") / 65535.0,
            math.log1p(numeric("bytes_sent")),
            math.log1p(numeric("bytes_received")),
            *protocol_flags,
            float(protocol not in {"", "TCP", "UDP", "ICMP"}),
            math.log1p(len(str(row.get("url") or ""))),
            math.log1p(len(str(row.get("user_agent") or ""))),
            float(bool(internal)),
            float(str(severity).lower() in {"high", "critical"}),
        ])

    return np.asarray(features, dtype=np.float64)
