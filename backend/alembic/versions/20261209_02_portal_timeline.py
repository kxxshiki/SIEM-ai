"""Persist User Portal upload ownership and session attribution."""
from alembic import op
import sqlalchemy as sa

revision = "20261209_02"
down_revision = "20261209_01"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("uploads", sa.Column("owner_id", sa.Integer(), sa.ForeignKey("users.id")))
    op.add_column("uploads", sa.Column("session_id", sa.String(64)))
    op.execute("""
        UPDATE uploads AS u SET owner_id = f.user_id
        FROM upload_fingerprints AS f WHERE f.upload_id = u.id
    """)
    op.execute("""
        UPDATE uploads AS u SET owner_id = a.id
        FROM users AS a WHERE u.owner_id IS NULL AND u.username = a.username
        AND u.created_at >= a.created_at
        AND NOT EXISTS (
            SELECT 1 FROM audit_logs AS history
            WHERE history.action = 'username_changed' AND history.target = a.username
            AND history.timestamp > u.created_at
        )
    """)
    op.create_index("ix_uploads_owner_created", "uploads", ["owner_id", "created_at"])
    op.create_index("ix_uploads_owner_session", "uploads", ["owner_id", "session_id"])
    if sa.inspect(op.get_bind()).has_table("notifications"):
        op.add_column("notifications", sa.Column("popup_session_id", sa.String(64)))


def downgrade():
    if sa.inspect(op.get_bind()).has_table("notifications"):
        op.drop_column("notifications", "popup_session_id")
    op.drop_index("ix_uploads_owner_session", table_name="uploads")
    op.drop_index("ix_uploads_owner_created", table_name="uploads")
    op.drop_constraint("uploads_owner_id_fkey", "uploads", type_="foreignkey")
    op.drop_column("uploads", "session_id")
    op.drop_column("uploads", "owner_id")
