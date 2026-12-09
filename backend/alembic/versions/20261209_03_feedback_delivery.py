"""Add feedback retry keys and public review responses."""
from alembic import op
import sqlalchemy as sa

revision = "20261209_03"
down_revision = "20261209_02"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("feedback", sa.Column("submission_key", sa.String(36)))
    op.create_unique_constraint("uq_feedback_user_submission", "feedback", ["user_id", "submission_key"])
    op.add_column("feedback_history", sa.Column("response", sa.Text()))


def downgrade():
    op.drop_column("feedback_history", "response")
    op.drop_constraint("uq_feedback_user_submission", "feedback", type_="unique")
    op.drop_column("feedback", "submission_key")
