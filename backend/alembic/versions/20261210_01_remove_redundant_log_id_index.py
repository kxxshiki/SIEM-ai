"""Reclaim the secondary log ID index covered by the primary key."""

from alembic import op
from sqlalchemy import text

revision = "20261210_01"
down_revision = "20261209_04"
branch_labels = None
depends_on = None


def upgrade():
    with op.get_context().autocommit_block():
        redundant = op.get_bind().execute(text("""
            SELECT 1 FROM pg_index duplicate JOIN pg_index primary_index
              ON primary_index.indrelid = duplicate.indrelid
            JOIN pg_class a ON a.oid = duplicate.indexrelid
            JOIN pg_class b ON b.oid = primary_index.indexrelid
            WHERE duplicate.indexrelid = to_regclass('public.ix_log_entries_id')
              AND duplicate.indrelid = to_regclass('public.log_entries')
              AND primary_index.indisprimary AND primary_index.indisvalid
              AND NOT duplicate.indisunique AND duplicate.indkey = primary_index.indkey
              AND duplicate.indclass = primary_index.indclass
              AND duplicate.indcollation = primary_index.indcollation
              AND duplicate.indoption = primary_index.indoption AND a.relam = b.relam
              AND duplicate.indpred IS NULL AND duplicate.indexprs IS NULL
        """)).scalar()
        if redundant:
            op.execute("DROP INDEX CONCURRENTLY IF EXISTS public.ix_log_entries_id")


def downgrade():
    with op.get_context().autocommit_block():
        op.execute("CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_log_entries_id ON public.log_entries (id)")
