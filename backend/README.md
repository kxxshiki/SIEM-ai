# SIEM backend and Neo4j

## Neo4j Desktop connection

The backend uses the same Neo4j Desktop DBMS as Neo4j Browser. Configure its Bolt URI, database, user, and password in `backend/.env`; keep the password out of source control. The checked-in example uses `bolt://localhost:7687` for a local Desktop instance. Do not use `neo4j://` for this single local endpoint: that scheme asks the driver for routing information.

The backend owns one Neo4j driver. If Neo4j is stopped or still starting, the backend stays up, reports its state at `GET /api/v1/graph/health`, and retries. PostgreSQL remains authoritative. Log and alert projections are written to the PostgreSQL `graph_sync_outbox` in the same transaction as their records and are retried until Neo4j accepts them. `synchronized` is true only when Neo4j responds and the outbox has no pending records.

Apply the new outbox table before starting the backend against an existing PostgreSQL database:

```powershell
cd backend
venv\Scripts\python.exe -m alembic upgrade head
```

The migration only adds an outbox table; it does not alter or delete Neo4j or PostgreSQL records. `/api/v1/graph/backfill` lets an administrator queue existing PostgreSQL logs and alerts for idempotent projection.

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
