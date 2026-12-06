"""Add upload references needed by the log management views.

Revision ID: 20261204_01
Revises: 20261203_01
"""

from alembic import op
import sqlalchemy as sa


revision = "20261204_01"
down_revision = "20261203_01"
branch_labels = None
depends_on = None


def upgrade():
    inspector = sa.inspect(op.get_bind())
    log_columns = {column["name"] for column in inspector.get_columns("log_entries")}
    if "upload_id" not in log_columns:
        op.add_column("log_entries", sa.Column("upload_id", sa.Integer(), nullable=True))

    foreign_keys = inspector.get_foreign_keys("log_entries")
    has_upload_fk = any(
        fk.get("constrained_columns") == ["upload_id"]
        and fk.get("referred_table") == "uploads"
        and fk.get("referred_columns") == ["id"]
        for fk in foreign_keys
    )
    if not has_upload_fk:
        op.create_foreign_key(
            "fk_log_entries_upload_id_uploads", "log_entries", "uploads",
            ["upload_id"], ["id"], ondelete="SET NULL",
        )

    indexes = inspector.get_indexes("log_entries")
    if not any(index.get("column_names") == ["upload_id"] for index in indexes):
        op.create_index("ix_log_entries_upload_id", "log_entries", ["upload_id"])

    upload_columns = {column["name"] for column in inspector.get_columns("uploads")}
    if "size_bytes" not in upload_columns:
        op.add_column("uploads", sa.Column("size_bytes", sa.Integer(), nullable=True))


def downgrade():
    op.drop_column("uploads", "size_bytes")
    op.drop_index("ix_log_entries_upload_id", table_name="log_entries")
    op.drop_constraint("fk_log_entries_upload_id_uploads", "log_entries", type_="foreignkey")
    op.drop_column("log_entries", "upload_id")
