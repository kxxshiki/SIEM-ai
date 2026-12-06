"""Add processing state to log uploads.

Revision ID: 20261023_01
Revises: 20261017_01
"""

from alembic import op
import sqlalchemy as sa


revision = "20261023_01"
down_revision = "20261017_01"
branch_labels = None
depends_on = None


def upgrade():
    columns = {column["name"] for column in sa.inspect(op.get_bind()).get_columns("uploads")}
    if "logs_failed" not in columns:
        op.add_column("uploads", sa.Column("logs_failed", sa.Integer(), nullable=False, server_default="0"))
    if "status" not in columns:
        op.add_column("uploads", sa.Column("status", sa.String(length=20), nullable=False, server_default="completed"))
    if "error_message" not in columns:
        op.add_column("uploads", sa.Column("error_message", sa.Text(), nullable=True))


def downgrade():
    columns = {column["name"] for column in sa.inspect(op.get_bind()).get_columns("uploads")}
    for name in ("error_message", "status", "logs_failed"):
        if name in columns:
            op.drop_column("uploads", name)
