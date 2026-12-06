"""Prevent exact file replays from ingesting the same records twice."""

from alembic import op
import sqlalchemy as sa


revision = "20261206_01"
down_revision = "20261205_01"
branch_labels = None
depends_on = None


def upgrade():
    if not op.get_context().as_sql and sa.inspect(op.get_bind()).has_table("upload_fingerprints"):
        return  # Application startup may already have created the same table.
    op.create_table(
        "upload_fingerprints",
        sa.Column("user_id", sa.Integer(), sa.ForeignKey("users.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("format", sa.String(12), primary_key=True),
        sa.Column("digest", sa.String(64), primary_key=True),
        sa.Column("upload_id", sa.Integer(), sa.ForeignKey("uploads.id", ondelete="CASCADE"), nullable=False),
    )
    op.create_index("ix_upload_fingerprints_upload_id", "upload_fingerprints", ["upload_id"])


def downgrade():
    op.drop_table("upload_fingerprints")
