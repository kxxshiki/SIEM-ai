
from functools import lru_cache
from pathlib import Path
from typing import List, Literal
from urllib.parse import parse_qs, urlsplit

from pydantic import Field, SecretStr, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

INSECURE_SECRETS = {
    "change-this-secret-key",
    "change-this-to-a-long-random-string-before-deploying",
}


class Settings(BaseSettings):
    # Environment: "development" or "production"
    ENV: Literal["development", "production"] = "development"

    DATABASE_URL: str
    DATABASE_POOL_SIZE: int = 5
    DATABASE_MAX_OVERFLOW: int = 5

    # Neo4j remains the local/research default. PostgreSQL mode derives the
    # bounded graph view from authoritative SIEM records in this database.
    GRAPH_BACKEND: Literal["neo4j", "postgres"] = "neo4j"

    # A local Neo4j Desktop single-instance server is a direct Bolt endpoint.
    NEO4J_URI: str = "bolt://127.0.0.1:7687"
    NEO4J_USER: str = "neo4j"
    NEO4J_PASSWORD: str = ""
    NEO4J_CA_CERT: str = ""
    NEO4J_DATABASE: str = "neo4j"
    NEO4J_START_TASK: str = "SIEM-ai Neo4j Desktop DBMS"
    NEO4J_CONNECT_TIMEOUT_SECONDS: float = 12
    NEO4J_READINESS_TIMEOUT_SECONDS: float = 60
    NEO4J_QUERY_TIMEOUT_SECONDS: float = 60

    REDIS_ENABLED: bool = False
    REDIS_URL: str = "redis://localhost:6379/0"
    UPLOAD_STAGING_DIR: str = str(
        Path(__file__).resolve().parents[1] / ".siem_uploads"
    )
    UPLOAD_STAGING_MAX_BYTES: int = Field(default=2 * 1024**3, gt=0)
    UPLOAD_MIN_FREE_BYTES: int = Field(default=10 * 1024**3, ge=0)
    UPLOAD_ORPHAN_RETENTION_HOURS: int = Field(default=48, ge=24)
    POSTGRES_UPLOAD_BUDGET_BYTES: int = Field(default=4 * 1024**3, ge=0)
    POSTGRES_WAL_BUDGET_BYTES: int = Field(default=0, ge=0)
    NEO4J_DATA_DIRECTORY: str = ""
    NEO4J_PROJECTION_BUDGET_BYTES: int = Field(default=2 * 1024**3, gt=0)
    GRAPH_PROJECTION_RECEIPT_RETENTION_HOURS: int = Field(default=48, ge=0)
    GRAPH_DELETE_RECEIPT_RETENTION_DAYS: int = Field(default=0, ge=0)

    # JWT
    SECRET_KEY: str = "change-this-secret-key"
    ALGORITHM: str = "HS256"
    ACCESS_TOKEN_EXPIRE_MINUTES: int = 60

    # URLs and CORS
    FRONTEND_URL: str = "http://localhost:5173"
    BACKEND_URL: str = "http://localhost:8000"
    CORS_ORIGINS: str = "http://localhost:3000,http://localhost:5173"

    # One-time admin bootstrap values are consumed only when the database has no admin.
    SEED_DEFAULT_USERS: bool = False
    ADMIN_USERNAME: str = "admin"
    ADMIN_EMAIL: str = ""
    ADMIN_PASSWORD: str = ""
    ANALYST_USERNAME: str = "analyst"
    ANALYST_PASSWORD: str = ""

    # SMTP remains the default for existing local installations.
    EMAIL_PROVIDER: Literal["smtp", "brevo"] = "smtp"
    BREVO_API_KEY: SecretStr = SecretStr("")
    BREVO_FROM_EMAIL: str = ""

    # Email (SMTP)
    SMTP_HOST: str = ""
    SMTP_PORT: int = 587
    SMTP_USERNAME: str = ""
    SMTP_PASSWORD: str = ""
    SMTP_FROM: str = ""
    SMTP_FROM_EMAIL: str = ""
    SMTP_STARTTLS: bool = True

    # Dev only: print OTP to server console instead of sending email
    DEV_CONSOLE_DELIVERY: bool = False

    # Verification policy
    OTP_TTL_SECONDS: int = 300
    OTP_MAX_ATTEMPTS: int = 5
    OTP_RESEND_COOLDOWN_SECONDS: int = 60
    EMAIL_LINK_TTL_MINUTES: int = 60
    RESET_TOKEN_TTL_MINUTES: int = 30
    # Legacy flag retained for configuration compatibility; registration always requires approval.
    REQUIRE_ADMIN_APPROVAL: bool = True
    # OAuth (Google / GitHub). Leave a pair empty to disable that provider.
    GOOGLE_CLIENT_ID: str = ""
    GOOGLE_CLIENT_SECRET: str = ""
    GITHUB_CLIENT_ID: str = ""
    GITHUB_CLIENT_SECRET: str = ""
    OAUTH_STATE_TTL_SECONDS: int = 600

    # Rate limits (per window)
    LOGIN_FAILURE_LIMIT: int = Field(default=10, ge=2, le=100)
    LOGIN_FAILURE_WINDOW_SECONDS: int = Field(default=900, ge=1)
    LOGIN_THROTTLE_AFTER: int = Field(default=5, ge=1, le=99)
    LOGIN_THROTTLE_BASE_SECONDS: int = Field(default=1, ge=1)
    LOGIN_THROTTLE_MAX_SECONDS: int = Field(default=30, ge=1)
    LOGIN_RESTRICTION_SECONDS: int = Field(default=900, ge=1)
    LOGIN_SPRAY_DISTINCT_ACCOUNTS: int = Field(default=5, ge=2, le=100)
    LOGIN_DISTRIBUTED_DISTINCT_IPS: int = Field(default=5, ge=2, le=100)
    LOGIN_REQUEST_LIMIT: int = Field(default=120, ge=1)
    LOGIN_REQUEST_WINDOW_SECONDS: int = Field(default=60, ge=1)
    LOGIN_RECOVERY_SECONDS: int = Field(default=300, ge=1, le=900)

    # Data visibility scope
    # session = uploads made during the current sign-in
    # user    = all uploads belonging to the signed-in user
    # all     = everything in the database
    DATA_SCOPE: Literal["session", "user", "all"] = "session"

    # Dashboard summary cache duration, in seconds
    SUMMARY_CACHE_SECONDS: int = 30

    # Correlation thresholds operate on event timestamps and account/session scope.
    BRUTE_FORCE_THRESHOLD: int = Field(default=5, ge=2)
    BRUTE_FORCE_WINDOW_SECONDS: int = Field(default=300, ge=1)
    PORT_SCAN_THRESHOLD: int = Field(default=10, ge=2)
    PORT_SCAN_WINDOW_SECONDS: int = Field(default=120, ge=1)
    SYSLOG_DEFAULT_YEAR: int | None = Field(default=None, ge=1970, le=9999)

    AI_PROVIDER: Literal["gemini", "ollama"] = "gemini"
    GEMINI_API_KEY: SecretStr = SecretStr("")
    GEMINI_MODEL: str = Field(default="gemini-3.5-flash-lite", pattern=r"^gemini-[a-z0-9][a-z0-9.-]*-flash(?:-lite)?(?:-[a-z0-9][a-z0-9.-]*)?$")
    OLLAMA_MODEL: str = "qwen3:4b"
    AI_DAILY_REQUEST_LIMIT: int = Field(default=25, ge=1, le=100)

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    @property
    def is_production(self) -> bool:
        return self.ENV.lower() == "production"

    @property
    def cors_origins_list(self) -> List[str]:
        configured = [
            origin.strip()
            for origin in self.CORS_ORIGINS.split(",")
            if origin.strip()
        ]
        if not self.is_production:
            configured.extend([
                "http://localhost:3000", "http://localhost:5173",
                "http://127.0.0.1:3000", "http://127.0.0.1:5173",
            ])
        return list(dict.fromkeys(configured))

    @model_validator(mode="after")
    def _enforce_production_safety(self):
        if self.LOGIN_THROTTLE_AFTER >= self.LOGIN_FAILURE_LIMIT:
            raise ValueError("LOGIN_THROTTLE_AFTER must be below LOGIN_FAILURE_LIMIT")
        if self.LOGIN_THROTTLE_BASE_SECONDS > self.LOGIN_THROTTLE_MAX_SECONDS:
            raise ValueError("LOGIN_THROTTLE_BASE_SECONDS must not exceed LOGIN_THROTTLE_MAX_SECONDS")
        if not self.is_production:
            return self

        problems = []

        if (
            self.SECRET_KEY in INSECURE_SECRETS
            or len(self.SECRET_KEY) < 32
        ):
            problems.append(
                "SECRET_KEY must be a random value of 32+ characters"
            )

        if not self.REDIS_ENABLED:
            problems.append(
                "REDIS_ENABLED must be true (needed for rate limiting)"
            )

        if self.DEV_CONSOLE_DELIVERY:
            problems.append("DEV_CONSOLE_DELIVERY must be false")

        if self.SEED_DEFAULT_USERS:
            problems.append("SEED_DEFAULT_USERS must be false")

        def endpoint(label: str, value: str, schemes: set[str], *, https_only: bool = False):
            try:
                parsed = urlsplit(value)
                hostname = (parsed.hostname or "").lower().rstrip(".")
            except ValueError:
                parsed, hostname = None, ""
            if (parsed is None or parsed.scheme.lower() not in schemes or not hostname
                    or hostname in {"localhost", "localhost.localdomain", "127.0.0.1", "::1"}
                    or hostname.endswith(".localhost") or hostname.endswith(".local")):
                problems.append(f"{label} must use a reachable non-local deployment endpoint")
                return None
            if https_only and parsed.scheme.lower() != "https":
                problems.append(f"{label} must use HTTPS")
            return parsed

        database = endpoint("DATABASE_URL", self.DATABASE_URL,
                            {"postgres", "postgresql", "postgresql+psycopg2", "postgresql+psycopg"})
        if database is not None:
            if not database.username or not database.password:
                problems.append("DATABASE_URL must use a managed database credential")
            if parse_qs(database.query).get("sslmode", [""])[0] != "verify-full":
                problems.append("DATABASE_URL must set sslmode=verify-full")

        redis = endpoint("REDIS_URL", self.REDIS_URL, {"rediss"})
        if redis is not None:
            if not redis.password:
                problems.append("REDIS_URL must include an authentication credential")
            redis_query = parse_qs(redis.query, keep_blank_values=True)
            if any(value.lower() != "required" for value in redis_query.get("ssl_cert_reqs", [])):
                problems.append("REDIS_URL must require a valid Redis server certificate")
            if any(value.lower() not in {"true", "1", "yes", "on"} for value in redis_query.get("ssl_check_hostname", [])):
                problems.append("REDIS_URL must verify the Redis server hostname")
        if self.GRAPH_BACKEND == "neo4j":
            endpoint("NEO4J_URI", self.NEO4J_URI, {"bolt+s", "neo4j+s"})
            if not self.NEO4J_USER or not self.NEO4J_PASSWORD:
                problems.append("NEO4J_USER and NEO4J_PASSWORD must be configured")

        endpoint("FRONTEND_URL", self.FRONTEND_URL, {"https"}, https_only=True)
        endpoint("BACKEND_URL", self.BACKEND_URL, {"https"}, https_only=True)
        origins = [origin.strip() for origin in self.CORS_ORIGINS.split(",") if origin.strip()]
        if not origins:
            problems.append("CORS_ORIGINS must include the deployed HTTPS portal origin")
        for origin in origins:
            endpoint("CORS_ORIGINS", origin, {"https"}, https_only=True)

        if self.AI_PROVIDER == "ollama":
            problems.append("AI_PROVIDER=ollama is a local-only provider and cannot be used in production")
        elif not self.GEMINI_API_KEY.get_secret_value():
            problems.append("GEMINI_API_KEY must be configured for production investigations")

        if problems:
            raise ValueError(
                "Unsafe production config: " + "; ".join(problems)
            )

        return self


@lru_cache
def get_settings() -> Settings:
    return Settings()


settings = get_settings()
