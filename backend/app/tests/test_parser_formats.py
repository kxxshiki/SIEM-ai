import pytest

from app.config import settings
from app.services.log_parser_service import parse_file_content
from app.services.normalization_service import normalize


def test_json_array_is_detected_from_contents_even_with_txt_suffix():
    rows = parse_file_content('[{"message":"first"},{"message":"second"}]', "events.txt")
    assert len(rows) == 2


def test_jsonl_is_counted_as_logical_records_without_jsonl_suffix():
    rows = parse_file_content('{"message":"one"}\n\n{"message":"two"}', "events.data")
    assert len(rows) == 2


def test_malformed_jsonl_reports_record_location():
    with pytest.raises(ValueError, match=r"line 2, column"):
        parse_file_content('{"message":"one"}\n{"message":}', "events.jsonl")


def test_csv_is_detected_from_content_and_ground_truth_does_not_inflate_severity():
    content = "timestamp,src_ip,dst_ip,label,attack_type\n2026-01-01T12:00:00,192.0.2.1,192.0.2.2,0,benign\n"
    parsed = parse_file_content(content, "events.data")
    assert len(parsed) == 1
    assert normalize(parsed[0])["severity"] == "low"


def test_syslog_year_policy_is_configurable(monkeypatch):
    monkeypatch.setattr(settings, "SYSLOG_DEFAULT_YEAR", 2024)
    parsed = parse_file_content("Dec 31 23:59:58 host sshd[1]: Accepted password for user from 192.0.2.4", "auth.log")
    assert parsed[0]["timestamp"].startswith("2024-12-31")


def test_malformed_csv_record_has_actionable_line_number():
    content = "name,message\na,one,two\n"
    with pytest.raises(ValueError, match="line 2"):
        parse_file_content(content, "events.csv")
