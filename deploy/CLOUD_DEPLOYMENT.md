# Cloud deployment runbook

This repository now has a deployment scaffold, not a verified deployment. It requires a Linux VM and public DNS you control. Provider free-tier availability must be confirmed manually; do not select a paid plan or trial. No cloud service, Docker installation, or account was created during this work.

## Architecture and security

Vercel serves the React SPA. Set `VITE_API_URL` to the **API base URL including `/api/v1`**, for example `https://api.example.com/api/v1`. The API client appends route paths to that string. Backend CORS must contain the exact Vercel origin (including any production custom domain).

Caddy on the VM terminates public HTTPS for `api.example.com` and proxies API requests to the backend. Backend Uvicorn trusts forwarded headers only from `TRUSTED_PROXY_CIDR`. PostgreSQL, Neo4j and Redis are on an internal Compose network and have no published host ports. Their certificates are issued by a private CA with SANs `DNS:postgres`, `DNS:neo4j`, and `DNS:redis`. PostgreSQL retains `sslmode=verify-full`; Redis uses authenticated `rediss` and a required CA; Neo4j uses `bolt+s`. Backend CA files are mounted read-only. No verification is disabled.

## VM setup commands

These commands assume Ubuntu/Debian Linux, an already provisioned free VM, DNS A/AAAA records pointing to it, and inbound TCP 80/443 allowed. Install Docker Engine and Compose from the official Docker repository using its current Linux instructions; installation is a user action and was not run here. Then:

```sh
git clone <your-authorized-repository-url> siem
cd siem/SIEM-ai
git switch deployment/cloud-setup
sudo install -d -m 0700 deploy/tls
sudo ./deploy/generate-certs.sh deploy/tls
```

The certificate script refuses to overwrite an existing CA key. Protect `deploy/tls/ca.key` offline after issuance; it is gitignored. Generated server keys are assigned to service UIDs and are never committed.

Create the Compose environment file without placing values in shell history:

```sh
cp .env.production.example .env.production
chmod 600 .env.production
${EDITOR:-vi} .env.production
```

Set `DOMAIN=api.example.com`, long unique `POSTGRES_PASSWORD`, `REDIS_PASSWORD`, `NEO4J_PASSWORD`, `NEO4J_USER=neo4j`, and `TRUSTED_PROXY_CIDR` to the exact Compose `edge` network subnet (inspect with `docker network inspect siem_edge`; do not use `*`). Copy `backend/.env.example` settings into `.env.production` as well. Set `ENV=production`, random 32+ character `SECRET_KEY`, public HTTPS `FRONTEND_URL`, `BACKEND_URL`, exact `CORS_ORIGINS`, `AI_PROVIDER=gemini`, the Gemini API key, SMTP settings for email OTP, and `SEED_DEFAULT_USERS=false`. Compose supplies internal TLS URLs and credentials. Do not put secrets into Git or command arguments.

### Database migration safety

The legacy app used `Base.metadata.create_all()` at startup. Current first Alembic revision (`20261017_01`) is an **incremental legacy-schema migration**, not a baseline for an empty database. Do not run `alembic upgrade head` on an empty database or stamp a database you have not inspected. The bootstrap handles two cases: on a truly empty database it imports current model metadata, runs `create_all`, then stamps head; on a recognized legacy schema it stamps only revision `20261017_01` and runs the subsequent migrations. Versioned databases only upgrade. Unknown/partial schemas are refused. The fresh path preserves historical create_all semantics and produces a current schema, but it is not represented by a standalone Alembic baseline revision; changing migration ancestry would break existing databases, so the current chain remains untouched.

For an existing database created by the legacy app, take and verify a backup first, then run the guarded compatibility bootstrap:

```sh
./deploy/backup.sh
./deploy/bootstrap-migrations.sh
./deploy/migrate.sh current
./deploy/migrate.sh check
```

The bootstrap checks expected legacy tables and baseline `users` columns before stamping the known initial revision and applying remaining revisions. Review the migration source and backup before production use; these guards do not prove arbitrary schema equivalence. The script’s fresh-schema path is based on current SQLAlchemy metadata and must still be tested by CI against disposable PostgreSQL before use.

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

GitHub Actions runs backend/frontend tests, builds the image, validates Compose, and has a disposable TLS integration job. Review that workflow in GitHub after pushing through your normal process; no push was performed. Local Docker validation was not run because Docker installation is prohibited. Existing local frontend Vitest currently fails at esbuild startup due sandbox path access; CI on Ubuntu is the supported test path and must pass before merge.

## Repository audit

`frontend/.env.production` remains Git-tracked and appears in history; its value was not inspected or printed. It is now ignored for future adds, but ignore rules do not untrack it. Three tracked research result CSVs exist under `research/evaluation/results/`; content checks found no common API-key/private-key patterns. These aggregate metrics are research outputs, not input dataset corpora. No removal or history rewrite was done. Review the tracked env file and CSVs yourself before deciding whether to remove them from future commits; rotate any credential that may have been exposed historically.

## Remaining manual decisions

- Confirm a genuinely free VM is available to you without a paid plan/trial and provide DNS.
- Provision Docker/Compose on that VM and create the `.env.production` values securely.
- Rehearse TLS, pinned image compatibility, migrations, and restore on disposable services; CI has not yet run.
- Decide how to handle the already-tracked `frontend/.env.production` after reviewing it privately.
- Establish a reviewed baseline migration before supporting empty-database initialization.
