#!/bin/sh
set -eu

if [ "$#" -ne 2 ]; then
  echo "Usage: $0 postgres|neo4j BACKUP_FILE" >&2
  exit 2
fi
if [ "${CONFIRM_DATA_REPLACEMENT:-}" != "YES" ]; then
  echo "Set CONFIRM_DATA_REPLACEMENT=YES after taking a current backup." >&2
  exit 2
fi

case "$1" in
  postgres)
    docker compose exec -T postgres sh -ec 'pg_restore --clean --if-exists --no-owner -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < "$2"
    ;;
  neo4j)
    docker compose stop backend neo4j
    docker compose run --rm --no-deps -v "$(cd "$(dirname "$2")" && pwd):/restore:ro" neo4j \
      neo4j-admin database load neo4j --from-path=/restore --overwrite-destination=true
    ;;
  *) echo "Unsupported database: $1" >&2; exit 2 ;;
esac
