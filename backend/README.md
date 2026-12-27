# SIEM backend and Neo4j

## Neo4j Desktop connection

The backend uses the same Neo4j Desktop DBMS as Neo4j Browser. Configure its Bolt URI, database, user, and password in `backend/.env`; keep the password out of source control. The checked-in example uses `bolt://localhost:7687` for a local Desktop instance. Do not use `neo4j://` for this single local endpoint: that scheme asks the driver for routing information.

The backend owns one Neo4j driver. If Neo4j is stopped or still starting, the backend stays up, reports its state at `GET /api/v1/graph/health`, and retries. PostgreSQL remains authoritative. Log and alert projections are written to the PostgreSQL `graph_sync_outbox` in the same transaction as their records and are retried until Neo4j accepts them. `synchronized` is true only when Neo4j responds and the outbox has no pending records.

Check and apply the repository's Alembic revisions before starting the backend against an existing PostgreSQL database:

```powershell
cd backend
venv\Scripts\python.exe -m alembic current
venv\Scripts\python.exe -m alembic heads
venv\Scripts\python.exe -m alembic upgrade head
venv\Scripts\python.exe -m alembic current
```

The graph receipt checkpoint migration has a guarded downgrade: it refuses to remove tracking after checkpoints have been written. Do not force a downgrade or reset either database. `/api/v1/graph/backfill` lets an administrator queue existing PostgreSQL logs and alerts for idempotent projection.

## Starting the application

For an existing Neo4j Desktop 2 instance on Windows, register its background task
once from the repository root in Windows PowerShell. Use the home of the existing
instance and the Java runtime bundled for that instance:

```powershell
.\neo4j-autostart.ps1 -Neo4jHome '<existing DBMS directory>' -JavaHome '<existing Java home>'
```

The task runs the existing database with its existing configuration under your
Windows account at sign-in. If Bolt is unavailable, the backend can also request
the task on startup. Task Scheduler ignores concurrent start requests while
the task is running. The task uses absolute paths. If the repository, DBMS, or
Java moves, update the task action to match. Keep the Desktop UI from independently
starting the same instance while the task owns it.

For daily backend work, start from `backend` with the Python environment activated:

```powershell
python -m uvicorn app.main:app --reload
```

To launch the backend and frontend together, use `start-siem.ps1` from the
repository root. It recognizes the scheduled task and also accepts
`-Neo4jServiceName <existing-service-name>` for a standalone Windows service.
Backend graph readiness is based on an authenticated query against
`NEO4J_DATABASE`. The graph health endpoint reports connectivity and the
PostgreSQL projection backlog separately.

Open http://localhost:5173. The backend listens on port 8000. Graph Visualization
shows Bolt state and the projection backlog for records visible to that account.

## Manual verification in Neo4j Desktop

With the existing DBMS running, use its existing Browser/Query tool and database `neo4j`:

```cypher
MATCH (e:Event) RETURN count(e) AS events;
MATCH (a:Alert) RETURN count(a) AS alerts;
MATCH (n)-[r]->(m) RETURN labels(n), type(r), labels(m) LIMIT 50;
```

Event `log_id` and `postgres_id` values correspond to `log_entries.id`; Alert `alert_id` and `postgres_id` correspond to `alerts.id`. Replaying an outbox item uses `MERGE` and uniqueness constraints, so it updates the same nodes and relationships.

## Authentication protection

Apply `alembic upgrade head` before deploying the new authentication code to backend workers.
Set the following values in `backend/.env` to override the defaults. These names replace the former
`LOGIN_MAX_ATTEMPTS` and `LOGIN_WINDOW_SECONDS` settings.

```dotenv
LOGIN_FAILURE_LIMIT=10
LOGIN_FAILURE_WINDOW_SECONDS=900
LOGIN_THROTTLE_AFTER=5
LOGIN_THROTTLE_BASE_SECONDS=1
LOGIN_THROTTLE_MAX_SECONDS=30
LOGIN_RESTRICTION_SECONDS=900
LOGIN_SPRAY_DISTINCT_ACCOUNTS=5
LOGIN_DISTRIBUTED_DISTINCT_IPS=5
LOGIN_REQUEST_LIMIT=120
LOGIN_REQUEST_WINDOW_SECONDS=60
LOGIN_RECOVERY_SECONDS=300
```

Both password portals share the same policy. The fifth admitted failure starts a
cooldown for the submitted identifier and source. Subsequent failures increase the
cooldown, up to the configured cap. The tenth admitted failure starts a restriction.
Sources attempting multiple accounts are also throttled and can be temporarily
restricted. A high failure count against one account across distinct sources produces
a distributed-attack alert while sign-in from a clean source remains available with
the existing password and email OTP.

Request budgets are per source, with separate budgets for password submissions,
OTP verification, OTP resends and recovery. Behind a reverse proxy, configure Uvicorn to
trust forwarding headers only from your proxy. HTTPS deployments should serve the
frontend and API on the same site so the browser can send the recovery cookie.

On a restricted source, use **Forgot Password?**, then choose **Recover sign-in with my
current password** on the emailed link. This consumes the link and grants a short-lived
sign-in recovery cookie scoped to the account, password version and source. The matching
portal still requires the current password and email OTP, and the request budget still
applies. Requesting a new link leaves earlier links valid until one is used or they expire.

In Swagger UI, run the matching portal's `/login` operation, copy the
`challenge_token` into `X-Login-Challenge` on its `/verify` operation, and submit the
emailed code. Paste the returned `access_token` into **Authorize**.

Authentication events and alerts appear in the existing staff dashboard and alert
views. PostgreSQL retains the history when an OTP-verified sign-in clears account
and identifier/source streaks. The existing outbox projects events and alerts to Neo4j.

## AI review

Set `AI_PROVIDER=gemini` and place your Gemini Developer API key in
`backend/.env` as `GEMINI_API_KEY`. The default model is
`gemini-3.5-flash-lite`; `GEMINI_MODEL` can select a different supported Flash
model. Use a project that stays on Google's free tier. The app does not set
up billing and cannot inspect or enforce the Google project's billing tier.

The User Portal's **AI Assistant** and the staff **AI Analysis** page run on
demand. They use scoped PostgreSQL evidence and send only numbered abstract
signals to the provider. Alert suggestions remain read-only, and Neo4j is
outside this workflow. Results are retained in process memory for up to ten
minutes. Default limits are four uncached requests per account per minute
and 25 requests across the application per 24-hour counter window.
When Redis is unavailable the counters are local to the running process.

For offline use, set `AI_PROVIDER=ollama` and `OLLAMA_MODEL` to an already
installed local model. This uses the service on `127.0.0.1:11434`. Gemini mode
has no dependency on the Ollama application, daemon, or model files.

## Production release

Production must use managed, reachable PostgreSQL and authenticated TLS Redis.
`GRAPH_BACKEND=neo4j` retains the original secure Neo4j projection; this remains
the default for local and research workflows. `GRAPH_BACKEND=postgres` derives
the application's bounded graph views from the same PostgreSQL records and does
not require a hosted Neo4j endpoint. Startup validates Neo4j TLS and credentials
only when that backend is selected. PostgreSQL still requires
`sslmode=verify-full`, portal/API URLs remain HTTPS, and the local Ollama
provider remains blocked in production. Store credentials in the host secret
store and never copy the development `.env` into a deployment artifact.

Configure at least these backend variables in the host secret store:

```dotenv
ENV=production
GRAPH_BACKEND=neo4j
DATABASE_URL=postgresql+psycopg2://<user>:<password>@<postgres-host>:5432/<database>?sslmode=verify-full
REDIS_ENABLED=true
REDIS_URL=rediss://default:<password>@<redis-host>:6380/0?ssl_cert_reqs=required&ssl_check_hostname=true
NEO4J_URI=bolt+s://<neo4j-host>:7687
NEO4J_USER=<neo4j-user>
NEO4J_PASSWORD=<neo4j-password>
NEO4J_DATABASE=<database-name>
SECRET_KEY=<random-secret-at-least-32-characters>
FRONTEND_URL=https://<portal-host>
BACKEND_URL=https://<api-host>
CORS_ORIGINS=https://<portal-host>
AI_PROVIDER=gemini
GEMINI_API_KEY=<provider-secret>
SEED_DEFAULT_USERS=false
DEV_CONSOLE_DELIVERY=false
```

For the Render + Neon profile, set `GRAPH_BACKEND=postgres` and omit
`NEO4J_URI`, `NEO4J_USER`, and `NEO4J_PASSWORD`. The selected mode keeps graph
authorization and bounded API responses while reading PostgreSQL directly.

Set SMTP values (`SMTP_HOST`, `SMTP_PORT`, `SMTP_USERNAME`, `SMTP_PASSWORD`,
`SMTP_FROM_EMAIL`, `SMTP_STARTTLS`) to preserve email verification and OTP.
Set OAuth client pairs only for providers enabled on the portal; register their
callback URLs under `https://<api-host>/api/v1/auth/oauth/{google,github}/callback`.
On the first production start only, also set `ADMIN_USERNAME` (not `admin`),
`ADMIN_EMAIL`, and `ADMIN_PASSWORD` in the secret store. The password must pass
the account password policy. The application creates this one-time admin with
  that secret and never falls back to a bundled development password. Remove
  the bootstrap password after the first admin is created.

Build the frontend with Node already provided by the build environment. The
checked-in `frontend/.env.production` points to the same-origin `/api/v1` path;
configure the hosting proxy to send that path to the backend. If the portal and
API use different HTTPS origins, inject `VITE_API_URL=https://<api-host>/api/v1`
at build time. A production build now fails if that value points to localhost,
an HTTP endpoint, or a local-only hostname.

```powershell
cd frontend
npm ci
npm run build
# Publish frontend/dist with the static hosting provider.
```

Apply migrations in the release job before starting backend workers, then launch
the API using the host-provided port. Trust forwarded headers only from the
actual reverse-proxy addresses:

```powershell
cd backend
python -m alembic current
python -m alembic heads
python -m alembic upgrade head
python -m alembic current
python -m uvicorn app.main:app --host 0.0.0.0 --port $env:PORT
```

Do not run `start-siem.ps1`, Neo4j Desktop, or the Vite development server in a
production host. Verify `GET /health` for PostgreSQL readiness, then sign in and
verify `/api/v1/graph/health` for authenticated Neo4j connectivity and backlog.
Use a provider's point-in-time recovery or snapshot facility for production
recovery; do not use database resets or blind Alembic downgrades. The actual
hosting provider, proxy, managed database endpoints, and secrets must be
selected before cloud connectivity or the final deployment smoke test can be
verified.
