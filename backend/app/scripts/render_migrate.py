"""Safely initialize an empty managed PostgreSQL database and upgrade head."""
from pathlib import Path

from alembic import command
from alembic.config import Config
from sqlalchemy import inspect

from app.config import settings
from app.db.postgres import engine
from app.scripts.fresh_install import main as install_frozen_baseline


def main() -> None:
    inspector = inspect(engine)
    tables = set(inspector.get_table_names())
    if not tables:
        install_frozen_baseline()
    elif "alembic_version" not in tables:
        raise RuntimeError(
            "Refusing to migrate a non-empty unversioned database. "
            "Back it up and use the reviewed legacy migration procedure."
        )

    config = Config(str(Path(__file__).resolve().parents[2] / "alembic.ini"))
    config.set_main_option("sqlalchemy.url", settings.DATABASE_URL.replace("%", "%%"))
    command.upgrade(config, "head")
    command.check(config)


if __name__ == "__main__":
    main()
