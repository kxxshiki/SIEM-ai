import logging
import hashlib
import hmac
import secrets
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, BackgroundTasks, Depends, Header, HTTPException, Query, Request, Response
from fastapi.encoders import jsonable_encoder
from fastapi.security import OAuth2PasswordRequestForm
from jose import JWTError, jwt
from sqlalchemy import func, or_, select
from sqlalchemy.exc import IntegrityError, SQLAlchemyError
from sqlalchemy.orm import Session
from typing import List, Literal
from typing import Optional    

from app.api.v1.dashboard import command_overview_snapshot
from app.config import settings
from app.core import limiter
from app.core.time_range import TimeRange, range_start
from app.core.password_policy import password_problems
from app.core.security import (
    DUMMY_HASH, create_verification_token, get_current_user,
    create_user_session, get_access_session_id, get_password_hash, get_verifying_user,
    require_admin, verify_and_update, verify_password,
)
from app.db.postgres import get_db
from app.ml.models.audit_log import AuditLog
from app.ml.models.user import User, UserRole, UserStatus
from app.schemas.account import (
    AnalystRoleCandidateOut, AuthOptions, EmailProofResponse, EmailRequest, ForgotPasswordRequest, MessageResponse,
    OtpRequest, PendingUserOut, RegisterRequest,
    RegisterResponse, ResetPasswordRequest, SignupCodeVerify, TokenRequest, TokenValidity,
    VerificationStatus, VerifyResult, PasswordChangeRequest, PasswordChangeConfirm,
    AccountSessionOut, AdminCreateRequest, AdminUserOut, UsernameChangeRequest,
    CurrentPasswordChangeRequest,
)
from app.services import oauth_service as oa
from app.schemas.auth import LoginChallenge, LoginRecovery, Token, UserOut
from app.services import delivery_service as delivery
from app.services import login_protection as risk
from app.services import verification_service as vs
from app.services import admin_audit
from app.models.user_session import UserSession
from app.models.password_change_challenge import PasswordChangeChallenge
from app.models.auth_challenge import AuthChallenge

log = logging.getLogger("siem.auth")
router = APIRouter(prefix="/auth", tags=["Authentication"])
PASSWORD_CHANGE_CONFIRM_MINUTES = 15
LOGIN_RECOVERY_COOKIE = "siem_login_recovery"
LOGIN_COOKIE_PATH = "/api/v1/auth"
LOGIN_RATE_RESPONSE = {
    429: {"description": "Sign-in temporarily throttled",
          "headers": {"Retry-After": {"schema": {"type": "integer"}, "description": "Seconds to wait"}}},
}


def _password_change_digest(token: str) -> str:
    message = f"password_change:{token}".encode()
    return hmac.new(settings.SECRET_KEY.encode(), message, hashlib.sha256).hexdigest()


# ---------- helpers ----------
def _ip(request: Request) -> str:
    return request.client.host if request.client else "unknown"


def _too_many(retry_after: int = 60) -> HTTPException:
    return HTTPException(
        status_code=429,
        detail="Too many requests. Please try again later.",
        headers={"Retry-After": str(max(retry_after, 1))},
    )


def _next_step(user: User) -> str:
    if not user.email_verified_at:
        return "verify_email"
    if user.status == UserStatus.awaiting_approval.value:
        return "awaiting_approval"
    return "done"


def _mask_email(e: str) -> str:
    name, _, domain = e.partition("@")
    return f"{name[:1]}***@{domain}"


def _status_view(user: User) -> VerificationStatus:
    return VerificationStatus(
        status=user.status,
        email_verified=bool(user.email_verified_at),
        email_masked=_mask_email(user.email),
        next_step=_next_step(user),
    )


def _issue_and_send_email(db: Session, user: User) -> None:
    """Create link + OTP and send ONE email carrying both. Raises DeliveryError."""
    token = vs.issue_link_token(db, user, vs.EMAIL_LINK, settings.EMAIL_LINK_TTL_MINUTES, user.email)
    otp = vs.issue_otp(db, user, vs.EMAIL_OTP, user.email)
    link = f"{settings.FRONTEND_URL}/verify-email?token={token}"
    subject, text, body = delivery.verification_email(user.full_name or user.username, otp, link)
    delivery.send_email(user.email, subject, text, body)


def _find_user(db: Session, ident: str):
    if "@" in ident:
        return db.execute(
            select(User).where(func.lower(User.email) == ident.lower())
        ).scalar_one_or_none()
    return db.execute(select(User).where(User.username == ident)).scalar_one_or_none()


def _lock_login_user(db: Session, user_id: int) -> User | None:
    return db.scalar(select(User).where(User.id == user_id).with_for_update()
                     .execution_options(populate_existing=True))


def _has_login_recovery(request: Request, user: User | None) -> bool:
    proof = request.cookies.get(LOGIN_RECOVERY_COOKIE)
    if not proof or user is None:
        return False
    try:
        claims = jwt.decode(proof, settings.SECRET_KEY, algorithms=[settings.ALGORITHM])
        return (claims.get("scope") == "login_recovery" and claims.get("sub") == str(user.id)
                and claims.get("tv") == user.token_version and claims.get("ip") == _ip(request))
    except JWTError:
        return False


def _set_login_recovery(response: Response, request: Request, user: User) -> None:
    proof = jwt.encode(
        {"scope": "login_recovery", "sub": str(user.id), "tv": user.token_version,
         "ip": _ip(request), "exp": datetime.now(timezone.utc) + timedelta(seconds=settings.LOGIN_RECOVERY_SECONDS)},
        settings.SECRET_KEY, algorithm=settings.ALGORITHM,
    )
    response.set_cookie(LOGIN_RECOVERY_COOKIE, proof, max_age=settings.LOGIN_RECOVERY_SECONDS,
                        httponly=True, secure=settings.is_production, samesite="lax", path=LOGIN_COOKIE_PATH)

# ---------- registration ----------
@router.post("/register", response_model=RegisterResponse, status_code=201)
def register(payload: RegisterRequest, request: Request, db: Session = Depends(get_db)):
    if limiter.hit(f"register:ip:{_ip(request)}", 3600) > 5:
        raise _too_many(limiter.ttl(f"register:ip:{_ip(request)}"))

    # The email must have been verified on the register page first.
    if vs.read_email_proof(payload.email_proof) != payload.email:
        raise HTTPException(400, "Email verification expired. Please verify your email again")

    duplicate = db.execute(select(User.id).where(or_(
        User.username == payload.username,
        func.lower(User.email) == payload.email,
    )).limit(1)).first()
    if duplicate:
        raise HTTPException(409, "An account with this username or email already exists")

    user = User(
        username=payload.username,
        full_name=payload.full_name,
        email=payload.email,
        hashed_password=get_password_hash(payload.password),
        role=UserRole.user,                        # regular user; never taken from the request
        status=UserStatus.awaiting_approval.value,
        email_verified_at=vs.utcnow(),
    )
    db.add(user)
    try:
        db.flush()
    except IntegrityError:                         # lost a race with a parallel signup
        db.rollback()
        raise HTTPException(409, "An account with this username or email already exists")
    db.commit()

    return RegisterResponse(
        message="Account created. Waiting for administrator approval.",
        verification_token=create_verification_token(user),
        next_step="awaiting_approval",
    )


# ---------- login ----------
def _authenticate_password(
    request: Request,
    form_data: OAuth2PasswordRequestForm = Depends(),
    db: Session = Depends(get_db),
    *,
    portal_role: UserRole = UserRole.user,
) -> User:
    ident = form_data.username.strip()
    ip = _ip(request)
    user = _find_user(db, ident)
    account = risk.account_key(ident, user.id if user else None)
    recovered = _has_login_recovery(request, user)
    if not recovered:
        risk.check_password_attempt(db, ident, ip)

    if user is not None:
        valid, new_hash = verify_and_update(
            form_data.password,
            user.hashed_password,
        )
    else:
        verify_password(form_data.password, DUMMY_HASH)
        valid, new_hash = False, None

    if not valid:
        risk.failure(db, account, ident, ip, portal_role.value, "password",
                     user.username if user else None, recovered=recovered,
                     notify_user_id=user.id if user and user.role == portal_role == UserRole.user else None)
        if user is not None:
            db.add(
                AuditLog(
                    user=user.username,
                    action="login_failed",
                    target=None,
                )
            )
        risk.commit_failure(db)

        raise HTTPException(
            status_code=401,
            detail="Incorrect username or password",
        )

    # The endpoint is the portal boundary. Never issue a token to another role,
    # even when the credentials are valid.
    if user.role != portal_role:
        raise HTTPException(
            status_code=403,
            detail={
                "code": "portal_mismatch",
                "message": "This account must sign in through its separate portal.",
            },
        )

    if user.status == UserStatus.disabled.value:
        raise HTTPException(403, vs.suspended_sign_in_detail())
    if user.status == UserStatus.deleted.value:
        raise HTTPException(
            status_code=403,
            detail={
                "code": "account_disabled",
                "message": "This account is disabled.",
            },
        )

    if user.status == UserStatus.rejected.value:
        raise HTTPException(
            status_code=403,
            detail={"code": "account_rejected", "message": "Your account registration was rejected. Contact an administrator if you believe this is an error."},
        )

    if user.status == UserStatus.pending.value:
        raise HTTPException(
            status_code=403,
            detail={
                "code": "verification_required",
                "message": "Verify your email to activate this account.",
                "email_verified": bool(user.email_verified_at),
                "next_step": _next_step(user),
                "verification_token": create_verification_token(user),
            },
        )

    if user.status == UserStatus.awaiting_approval.value:
        raise HTTPException(
            status_code=403,
            detail={
                "code": "approval_required",
                "message": "Your account is verified and waiting for administrator approval.",
            },
        )

    # Lock the user before issuing a login challenge or creating a session.
    previous_hash = user.hashed_password
    user = _lock_login_user(db, user.id)
    if user and user.role == portal_role and user.status == UserStatus.disabled.value:
        raise HTTPException(403, vs.suspended_sign_in_detail())
    if not user or user.role != portal_role or user.status != UserStatus.active.value:
        raise HTTPException(403, "This account cannot use this sign-in portal")
    if user.hashed_password != previous_hash:
        valid, new_hash = verify_and_update(form_data.password, user.hashed_password)
        if not valid:
            raise HTTPException(401, "Incorrect username or password")
    if new_hash:
        user.hashed_password = new_hash
    return user


def _begin_user_login_otp(db: Session, user: User) -> LoginChallenge:
    portal = UserRole.user.value
    if not user.email:
        raise HTTPException(503, "Email authentication is not configured for this account")

    latest = _latest_login_otp(db, user)
    now = vs.utcnow()
    if latest and latest.consumed_at is None and latest.expires_at > now:
        result = _login_otp_response(user, portal, latest, "Use the verification code already sent")
        db.commit()
        return result
    if latest and latest.attempts >= settings.OTP_MAX_ATTEMPTS:
        _check_resend_cooldown(latest)
    return _issue_login_otp(db, user, portal)


def _latest_login_otp(db: Session, user: User) -> AuthChallenge | None:
    return db.scalar(select(AuthChallenge).where(
        AuthChallenge.user_id == user.id, AuthChallenge.purpose == vs.LOGIN_OTP,
    ).order_by(AuthChallenge.id.desc()).limit(1))


def _check_resend_cooldown(challenge: AuthChallenge) -> None:
    remaining = settings.OTP_RESEND_COOLDOWN_SECONDS - (vs.utcnow() - challenge.created_at).total_seconds()
    if remaining > 0:
        raise _too_many(int(remaining) + 1)


def _login_otp_response(user: User, portal: str, row: AuthChallenge, message: str) -> LoginChallenge:
    return LoginChallenge(challenge_token=vs.create_login_challenge(user, portal, row.id),
                          email_masked=_mask_email(user.email),
                          expires_in=max(1, int((row.expires_at - vs.utcnow()).total_seconds())),
                          message=message)


def _issue_login_otp(db: Session, user: User, portal: str) -> LoginChallenge:
    try:
        code = vs.issue_otp(db, user, vs.LOGIN_OTP, user.email)
        subject, text, body = delivery.login_otp_email(user.full_name or user.username, code)
        delivery.send_email(user.email, subject, text, body)
        result = _login_otp_response(user, portal, _latest_login_otp(db, user), "Verification code sent")
        db.commit()
        return result
    except delivery.DeliveryError:
        db.rollback()
        raise HTTPException(503, "Email delivery is not configured or is temporarily unavailable")


@router.post("/login", response_model=LoginChallenge, responses=LOGIN_RATE_RESPONSE)
def login(
    request: Request,
    form_data: OAuth2PasswordRequestForm = Depends(),
    db: Session = Depends(get_db),
):
    """Start user sign-in. Submit the emailed OTP at /login/verify for a bearer token."""
    user = _authenticate_password(request, form_data, db)
    return _begin_user_login_otp(db, user)


@router.post("/admin/login", response_model=Token, responses=LOGIN_RATE_RESPONSE)
def admin_login(
    request: Request,
    response: Response,
    form_data: OAuth2PasswordRequestForm = Depends(),
    db: Session = Depends(get_db),
    include_dashboard: bool = False,
):
    """Create an administrator session after validating portal credentials."""
    user = _authenticate_password(request, form_data, db, portal_role=UserRole.admin)
    token = _finish_login(user, request, response, db)
    if include_dashboard:
        response.headers["Cache-Control"] = "no-store"
        try:
            token.dashboard_overview = jsonable_encoder(command_overview_snapshot(db))
        except SQLAlchemyError:
            db.rollback()
            log.exception("Unable to load dashboard overview during admin sign-in")
    return token


def _login_challenge_user(token: str, portal: UserRole, db: Session) -> tuple[User, int]:
    parsed = vs.read_login_challenge(token)
    if not parsed or parsed[1] != portal.value:
        raise HTTPException(401, "Verification session expired. Sign in again")
    user = _lock_login_user(db, parsed[0])
    if user and user.role == portal and user.status == UserStatus.disabled.value:
        raise HTTPException(403, vs.suspended_sign_in_detail())
    if not user or user.role != portal or user.status != UserStatus.active.value:
        raise HTTPException(403, "This account cannot use this sign-in portal")
    if parsed[3] != user.token_version:
        raise HTTPException(401, "Verification session expired. Sign in again")
    return user, parsed[2]


def _finish_login(user: User, request: Request, response: Response, db: Session) -> Token:
    token = create_user_session(db, user, request)
    db.add(AuditLog(user=user.username, action="login", target=None))
    risk.reset(db, risk.account_key("", user.id), _ip(request), user.username, user.email)
    db.commit()
    if _has_login_recovery(request, user):
        response.delete_cookie(LOGIN_RECOVERY_COOKIE, path=LOGIN_COOKIE_PATH)
    return Token.for_user(token, user)


def _verify_login(payload: OtpRequest, request: Request, response: Response, challenge: str,
                  db: Session, portal: UserRole) -> Token:
    ip = _ip(request)
    user, challenge_id = _login_challenge_user(challenge, portal, db)
    result = vs.verify_otp(db, user.id, vs.LOGIN_OTP, payload.code, challenge_id, commit_failure=False)
    if result is not vs.OtpResult.ok:
        if result in (vs.OtpResult.invalid, vs.OtpResult.locked):
            risk.failure(db, risk.account_key("", user.id), user.username, ip, portal.value, "otp", user.username,
                         notify_user_id=user.id if portal == UserRole.user else None)
        risk.commit_failure(db)
        raise _otp_error(result)
    return _finish_login(user, request, response, db)


@router.post("/login/verify", response_model=Token, responses=LOGIN_RATE_RESPONSE)
def verify_login_otp(payload: OtpRequest, request: Request, response: Response,
                     challenge: str = Header(default="", alias="X-Login-Challenge"), db: Session = Depends(get_db)):
    """Submit the emailed code and the challenge_token in X-Login-Challenge."""
    return _verify_login(payload, request, response, challenge, db, UserRole.user)


@router.post("/admin/login/verify", response_model=Token, responses=LOGIN_RATE_RESPONSE)
def verify_admin_login_otp(payload: OtpRequest, request: Request, response: Response,
                           challenge: str = Header(default="", alias="X-Login-Challenge"), db: Session = Depends(get_db)):
    """Submit the emailed code and the challenge_token in X-Login-Challenge."""
    return _verify_login(payload, request, response, challenge, db, UserRole.admin)


@router.post("/login/resend", response_model=LoginChallenge, responses=LOGIN_RATE_RESPONSE)
def resend_login_otp(payload: TokenRequest, request: Request, db: Session = Depends(get_db)):
    parsed = vs.read_login_challenge(payload.token)
    if not parsed or parsed[1] not in (UserRole.user.value, UserRole.admin.value):
        raise HTTPException(401, "Verification session expired. Sign in again")
    user = _lock_login_user(db, parsed[0])
    if user and user.role.value == parsed[1] and user.status == UserStatus.disabled.value:
        raise HTTPException(403, vs.suspended_sign_in_detail())
    if (not user or user.role.value != parsed[1] or user.status != UserStatus.active.value
            or parsed[3] != user.token_version):
        raise HTTPException(401, "Verification session expired. Sign in again")
    latest = _latest_login_otp(db, user)
    if latest is None or latest.id != parsed[2]:
        raise HTTPException(401, "Verification session expired. Sign in again")
    if latest.consumed_at and latest.attempts < settings.OTP_MAX_ATTEMPTS and latest.consumed_at < latest.expires_at:
        raise HTTPException(401, "Verification session expired. Sign in again")
    _check_resend_cooldown(latest)
    return _issue_login_otp(db, user, parsed[1])


@router.get("/me", response_model=UserOut)
def me(current_user: User = Depends(get_current_user)):
    return current_user


@router.post("/account/username", response_model=Token)
def change_username(
    payload: UsernameChangeRequest,
    request: Request,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    if not verify_password(payload.current_password, user.hashed_password):
        raise HTTPException(400, "Current password is incorrect")
    duplicate = db.execute(select(User.id).where(
        func.lower(User.username) == payload.username.lower(), User.id != user.id
    )).first()
    if duplicate:
        raise HTTPException(409, "That username is already in use")
    old_username = user.username
    user.username = payload.username
    try:
        db.flush()
    except IntegrityError:
        db.rollback()
        raise HTTPException(409, "That username is already in use")
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    db.query(UserSession).filter(
        UserSession.user_id == user.id,
        UserSession.revoked_at.is_(None),
    ).update({UserSession.revoked_at: now})
    token = create_user_session(db, user, request)
    db.add(AuditLog(user=old_username, action="username_changed", target=payload.username))
    db.commit()
    return Token.for_user(token, user)


@router.post("/account/password", response_model=MessageResponse)
def change_password_with_current_password(
    payload: CurrentPasswordChangeRequest,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    if not verify_password(payload.current_password, user.hashed_password):
        raise HTTPException(400, "Current password is incorrect")
    problems = password_problems(payload.new_password, username=user.username, email=user.email)
    if problems:
        raise HTTPException(422, "; ".join(problems))
    if verify_password(payload.new_password, user.hashed_password):
        raise HTTPException(400, "Choose a password you have not used for this account")
    user.hashed_password = get_password_hash(payload.new_password)
    user.token_version += 1
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    db.query(UserSession).filter(
        UserSession.user_id == user.id,
        UserSession.revoked_at.is_(None),
    ).update({UserSession.revoked_at: now})
    db.add(AuditLog(user=user.username, action="password_changed", target=None))
    db.commit()
    return MessageResponse(message="Password updated. Sign in again with your new password.")


@router.post("/logout", status_code=204)
def logout(current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    """Invalidates ALL tokens of this user (every device)."""
    current_user.token_version += 1
    db.query(UserSession).filter(
        UserSession.user_id == current_user.id,
        UserSession.revoked_at.is_(None),
    ).update({UserSession.revoked_at: datetime.now(timezone.utc).replace(tzinfo=None)})
    db.add(AuditLog(user=current_user.username, action="logout", target=None))
    db.commit()


@router.post("/password-change/request", response_model=MessageResponse)
def request_password_change(
    payload: PasswordChangeRequest,
    request: Request,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    if limiter.hit(f"password-change:{user.id}:{_ip(request)}", 600) > 5:
        raise _too_many(limiter.ttl(f"password-change:{user.id}:{_ip(request)}"))
    if payload.email != user.email.lower():
        raise HTTPException(400, "Enter the email address registered to this account")

    problems = password_problems(payload.new_password, username=user.username, email=user.email)
    if problems:
        raise HTTPException(422, "; ".join(problems))

    now = datetime.now(timezone.utc).replace(tzinfo=None)
    db.query(PasswordChangeChallenge).filter(
        PasswordChangeChallenge.user_id == user.id,
        PasswordChangeChallenge.consumed_at.is_(None),
    ).update({PasswordChangeChallenge.consumed_at: now})

    token = secrets.token_urlsafe(32)
    challenge = PasswordChangeChallenge(
        user_id=user.id,
        token_hash=_password_change_digest(token),
        password_hash=get_password_hash(payload.new_password),
        expires_at=now + timedelta(minutes=PASSWORD_CHANGE_CONFIRM_MINUTES),
    )
    db.add(challenge)
    db.flush()

    link = f"{settings.FRONTEND_URL.rstrip('/')}/account/password/confirm?token={token}"
    subject, text, body = delivery.password_change_confirmation_email(
        user.full_name or user.username, link,
    )
    try:
        delivery.send_email(user.email, subject, text, body)
        db.commit()
    except delivery.DeliveryError as exc:
        db.rollback()
        raise HTTPException(503, "Could not send the confirmation email. Try again later.") from exc

    db.add(AuditLog(user=user.username, action="password_change_requested", target=None))
    db.commit()
    return MessageResponse(message=f"A confirmation link was sent to {user.email}.")


@router.post("/password-change/confirm", response_model=MessageResponse)
def confirm_password_change(
    payload: PasswordChangeConfirm,
    request: Request,
    db: Session = Depends(get_db),
):
    if limiter.hit(f"password-change-confirm:{_ip(request)}", 600) > 20:
        raise _too_many(limiter.ttl(f"password-change-confirm:{_ip(request)}"))

    now = datetime.now(timezone.utc).replace(tzinfo=None)
    challenge = db.query(PasswordChangeChallenge).filter(
        PasswordChangeChallenge.token_hash == _password_change_digest(payload.token),
        PasswordChangeChallenge.consumed_at.is_(None),
        PasswordChangeChallenge.expires_at > now,
    ).with_for_update().first()
    if challenge is None:
        raise HTTPException(400, "This confirmation link is invalid, expired, or already used")

    user = db.query(User).filter(User.id == challenge.user_id).with_for_update().first()
    if user is None or user.status != UserStatus.active.value:
        db.rollback()
        raise HTTPException(400, "This confirmation link is invalid, expired, or already used")

    challenge.consumed_at = now
    user.hashed_password = challenge.password_hash
    user.token_version += 1
    db.query(UserSession).filter(
        UserSession.user_id == user.id,
        UserSession.revoked_at.is_(None),
    ).update({UserSession.revoked_at: now})
    db.add(AuditLog(user=user.username, action="password_changed", target=None))
    db.commit()

    try:
        subject, text, body = delivery.password_changed_email(user.full_name or user.username)
        delivery.send_email(user.email, subject, text, body)
    except delivery.DeliveryError:
        log.exception("Password changed but confirmation notice could not be sent for user %s", user.id)

    return MessageResponse(message="Your password was changed. Sign in again with the new password.")


@router.get("/sessions", response_model=List[AccountSessionOut])
def list_sessions(
    user: User = Depends(get_current_user),
    session_id: Optional[str] = Depends(get_access_session_id),
    db: Session = Depends(get_db),
):
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    sessions = db.query(UserSession).filter(
        UserSession.user_id == user.id,
        UserSession.revoked_at.is_(None),
        UserSession.expires_at > now,
    ).order_by(UserSession.created_at.desc()).all()
    return [AccountSessionOut(
        id=row.id,
        user_agent=row.user_agent,
        ip_address=row.ip_address,
        created_at=row.created_at,
        expires_at=row.expires_at,
        current=row.id == session_id,
    ) for row in sessions]


@router.delete("/sessions/{session_id}", response_model=MessageResponse)
def revoke_session(
    session_id: str,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    session = db.query(UserSession).filter(
        UserSession.id == session_id,
        UserSession.user_id == user.id,
        UserSession.revoked_at.is_(None),
    ).first()
    if session is None:
        raise HTTPException(404, "Sign-in session not found")
    session.revoked_at = datetime.now(timezone.utc).replace(tzinfo=None)
    db.add(AuditLog(user=user.username, action="session_revoked", target=session_id[:8]))
    db.commit()
    return MessageResponse(message="Sign-in session revoked")


# ---------- verification ----------
@router.get("/verification-status", response_model=VerificationStatus)
def verification_status(user: User = Depends(get_verifying_user)):
    return _status_view(user)


@router.post("/verify-email-link", response_model=VerifyResult)
def verify_email_link(payload: TokenRequest, request: Request, db: Session = Depends(get_db)):
    if limiter.hit(f"verify:ip:{_ip(request)}", 600) > 20:
        raise _too_many()
    ch = vs.consume_link(db, vs.EMAIL_LINK, payload.token)
    if ch is None:
        raise HTTPException(400, "This link is invalid, expired or already used")
    user = vs.mark_verified(db, ch.user_id, "email")
    vs.invalidate_active(db, user.id, vs.EMAIL_OTP)
    db.commit()
    return VerifyResult(verified=True, next_step=_next_step(user), message="Email verified")


@router.post("/verify-email-otp", response_model=VerifyResult)
def verify_email_otp(payload: OtpRequest, request: Request,
                     user: User = Depends(get_verifying_user), db: Session = Depends(get_db)):
    if limiter.hit(f"verify:ip:{_ip(request)}", 600) > 30:
        raise _too_many()
    if user.email_verified_at:
        raise HTTPException(409, "Email is already verified")
    result = vs.verify_otp(db, user.id, vs.EMAIL_OTP, payload.code)
    if result is not vs.OtpResult.ok:
        msg = {vs.OtpResult.invalid: "Incorrect code",
               vs.OtpResult.expired: "Code expired or not found. Request a new one",
               vs.OtpResult.locked: "Too many wrong attempts. Request a new code"}[result]
        raise HTTPException(400, msg)
    user = vs.mark_verified(db, user.id, "email")
    vs.invalidate_active(db, user.id, vs.EMAIL_LINK)
    db.commit()
    return VerifyResult(verified=True, next_step=_next_step(user), message="Email verified")


@router.post("/resend-email", response_model=MessageResponse)
def resend_email(user: User = Depends(get_verifying_user), db: Session = Depends(get_db)):
    if user.email_verified_at:
        raise HTTPException(409, "Email is already verified")
    cd = f"cd:email:{user.id}"
    if limiter.hit(f"resend:email:{user.id}", 3600) > 5:
        raise _too_many(limiter.ttl(f"resend:email:{user.id}"))
    if not limiter.acquire(cd, settings.OTP_RESEND_COOLDOWN_SECONDS):
        raise _too_many(limiter.ttl(cd))
    try:
        _issue_and_send_email(db, user)
        db.commit()
    except delivery.DeliveryError:
        db.rollback()
        limiter.release(cd)
        raise HTTPException(503, "Could not send the email. Please try again later")
    return MessageResponse(message="Verification email sent")


# ---------- password reset ----------
def _send_reset_email(name: str, to: str, token: str) -> None:
    try:
        link = f"{settings.FRONTEND_URL}/reset-password?token={token}"
        subject, text, body = delivery.reset_email(name, link)
        delivery.send_email(to, subject, text, body)
    except delivery.DeliveryError:
        log.error("Password-reset email could not be delivered")


@router.post("/forgot-password", response_model=MessageResponse)
def forgot_password(payload: ForgotPasswordRequest, request: Request,
                    background: BackgroundTasks, db: Session = Depends(get_db)):
    generic = MessageResponse(message="If an account exists for that email, a reset link has been sent.")
    if limiter.hit(f"forgot:ip:{_ip(request)}", 3600) > 10:
        raise _too_many()
    user = db.execute(
        select(User).where(func.lower(User.email) == payload.email.lower())
    ).scalar_one_or_none()
    if (user and user.status not in (UserStatus.disabled.value, UserStatus.deleted.value)
            and limiter.acquire(f"cd:reset:{user.id}", settings.OTP_RESEND_COOLDOWN_SECONDS)):
        user = _lock_login_user(db, user.id)
        if user and user.status not in (UserStatus.disabled.value, UserStatus.deleted.value):
            token = vs.issue_link_token(db, user, vs.PASSWORD_RESET, settings.RESET_TOKEN_TTL_MINUTES,
                                        user.email, replace_existing=False)
            recipient = (user.full_name or user.username, user.email)
            db.commit()
            background.add_task(_send_reset_email, *recipient, token)
    return generic


@router.post("/validate-reset-token", response_model=TokenValidity)
def validate_reset_token(payload: TokenRequest, request: Request, db: Session = Depends(get_db)):
    if limiter.hit(f"verify:ip:{_ip(request)}", 600) > 30:
        raise _too_many()
    return TokenValidity(valid=vs.peek_link(db, vs.PASSWORD_RESET, payload.token) is not None)


def _consume_account_recovery(db: Session, token: str) -> User:
    link = vs.peek_link(db, vs.PASSWORD_RESET, token)
    error = HTTPException(400, "This link is invalid, expired, or already used")
    if link is None:
        raise error
    # Lock the account before locking a particular link. Concurrent matches
    # for different links must serialize before either can invalidate the rest.
    user = _lock_login_user(db, link.user_id)
    if (user is None or user.status in (UserStatus.disabled.value, UserStatus.deleted.value)
            or vs.consume_link(db, vs.PASSWORD_RESET, token) is None):
        raise error
    return user


@router.post("/login/recovery", response_model=LoginRecovery, responses=LOGIN_RATE_RESPONSE)
def recover_login(payload: TokenRequest, request: Request, response: Response, db: Session = Depends(get_db)):
    """Exchange an emailed recovery link for temporary access to password and OTP sign-in."""
    user = _consume_account_recovery(db, payload.token)
    if user.role not in {UserRole.user, UserRole.admin} or user.status != UserStatus.active.value:
        raise HTTPException(400, "This link cannot be used for sign-in recovery")
    vs.invalidate_active(db, user.id, vs.PASSWORD_RESET)
    db.add(AuditLog(user=user.username, action="login_recovery_verified", target=None))
    result = LoginRecovery(portal=user.role.value)
    _set_login_recovery(response, request, user)
    db.commit()
    return result


@router.post("/reset-password", response_model=MessageResponse)
def reset_password(payload: ResetPasswordRequest, request: Request, response: Response,
                   db: Session = Depends(get_db)):
    if limiter.hit(f"verify:ip:{_ip(request)}", 600) > 30:
        raise _too_many()
    user = _consume_account_recovery(db, payload.token)
    problems = password_problems(payload.new_password, username=user.username, email=user.email)
    if problems:
        db.rollback()                              # un-consumes the token so the user can retry
        raise HTTPException(422, detail="; ".join(problems))
    user.hashed_password = get_password_hash(payload.new_password)
    user.token_version += 1                        # every old session / token dies now
    vs.invalidate_active(db, user.id, vs.PASSWORD_RESET)
    vs.invalidate_active(db, user.id, vs.LOGIN_OTP)
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    db.query(UserSession).filter(
        UserSession.user_id == user.id,
        UserSession.revoked_at.is_(None),
    ).update({UserSession.revoked_at: now})
    db.query(PasswordChangeChallenge).filter(
        PasswordChangeChallenge.user_id == user.id,
        PasswordChangeChallenge.consumed_at.is_(None),
    ).update({PasswordChangeChallenge.consumed_at: now})
    db.add(AuditLog(user=user.username, action="password_reset", target=None))
    risk.reset(db, risk.account_key("", user.id), _ip(request), user.username, user.email)
    _set_login_recovery(response, request, user)
    db.commit()
    return MessageResponse(message="Password updated. You can now log in.")

# ---------- admin approval ----------
def _locked_user_or_404(db: Session, user_id: int) -> User:
    user = db.execute(
        select(User).where(User.id == user_id).with_for_update()
    ).scalar_one_or_none()
    if user is None or user.status == UserStatus.deleted.value:
        raise HTTPException(404, "User not found")
    return user


@router.get("/admin/pending-users", response_model=List[PendingUserOut])
def pending_users(admin: User = Depends(require_admin), db: Session = Depends(get_db)):
    return db.execute(
        select(User).where(User.status == UserStatus.awaiting_approval.value)
        .order_by(User.created_at)
    ).scalars().all()


@router.get("/admin/users", response_model=List[AdminUserOut])
def admin_users(admin: User = Depends(require_admin), db: Session = Depends(get_db)):
    return db.scalars(select(User).where(User.status != UserStatus.deleted.value)
                      .order_by(User.created_at.desc(), User.id.desc())).all()


@router.get("/admin/audit-log")
def admin_audit_log(admin: User = Depends(require_admin), db: Session = Depends(get_db)):
    rows = db.execute(select(AuditLog).order_by(AuditLog.timestamp.desc(), AuditLog.id.desc()).limit(50)).scalars().all()
    return [{"id": row.id, "user": row.user, "action": row.action,
             "target": row.target, "timestamp": row.timestamp} for row in rows]


def _audit_filters(
    time_range: TimeRange = "24h",
    date_from: datetime | None = None,
    date_to: datetime | None = None,
    module: str = Query("", max_length=80),
    status: str = Query("", max_length=30),
    search: str = Query("", max_length=200),
):
    def utc(value):
        return value.astimezone(timezone.utc).replace(tzinfo=None) if value and value.tzinfo else value
    return admin_audit.audit_query(range_start(time_range), utc(date_from), utc(date_to), module, status, search.strip())


@router.get("/admin/audit-log/page")
def admin_audit_page(
    skip: int = Query(0, ge=0),
    limit: int = Query(50, ge=1, le=100),
    query=Depends(_audit_filters),
    _: User = Depends(require_admin),
    db: Session = Depends(get_db),
):
    order = (AuditLog.timestamp.desc().nulls_last(), AuditLog.id.desc())
    rows = db.scalars(query.order_by(*order).offset(skip).limit(limit + 1)).all()
    authentication = db.scalars(query.where(AuditLog.action.in_([
        key for key, item in admin_audit.ACTIONS.items() if item[1] == "Authentication"
    ])).order_by(*order).limit(8)).all()
    return {"events": [admin_audit.describe(row) for row in rows[:limit]],
            "authentication": [admin_audit.describe(row) for row in authentication],
            "has_more": len(rows) > limit, "modules": admin_audit.MODULES}


@router.get("/admin/audit-log/export")
def admin_audit_export(
    format: Literal["csv", "print"] = "csv",
    query=Depends(_audit_filters),
    _: User = Depends(require_admin),
    db: Session = Depends(get_db),
):
    rows = db.scalars(query.order_by(AuditLog.timestamp.desc().nulls_last(), AuditLog.id.desc())
                     .execution_options(yield_per=500))
    body = admin_audit.export_audit(rows, format)
    return Response(body, media_type="text/csv" if format == "csv" else "text/html",
                    headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"})


@router.post("/admin/users", response_model=AdminUserOut, status_code=201)
def create_admin_account(
    payload: AdminCreateRequest,
    admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
):
    duplicate = db.execute(select(User.id).where(or_(
        func.lower(User.username) == payload.username.lower(),
        func.lower(User.email) == payload.email.lower(),
    )).limit(1)).first()
    if duplicate:
        raise HTTPException(409, "An account with this username or email already exists")
    account = User(
        username=payload.username,
        email=payload.email.lower(),
        hashed_password=get_password_hash(payload.password),
        role=UserRole.admin,
        status=UserStatus.active.value,
        email_verified_at=datetime.now(timezone.utc).replace(tzinfo=None),
    )
    db.add(account)
    try:
        db.flush()
    except IntegrityError:
        db.rollback()
        raise HTTPException(409, "An account with this username or email already exists")
    db.add(AuditLog(user=admin.username, action="admin_account_created", target=account.username))
    db.commit()
    db.refresh(account)
    return account


def _revoke_managed_sessions(db: Session, account: User) -> None:
    account.token_version += 1
    db.query(UserSession).filter(
        UserSession.user_id == account.id,
        UserSession.revoked_at.is_(None),
    ).update({UserSession.revoked_at: vs.utcnow()})


@router.delete("/admin/users/{user_id}", status_code=204)
def delete_managed_user(user_id: int, admin: User = Depends(require_admin), db: Session = Depends(get_db)):
    account = _locked_user_or_404(db, user_id)
    if account.role == UserRole.admin:
        raise HTTPException(409, "Admin accounts cannot be deleted through user management")
    account.status = UserStatus.deleted.value
    _revoke_managed_sessions(db, account)
    db.add(AuditLog(user=admin.username, action="user_deleted", target=account.username))
    db.commit()


@router.post("/admin/users/{user_id}/status", response_model=MessageResponse)
def set_managed_user_status(
    user_id: int,
    status: str,
    admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
):
    account = _locked_user_or_404(db, user_id)
    if account.role == UserRole.admin:
        raise HTTPException(409, "Admin accounts cannot be suspended through user management")
    if status not in (UserStatus.active.value, UserStatus.disabled.value):
        raise HTTPException(422, "Status must be active or disabled")
    if status == UserStatus.active.value and not account.email_verified_at:
        raise HTTPException(409, "The account must verify its email before activation")
    if account.status in (UserStatus.awaiting_approval.value, UserStatus.pending.value, UserStatus.rejected.value):
        raise HTTPException(409, "Use the approval controls for pending or rejected accounts")
    if account.status == status:
        return MessageResponse(message=f"{account.username} is already {'suspended' if status == UserStatus.disabled.value else 'active'}")
    account.status = status
    _revoke_managed_sessions(db, account)
    vs.invalidate_active(db, account.id, vs.LOGIN_OTP)
    if status == UserStatus.active.value:
        # Discard pre-suspension OAuth exchanges before the account can sign in again.
        vs.invalidate_active(db, account.id, vs.OAUTH_EXCHANGE)
    db.add(AuditLog(user=admin.username, action=f"user_{status}", target=account.username))
    db.commit()
    return MessageResponse(message=f"{account.username} {'suspended' if status == UserStatus.disabled.value else 'reactivated'}")


@router.get("/admin/analyst-user-candidates", response_model=List[AnalystRoleCandidateOut])
def analyst_user_candidates(admin: User = Depends(require_admin), db: Session = Depends(get_db)):
    """Verified active analyst-role accounts for explicit admin review."""
    return db.execute(
        select(User).where(
            User.role == UserRole.analyst,
            User.status == UserStatus.active.value,
            User.email_verified_at.isnot(None),
        ).order_by(User.created_at)
    ).scalars().all()


@router.post("/admin/users/{user_id}/convert-to-user", response_model=MessageResponse)
def convert_verified_analyst_to_user(
    user_id: int,
    admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
):
    """Convert one reviewed verified account; never bulk-convert analyst roles."""
    user = _locked_user_or_404(db, user_id)
    if (user.role != UserRole.analyst or user.status != UserStatus.active.value
            or not user.email_verified_at):
        raise HTTPException(409, "Only active, email-verified analyst accounts can be converted")

    user.role = UserRole.user
    user.token_version += 1
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    db.query(UserSession).filter(
        UserSession.user_id == user.id,
        UserSession.revoked_at.is_(None),
    ).update({UserSession.revoked_at: now})
    db.add(AuditLog(
        user=admin.username,
        action="analyst_converted_to_user",
        target=user.username,
    ))
    db.commit()
    return MessageResponse(message=f"{user.username} converted to a regular user")


@router.post("/admin/users/{user_id}/approve", response_model=MessageResponse)
def approve_user(user_id: int, admin: User = Depends(require_admin),
                 db: Session = Depends(get_db)):
    user = _locked_user_or_404(db, user_id)
    if user.status != UserStatus.awaiting_approval.value:
        raise HTTPException(409, "Only users awaiting approval can be approved")
    if not user.email_verified_at:
        raise HTTPException(409, "User has not completed verification")
    user.status = UserStatus.active.value
    db.add(AuditLog(user=admin.username, action="user_approved", target=user.username))
    db.commit()
    return MessageResponse(message=f"{user.username} approved")

@router.post("/admin/users/{user_id}/reject", response_model=MessageResponse)
def reject_user(user_id: int, admin: User = Depends(require_admin),
                db: Session = Depends(get_db)):
    user = _locked_user_or_404(db, user_id)
    if user.status not in (UserStatus.awaiting_approval.value, UserStatus.pending.value):
        raise HTTPException(409, "Only pending users can be rejected")
    user.status = UserStatus.rejected.value
    user.token_version += 1
    db.add(AuditLog(user=admin.username, action="user_rejected", target=user.username))
    db.commit()
    return MessageResponse(message=f"{user.username} rejected")

# ---------- register page: prove the email BEFORE the account exists ----------
def _otp_error(result: vs.OtpResult) -> HTTPException:
    msg = {vs.OtpResult.invalid: "Incorrect code",
           vs.OtpResult.expired: "Code expired or not found. Request a new one",
           vs.OtpResult.locked: "Too many wrong attempts. Request a new code"}[result]
    return HTTPException(400, msg)


@router.post("/register/send-email-code", response_model=MessageResponse)
def send_signup_email_code(payload: EmailRequest, request: Request, db: Session = Depends(get_db)):
    email = payload.email
    if limiter.hit(f"signup:code:ip:{_ip(request)}", 3600) > 10:
        raise _too_many(limiter.ttl(f"signup:code:ip:{_ip(request)}"))
    if limiter.hit(f"signup:code:email:{email}", 3600) > 5:
        raise _too_many(limiter.ttl(f"signup:code:email:{email}"))

    if db.execute(select(User.id).where(func.lower(User.email) == email)).first():
        raise HTTPException(409, "An account with this email already exists. Sign in instead")

    cd = f"cd:signup:{email}"
    if not limiter.acquire(cd, settings.OTP_RESEND_COOLDOWN_SECONDS):
        raise _too_many(limiter.ttl(cd))
    try:
        code = vs.issue_signup_code(db, email)
        subject, text, body = delivery.signup_code_email(code)
        delivery.send_email(email, subject, text, body)
        db.commit()
    except delivery.DeliveryError:
        db.rollback()
        limiter.release(cd)
        raise HTTPException(503, "Could not send the email. Please try again later")
    return MessageResponse(message="Verification code sent")


@router.post("/register/verify-email-code", response_model=EmailProofResponse)
def verify_signup_email_code(payload: SignupCodeVerify, request: Request,
                             db: Session = Depends(get_db)):
    if limiter.hit(f"verify:ip:{_ip(request)}", 600) > 30:
        raise _too_many()
    result = vs.verify_signup_code(db, payload.email, payload.code)
    if result is not vs.OtpResult.ok:
        raise _otp_error(result)
    proof = vs.create_email_proof(payload.email)
    db.commit()
    return EmailProofResponse(email_proof=proof, expires_in=vs.EMAIL_PROOF_MINUTES * 60)


@router.get("/options", response_model=AuthOptions)
def auth_options():
    """Which sign-in methods the UI may show. Contains no secrets."""
    return AuthOptions(google=oa.is_configured("google"), github=oa.is_configured("github"))
