"""Create the custom detection rules table and activity index."""

from alembic import op
import sqlalchemy as sa

revision = "20261209_01"
down_revision = "20261208_02"
branch_labels = None
depends_on = None


def upgrade():
    if not sa.inspect(op.get_bind()).has_table("detection_rules"):
        op.create_table(
            "detection_rules",
            sa.Column("id", sa.Integer(), primary_key=True),
            sa.Column("title", sa.String(100), nullable=False),
            sa.Column("description", sa.Text(), nullable=False),
            sa.Column("category", sa.String(80), nullable=False),
            sa.Column("severity", sa.String(10), nullable=False),
            sa.Column("field", sa.String(20), nullable=False),
            sa.Column("value", sa.String(200), nullable=False),
            sa.Column("active", sa.Boolean(), nullable=False, server_default=sa.false()),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
            sa.Column("deleted_at", sa.DateTime(timezone=True)),
        )
    with op.get_context().autocommit_block():
        op.execute(
            "CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_alerts_rule_created "
            "ON alerts (rule_name, created_at DESC, id DESC)"
        )
        op.execute(
            "CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_feedback_created_id "
            "ON feedback (created_at DESC, id DESC)"
        )
        op.execute(
            "CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_audit_logs_rule_history "
            "ON audit_logs (target, timestamp DESC, id DESC) "
            "WHERE action IN ('rule_created', 'rule_modified', 'rule_activated', 'rule_deactivated', 'rule_deleted')"
        )


def downgrade():
    op.drop_index("ix_audit_logs_rule_history", table_name="audit_logs")
    op.drop_index("ix_feedback_created_id", table_name="feedback")
    op.drop_index("ix_alerts_rule_created", table_name="alerts")
    op.drop_table("detection_rules")
