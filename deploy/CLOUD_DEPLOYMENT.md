# Cloud deployment runbook

This repository now has a deployment scaffold, not a verified deployment. It requires a Linux VM and public DNS you control. Provider free-tier availability must be confirmed manually; do not select a paid plan or trial. No cloud service, Docker installation, or account was created during this work.

## Architecture and security

Vercel serves the React SPA. Set `VITE_API_URL` to the **API base URL including `/api/v1`**, for example `https://api.example.com/api/v1`. The API client appends route paths to that string. Backend CORS must contain the exact Vercel origin (including any production custom domain).

Caddy on the VM terminates public HTTPS for `api.example.com` and proxies API requests to the backend. Backend Uvicorn trusts forwarded headers only from `TRUSTED_PROXY_CIDR`. PostgreSQL, Neo4j and Redis are on an internal Compose network and have no published host ports. Their certificates are issued by a private CA with SANs `DNS:postgres`, `DNS:neo4j`, and `DNS:redis`. PostgreSQL retains `sslmode=verify-full`; Redis uses authenticated `rediss` and a required CA; Neo4j uses `bolt+s`. Backend CA files are mounted read-only. No verification is disabled.

Redis uses password authentication and server-authenticated TLS; it does not request client certificates. Its health check and both backend clients verify the CA and the `redis` hostname. The Redis image adds the OpenSSL command-line tool for the health check, preserving installed package names and Redis versions while allowing compatible dependency updates.

## VM setup commands

These commands assume Ubuntu/Debian Linux, an already provisioned free VM, DNS A/AAAA records pointing to it, and inbound TCP 80/443 allowed. Install Docker Engine and Compose from the official Docker repository using its current Linux instructions; installation is a user action and was not run here. Then:

```sh
git clone <your-authorized-repository-url> siem
cd siem
git switch deployment/cloud-setup
sudo install -d -m 0700 deploy/tls
sudo ./deploy/generate-certs.sh deploy/tls
```

The certificate script refuses to overwrite an existing CA key. Protect `deploy/tls/ca.key` offline after issuance; it is gitignored. Generated server keys are assigned to service UIDs and are never committed.

Neo4j copies its read-only certificate sources to a private container tmpfs on startup. After rotating its certificates, restart the Neo4j container so it reloads the key, certificate, and health-check truststore.

Create the Compose environment file without placing values in shell history:

```sh
cp .env.production.example .env.production
chmod 600 .env.production
${EDITOR:-vi} .env.production
export COMPOSE_ENV_FILES=.env.production
```

Set `DOMAIN=api.example.com`, long unique URL-safe `POSTGRES_PASSWORD`, `REDIS_PASSWORD`, `NEO4J_PASSWORD`, `NEO4J_USER=neo4j`, and `TRUSTED_PROXY_CIDR` to the dedicated Compose `edge` network subnet (do not use `*` or an overlapping subnet); Compose configures this subnet and Uvicorn trusts only that range. Copy `backend/.env.example` settings into `.env.production` as well. Set `ENV=production`, random 32+ character `SECRET_KEY`, public HTTPS `FRONTEND_URL`, `BACKEND_URL`, exact `CORS_ORIGINS`, `AI_PROVIDER=gemini`, the Gemini API key, SMTP settings for email OTP, and `SEED_DEFAULT_USERS=false`. Compose supplies internal TLS URLs and credentials. Do not put secrets into Git or command arguments.

### Database migration safety

The first historical revision (`20261017_01`) is an incremental legacy-schema migration. For an empty PostgreSQL schema, the bootstrap applies the frozen `20261215` baseline and records its matching revision in the same transaction, then runs later revisions. Existing versioned databases use the historical chain. Recognized unversioned legacy databases run the entire chain from its first revision; unknown schemas are refused. Never stamp an unverified database. The corrective revision refuses orphaned or incompatible alert upload references rather than changing data. Its concurrent index builds can commit independently. An interrupted build can leave an invalid index; inspect and remove any invalid index reported by the migration before retrying.

For an existing database created by the legacy app, take and verify a backup first, then run the guarded compatibility bootstrap:

```sh
./deploy/backup.sh
./deploy/bootstrap-migrations.sh
./deploy/migrate.sh current
./deploy/migrate.sh check
```

The unversioned legacy check recognizes only a minimum set of tables and user columns; it cannot prove arbitrary schemas are compatible. Review the migration and verify a backup before upgrading. The baseline refuses a nonempty schema, including existing relations and enum types.

After migrations:

```sh
docker compose up -d --build
docker compose ps
docker compose logs --tail=100 backend proxy postgres neo4j redis
curl --fail https://api.example.com/health
curl --fail https://api.example.com/api/v1/graph/health
```

Verify email OTP delivery, role boundaries, TLS from the backend to all three services, outbox projection, rate limiting, and Gemini evidence minimization before use. Remove first-admin bootstrap password from the runtime environment after creating the first admin through the supported application path.

## Backups and restore

`deploy/backup.sh` writes Postgres, Neo4j and Redis artifacts under `./backups` with restrictive file mode. Store copies encrypted off-VM; local-only backups do not protect against VM loss. Rehearse restore on disposable volumes first. The Redis CLI and Neo4j administrative dump commands must be validated against the pinned image versions in CI before relying on them.

Restore is destructive and requires a current backup plus explicit confirmation:

```sh
CONFIRM_DATA_REPLACEMENT=YES ./deploy/restore.sh postgres ./backups/postgres-<timestamp>.dump
CONFIRM_DATA_REPLACEMENT=YES ./deploy/restore.sh neo4j ./backups/neo4j-<timestamp>.dump
```

Redis restore is not automated; stop Redis, safely replace its RDB in the persistent data volume, restore ownership, and restart only after rehearsing on disposable data.

## CI and local validation

GitHub Actions runs the backend regression suite with its own empty PostgreSQL database, verifies the frozen baseline and Alembic head on PostgreSQL 16, builds the frontend and container, and exercises the Compose services over TLS. GitHub-hosted execution is required to validate the Docker integration job. Raw datasets, environment files, keys, backups, and logs are excluded from new commits and the container build context. The tracked research CSV files contain aggregate evaluation results.

## Remaining manual decisions

- Confirm a genuinely free VM is available to you without a paid plan/trial and provide DNS.
- Provision Docker/Compose on that VM and create the `.env.production` values securely.
- Rehearse TLS, pinned image compatibility, migrations, and restore on disposable services; CI has not yet run.
