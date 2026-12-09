"""Retain completed graph projection checkpoints on their source uploads."""

import sqlalchemy as sa
from alembic import op

revision = "20261210_02"
down_revision = "20261210_01"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("uploads", sa.Column("graph_compacted_at", sa.DateTime(), nullable=True))


def downgrade():
    if op.get_bind().execute(sa.text(
        "SELECT EXISTS (SELECT 1 FROM uploads WHERE graph_compacted_at IS NOT NULL)"
    )).scalar():
        raise RuntimeError("Restore individual projection tracking before removing compacted checkpoints")
    op.drop_column("uploads", "graph_compacted_at")
