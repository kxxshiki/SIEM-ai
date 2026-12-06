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

Run from the repository root in PowerShell. The script expects the project Python
environment under `venv` and frontend dependencies under `frontend/node_modules`.

For a single existing Neo4j Desktop 2 instance, install the optional Desktop CLI
once after installing the frontend dependencies:

```powershell
npm.cmd install --prefix frontend/node_modules/.siem-tools --no-audit --no-fund --no-package-lock @neo4j-labs/cli
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\start-siem.ps1
```

The script can start Desktop in the background and ask its experimental Labs CLI
to start the existing instance. With multiple Desktop instances, pass
`-Neo4jDbmsId <existing-id>`. Use `-Neo4jDesktopExe` if Desktop is installed
outside its default location. Desktop owns its DBMS credentials. The backend
uses the existing `DATABASE_URL`, `NEO4J_URI`, `NEO4J_USER`,
`NEO4J_PASSWORD`, and `NEO4J_DATABASE` from `backend/.env`.

For a separately licensed Neo4j installation that already has a Windows
service, use `-Neo4jServiceName <existing-service-name>`. Standalone Enterprise
licensing and service registration are administrator tasks. The script never
accepts license terms or creates a database. The Desktop path retains the
existing instance for manual Desktop verification.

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
