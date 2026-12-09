
from logging.config import fileConfig

from alembic import context
from sqlalchemy import engine_from_config, pool

from app.config import settings
from app.db.base import Base

# Register SQLAlchemy models so Alembic can discover their metadata.
from app.ml.models.user import User
from app.ml.models.audit_log import AuditLog

from app.models.alert import Alert
from app.models.analysis_run import AnalysisRun
from app.models.auth_challenge import AuthChallenge
from app.models.log_entry import LogEntry
from app.models.mitre_technique import MitreTechnique
from app.models.upload import Upload
from app.models.graph_sync_outbox import GraphSyncOutbox
from app.models.login_limit import LoginLimit
from app.models.feedback import Feedback, FeedbackHistory
from app.models.detection_rule import DetectionRule

# Import these models if these files/classes exist in your project.
# They were previously reported as existing tables by Alembic.
try:
    from app.models.auth_challenge import OTPLoginChallenge
except ImportError:
    OTPLoginChallenge = None

try:
    from app.models.auth_challenge import SignupEmailCode
except ImportError:
    SignupEmailCode = None

try:
    from app.models.oauth_identity import OAuthIdentity
except ImportError:
    OAuthIdentity = None


config = context.config

if config.config_file_name is not None:
    fileConfig(config.config_file_name)

config.set_main_option(
    "sqlalchemy.url",
    settings.DATABASE_URL.replace("%", "%%"),
)

target_metadata = Base.metadata


def run_migrations_offline():
    url = config.get_main_option("sqlalchemy.url")

    context.configure(
        url=url,
        target_metadata=target_metadata,
        literal_binds=True,
        dialect_opts={"paramstyle": "named"},
        compare_type=True,
    )

    with context.begin_transaction():
        context.run_migrations()


def run_migrations_online():
    connectable = engine_from_config(
        config.get_section(config.config_ini_section, {}),
        prefix="sqlalchemy.",
        poolclass=pool.NullPool,
    )

    with connectable.connect() as connection:
        context.configure(
            connection=connection,
            target_metadata=target_metadata,
            compare_type=True,
        )

        with context.begin_transaction():
            context.run_migrations()

    connectable.dispose()


if context.is_offline_mode():
    run_migrations_offline()
else:
    run_migrations_online()
