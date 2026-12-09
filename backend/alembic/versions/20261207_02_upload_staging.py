"""Store the staged payload location for queued uploads."""

from alembic import op
import sqlalchemy as sa

revision = "20261207_02"
down_revision = "20261207_01"
branch_labels = None
depends_on = None


def upgrade():
    columns = sa.inspect(op.get_bind()).get_columns("uploads")
    if not any(column["name"] == "staging_path" for column in columns):
        op.execute("ALTER TABLE uploads ADD COLUMN IF NOT EXISTS staging_path TEXT")


def downgrade():
    op.drop_column("uploads", "staging_path")
