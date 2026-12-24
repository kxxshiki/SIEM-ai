#!/bin/sh
set -eu
umask 077

backup_dir=${BACKUP_DIR:-./backups}
mkdir -p "$backup_dir"
stamp=$(date -u +%Y%m%dT%H%M%SZ)

docker compose exec -T postgres sh -ec 'PGPASSWORD="$POSTGRES_PASSWORD" pg_dump -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' > "$backup_dir/postgres-$stamp.dump"
docker compose exec -T neo4j neo4j-admin database dump neo4j --to-path=/backups
docker compose cp neo4j:/backups/neo4j.dump "$backup_dir/neo4j-$stamp.dump"
docker compose exec -T redis sh -ec 'REDISCLI_AUTH="$REDIS_PASSWORD" redis-cli --tls --cacert /run/redis-tls/ca.crt BGSAVE'
docker compose exec -T redis sh -ec 'while [ ! -s /data/dump.rdb ]; do sleep 1; done; cat /data/dump.rdb' > "$backup_dir/redis-$stamp.rdb"
printf 'Backups written to %s\n' "$backup_dir"
