"""Add a durable outbox for PostgreSQL to Neo4j projection.

Revision ID: 20261205_01
Revises: 20261204_01
"""

from alembic import op
import sqlalchemy as sa


revision = "20261205_01"
down_revision = "20261204_01"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "graph_sync_outbox",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("sync_key", sa.String(length=80), nullable=False),
        sa.Column("log_id", sa.Integer(), sa.ForeignKey("log_entries.id", ondelete="CASCADE"), nullable=False),
        sa.Column("alert_id", sa.Integer(), sa.ForeignKey("alerts.id", ondelete="CASCADE"), nullable=True),
        sa.Column("status", sa.String(length=16), nullable=False, server_default="queued"),
        sa.Column("attempts", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("generation", sa.Integer(), nullable=False, server_default="1"),
        sa.Column("next_attempt_at", sa.DateTime(), nullable=False),
        sa.Column("locked_at", sa.DateTime(), nullable=True),
        sa.Column("synced_at", sa.DateTime(), nullable=True),
        sa.Column("last_error", sa.Text(), nullable=True),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.UniqueConstraint("sync_key", name="uq_graph_sync_outbox_sync_key"),
    )
    op.create_index("ix_graph_sync_outbox_pending", "graph_sync_outbox", ["status", "next_attempt_at"])


def downgrade():
    op.drop_index("ix_graph_sync_outbox_pending", table_name="graph_sync_outbox")
    op.drop_table("graph_sync_outbox")
