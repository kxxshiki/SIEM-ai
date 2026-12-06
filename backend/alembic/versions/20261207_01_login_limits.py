"""Shared adaptive authentication limits."""

from alembic import op
import sqlalchemy as sa


revision = "20261207_01"
down_revision = "20261206_01"
branch_labels = None
depends_on = None


def upgrade():
    if not op.get_context().as_sql and sa.inspect(op.get_bind()).has_table("login_limits"):
        return
    op.create_table(
        "login_limits",
        sa.Column("key", sa.String(160), primary_key=True),
        sa.Column("failures", sa.JSON(), nullable=False),
        sa.Column("peers", sa.JSON(), nullable=False),
        sa.Column("requests", sa.Integer(), nullable=False),
        sa.Column("until", sa.Float(), nullable=False),
        sa.Column("expires_at", sa.Float(), nullable=False),
    )
    op.create_index("ix_login_limits_expires_at", "login_limits", ["expires_at"])


def downgrade():
    op.drop_table("login_limits")
