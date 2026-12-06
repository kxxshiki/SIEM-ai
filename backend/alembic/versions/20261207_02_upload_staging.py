"""Store the staged payload location for queued uploads."""

from alembic import op

revision = "20261207_02"
down_revision = "20261207_01"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("ALTER TABLE uploads ADD COLUMN IF NOT EXISTS staging_path TEXT")


def downgrade():
    op.drop_column("uploads", "staging_path")
