"""Index admin listing queries and support durable graph deletion."""

from alembic import op

revision = "20261208_01"
down_revision = "20261207_03"
branch_labels = None
depends_on = None

INDEXES = {
    "ix_audit_logs_time_id": "audit_logs (timestamp DESC NULLS LAST, id DESC)",
    "ix_audit_logs_action_time_id": "audit_logs (action, timestamp DESC NULLS LAST, id DESC)",
    "ix_log_entries_time_id": "log_entries (created_at DESC NULLS LAST, id DESC)",
    "ix_log_entries_event_time": "log_entries (COALESCE(timestamp, created_at))",
    "ix_log_entries_source_time": "log_entries (source, created_at DESC NULLS LAST, id DESC)",
    "ix_log_entries_severity_time": "log_entries (severity, created_at DESC NULLS LAST, id DESC)",
    "ix_alerts_created_id": "alerts (created_at DESC, id DESC)",
    "ix_graph_sync_outbox_deletion_batch": "graph_sync_outbox (deletion_batch)",
    "ix_graph_sync_outbox_log": "graph_sync_outbox (log_id)",
    "ix_graph_sync_outbox_alert": "graph_sync_outbox (alert_id)",
}


def upgrade():
    op.execute("ALTER TABLE graph_sync_outbox ALTER COLUMN log_id DROP NOT NULL")
    op.execute("ALTER TABLE graph_sync_outbox ADD COLUMN IF NOT EXISTS deletion_batch VARCHAR(32)")
    op.execute("ALTER TABLE graph_sync_outbox ADD COLUMN IF NOT EXISTS deletion JSON")
    with op.get_context().autocommit_block():
        for name, target in INDEXES.items():
            op.execute(f"CREATE INDEX CONCURRENTLY IF NOT EXISTS {name} ON {target}")


def downgrade():
    op.execute("""
        DO $$ BEGIN
            IF EXISTS (SELECT 1 FROM graph_sync_outbox WHERE deletion_batch IS NOT NULL AND status != 'synced') THEN
                RAISE EXCEPTION 'Finish queued Neo4j deletions before downgrading';
            END IF;
        END $$
    """)
    op.execute("DELETE FROM graph_sync_outbox WHERE deletion_batch IS NOT NULL")
    op.execute("ALTER TABLE graph_sync_outbox ALTER COLUMN log_id SET NOT NULL")
    for name in INDEXES:
        op.execute(f"DROP INDEX IF EXISTS {name}")
    op.execute("ALTER TABLE graph_sync_outbox DROP COLUMN deletion, DROP COLUMN deletion_batch")
