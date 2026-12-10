"""Index alert log references used by PostgreSQL foreign-key checks."""

from alembic import op

revision = "20261210_03"
down_revision = "20261210_02"
branch_labels = None
depends_on = None


def upgrade():
    # PostgreSQL does not index the referencing side of a foreign key. Without
    # this index deleting a log upload scans alerts once for every log row.
    # Concurrent creation keeps normal ingestion and dashboard queries available.
    with op.get_context().autocommit_block():
        op.execute(
            "CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_alerts_log_id "
            "ON public.alerts (log_id)"
        )


def downgrade():
    with op.get_context().autocommit_block():
        op.execute("DROP INDEX CONCURRENTLY IF EXISTS public.ix_alerts_log_id")
