"""Remove phone verification and SMS login fields.

Revision ID: 20261202_01
Revises: 20261023_01
"""

from alembic import op
import sqlalchemy as sa


revision = "20261202_01"
down_revision = "20261023_01"
branch_labels = None
depends_on = None


def upgrade():
    bind = op.get_bind()
    tables = set(sa.inspect(bind).get_table_names())
    if "users" not in tables:
        return

    # Accounts that already proved their email no longer need the old phone step.
    bind.execute(sa.text(
        "UPDATE users SET status = 'awaiting_approval' "
        "WHERE status = 'pending' AND email_verified_at IS NOT NULL"
    ))

    indexes = {item["name"] for item in sa.inspect(bind).get_indexes("users")}
    if "ix_users_phone_e164" in indexes:
        op.drop_index("ix_users_phone_e164", table_name="users")

    columns = {item["name"] for item in sa.inspect(bind).get_columns("users")}
    if "phone_verified_at" in columns:
        op.drop_column("users", "phone_verified_at")
    if "phone_e164" in columns:
        op.drop_column("users", "phone_e164")

    if "auth_challenges" in tables:
        bind.execute(sa.text(
            "DELETE FROM auth_challenges WHERE purpose IN ('phone_otp', 'phone_login', 'login_phone_otp')"
        ))
    if "otp_login_challenges" in tables:
        op.drop_table("otp_login_challenges")


def downgrade():
    op.add_column("users", sa.Column("phone_e164", sa.String(length=20), nullable=True))
    op.create_index("ix_users_phone_e164", "users", ["phone_e164"], unique=True)
    op.add_column("users", sa.Column("phone_verified_at", sa.DateTime(), nullable=True))
