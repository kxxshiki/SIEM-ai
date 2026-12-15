"""Add deduplicated correlation incidents and nullable detection confidence."""

from alembic import op
import sqlalchemy as sa

revision = "20261215_01"
down_revision = "20261212_01"
branch_labels = None
depends_on = None


def upgrade():
    op.alter_column("alerts", "confidence", existing_type=sa.Float(), nullable=True, server_default=None)
    op.create_table(
        "correlation_incidents",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("owner_id", sa.Integer(), sa.ForeignKey("users.id", ondelete="SET NULL"), nullable=True),
        sa.Column("session_id", sa.String(length=64), nullable=True),
        sa.Column("event_type", sa.String(length=40), nullable=False),
        sa.Column("source_ip", sa.String(length=100), nullable=False),
        sa.Column("first_seen", sa.DateTime(), nullable=False),
        sa.Column("last_seen", sa.DateTime(), nullable=False),
        sa.Column("event_count", sa.Integer(), nullable=False),
        sa.Column("threshold", sa.Integer(), nullable=False),
        sa.Column("window_seconds", sa.Integer(), nullable=False),
        sa.Column("alert_id", sa.Integer(), sa.ForeignKey("alerts.id", ondelete="SET NULL"), nullable=True),
        sa.Column("status", sa.String(length=20), nullable=False, server_default="active"),
        sa.Column("created_at", sa.DateTime(), nullable=False, server_default=sa.func.now()),
        sa.UniqueConstraint("alert_id", name="uq_correlation_incidents_alert"),
    )
    op.create_index("ix_correlation_incidents_owner_id", "correlation_incidents", ["owner_id"])
    op.create_index("ix_correlation_incidents_active", "correlation_incidents",
                    ["owner_id", "session_id", "event_type", "source_ip", "last_seen"])
    op.create_table(
        "correlation_incident_evidence",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("incident_id", sa.Integer(), sa.ForeignKey("correlation_incidents.id", ondelete="CASCADE"), nullable=False),
        sa.Column("log_id", sa.Integer(), sa.ForeignKey("log_entries.id", ondelete="CASCADE"), nullable=False),
        sa.Column("event_timestamp", sa.DateTime(), nullable=False),
        sa.UniqueConstraint("incident_id", "log_id", name="uq_incident_evidence_log"),
    )
    op.create_index("ix_incident_evidence_log", "correlation_incident_evidence", ["log_id"])


def downgrade():
    bind = op.get_bind()
    if bind.execute(sa.text("SELECT EXISTS (SELECT 1 FROM correlation_incidents)")).scalar():
        raise RuntimeError(
            "Correlation incidents contain data. Export and reconcile incident evidence before downgrade."
        )
    op.drop_index("ix_incident_evidence_log", table_name="correlation_incident_evidence")
    op.drop_table("correlation_incident_evidence")
    op.drop_index("ix_correlation_incidents_active", table_name="correlation_incidents")
    op.drop_index("ix_correlation_incidents_owner_id", table_name="correlation_incidents")
    op.drop_table("correlation_incidents")
    # Keep this column nullable: rule alerts created after upgrade legitimately
    # have no calibrated probability, and converting them would invent data.
