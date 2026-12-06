"""Store feedback submissions, review state, and history."""

from alembic import op
import sqlalchemy as sa

revision = "20261207_03"
down_revision = "20261207_02"
branch_labels = None
depends_on = None


def upgrade():
    if not sa.inspect(op.get_bind()).has_table("feedback"):
        op.create_table(
            "feedback",
            sa.Column("id", sa.Integer(), primary_key=True),
            sa.Column("user_id", sa.Integer(), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
            sa.Column("username", sa.String(80), nullable=False),
            sa.Column("email", sa.String(254), nullable=False),
            sa.Column("rating", sa.Integer(), nullable=False),
            sa.Column("category", sa.String(40), nullable=False),
            sa.Column("reason", sa.Text(), nullable=False),
            sa.Column("created_at", sa.DateTime(), nullable=False),
        )
        op.create_index("ix_feedback_user_id", "feedback", ["user_id"])
    op.execute("ALTER TABLE feedback ADD COLUMN IF NOT EXISTS status VARCHAR(20) NOT NULL DEFAULT 'pending'")
    op.execute("ALTER TABLE feedback ADD COLUMN IF NOT EXISTS priority VARCHAR(12) NOT NULL DEFAULT 'medium'")
    op.execute("ALTER TABLE feedback ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMP")
    if not sa.inspect(op.get_bind()).has_table("feedback_history"):
        op.create_table(
            "feedback_history",
            sa.Column("id", sa.Integer(), primary_key=True),
            sa.Column("feedback_id", sa.Integer(), sa.ForeignKey("feedback.id", ondelete="CASCADE"), nullable=False),
            sa.Column("actor", sa.String(80), nullable=False),
            sa.Column("status", sa.String(20), nullable=False),
            sa.Column("priority", sa.String(12), nullable=False),
            sa.Column("note", sa.Text()),
            sa.Column("created_at", sa.DateTime(), nullable=False),
        )
        op.create_index("ix_feedback_history_feedback_id", "feedback_history", ["feedback_id"])


def downgrade():
    op.drop_table("feedback_history")
    for column in ("resolved_at", "priority", "status"):
        op.drop_column("feedback", column)
