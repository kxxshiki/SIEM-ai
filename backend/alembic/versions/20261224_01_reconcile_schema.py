"""Reconcile legacy installations with the current application schema."""
from alembic import op
import sqlalchemy as sa

revision = "20261224_01"
down_revision = "20261215_01"
branch_labels = None
depends_on = None


def upgrade():
    connection = op.get_bind()
    fks = [fk for fk in sa.inspect(connection).get_foreign_keys("alerts")
           if fk["constrained_columns"] == ["upload_id"]]
    if fks:
        if not any(fk["referred_table"] == "uploads" and fk["referred_columns"] == ["id"]
                   and fk.get("options", {}).get("ondelete", "").upper() == "SET NULL"
                   for fk in fks):
            raise RuntimeError("alerts.upload_id has an incompatible foreign key; reconcile it before upgrading")
    else:
        if connection.scalar(sa.text("""
            SELECT EXISTS (SELECT 1 FROM alerts a LEFT JOIN uploads u ON u.id = a.upload_id
                           WHERE a.upload_id IS NOT NULL AND u.id IS NULL)
        """)):
            raise RuntimeError("alerts contains orphaned upload references; reconcile them before upgrading")
        op.create_foreign_key("fk_alerts_upload_id_uploads", "alerts", "uploads",
                              ["upload_id"], ["id"], ondelete="SET NULL")

    names = ["ix_alerts_alert_type", "ix_alerts_ip_address", "ix_alerts_mitre_technique_fk",
             "ix_alerts_severity", "ix_alerts_status", "ix_graph_sync_outbox_next_attempt_at",
             "ix_uploads_created_at", "ix_uploads_status", "ix_log_entries_ip_created"]
    invalid = connection.execute(sa.text("""
        SELECT c.relname FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = current_schema() AND c.relname = ANY(:names) AND NOT i.indisvalid
    """), {"names": names}).scalars().all()
    if invalid:
        raise RuntimeError(f"Invalid indexes from an interrupted build require removal before retry: {invalid}")

    # Concurrent builds avoid blocking normal writes on populated installations.
    with op.get_context().autocommit_block():
        for name, table, column in (
            ("ix_alerts_alert_type", "alerts", "alert_type"),
            ("ix_alerts_ip_address", "alerts", "ip_address"),
            ("ix_alerts_mitre_technique_fk", "alerts", "mitre_technique_fk"),
            ("ix_alerts_severity", "alerts", "severity"),
            ("ix_alerts_status", "alerts", "status"),
            ("ix_graph_sync_outbox_next_attempt_at", "graph_sync_outbox", "next_attempt_at"),
            ("ix_uploads_created_at", "uploads", "created_at"),
            ("ix_uploads_status", "uploads", "status"),
        ):
            op.execute(f"CREATE INDEX CONCURRENTLY IF NOT EXISTS {name} ON {table} ({column})")
        op.execute("CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_log_entries_ip_created ON log_entries (ip_address, created_at)")


def downgrade():
    raise RuntimeError("This reconciliation cannot be safely reversed automatically; restore a backup")
