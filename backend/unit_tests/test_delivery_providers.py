import logging
from unittest.mock import MagicMock

import httpx
import pytest
from pydantic import SecretStr, ValidationError

from app.config import Settings
from app.services import delivery_service as delivery


@pytest.fixture
def brevo(monkeypatch):
    monkeypatch.setattr(delivery.settings, "EMAIL_PROVIDER", "brevo")
    monkeypatch.setattr(delivery.settings, "BREVO_API_KEY", SecretStr("private-api-key"))
    monkeypatch.setattr(delivery.settings, "BREVO_FROM_EMAIL", "verified@example.com")


@pytest.mark.parametrize("template,args", [
    (delivery.signup_code_email, ("123456",)),
    (delivery.verification_email, ("Alice", "123456", "https://example.com/verify")),
    (delivery.login_otp_email, ("Alice", "123456")),
    (delivery.reset_email, ("Alice", "https://example.com/reset")),
    (delivery.password_change_confirmation_email, ("Alice", "https://example.com/confirm")),
    (delivery.password_changed_email, ("Alice",)),
])
def test_brevo_sends_all_email_templates(brevo, monkeypatch, template, args):
    post = MagicMock(return_value=httpx.Response(201))
    monkeypatch.setattr(delivery.httpx, "post", post)
    subject, text, html = template(*args)
    delivery.send_email("recipient@example.com", subject, text, html)
    assert post.call_args.args == ("https://api.brevo.com/v3/smtp/email",)
    kwargs = post.call_args.kwargs
    assert kwargs["headers"]["api-key"] == "private-api-key"
    assert kwargs["json"] == {
        "sender": {"email": "verified@example.com"},
        "to": [{"email": "recipient@example.com"}],
        "subject": subject, "textContent": text, "htmlContent": html,
    }
    assert kwargs["timeout"] == 10.0 and kwargs["follow_redirects"] is False


@pytest.mark.parametrize("missing", ["BREVO_API_KEY", "BREVO_FROM_EMAIL"])
def test_brevo_requires_credentials(brevo, monkeypatch, missing):
    monkeypatch.setattr(delivery.settings, missing, SecretStr("") if missing == "BREVO_API_KEY" else "")
    post = MagicMock()
    monkeypatch.setattr(delivery.httpx, "post", post)
    with pytest.raises(delivery.DeliveryError, match="not configured"):
        delivery.send_email("to@example.com", "subject", "123456", "123456")
    post.assert_not_called()


@pytest.mark.parametrize("status", [302, 400, 401, 429, 500])
def test_brevo_rejects_failures_without_logging_response(brevo, monkeypatch, caplog, status):
    monkeypatch.setattr(delivery.httpx, "post", MagicMock(return_value=httpx.Response(status, text="private-api-key 123456")))
    with caplog.at_level(logging.ERROR), pytest.raises(delivery.DeliveryError, match="Email delivery failed"):
        delivery.send_email("to@example.com", "subject", "123456", "123456")
    assert "private-api-key" not in caplog.text and "123456" not in caplog.text


def test_brevo_network_error_does_not_expose_exception(brevo, monkeypatch, caplog):
    monkeypatch.setattr(delivery.httpx, "post", MagicMock(side_effect=httpx.ConnectError("private-api-key 123456")))
    with caplog.at_level(logging.ERROR), pytest.raises(delivery.DeliveryError) as error:
        delivery.send_email("to@example.com", "subject", "123456", "123456")
    assert error.value.__suppress_context__
    assert "private-api-key" not in caplog.text and "123456" not in caplog.text


def test_smtp_remains_default_and_sends_multipart(monkeypatch):
    assert Settings(_env_file=None, DATABASE_URL="sqlite://").EMAIL_PROVIDER == "smtp"
    for name, value in {"EMAIL_PROVIDER": "smtp", "SMTP_HOST": "smtp.example.com", "SMTP_PORT": 587,
                        "SMTP_USERNAME": "user", "SMTP_PASSWORD": "password",
                        "SMTP_FROM_EMAIL": "sender@example.com", "SMTP_STARTTLS": True}.items():
        monkeypatch.setattr(delivery.settings, name, value)
    smtp = MagicMock()
    smtp.__enter__.return_value = smtp
    factory = MagicMock(return_value=smtp)
    monkeypatch.setattr(delivery.smtplib, "SMTP", factory)
    delivery.send_email("to@example.com", "subject", "plain", "<p>html</p>")
    smtp.starttls.assert_called_once()
    smtp.login.assert_called_once_with("user", "password")
    msg = smtp.send_message.call_args.args[0]
    assert msg["From"] == "sender@example.com" and msg["To"] == "to@example.com"
    assert msg.get_body(preferencelist=("plain",)).get_content().strip() == "plain"
    assert msg.get_body(preferencelist=("html",)).get_content().strip() == "<p>html</p>"


def test_invalid_provider_is_rejected():
    with pytest.raises(ValidationError):
        Settings(_env_file=None, DATABASE_URL="sqlite://", EMAIL_PROVIDER="unknown")
