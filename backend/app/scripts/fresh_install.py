"""Install the frozen 20261215 schema into an empty PostgreSQL database.

The snapshot and its historical revision marker are committed atomically.
Subsequent revisions are applied by the normal Alembic chain.
"""
import importlib.util
from pathlib import Path

from alembic.migration import MigrationContext
from alembic.operations import Operations
from sqlalchemy import create_engine, text

from app.config import settings


def main():
    engine = create_engine(settings.DATABASE_URL)
    try:
        with engine.begin() as connection:
            if connection.dialect.name != "postgresql":
                raise RuntimeError("The fresh baseline requires PostgreSQL")
            occupied = connection.scalar(text("""
                SELECT EXISTS (
                    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                    WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
                ) OR EXISTS (
                    SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
                    WHERE n.nspname = current_schema() AND t.typtype IN ('e', 'd')
                )
            """))
            if occupied:
                raise RuntimeError("Refusing fresh baseline: current schema is not empty")
            path = Path(__file__).resolve().parents[2] / "alembic" / "baseline" / "20261215_baseline.py"
            spec = importlib.util.spec_from_file_location("siem_frozen_baseline", path)
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
            context = MigrationContext.configure(connection)
            with Operations.context(context):
                module.upgrade()
            connection.execute(text("CREATE TABLE alembic_version (version_num VARCHAR(32) NOT NULL PRIMARY KEY)"))
            connection.execute(text("INSERT INTO alembic_version (version_num) VALUES ('20261215_01')"))
    finally:
        engine.dispose()


if __name__ == "__main__":
    main()
