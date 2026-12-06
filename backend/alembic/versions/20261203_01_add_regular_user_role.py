"""Add the separate regular-user role without changing existing accounts.

Revision ID: 20261203_01
Revises: 20261202_01
"""

from alembic import op
import sqlalchemy as sa


revision = "20261203_01"
down_revision = "20261202_01"
branch_labels = None
depends_on = None


def upgrade():
    bind = op.get_bind()
    if bind.dialect.name == "postgresql":
        op.execute("ALTER TYPE userrole RENAME TO userrole_old")
        op.execute("CREATE TYPE userrole AS ENUM ('admin', 'analyst', 'user')")
        op.execute(
            "ALTER TABLE users ALTER COLUMN role TYPE userrole "
            "USING role::text::userrole"
        )
        op.execute("DROP TYPE userrole_old")


def downgrade():
    bind = op.get_bind()
    if bind.dialect.name != "postgresql":
        return

    regular_users = bind.execute(sa.text(
        "SELECT count(*) FROM users WHERE role::text = 'user'"
    )).scalar_one()
    if regular_users:
        raise RuntimeError(
            "Cannot remove the user role while regular-user accounts exist. "
            "Reclassify those accounts explicitly before downgrading."
        )

    op.execute("ALTER TYPE userrole RENAME TO userrole_new")
    op.execute("CREATE TYPE userrole AS ENUM ('admin', 'analyst')")
    op.execute(
        "ALTER TABLE users ALTER COLUMN role TYPE userrole "
        "USING role::text::userrole"
    )
    op.execute("DROP TYPE userrole_new")
