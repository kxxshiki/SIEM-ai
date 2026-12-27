import logging
from datetime import datetime
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.openapi.utils import get_openapi
from starlette.concurrency import run_in_threadpool
from starlette.responses import JSONResponse
from sqlalchemy.exc import SQLAlchemyError

# Keep service output useful in local development: state changes and errors are
# visible, while request access logs, SQL chatter, and retry polling stay quiet.
class _UvicornLifecycleFilter(logging.Filter):
    def filter(self, record):
        if record.levelno >= logging.WARNING:
            return True
        return any(phrase in record.getMessage() for phrase in (
            "Application startup complete", "Uvicorn running on", "Shutting down",
            "Application shutdown complete", "Finished server process",
        ))


logging.basicConfig(
    level=logging.ERROR,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logging.getLogger().setLevel(logging.ERROR)
logging.getLogger("siem.startup").setLevel(logging.INFO)
logging.getLogger("siem.startup").addFilter(
    lambda record: record.levelno < logging.WARNING or record.levelno >= logging.ERROR
)
logging.getLogger("siem.database").setLevel(logging.INFO)
logging.getLogger("siem.graph").setLevel(logging.ERROR)
logging.getLogger("siem.graph.connection").setLevel(logging.INFO)
_uvicorn_error = logging.getLogger("uvicorn.error")
_uvicorn_error.setLevel(logging.INFO)
_uvicorn_error.addFilter(_UvicornLifecycleFilter())
for _quiet_logger in (
    "uvicorn.access", "sqlalchemy.engine", "sqlalchemy.pool",
    "neo4j.notifications", "httpx", "httpcore", "watchfiles",
):
    logging.getLogger(_quiet_logger).setLevel(logging.ERROR)

from app.db.postgres import engine, SessionLocal
from app.config import settings
from app.core.password_policy import password_problems

# Import models so SQLAlchemy metadata and Alembic see the complete schema.
from app.ml.models.user import User, UserRole, UserStatus
from app.ml.models.audit_log import AuditLog
from app.models.log_entry import LogEntry
from app.models.alert import Alert
from app.models.mitre_technique import MitreTechnique
from app.models.graph_sync_outbox import GraphSyncOutbox
from app.models.correlation_incident import CorrelationIncident, CorrelationIncidentEvidence

from app.api.v1 import auth, logs, alerts, ml, mitre, graph, oauth, dashboard
from app.core.security import get_password_hash
from app.services import mitre_mapping_service
from app.services import graph_sync_worker
from app.services import login_protection
from app.services import investigation_worker, upload_worker
from app.api.v1 import ai
from app.api.v1 import feedback
from app.api.v1 import admin_reports, detection_rules
from app.api.v1 import notifications


app = FastAPI(
    title="Next-Gen SIEM API",
    version="0.2.0",
    description=(
        "To authorize in Swagger UI, execute the user or admin login operation, "
        "then execute its /verify operation with the emailed code and X-Login-Challenge. "
        "Paste the returned access_token into Authorize."
    ),
)

LOGIN_REQUEST_PHASES = {
    "/api/v1/auth/login": "password",
    "/api/v1/auth/admin/login": "password",
    "/api/v1/auth/login/verify": "verify",
    "/api/v1/auth/admin/login/verify": "verify",
    "/api/v1/auth/login/resend": "resend",
    "/api/v1/auth/login/recovery": "recovery",
}


def _limit_login_request(ip: str, phase: str) -> None:
    with SessionLocal() as db:
        login_protection.request_limit(db, ip, phase)


@app.middleware("http")
async def limit_login_requests(request: Request, call_next):
    phase = LOGIN_REQUEST_PHASES.get(request.url.path.rstrip("/"))
    if request.method == "POST" and phase:
        ip = request.client.host if request.client else "unknown"
        try:
            await run_in_threadpool(_limit_login_request, ip, phase)
        except HTTPException as exc:
            return JSONResponse({"detail": exc.detail}, status_code=exc.status_code, headers=exc.headers)
    return await call_next(request)


# CORS Configuration
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins_list,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["Retry-After"],
)


# API Routers
app.include_router(auth.router, prefix="/api/v1")
app.include_router(oauth.router, prefix="/api/v1")
app.include_router(logs.router, prefix="/api/v1")
app.include_router(alerts.router, prefix="/api/v1")
app.include_router(dashboard.router, prefix="/api/v1")
app.include_router(ml.router, prefix="/api/v1")
app.include_router(mitre.router, prefix="/api/v1")
app.include_router(graph.router, prefix="/api/v1")
app.include_router(ai.router, prefix="/api/v1")
app.include_router(feedback.router, prefix="/api/v1")
app.include_router(detection_rules.router, prefix="/api/v1")
app.include_router(admin_reports.router, prefix="/api/v1")
app.include_router(notifications.router, prefix="/api/v1")


def custom_openapi():
    """
    Generate the OpenAPI schema and normalize file-upload fields for Swagger UI.
    This changes documentation schema only; it does not alter upload processing.
    """
    if app.openapi_schema:
        return app.openapi_schema

    schema = get_openapi(
        title=app.title,
        version=app.version,
        description=app.description,
        routes=app.routes,
        openapi_version="3.0.3",
    )

    def fix_file_schema(node):
        if isinstance(node, dict):
            if (
                node.get("type") == "string"
                and node.get("contentMediaType") == "application/octet-stream"
            ):
                node.pop("contentMediaType", None)
                node["format"] = "binary"

            for value in node.values():
                fix_file_schema(value)

        elif isinstance(node, list):
            for item in node:
                fix_file_schema(item)

    fix_file_schema(schema)
    app.openapi_schema = schema
    return app.openapi_schema


app.openapi = custom_openapi


def ensure_default_admin(db):
    """Create the one-time initial admin only from explicitly configured credentials."""
    if db.query(User).filter(User.role == UserRole.admin).first() is not None:
        return False
    username = settings.ADMIN_USERNAME.strip()
    email = settings.ADMIN_EMAIL.strip()
    password = settings.ADMIN_PASSWORD
    if not settings.is_production and (not email or not password):
        logging.getLogger("siem.startup").info(
            "Initial admin bootstrap credentials are incomplete; skipping admin creation in development."
        )
        return False
    local_part, separator, domain = email.partition("@")
    valid_email = bool(
        separator
        and local_part
        and domain
        and "@" not in domain
        and "." in domain
        and not any(char.isspace() for char in email)
    )
    problems = password_problems(password, username=username, email=email)
    unsafe_production_identity = settings.is_production and (
        username.lower() == "admin" or domain.lower().endswith(("localhost", ".local"))
    )
    if not username or not valid_email or problems or unsafe_production_identity:
        raise RuntimeError(
            "First startup requires ADMIN_USERNAME, ADMIN_EMAIL, and ADMIN_PASSWORD "
            "in the environment; the password must satisfy the account policy. "
            "Production also requires a non-default username and public email domain."
        )

    username_taken = db.query(User).filter(User.username == username).first() is not None
    email_taken = db.query(User).filter(User.email == email).first() is not None
    if username_taken or email_taken:
        raise RuntimeError(
            "The configured first-admin identity conflicts with an existing account; "
            "choose a distinct ADMIN_USERNAME and ADMIN_EMAIL."
        )
    db.add(User(
        username=username,
        email=email,
        hashed_password=get_password_hash(password),
        role=UserRole.admin,
        status=UserStatus.active.value,
        email_verified_at=datetime.utcnow(),
    ))
    db.commit()
    return True


@app.on_event("startup")
def on_startup():
    """
    Initialize database tables, default users, and MITRE ATT&CK mappings.
    """

    # Verify the configured PostgreSQL endpoint before initialization and emit
    # one concise startup status rather than individual SQL statements.
    with engine.connect() as connection:
        connection.exec_driver_sql("SELECT 1")
    logging.getLogger("siem.database").info("PostgreSQL connected.")

    # Schema changes are applied explicitly by the deployment entrypoint with
    # Alembic. Startup never creates or mutates tables implicitly.
    if settings.is_production:
        from alembic.config import Config
        from alembic import command
        from sqlalchemy import inspect

        alembic_cfg = Config(str(Path(__file__).resolve().parents[1] / "alembic.ini"))
        alembic_cfg.set_main_option("sqlalchemy.url", settings.DATABASE_URL.replace("%", "%%"))
        if not inspect(engine).has_table("alembic_version"):
            raise RuntimeError("Database is not initialized; run the documented Alembic bootstrap before starting production")
        # Alembic's fileConfig disables existing loggers by default. Restore
        # their prior state even if the check fails, so Uvicorn can report a
        # complete startup exception and existing application logs survive.
        root_log_level = logging.root.level
        logger_states = [(logger, logger.disabled) for logger in list(logging.root.manager.loggerDict.values())
                         if isinstance(logger, logging.Logger)]
        try:
            command.check(alembic_cfg)
        finally:
            logging.root.setLevel(root_log_level)
            for logger, disabled in logger_states:
                logger.disabled = disabled

    db = SessionLocal()
    try:
        ensure_default_admin(db)
    except Exception:
        db.close()
        raise

    try:
        # Existing opt-in analyst seed remains available for development.
        if settings.SEED_DEFAULT_USERS:
            for username, password, role in (
                (settings.ANALYST_USERNAME, settings.ANALYST_PASSWORD, UserRole.analyst),
            ):
                if (
                    not username
                    or username.startswith("<")
                    or not password
                    or password.startswith("<")
                ):
                    logging.getLogger("siem.startup").warning(
                        "Skipping development staff seed: credentials are not configured"
                    )
                    continue
                existing = db.query(User).filter(User.username == username).first()
                if existing is None:
                    db.add(User(
                        username=username,
                        email=f"{username}@siem.local",
                        hashed_password=get_password_hash(password),
                        role=role,
                        status=UserStatus.active.value,
                        email_verified_at=datetime.utcnow(),
                    ))
            db.commit()

        # Seed the MITRE ATT&CK reference table and load the
        # in-memory mapping cache used by the Rule Engine and ML Engine.
        # This is idempotent, so it is safe to execute on every startup.
        mitre_mapping_service.seed_mitre_techniques(db)
    except Exception:
        logging.getLogger("siem.startup").exception(
            "Database startup seeding failed unexpectedly"
        )
        if settings.is_production:
            raise
    finally:
        db.close()

    if settings.GRAPH_BACKEND == "postgres":
        graph_sync_worker.start_postgres()
    else:
        graph_sync_worker.start()
    upload_worker.recover_queued()
    logging.getLogger("siem.startup").info("Backend ready.")


@app.on_event("shutdown")
def on_shutdown():
    upload_worker.stop()
    investigation_worker.stop()
    graph_sync_worker.stop()


@app.get("/")
def root():
    return {
        "message": "Next-Gen SIEM API is running"
    }

@app.get("/health")
def health():
    try:
        with engine.connect() as connection:
            connection.exec_driver_sql("SELECT 1")
    except SQLAlchemyError:
        raise HTTPException(status_code=503, detail="PostgreSQL unavailable")
    return {
        "status": "ok"
    }
