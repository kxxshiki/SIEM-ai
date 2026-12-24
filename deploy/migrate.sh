#!/bin/sh
set -eu

if [ "$#" -lt 1 ]; then
  echo "Usage: $0 upgrade|check|current|heads" >&2
  exit 2
fi

case "$1" in
  upgrade) exec docker compose run --rm --no-deps backend alembic upgrade head ;;
  check) exec docker compose run --rm --no-deps backend alembic check ;;
  current) exec docker compose run --rm --no-deps backend alembic current ;;
  heads) exec docker compose run --rm --no-deps backend alembic heads ;;
  *) echo "Unsupported Alembic operation: $1" >&2; exit 2 ;;
esac
