import hashlib
import ipaddress
import ast
import json
import re
from urllib.parse import unquote_plus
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

# These patterns inspect event content only. Dataset labels are stripped by
# detection_text before this function is called.
CONTENT_PATTERNS = {
    "sql_injection": re.compile(r"(?:union\s+(?:all\s+)?select|\b(?:or|and)\s+['\"]?\d+['\"]?\s*=\s*['\"]?\d+|(?:'|%27)\s*or\s+|\b(select|insert|update|delete)\b.{0,40}\b(from|into|where)\b|sleep\s*\()", re.I),
    "xss": re.compile(r"(?:<\s*script\b|javascript\s*:|on(?:error|load|click)\s*=|<\s*(?:svg|img)\b.{0,100}on\w+\s*=)", re.I),
    "command_injection": re.compile(r"(?:;\s*(?:cat|id|whoami|uname|curl|wget|nc)\b|\|\s*(?:sh|bash|cmd)\b|`[^`]*(?:id|whoami|cat)\b|\$\([^)]*(?:id|whoami|cat)\b|\b(?:/bin/(?:sh|bash)|cmd\.exe\s*/c|powershell\s+-enc)\b)", re.I),
    "exploit_attempt": re.compile(r"(?:\.\./\.\./|%2e%2e%2f|\b(?:\x90{4,}|\x41{8,})\b|\b(?:cve-\d{4}-\d+|exploit(?:-attempt)?|shellcode|path traversal)\b)", re.I),
    "credential_stuffing": re.compile(r"\b(?:credential\s+stuffing|password\s+spray|many\s+accounts|multiple\s+accounts)\b", re.I),
    "c2": re.compile(r"\b(?:command\s+and\s+control|c2\s+(?:beacon|callback)|beaconing|cobalt\s+strike|metasploit\s+callback)\b", re.I),
}

EXECUTION_AUDIT_TYPES = {"powershell_activity", "process_creation"}
_CLEAN_MALWARE_VERDICT = re.compile(r"\bno (?:malware|viruses|trojans|ransomware) (?:detected|found)\b")
_MALWARE_WORDS = re.compile(r"\b(?:malware|virus|trojan|ransomware)\b")
_SPAM_EVENT_TYPES = {"spam", "spam_alert", "spam_detected", "email_spam"}
_SPAM_VERDICT = re.compile(r"""\b(?:blocked as spam|verdict["']?\s*[:=]\s*["']?spam)\b""", re.IGNORECASE)
_SUSPICIOUS_EXECUTION = re.compile(
    r"\b(?:suspicious|malicious|unauthorized) (?:powershell|process|script|execution)\b"
)

_GROUND_TRUTH_FIELDS = {
    "label", "attack_type", "ground_truth", "groundtruth", "target",
    "target_label", "class_label", "is_malicious", "is_attack", "malicious",
    "attack", "is_threat", "threat_label", "binary_label", "ground_truth_label",
}
_GROUND_TRUTH_KEYS_COMPACT = {"label", "attacktype", "groundtruth", "target", "targetlabel",
                              "classlabel", "ismalicious", "isattack", "malicious", "attack",
                              "isthreat", "threatlabel", "binarylabel", "groundtruthlabel",
                              "class", "targetclass", "attacklabel", "anomalylabel", "isanomaly",
                              "anomaly", "threat", "isbenign", "benign", "y", "incidentid",
                              "incidentgrade", "alertid", "detectorid", "alerttitle", "category",
                              "mitretechniques", "evidencerole", "lastverdict", "suspicionlevel"}


def _field_number(value: Any, *, maximum: Optional[int] = None) -> Optional[int]:
    """Parse a nonnegative integer field without trusting malformed input."""
    if value in (None, ""):
        return None
    try:
        number = float(str(value).strip().replace(",", ""))
    except (TypeError, ValueError):
        return None
    if not number.is_integer() or number < 0 or (maximum is not None and number > maximum):
        return None
    return int(number)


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
                and re.sub(r"[^a-z0-9]", "", str(key).lower()) not in _GROUND_TRUTH_KEYS_COMPACT
            }
        if isinstance(value, list):
            return [strip_ground_truth(item) for item in value]
        return value

    if isinstance(record, (dict, list)):
        return json.dumps(strip_ground_truth(record), ensure_ascii=False, sort_keys=True, default=str)
    return text


def recover_network_fields(raw_log: Any) -> Dict[str, Any]:
    """Recover whitelisted flow fields from stored structured evidence.

    LogEntry intentionally keeps the original payload in ``raw_log`` rather
    than adding database columns. This also keeps reprocessing compatible
    with network records whose optional fields were not persisted separately.
    Ground-truth keys are removed before extraction.
    """
    cleaned = detection_text(raw_log)
    try:
        record = json.loads(cleaned)
    except (json.JSONDecodeError, TypeError):
        try:
            record = ast.literal_eval(cleaned)
        except (ValueError, SyntaxError):
            return {}
    if not isinstance(record, dict):
        return {}
    values = {re.sub(r"[^a-z0-9_]", "_", str(key).lower()): value for key, value in record.items()}
    aliases = {
        "src_ip": ("src_ip", "source_ip", "source_address", "srcip", "client_ip"),
        "dst_ip": ("dst_ip", "destination_ip", "destination_address", "dstip", "server_ip"),
        "src_port": ("src_port", "source_port", "srcport"),
        "dst_port": ("dst_port", "destination_port", "dstport"),
        "protocol": ("protocol", "network_protocol"),
        "bytes_sent": ("bytes_sent", "sent_bytes", "orig_bytes"),
        "bytes_received": ("bytes_received", "received_bytes", "resp_bytes"),
        "url": ("url", "uri", "request_uri"),
        "user_agent": ("user_agent", "useragent"),
        "is_internal_traffic": ("is_internal_traffic", "internal_traffic"),
    }
    recovered = {}
    for output, candidates in aliases.items():
        value = next((values[key] for key in candidates if values.get(key) not in (None, "")), None)
        if value is None:
            continue
        if output in {"src_ip", "dst_ip"}:
            value = normalize_ip(value)
        elif output in {"src_port", "dst_port"}:
            value = _field_number(value, maximum=65535)
        elif output in {"bytes_sent", "bytes_received"}:
            value = _field_number(value)
        elif output == "protocol":
            value = str(value).strip().upper()
        elif output == "is_internal_traffic":
            value = value if isinstance(value, bool) else str(value).strip().lower() in {"1", "true", "yes", "internal"}
        if value is not None:
            recovered[output] = value
    return recovered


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
    decoded = unquote_plus(text)
    for event_type, pattern in CONTENT_PATTERNS.items():
        if pattern.search(text) or pattern.search(decoded):
            return event_type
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
        "is_internal_traffic", "action",
        "outcome", "hostname", "extra_fields",
    )
    numeric_fields = {"src_port": 65535, "dst_port": 65535,
                      "bytes_sent": None, "bytes_received": None}
    for field in optional_fields:
        value = parsed_line.get(field)
        if value is not None:
            if field in {"src_ip", "dst_ip"}:
                value = normalize_ip(value)
                if value is None:
                    continue
            elif field in numeric_fields:
                value = _field_number(value, maximum=numeric_fields[field])
                if value is None:
                    continue
            elif field == "protocol":
                value = str(value).strip().upper()
                if not value:
                    continue
            elif field == "is_internal_traffic":
                if isinstance(value, bool):
                    pass
                else:
                    normalized_bool = str(value).strip().lower()
                    value = True if normalized_bool in {"1", "true", "yes", "internal"} else (
                        False if normalized_bool in {"0", "false", "no", "external"} else None
                    )
                if value is None:
                    continue
            result[field] = value

    return result
