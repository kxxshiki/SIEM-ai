import html
import logging
import smtplib
import ssl
from email.message import EmailMessage
from typing import Tuple

import httpx

from app.config import settings

log = logging.getLogger("siem.delivery")


class DeliveryError(Exception):
    pass


def send_email(to: str, subject: str, text: str, html_body: str) -> None:
    if settings.EMAIL_PROVIDER == "brevo":
        _send_brevo(to, subject, text, html_body)
    elif settings.EMAIL_PROVIDER == "smtp":
        _send_smtp(to, subject, text, html_body)
    else:
        raise DeliveryError("Email provider is not configured")


def _send_brevo(to: str, subject: str, text: str, html_body: str) -> None:
    api_key = settings.BREVO_API_KEY.get_secret_value()
    sender = settings.BREVO_FROM_EMAIL
    if not api_key or not sender:
        raise DeliveryError("Email provider is not configured")

    try:
        response = httpx.post(
            "https://api.brevo.com/v3/smtp/email",
            headers={"api-key": api_key, "accept": "application/json"},
            json={"sender": {"email": sender}, "to": [{"email": to}],
                  "subject": subject, "textContent": text, "htmlContent": html_body},
            timeout=10.0,
            follow_redirects=False,
        )
    except httpx.HTTPError:
        log.error("Brevo email delivery failed")
        raise DeliveryError("Email delivery failed") from None
    if not 200 <= response.status_code < 300:
        log.error("Brevo email delivery failed with status %s", response.status_code)
        raise DeliveryError("Email delivery failed")


def _send_smtp(to: str, subject: str, text: str, html_body: str) -> None:
    sender = settings.SMTP_FROM_EMAIL or settings.SMTP_FROM
    if not (settings.SMTP_HOST and sender and settings.SMTP_USERNAME and settings.SMTP_PASSWORD):
        raise DeliveryError("Email provider is not configured")

    msg = EmailMessage()
    msg["From"] = sender
    msg["To"] = to
    msg["Subject"] = subject
    msg.set_content(text)
    msg.add_alternative(html_body, subtype="html")
    try:
        implicit_tls = settings.SMTP_PORT == 465
        if implicit_tls:
            connection = smtplib.SMTP_SSL(settings.SMTP_HOST, settings.SMTP_PORT, timeout=10,
                                          context=ssl.create_default_context())
        else:
            connection = smtplib.SMTP(settings.SMTP_HOST, settings.SMTP_PORT, timeout=10)
        with connection as smtp:
            if not implicit_tls and settings.SMTP_STARTTLS:
                smtp.starttls(context=ssl.create_default_context())
            if settings.SMTP_USERNAME:
                smtp.login(settings.SMTP_USERNAME, settings.SMTP_PASSWORD)
            smtp.send_message(msg)
    except (smtplib.SMTPException, OSError) as exc:
        log.error("SMTP delivery failed: %s", type(exc).__name__)  # never log content
        raise DeliveryError("Email delivery failed") from None


def verification_email(name: str, otp: str, link: str) -> Tuple[str, str, str]:
    ttl_min = settings.OTP_TTL_SECONDS // 60
    subject = "Verify your SIEM account"
    text = (
        f"Hello {name},\n\nVerify your email using EITHER method:\n"
        f"1) Click: {link}  (valid {settings.EMAIL_LINK_TTL_MINUTES} minutes)\n"
        f"2) Enter this code: {otp}  (valid {ttl_min} minutes)\n\n"
        "If you did not create this account, ignore this email."
    )
    body = (
        f"<p>Hello {html.escape(name)},</p><p>Verify your email using <b>either</b> method:</p>"
        f'<p>1) <a href="{html.escape(link)}">Verify my email</a> (valid {settings.EMAIL_LINK_TTL_MINUTES} min)</p>'
        f"<p>2) Enter this code: <b style='font-size:20px;letter-spacing:3px'>{otp}</b> (valid {ttl_min} min)</p>"
        "<p>If you did not create this account, ignore this email.</p>"
    )
    return subject, text, body


def reset_email(name: str, link: str) -> Tuple[str, str, str]:
    subject = "Reset your SIEM password"
    text = (
        f"Hello {name},\n\nReset your password: {link}\n"
        f"The link works once and expires in {settings.RESET_TOKEN_TTL_MINUTES} minutes.\n"
        "If you did not request this, ignore this email; your password is unchanged."
    )
    body = (
        f"<p>Hello {html.escape(name)},</p>"
        f'<p><a href="{html.escape(link)}">Reset my password</a></p>'
        f"<p>The link works once and expires in {settings.RESET_TOKEN_TTL_MINUTES} minutes.</p>"
        "<p>If you did not request this, ignore this email.</p>"
    )
    return subject, text, body


def signup_code_email(code: str) -> Tuple[str, str, str]:
    ttl_min = settings.OTP_TTL_SECONDS // 60
    subject = "Your SentinelSIEM verification code"
    text = (
        "Verify your email to finish creating your account.\n\n"
        f"Enter this code: {code}  (valid {ttl_min} minutes)\n\n"
        "If you did not request this, ignore this email."
    )
    body = (
        "<p>Verify your email to finish creating your account.</p>"
        f"<p>Enter this code: <b style='font-size:20px;letter-spacing:3px'>{code}</b> (valid {ttl_min} min)</p>"
        "<p>If you did not request this, ignore this email.</p>"
    )
    return subject, text, body


def login_otp_email(name: str, otp: str) -> Tuple[str, str, str]:
    subject = "Your SIEM sign-in verification code"
    minutes = settings.OTP_TTL_SECONDS // 60
    text = (f"Hello {name},\n\nYour sign-in code is {otp}. It expires in {minutes} minutes.\n\n"
            "If you did not try to sign in, secure your account.")
    body = (f"<p>Hello {html.escape(name)},</p><p>Your sign-in code is "
            f"<b style='font-size:20px;letter-spacing:3px'>{otp}</b>. It expires in {minutes} minutes.</p>"
            "<p>If you did not try to sign in, secure your account.</p>")
    return subject, text, body


def password_change_confirmation_email(name: str, link: str) -> Tuple[str, str, str]:
    subject = "Confirm your SIEM password change"
    text = (
        f"Hello {name},\n\nConfirm your password change: {link}\n"
        "The link is valid for 15 minutes and works once. "
        "Your password will not change until you confirm.\n\n"
        "If you did not request this, ignore this email."
    )
    body = (
        f"<p>Hello {html.escape(name)},</p>"
        f'<p><a href="{html.escape(link)}">Confirm password change</a></p>'
        "<p>The link is valid for 15 minutes and works once. "
        "Your password will not change until you confirm.</p>"
        "<p>If you did not request this, ignore this email.</p>"
    )
    return subject, text, body


def password_changed_email(name: str) -> Tuple[str, str, str]:
    subject = "Your SIEM password was changed"
    text = (
        f"Hello {name},\n\nYour SIEM account password was changed. "
        "All existing sessions were signed out. If this was not you, "
        "use Forgot password immediately."
    )
    body = (
        f"<p>Hello {html.escape(name)},</p>"
        "<p>Your SIEM account password was changed. All existing sessions were signed out.</p>"
        "<p>If this was not you, use Forgot password immediately.</p>"
    )
    return subject, text, body
