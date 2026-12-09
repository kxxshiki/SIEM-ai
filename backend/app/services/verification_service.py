import hashlib
import hmac
import secrets
from datetime import datetime, timedelta, timezone
from enum import Enum
from typing import Optional

from sqlalchemy import select, update
from sqlalchemy.orm import Session

from app.config import settings
from app.ml.models.user import User, UserStatus
from app.models.auth_challenge import AuthChallenge
from jose import JWTError, jwt
from app.models.signup_email_code import SignupEmailCode

EMAIL_LINK = "email_link"
EMAIL_OTP = "email_otp"
PASSWORD_RESET = "password_reset"
OAUTH_EXCHANGE = "oauth_exchange"
SUSPENDED_MESSAGE = "Your account is suspended. Contact an administrator to restore access."


def suspended_sign_in_detail() -> dict[str, str]:
    return {"code": "account_disabled", "message": SUSPENDED_MESSAGE}


class OtpResult(str, Enum):
    ok = "ok"
    invalid = "invalid"
    expired = "expired"   # none active, expired, or already used
    locked = "locked"     # too many wrong attempts


def utcnow() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def _digest(purpose: str, value: str, user_id: Optional[int] = None) -> str:
    # Keyed hash: a leaked database alone cannot be used to recover 6-digit codes.
    msg = f"{purpose}:{user_id or ''}:{value}".encode()
    return hmac.new(settings.SECRET_KEY.encode(), msg, hashlib.sha256).hexdigest()


def invalidate_active(db: Session, user_id: int, purpose: str) -> None:
    db.execute(
        update(AuthChallenge)
        .where(AuthChallenge.user_id == user_id, AuthChallenge.purpose == purpose,
               AuthChallenge.consumed_at.is_(None))
        .values(consumed_at=utcnow())
    )


def issue_otp(db: Session, user: User, purpose: str, sent_to: str) -> str:
    invalidate_active(db, user.id, purpose)
    code = f"{secrets.randbelow(10**6):06d}"
    db.add(AuthChallenge(
        user_id=user.id, purpose=purpose, code_hash=_digest(purpose, code, user.id),
        sent_to=sent_to, expires_at=utcnow() + timedelta(seconds=settings.OTP_TTL_SECONDS),
    ))
    db.flush()
    return code


def issue_link_token(db: Session, user: User, purpose: str, ttl_minutes: int, sent_to: str,
                     *, replace_existing: bool = True) -> str:
    if replace_existing:
        invalidate_active(db, user.id, purpose)
    token = secrets.token_urlsafe(32)
    db.add(AuthChallenge(
        user_id=user.id, purpose=purpose, code_hash=_digest(purpose, token),
        sent_to=sent_to, expires_at=utcnow() + timedelta(minutes=ttl_minutes),
    ))
    db.flush()
    return token


def verify_otp(db: Session, user_id: int, purpose: str, code: str, challenge_id: Optional[int] = None,
               *, commit_failure: bool = True) -> OtpResult:
    """On OK the challenge is marked used but NOT committed; the caller commits together
    with the user update so both succeed or both fail."""
    query = select(AuthChallenge).where(
        AuthChallenge.user_id == user_id, AuthChallenge.purpose == purpose,
        AuthChallenge.consumed_at.is_(None),
    )
    if challenge_id is not None:
        query = query.where(AuthChallenge.id == challenge_id)
    ch = db.execute(
        query
        .order_by(AuthChallenge.created_at.desc()).limit(1)
        .with_for_update()                       # serialises concurrent guesses
    ).scalar_one_or_none()
    if ch is None:
        return OtpResult.expired
    now = utcnow()
    if ch.expires_at <= now:
        ch.consumed_at = now
        if commit_failure:
            db.commit()
        return OtpResult.expired
    if hmac.compare_digest(ch.code_hash, _digest(purpose, code, user_id)):
        ch.consumed_at = now
        return OtpResult.ok
    ch.attempts += 1
    locked = ch.attempts >= settings.OTP_MAX_ATTEMPTS
    if locked:
        ch.consumed_at = now
    if commit_failure:
        db.commit()
    return OtpResult.locked if locked else OtpResult.invalid


def _link_query(purpose: str, token: str):
    return select(AuthChallenge).where(
        AuthChallenge.purpose == purpose,
        AuthChallenge.code_hash == _digest(purpose, token),
        AuthChallenge.consumed_at.is_(None),
        AuthChallenge.expires_at > utcnow(),
    )


def peek_link(db: Session, purpose: str, token: str) -> Optional[AuthChallenge]:
    return db.execute(_link_query(purpose, token)).scalar_one_or_none()


def consume_link(db: Session, purpose: str, token: str) -> Optional[AuthChallenge]:
    """Single use. Row-locked, so two simultaneous clicks cannot both succeed."""
    ch = db.execute(_link_query(purpose, token).with_for_update()).scalar_one_or_none()
    if ch is not None:
        ch.consumed_at = utcnow()
    return ch


def lock_user(db: Session, user_id: int) -> User:
    return db.execute(select(User).where(User.id == user_id).with_for_update()
                      .execution_options(populate_existing=True)).scalar_one()


def mark_verified(db: Session, user_id: int, channel: str) -> User:
    """Mark email verified and move the account into its approval state."""
    user = lock_user(db, user_id)
    now = utcnow()
    if channel == "email" and not user.email_verified_at:
        user.email_verified_at = now
    if channel == "email" and user.status == UserStatus.pending.value:
        user.status = UserStatus.awaiting_approval.value
    return user 


LOGIN_OTP = "login_otp"
LOGIN_CHALLENGE_TTL_SECONDS = 15 * 60


def create_login_challenge(user: User, portal: str, challenge_id: int) -> str:
    return jwt.encode({"scope": LOGIN_OTP, "sub": str(user.id), "portal": portal, "challenge_id": challenge_id,
                       "tv": user.token_version,
                       "exp": datetime.now(timezone.utc) + timedelta(seconds=LOGIN_CHALLENGE_TTL_SECONDS)},
                      settings.SECRET_KEY, algorithm=settings.ALGORITHM)


def read_login_challenge(token: str) -> Optional[tuple[int, str, int, int]]:
    try:
        claims = jwt.decode(token, settings.SECRET_KEY, algorithms=[settings.ALGORITHM])
        if claims.get("scope") != LOGIN_OTP:
            return None
        return int(claims["sub"]), str(claims["portal"]), int(claims["challenge_id"]), int(claims.get("tv", 0))
    except (JWTError, KeyError, TypeError, ValueError):
        return None
EMAIL_PROOF_MINUTES = 30


# ---- email codes for people who have no account yet ----
def _signup_digest(email: str, code: str) -> str:
    return _digest(f"signup_email:{email}", code)


def issue_signup_code(db: Session, email: str) -> str:
    now = utcnow()
    db.execute(
        update(SignupEmailCode)
        .where(SignupEmailCode.email == email, SignupEmailCode.consumed_at.is_(None))
        .values(consumed_at=now)
    )
    code = f"{secrets.randbelow(10**6):06d}"
    db.add(SignupEmailCode(
        email=email, code_hash=_signup_digest(email, code),
        expires_at=now + timedelta(seconds=settings.OTP_TTL_SECONDS),
    ))
    db.flush()
    return code


def verify_signup_code(db: Session, email: str, code: str) -> OtpResult:
    """On OK the row is marked used but NOT committed; the caller commits."""
    row = db.execute(
        select(SignupEmailCode)
        .where(SignupEmailCode.email == email, SignupEmailCode.consumed_at.is_(None))
        .order_by(SignupEmailCode.created_at.desc()).limit(1)
        .with_for_update()
    ).scalar_one_or_none()
    if row is None:
        return OtpResult.expired
    now = utcnow()
    if row.expires_at <= now:
        row.consumed_at = now
        db.commit()
        return OtpResult.expired
    if hmac.compare_digest(row.code_hash, _signup_digest(email, code)):
        row.consumed_at = now
        return OtpResult.ok
    row.attempts += 1
    locked = row.attempts >= settings.OTP_MAX_ATTEMPTS
    if locked:
        row.consumed_at = now
    db.commit()
    return OtpResult.locked if locked else OtpResult.invalid


def create_email_proof(email: str) -> str:
    """Signed proof that this email was verified. Cannot be used as a login token."""
    return jwt.encode(
        {"scope": "email_proof", "sub": email,
         "exp": datetime.now(timezone.utc) + timedelta(minutes=EMAIL_PROOF_MINUTES)},
        settings.SECRET_KEY, algorithm=settings.ALGORITHM,
    )


def read_email_proof(token: str) -> Optional[str]:
    try:
        claims = jwt.decode(token, settings.SECRET_KEY, algorithms=[settings.ALGORITHM])
    except JWTError:
        return None
    sub = claims.get("sub")
    if claims.get("scope") != "email_proof" or not isinstance(sub, str):
        return None
    return sub 
