"""Index alert evidence lookups and retain staff AI analysis runs."""

import sqlalchemy as sa
from alembic import op

revision = "20261208_02"
down_revision = "20261208_01"
branch_labels = None
depends_on = None

INDEXES = {
    "ix_alerts_mitre_time": "alerts (mitre_technique_fk, created_at DESC, id DESC) WHERE mitre_technique_fk IS NOT NULL",
    "ix_alerts_severity_lower": "alerts (lower(severity))",
    "ix_alerts_risk_recent": "alerts (risk_score DESC, id DESC)",
    "ix_alerts_analysis_history": "alerts ((coalesce(investigated_at, created_at)) DESC, id DESC) WHERE investigation_reason IS NOT NULL",
}


def upgrade():
    if not sa.inspect(op.get_bind()).has_table("analysis_runs"):
        op.create_table(
            "analysis_runs",
            sa.Column("id", sa.Integer(), primary_key=True),
            sa.Column("account_id", sa.Integer(), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
            sa.Column("alert_id", sa.Integer()),
            sa.Column("focus", sa.String(32), nullable=False),
            sa.Column("result", sa.JSON(), nullable=False),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        )
    with op.get_context().autocommit_block():
        op.execute("CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_analysis_runs_account_time ON analysis_runs (account_id, created_at, id)")
        for name, target in INDEXES.items():
            op.execute(f"CREATE INDEX CONCURRENTLY IF NOT EXISTS {name} ON {target}")


def downgrade():
    op.execute("""
        DO $$ BEGIN
            IF EXISTS (SELECT 1 FROM analysis_runs) THEN
                RAISE EXCEPTION 'Export or migrate saved AI runs before removing their table';
            END IF;
        END $$
    """)
    op.drop_table("analysis_runs")
    for name in INDEXES:
        op.execute(f"DROP INDEX IF EXISTS {name}")
