# System Architecture

```mermaid
flowchart LR
  UI[React user, analyst and admin portals] --> API[FastAPI and RBAC]
  API --> PARSE[Content-aware parser and normalization]
  PARSE --> PG[(PostgreSQL: source of truth)]
  PG --> RULES[Signature and threshold detection]
  RULES --> ALERTS[Alerts and correlation incidents]
  PG --> OUTBOX[Transactional graph sync outbox]
  OUTBOX --> NEO[(Neo4j projection)]
  PG --> RETRIEVE[Authorized investigation retrieval]
  NEO -. optional bounded context .-> VERIFY[PostgreSQL verification]
  RETRIEVE --> SANITIZE[Pseudonymous signal allowlist]
  VERIFY --> SANITIZE
  SANITIZE --> LG[LangGraph]
  LG --> GEM[Gemini or configured Ollama]
  GEM --> VALIDATE[Structured output and reference checks]
  VALIDATE --> UI
```

## Data paths

- React/Vite portals call FastAPI. Authentication, role checks, and upload/session scopes are enforced on the backend.
- Uploads are parsed and normalized, persisted to PostgreSQL, then evaluated by signatures, PostgreSQL-backed incident correlation, eligible ML inference and administrator custom rules.
- PostgreSQL owns logs, uploads, alerts, incident/evidence links, users, analysis history and graph synchronization state.
- Neo4j is a derived projection. The outbox stores queued/processing/retry/synced state, attempt counters, timestamps and errors. A connected graph does not imply a fully projected graph.
- AI investigation retrieves authorized PostgreSQL evidence. Optional Neo4j relationships are bounded to selected evidence IDs and must match current PostgreSQL values before being represented as abstract signals to the provider.

## Time and status meanings

`LogEntry.timestamp` is source event time; `LogEntry.created_at` is ingestion time; `Alert.created_at` records alert creation/detection. Upload status is separate from graph projection status and alert investigation status. Alert lifecycle includes NEW, UNDER_INVESTIGATION, CONFIRMED_THREAT, FALSE_POSITIVE and RESOLVED. Correlation incident state is a separate record.

## Services and experiments

Redis is optional for local operation, used for rate limiting and legacy helper counters when configured. Current threshold incidents use PostgreSQL event timestamps and advisory locks. The full backend test fixture refuses to run without a separate PostgreSQL database whose name contains `test` and which is distinct from the configured application database. No production database or running services were changed during this audit.
