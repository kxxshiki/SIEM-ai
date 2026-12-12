"""Persist PostgreSQL cleanup work alongside graph deletion receipts."""

from alembic import op

revision = "20261212_01"
down_revision = "20261210_03"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("ALTER TABLE graph_sync_outbox ADD COLUMN IF NOT EXISTS postgres_deletion JSON")


def downgrade():
    op.execute("ALTER TABLE graph_sync_outbox DROP COLUMN IF EXISTS postgres_deletion")
