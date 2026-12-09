import csv
import io
import json
import logging
import re
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from app.services.normalization_service import normalize_ip

logger = logging.getLogger(__name__)

IPV4_PATTERN = re.compile(
    r"\b(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\."
    r"(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}\b"
)
USERNAME_PATTERNS = [
    re.compile(r"\b(?:user|username|account|for)\s*[=: ]\s*['\"]?([A-Za-z0-9._@\\$-]+)", re.I),
    re.compile(r"\bAccepted password for\s+([A-Za-z0-9._-]+)", re.I),
    re.compile(r"\bFailed password for\s+(?:invalid user\s+)?([A-Za-z0-9._-]+)", re.I),
]
TIMESTAMP_PATTERNS = [
    re.compile(r"\b\d{4}-\d{2}-\d{2}[T ][0-9:.+-]+Z?\b"),
    re.compile(r"\b\d{4}/\d{2}/\d{2}[ T][0-9:.+-]+\b"),
    re.compile(r"\b[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\b"),
    re.compile(r"\b\d{1,2}/\d{1,2}/\d{4}\s+\d{1,2}:\d{2}:\d{2}\b"),
]

TIMESTAMP_KEYS = (
    "timestamp", "@timestamp", "time", "datetime", "date",
    "event_time", "event_timestamp", "created_at",
)
RAW_KEYS = ("raw_log", "message", "msg", "event", "log", "description")
USERNAME_KEYS = ("username", "user", "user_name", "account", "subjectusername")
IP_KEYS = ("src_ip", "source_ip", "srcip", "source.ip", "source.address", "sourceaddress",
           "client_ip", "client.ip", "remote_addr", "remoteaddress", "ipaddress", "ip_address", "ip", "src")
SOURCE_TOKEN = re.compile(
    r"\b(?:from\s+|(?:src(?:_?ip)?|source(?:[._ ](?:ip|address))?|client_ip|remote_addr|rhost)\s*[=:]\s*)"
    r"""["']?(\[[^\]]+\](?::\d+)?|[\da-f:.%]+)""", re.I,
)
DESTINATION_TOKEN = re.compile(r"\b(?:dst(?:_?ip)?|destination(?:[._](?:ip|address))?)\s*[=:]", re.I)
PLATFORM_KEYS = ("platform", "source_platform", "os", "operating_system", "device_type")


def _first_value(record: Dict[str, Any], keys) -> Any:
    normalized = {str(k).strip().lower().replace("-", "_"): v for k, v in record.items()}
    for key in keys:
        value = normalized.get(key.lower().replace("-", "_"))
        if value not in (None, ""):
            return value
    return None


def _text_source_ip(text: str) -> Optional[str]:
    for match in SOURCE_TOKEN.finditer(text):
        address = normalize_ip(match[1])
        if address:
            return address
    first_field = text.split(maxsplit=1)[0] if text.split(maxsplit=1) else ""
    address = normalize_ip(first_field)
    if address:
        return address
    if DESTINATION_TOKEN.search(text):
        return None
    match = IPV4_PATTERN.search(text)
    return normalize_ip(match[0]) if match else None


def _structured_source_ip(record: Dict[str, Any], raw: Any) -> Optional[str]:
    fields = {str(key).strip().lower().replace("-", "_").replace(" ", ""): value for key, value in record.items()}
    for key, value in list(fields.items()):
        if isinstance(value, dict) and key in {"source", "client", "eventdata", "event_data", "winlog"}:
            for field, item in value.items():
                fields.setdefault(f"{key}.{str(field).lower()}", item)
    for key in (*IP_KEYS, "eventdata.ipaddress", "event_data.ipaddress", "winlog.event_data.ipaddress"):
        address = normalize_ip(fields.get(key))
        if address:
            return address
    return _text_source_ip(str(raw)) if isinstance(raw, str) else None


def parse_timestamp(value: Any) -> Optional[str]:
    """Return a timestamp string when recognizable; never fabricate a timestamp."""
    if value is None or value == "":
        return None
    if isinstance(value, datetime):
        dt = value
    elif isinstance(value, (int, float)):
        # Accept Unix seconds; avoid interpreting arbitrary small numbers as dates.
        if value < 100_000_000:
            return None
        try:
            dt = datetime.fromtimestamp(value, tz=timezone.utc)
        except (ValueError, OSError, OverflowError):
            return None
    else:
        text = str(value).strip()
        if not text:
            return None
        try:
            dt = datetime.fromisoformat(text.replace("Z", "+00:00"))
        except ValueError:
            dt = None
        if dt is None:
            for fmt in (
                "%Y/%m/%d %H:%M:%S",
                "%m/%d/%Y %H:%M:%S",
                "%b %d %H:%M:%S",
            ):
                try:
                    dt = datetime.strptime(text, fmt)
                    if fmt == "%b %d %H:%M:%S":
                        dt = dt.replace(year=datetime.now().year)
                    break
                except ValueError:
                    continue
        if dt is None:
            return None
    return dt.isoformat()


def detect_platform(filename: str, line: str = "") -> str:
    text = f"{filename or ''} {line or ''}".lower()
    if any(word in text for word in ("windows", "winlog", "event_id", "eventid", "powershell")):
        return "Windows"
    if any(word in text for word in ("firewall", "fortigate", "palo alto", "iptables", "deny", "allow")):
        return "Firewall"
    if any(word in text for word in ("apache", "httpd", "nginx", "access.log", "user-agent")):
        return "Web"
    if any(word in text for word in ("linux", "syslog", "sshd", "sudo", "auth.log", "kernel")):
        return "Linux"
    if any(word in text for word in ("network", "router", "switch", "netflow", "src_port", "dst_port")):
        return "Network"
    return "Unknown"


def extract_common_fields(record: Dict[str, Any], filename: str) -> Dict[str, Any]:
    """Convert a structured input row into the parser's common record shape."""
    original = dict(record)
    raw = _first_value(original, RAW_KEYS)
    timestamp = parse_timestamp(_first_value(original, TIMESTAMP_KEYS))

    ip = _structured_source_ip(original, raw)

    username = _first_value(original, USERNAME_KEYS)
    if username is None:
        text = str(raw or json.dumps(original, default=str))
        for pattern in USERNAME_PATTERNS:
            match = pattern.search(text)
            if match:
                username = match.group(1)
                break

    platform = _first_value(original, PLATFORM_KEYS) or detect_platform(filename, str(raw or original))
    raw_log = str(raw) if raw is not None else json.dumps(original, ensure_ascii=False, default=str)

    result = {
        "timestamp": timestamp,
        "source": str(original.get("source") if isinstance(original.get("source"), str) else platform).lower(),
        "event_type": original.get("event_type") or original.get("eventType"),
        "username": str(username) if username is not None else None,
        "ip_address": str(ip) if ip is not None else None,
        "device": original.get("device") or original.get("hostname") or original.get("host"),
        "severity": original.get("severity"),
        "platform": str(platform),
        "country": original.get("country"),
        "raw_log": raw_log,
        "source_file": filename,
    }

    # Keep network-related fields when present; normalization can use them later.
    aliases = {
        "src_ip": ("src_ip", "source_ip", "source.address"),
        "dst_ip": ("dst_ip", "destination_ip", "destination.address"),
        "src_port": ("src_port", "source_port"),
        "dst_port": ("dst_port", "destination_port"),
        "protocol": ("protocol", "network_protocol"),
        "bytes_sent": ("bytes_sent", "sent_bytes"),
        "bytes_received": ("bytes_received", "received_bytes"),
        "user_agent": ("user_agent", "user-agent"),
        "url": ("url", "uri", "request_uri"),
        "action": ("action", "event_action"),
        "outcome": ("outcome", "result", "status"),
        "hostname": ("hostname", "host", "device"),
    }
    lower_record = {str(k).lower(): v for k, v in original.items()}
    for output_key, candidates in aliases.items():
        for candidate in candidates:
            value = lower_record.get(candidate.lower())
            if value not in (None, ""):
                result[output_key] = value
                break

    result["extra_fields"] = original
    return result


def parse_line(line: str, filename: str = "") -> Dict[str, Any]:
    text = line.strip()
    timestamp = None
    for pattern in TIMESTAMP_PATTERNS:
        match = pattern.search(text)
        if match:
            timestamp = parse_timestamp(match.group(0))
            if timestamp:
                break

    source_ip = _text_source_ip(text)
    username = None
    for pattern in USERNAME_PATTERNS:
        match = pattern.search(text)
        if match:
            username = match.group(1)
            break

    platform = detect_platform(filename, text)
    return {
        "timestamp": timestamp,
        "source": platform.lower(),
        "event_type": None,
        "username": username,
        "ip_address": source_ip,
        "device": None,
        "severity": None,
        "platform": platform,
        "country": None,
        "raw_log": text,
        "source_file": filename,
        "extra_fields": {},
    }


def parse_windows_csv(content: str, filename: str = "") -> List[Dict[str, Any]]:
    return _parse_csv(content, filename)


def parse_network_csv(content: str, filename: str = "") -> List[Dict[str, Any]]:
    return _parse_csv(content, filename)


def _parse_csv(content: str, filename: str) -> List[Dict[str, Any]]:
    return list(_csv_rows(io.StringIO(content, newline=""), filename))


def _csv_rows(source, filename):
    reader = csv.DictReader(source)
    for row in reader:
        if row and any(value not in (None, "") for value in row.values()):
            yield extract_common_fields(dict(row), filename)


def iter_file_records(path, filename):
    """Stream line-oriented inputs while preserving the parser's encoding and format fallback."""
    encoding = "utf-8-sig"
    try:
        with path.open(encoding=encoding, newline="") as source:
            while source.read(1024 * 1024):
                pass
    except UnicodeDecodeError:
        encoding = "latin-1"

    extension = filename.rsplit(".", 1)[-1].lower()
    with path.open(encoding=encoding, newline="") as source:
        if extension == "csv":
            yield from _csv_rows(source, filename)
            return

        first = next((line.lstrip() for line in source if line.strip()), "")
        source.seek(0)
        # Whole JSON documents, including wrapped arrays, retain the existing parser.
        if extension == "json" or (extension != "jsonl" and first.startswith(("{", "["))):
            yield from parse_file_content(source.read(), filename)
            return

        def lines():
            for physical_line in source:
                yield from physical_line.splitlines()

        def parse_json_lines():
            for line in lines():
                if line.strip():
                    yield json.loads(line)

        # Match the original all-or-nothing JSONL fallback before yielding any rows.
        try:
            count = sum(1 for _ in parse_json_lines())
        except json.JSONDecodeError:
            source.seek(0)
            if first.startswith(("{", "[")):
                yield from parse_file_content(source.read(), filename)
            else:
                yield from (parse_line(line, filename) for line in lines() if line.strip())
        else:
            source.seek(0)
            if count == 1:
                yield from parse_file_content(first, filename)
            else:
                yield from (extract_common_fields(item if isinstance(item, dict) else {"message": str(item)}, filename)
                            for item in parse_json_lines())


def parse_file_content(content: str, filename: str = "") -> List[Dict[str, Any]]:
    """
    Parse CSV, JSON object/array, JSONL, or plain text/log/syslog.
    Always returns a list of dictionaries.
    """
    if not content or not content.strip():
        return []

    extension = (filename or "").lower().rsplit(".", 1)[-1] if "." in (filename or "") else ""

    if extension == "csv":
        return _parse_csv(content, filename)

    # JSON and JSONL may also arrive with a non-standard extension.
    try:
        parsed_json = json.loads(content)
        if isinstance(parsed_json, dict):
            # Common wrapper shapes: {"events": [...]} or {"logs": [...]}.
            for key in ("events", "logs", "records", "results", "data"):
                if isinstance(parsed_json.get(key), list):
                    parsed_json = parsed_json[key]
                    break
            else:
                parsed_json = [parsed_json]
        if isinstance(parsed_json, list):
            return [
                extract_common_fields(item if isinstance(item, dict) else {"message": str(item)}, filename)
                for item in parsed_json
            ]
    except json.JSONDecodeError:
        pass

    # JSON Lines: one JSON object per line.
    jsonl_records = []
    jsonl_possible = True
    for line in content.splitlines():
        if not line.strip():
            continue
        try:
            item = json.loads(line)
            if not isinstance(item, dict):
                item = {"message": str(item)}
            jsonl_records.append(extract_common_fields(item, filename))
        except json.JSONDecodeError:
            jsonl_possible = False
            break
    if jsonl_possible and jsonl_records:
        return jsonl_records

    # Plain text, .log, .txt, and syslog: one event per non-empty line.
    records = []
    for line in content.splitlines():
        if line.strip():
            records.append(parse_line(line, filename))
    return records
