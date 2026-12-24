#!/bin/sh
set -eu

# Explicitly distinguishes a genuinely empty database from the old app's
# create_all schema. No existing schema is stamped to head.
mode=$(docker compose run --rm --no-deps backend python - <<'PY'
from sqlalchemy import inspect
from app.db.postgres import engine
tables = set(inspect(engine).get_table_names())
if tables == {"alembic_version"}:
    raise SystemExit("Refusing bootstrap: Alembic version table exists without application tables")
if "alembic_version" in tables:
    print("versioned")
elif not tables:
    print("empty")
else:
    required = {"users", "log_entries", "alerts", "audit_logs", "mitre_techniques"}
    cols = {c["name"] for c in inspect(engine).get_columns("users")} if "users" in tables else set()
    baseline = {"id", "username", "email", "hashed_password", "role", "created_at"}
    if required <= tables and baseline <= cols:
        print("legacy")
    else:
        raise SystemExit("Refusing bootstrap: existing database is not a recognized legacy schema")
PY
)

case "$mode" in
  versioned) exec "$(dirname "$0")/migrate.sh" upgrade ;;
  legacy)
    docker compose run --rm --no-deps backend alembic stamp 20261017_01
    exec "$(dirname "$0")/migrate.sh" upgrade
    ;;
  empty)
    echo "Fresh database initialization is blocked: Alembic has no reviewed baseline migration. Refusing create_all followed by stamp." >&2
    exit 1
    ;;
esac

exec "$(dirname "$0")/migrate.sh" check
