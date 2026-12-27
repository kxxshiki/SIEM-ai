"""Index the device entity used by PostgreSQL graph correlation."""
from alembic import op
import sqlalchemy as sa

revision = "20261227_01"
down_revision = "20261224_01"
branch_labels = None
depends_on = None


def upgrade():
    connection = op.get_bind()
    indexes = sa.inspect(connection).get_indexes("log_entries")
    existing = next((item for item in indexes if item["name"] == "ix_log_entries_device"), None)
    if existing and existing.get("column_names") != ["device"]:
        raise RuntimeError("ix_log_entries_device exists with an incompatible definition")
    invalid = connection.scalar(sa.text("""
        SELECT EXISTS (
            SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
            JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = current_schema()
              AND c.relname = 'ix_log_entries_device' AND NOT i.indisvalid
        )
    """))
    if invalid:
        raise RuntimeError("ix_log_entries_device is invalid from an interrupted build; review before retrying")
    if existing:
        return
    # A concurrent build keeps writes available on populated Neon databases.
    with op.get_context().autocommit_block():
        op.execute(
            "CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_log_entries_device "
            "ON log_entries (device)"
        )


def downgrade():
    raise RuntimeError("This performance index migration is forward-only; restore a reviewed backup to reverse it")
