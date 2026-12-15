import hashlib
import ipaddress
import ast
import json
import re
from datetime import datetime, timezone
from typing import Any, Dict, Optional
from app.config import settings

SEVERITY_KEYWORDS = {
    "critical": ("critical", "emergency", "fatal", "root login", "privilege escalation", "ransomware"),
    "high": ("error", "failed", "brute", "attack", "malware", "ddos", "injection", "denied"),
    "medium": ("warning", "warn", "unauthorized", "suspicious", "multiple failed", "scan"),
    "low": ("info", "notice", "accepted", "success", "connected", "login successful"),
}

EVENT_TYPE_KEYWORDS = {
    "brute_force": ("failed password", "authentication failure", "invalid user", "event_id=4625", "event_id=4771", "event_id=4776"),
    "sql_injection": ("union select", "drop table", "1=1", " or 1", "sql injection"),
    "port_scan": ("port scan", "nmap", "masscan", "syn scan"),
    "ddos": ("ddos", "flood", "udp flood"),
    "malware": ("malware", "virus", "trojan", "ransomware"),
    "unauthorized_access": ("unauthorized", "privilege escalation", "event_id=4672", "event_id=1102", "event_id=4720", "event_id=4726", "event_id=4697", "event_id=7045"),
    "powershell_activity": ("event_id=4104", "powershell"),
    "process_creation": ("event_id=4688",),
    "login_success": ("accepted password", "accepted publickey", "login successful", "event_id=4624", "successful logon"),
}

EXECUTION_AUDIT_TYPES = {"powershell_activity", "process_creation"}
_CLEAN_MALWARE_VERDICT = re.compile(r"\bno (?:malware|viruses|trojans|ransomware) (?:detected|found)\b")
_MALWARE_WORDS = re.compile(r"\b(?:malware|virus|trojan|ransomware)\b")
_SPAM_EVENT_TYPES = {"spam", "spam_alert", "spam_detected", "email_spam"}
_SPAM_VERDICT = re.compile(r"""\b(?:blocked as spam|verdict["']?\s*[:=]\s*["']?spam)\b""", re.IGNORECASE)
_SUSPICIOUS_EXECUTION = re.compile(
    r"\b(?:suspicious|malicious|unauthorized) (?:powershell|process|script|execution)\b"
)

_GROUND_TRUTH_FIELDS = {"label", "attack_type"}


def detection_text(raw_log: Any) -> str:
    """Return detector text with dataset ground-truth fields removed.

    Structured CSV/JSON records are sometimes serialized into ``raw_log``.
    Removing these fields here prevents both rule classification and the ML
    length feature from learning evaluation labels. The original raw log stays
    available as evidence.
    """
    text = str(raw_log or "")
    record = None
    try:
        record = json.loads(text)
    except (json.JSONDecodeError, TypeError):
        try:
            record = ast.literal_eval(text)
        except (ValueError, SyntaxError):
            return text

    def strip_ground_truth(value):
        if isinstance(value, dict):
            return {
                key: strip_ground_truth(item)
                for key, item in value.items()
                if str(key).strip().lower().replace("-", "_") not in _GROUND_TRUTH_FIELDS
            }
        if isinstance(value, list):
            return [strip_ground_truth(item) for item in value]
        return value

    if isinstance(record, (dict, list)):
        return json.dumps(strip_ground_truth(record), ensure_ascii=False, sort_keys=True, default=str)
    return text


def has_suspicious_execution(raw_log: str) -> bool:
    return bool(_SUSPICIOUS_EXECUTION.search(str(raw_log or "").lower()))


def _text(record: Dict[str, Any]) -> str:
    raw = record.get("raw_log") or record.get("message") or ""
    return str(raw).lower()


def classify_severity(raw_log: str) -> str:
    text = detection_text(raw_log).lower()
    for severity in ("critical", "high", "medium", "low"):
        if any(keyword in text for keyword in SEVERITY_KEYWORDS[severity]):
            return severity
    return "low"


def classify_event_type(raw_log: str) -> str:
    text = _CLEAN_MALWARE_VERDICT.sub("", detection_text(raw_log).lower())
    for event_type, keywords in EVENT_TYPE_KEYWORDS.items():
        if event_type == "malware":
            if _MALWARE_WORDS.search(text):
                return event_type
        elif any(keyword in text for keyword in keywords):
            return event_type
    return "general"


def normalize_ip(value: Any) -> Optional[str]:
    if value is None or str(value).strip() == "":
        return None
    candidate = str(value).strip()
    bracketed = re.fullmatch(r"\[([^\]]+)\](?::\d+)?", candidate)
    if bracketed:
        candidate = bracketed[1]
    elif candidate.count(":") == 1 and "." in candidate:
        host, _, port = candidate.rpartition(":")
        if port.isdecimal():
            candidate = host
    try:
        address = ipaddress.ip_address(candidate)
        if address.is_unspecified:
            return None
        if isinstance(address, ipaddress.IPv6Address):
            return str(address.ipv4_mapped or address).split("%", 1)[0]
        return str(address)
    except ValueError:
        return None


def guess_country(ip: Optional[str]) -> Optional[str]:
    """Only label private/loopback addresses as Local; don't guess public countries."""
    normalized = normalize_ip(ip)
    if not normalized:
        return None
    parsed = ipaddress.ip_address(normalized)
    if parsed.is_private or parsed.is_loopback or parsed.is_link_local:
        return "Local"
    return None


def _timestamp(value: Any) -> Optional[datetime]:
    if value is None or value == "":
        return None
    if isinstance(value, datetime):
        result = value
    elif isinstance(value, (int, float)):
        try:
            result = datetime.fromtimestamp(value, tz=timezone.utc)
        except (ValueError, OSError, OverflowError):
            return None
    else:
        text = str(value).strip()
        try:
            result = datetime.fromisoformat(text.replace("Z", "+00:00"))
        except ValueError:
            for fmt in ("%Y/%m/%d %H:%M:%S", "%m/%d/%Y %H:%M:%S", "%b %d %H:%M:%S"):
                try:
                    result = datetime.strptime(text, fmt)
                    if fmt == "%b %d %H:%M:%S":
                        result = result.replace(year=settings.SYSLOG_DEFAULT_YEAR or datetime.now(timezone.utc).year)
                    break
                except ValueError:
                    result = None
            if result is None:
                return None

    if result.tzinfo is not None:
        result = result.astimezone(timezone.utc).replace(tzinfo=None)
    return result


def _first(record: Dict[str, Any], *keys: str) -> Any:
    for key in keys:
        value = record.get(key)
        if value not in (None, ""):
            return value
    return None


def normalize(parsed_line: Dict[str, Any]) -> Dict[str, Any]:
    raw_log = str(parsed_line.get("raw_log") or parsed_line.get("message") or "")
    platform = str(parsed_line.get("platform") or "Unknown")
    aliases = {re.sub(r"[^a-z0-9_]", "_", str(key).lower()): value for key, value in parsed_line.items()}
    ip = next((address for key in ("ip_address", "src_ip", "source_ip", "ip")
               if (address := normalize_ip(aliases.get(key)))), None)
    source = str(parsed_line.get("source") or platform.lower())
    timestamp = _timestamp(parsed_line.get("timestamp"))

    severity = str(parsed_line.get("severity") or classify_severity(raw_log)).lower()
    if severity not in {"critical", "high", "medium", "low", "info", "warning", "error"}:
        severity = classify_severity(raw_log)

    event_type = str(parsed_line.get("event_type") or classify_event_type(raw_log))
    if event_type.strip().lower().replace(" ", "_").replace("-", "_") in _SPAM_EVENT_TYPES or (
        event_type == "general" and _SPAM_VERDICT.search(detection_text(raw_log))
    ):
        event_type = "spam"

    source_file = parsed_line.get("source_file")
    stable_hash = hashlib.sha256(
        f"{source_file or ''}|{timestamp.isoformat() if timestamp else ''}|{raw_log}".encode("utf-8", errors="replace")
    ).hexdigest()

    result = {
        "timestamp": timestamp,
        "source": source,
        "event_type": event_type,
        "username": _first(aliases, "username", "user", "user_name"),
        "ip_address": ip,
        "device": _first(aliases, "device", "hostname", "host"),
        "severity": severity,
        "platform": platform,
        "country": parsed_line.get("country") or guess_country(ip),
        "raw_log": raw_log,
        "source_file": source_file,
        "event_id": stable_hash,
    }

    # Preserve useful fields in the normalized event response for downstream processing.
    optional_fields = (
        "src_ip", "dst_ip", "src_port", "dst_port", "protocol",
        "bytes_sent", "bytes_received", "user_agent", "url",
        "is_internal_traffic", "label", "attack_type", "action",
        "outcome", "hostname", "extra_fields",
    )
    for field in optional_fields:
        value = parsed_line.get(field)
        if value is not None:
            result[field] = value

    return result
