# Render Free + Vercel + Neon + Upstash

This profile uses Render Free's 512 MB RAM and 0.1 CPU constraint and ephemeral filesystem. Uploaded source data and graph data are not persisted on the service filesystem. PostgreSQL is the authoritative database; graph views are derived from authorized PostgreSQL records when `GRAPH_BACKEND=postgres`. Memory use must pass the deployment integration workload before treating this profile as verified for a particular workload.

## Render service settings

- New **Web Service**, repository branch `deployment/cloud-setup`, root directory `SIEM-ai`, runtime **Docker**, Dockerfile path `./Dockerfile`.
- Instance type: **Free** only if the measured memory use fits; otherwise there is no safe free Render plan for this process as currently composed.
- Health check path: `/health`.
- Dockerfile binds `0.0.0.0:$PORT` (default 10000) and its health check follows `PORT`. Leave Render's provided `PORT` in place.
- Docker start command: keep the image command; do not override it.
- Pre-deploy command: `python -m app.scripts.render_migrate`. It invokes the frozen `20261215` baseline only when the current schema is empty, upgrades to Alembic head, and runs `alembic check`. Existing versioned databases take the normal upgrade path. Non-empty, unversioned databases are refused and require a reviewed legacy procedure.
- No persistent disk is available on the Free web service; upload staging is ephemeral. Persisted records must be in Neon. Do not store logs, keys, uploads, or SQLite files on the service filesystem.

## Environment variables

Set these in Render Dashboard → Environment. Never put secret values in Git. Use the Neon connection host exactly as issued (including `-pooler` only if using the pooled endpoint); preserve hostname verification.

| Name | Value |
|---|---|
| `ENV` | `production` |
| `DATABASE_URL` | `postgresql+psycopg2://<role>:<url-encoded-password>@<neon-host>/<database>?sslmode=verify-full&sslrootcert=/etc/ssl/certs/ca-certificates.crt` |
| `SECRET_KEY` | unique random secret, 48+ random bytes; generate locally and paste privately |
| `REDIS_ENABLED` | `true` |
| `REDIS_URL` | exact Upstash `rediss://default:<url-encoded-token>@<host>:<port>` URI, adding `?ssl_cert_reqs=required&ssl_check_hostname=true` |
| `AI_PROVIDER` | `gemini` |
| `GEMINI_API_KEY` | secret from your Gemini project |
| `GEMINI_MODEL` | retain configured supported default or set a model supported by the account |
| `GRAPH_BACKEND` | `postgres` |
| `FRONTEND_URL` | `https://<your-vercel-domain>` |
| `BACKEND_URL` | `https://<your-render-service>.onrender.com` |
| `CORS_ORIGINS` | exact Vercel origin, e.g. `https://<your-vercel-domain>`; no path or trailing slash |
| `DEV_CONSOLE_DELIVERY` | `false` |
| `SEED_DEFAULT_USERS` | `false` |
| `ADMIN_USERNAME` | one-time initial admin username, not `admin` in production |
| `ADMIN_EMAIL` | initial admin's verified/public email address |
| `ADMIN_PASSWORD` | strong one-time bootstrap password meeting app policy; remove after first successful admin creation |
| `EMAIL_PROVIDER` | `brevo` |
| `BREVO_API_KEY` | Brevo transactional email API key; paste privately |
| `BREVO_FROM_EMAIL` | sender email verified in your Brevo account |
| `PORT` | leave unset; Render injects it (normally `10000`) |
| `FORWARDED_ALLOW_IPS` | `*` only when the service is reachable exclusively through Render's managed ingress; do not expose the container directly |
| `DATABASE_POOL_SIZE` | `3` (reduce idle Neon connections) |
| `DATABASE_MAX_OVERFLOW` | `2` |
| `UPLOAD_STAGING_MAX_BYTES` | `134217728` (128 MiB) for ephemeral disk and memory headroom |
| `UPLOAD_MIN_FREE_BYTES` | `0` (platform ephemeral-space check cannot promise a durable free-space budget) |
| `POSTGRES_UPLOAD_BUDGET_BYTES` | set a conservative limit appropriate to Neon storage |

Neon `verify-full` requires a trusted root CA bundle and matches the supplied hostname. The Docker image's Debian CA bundle path is used above; validate the actual Neon chain with the deployed psycopg2/libpq build before relying on it. Do not replace this with `require`.

Render Free restricts outbound SMTP ports. Configure Brevo transactional email and verify the sender address before deployment; delivery uses its HTTPS API. Brevo's free tier has sending limits, so check the account's current allowance. For local SMTP, set `EMAIL_PROVIDER=smtp` (the default), `SMTP_HOST`, `SMTP_PORT`, `SMTP_USERNAME`, `SMTP_PASSWORD`, `SMTP_FROM_EMAIL`, and `SMTP_STARTTLS`; Gmail requires an app password. Do not use console delivery in production.

Upstash requires a `rediss://` connection and authentication token. The `redis-py` configuration retains certificate validation and hostname checking. The token must be URL-encoded if it has URI-special characters.

With `GRAPH_BACKEND=postgres`, the application does not require Neo4j credentials, a Bolt endpoint, or Cyphra approval. It derives the existing bounded graph visualization, correlation reads, and optional graph-verified Gemini evidence from PostgreSQL records. Authenticated routes and current PostgreSQL scope filtering remain in force. The default remains `GRAPH_BACKEND=neo4j` for local and research use; its secure Bolt settings and original implementation are preserved. PostgreSQL mode does not implement arbitrary Cypher or general unbounded graph traversal.

## Vercel frontend

Create a Vercel project for `SIEM-ai/frontend`, framework Vite, build command `npm run build`, output directory `dist`. Set `VITE_API_URL=https://<your-render-service>.onrender.com/api/v1` for Production and Preview. The API client uses this value as its Axios base URL and appends route paths; do not include a route beyond `/api/v1` and do not add a trailing slash. Vite exposes `VITE_*` values in browser bundles, so this variable must contain only the public API URL.

## First deploy and database initialization

1. Create Neon and Upstash resources yourself, copy credentials directly into Render's environment UI, and configure Brevo transactional email with a verified sender.
2. The fresh-install baseline is frozen in `backend/alembic/baseline/20261215_baseline.py`; `python -m app.scripts.render_migrate` safely applies it only to an empty schema and then runs the preserved migration chain. It refuses unknown non-empty schemas. CI exercises this path on a disposable database.
3. Deploy with pre-deploy `python -m app.scripts.render_migrate`; verify `alembic current`, `/health`, login email OTP, RBAC, Redis rate limiting/counters, Gemini evidence controls, and authenticated `/api/v1/graph/health` plus `/api/v1/graph/visualization`.
4. Confirm first-admin creation, then remove `ADMIN_PASSWORD` and redeploy. Existing admin accounts are not overwritten by bootstrap.
5. Free Render sleeps after inactivity, so expect cold starts; client requests may need longer timeouts. Verify uploads stay below staging limits and retry behavior survives ephemeral filesystem loss. Run the repository's GitHub Actions deployment-integration job for the 512 MiB container cap and PostgreSQL graph mode before relying on those results for your data volume.

## References

- [Render Docker deploys](https://render.com/docs/docker), [Render web services and PORT](https://render.com/docs/web-services), [Render Free limits](https://render.com/docs/free).
- [Neon secure connections](https://neon.com/docs/connect/connect-securely).
- [Upstash Redis client connection](https://upstash.com/docs/redis/howto/connect-client).
- [Vercel Vite](https://vercel.com/docs/frameworks/frontend/vite).
