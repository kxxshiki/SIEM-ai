"""Index active graph projection jobs without locking out writers."""
from alembic import op

revision = "20261209_04"
down_revision = "20261209_03"
branch_labels = None
depends_on = None


def upgrade():
    with op.get_context().autocommit_block():
        op.execute("""
            CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_graph_sync_outbox_active_id
            ON graph_sync_outbox (id) WHERE status IN ('queued', 'retry', 'processing')
        """)


def downgrade():
    with op.get_context().autocommit_block():
        op.execute("DROP INDEX CONCURRENTLY IF EXISTS ix_graph_sync_outbox_active_id")
