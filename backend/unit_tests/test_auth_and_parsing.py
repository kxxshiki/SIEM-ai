from datetime import datetime, timedelta
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from app.services import log_parser_service, normalization_service, verification_service as otp


def test_otp_generation_preserves_leading_zeroes_and_stores_a_user_bound_digest(monkeypatch):
    now = datetime(2026, 1, 1, 9)
    monkeypatch.setattr(otp, "utcnow", lambda: now)
    monkeypatch.setattr(otp.secrets, "randbelow", lambda _: 321)
    db = Mock()
    code = otp.issue_otp(db, SimpleNamespace(id=7), otp.EMAIL_OTP, "user@example.com")
    challenge = db.add.call_args.args[0]
    assert code == "000321"
    assert challenge.code_hash != code
    assert challenge.code_hash == otp._digest(otp.EMAIL_OTP, code, 7)
    assert challenge.code_hash != otp._digest(otp.EMAIL_OTP, code, 8)
    assert challenge.expires_at == now + timedelta(seconds=otp.settings.OTP_TTL_SECONDS)
    db.execute.assert_called_once()
    db.flush.assert_called_once()


@pytest.mark.parametrize("offset, correct, attempts, expected, consumed, committed", [
    (1, True, 0, otp.OtpResult.ok, True, False),
    (0, True, 0, otp.OtpResult.expired, True, True),
    (1, False, 0, otp.OtpResult.invalid, False, True),
    (1, False, 4, otp.OtpResult.locked, True, True),
])
def test_otp_verification_boundaries(monkeypatch, offset, correct, attempts, expected, consumed, committed):
    now = datetime(2026, 1, 1, 9)
    monkeypatch.setattr(otp, "utcnow", lambda: now)
    monkeypatch.setattr(otp.settings, "OTP_MAX_ATTEMPTS", 5)
    db = Mock()
    challenge = SimpleNamespace(expires_at=now + timedelta(seconds=offset), attempts=attempts,
                                code_hash=otp._digest(otp.EMAIL_OTP, "123456", 7), consumed_at=None)
    db.execute.return_value.scalar_one_or_none.return_value = challenge
    result = otp.verify_otp(db, 7, otp.EMAIL_OTP, "123456" if correct else "876543", challenge_id=42)
    assert result == expected
    assert (challenge.consumed_at == now) is consumed
    assert db.commit.called is committed


def test_csv_preserves_a_quoted_message_and_normalizes_offset_timestamp():
    source = 'timestamp,hostname,username,src_ip,message\n2026-01-01T09:00:00+05:30,host1,backup,192.0.2.9,"Archive completed, verified"\n'
    records = log_parser_service.parse_file_content(source, "linux.csv")
    assert len(records) == 1
    event = normalization_service.normalize(records[0])
    assert event["timestamp"] == datetime(2026, 1, 1, 3, 30)
    assert "Archive completed, verified" in event["raw_log"]
    assert event["device"] == "host1"
    assert event["ip_address"] == "192.0.2.9"


@pytest.mark.parametrize("value", [None, "", "beyond IPv6", "999.0.0.1"])
def test_normalization_ignores_invalid_ip_addresses(value):
    assert normalization_service.normalize_ip(value) is None


def test_streamed_formats_match_existing_parser(tmp_path):
    inputs = {
        "logs.csv": 'username,message\ralice,"two\r\nlines"\r',
        "logs.jsonl": '{"username":"alice"}\n{"username":"bob"}\n',
        "wrapped.jsonl": '{"events":[{"username":"alice"}]}\n',
        "wrapped.json": '{\n"events":[{"username":"bob"}]\n}',
        "mixed.log": '{"username":"alice"}\nplain input from caf\u00e9',
    }
    for filename, source in inputs.items():
        path = tmp_path / filename
        path.write_bytes(source.encode("latin-1"))
        assert list(log_parser_service.iter_file_records(path, filename)) == log_parser_service.parse_file_content(source, filename)
