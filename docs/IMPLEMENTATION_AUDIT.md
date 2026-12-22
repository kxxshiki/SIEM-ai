# SIEM Implementation Audit

Audit date: 2026-12-15. Scope: the checked-out repository and the explicitly approved local PostgreSQL migration. Runtime claims below distinguish completed checks from service or data that was unavailable.

## Feature status

| Area | Status | Verified finding |
|---|---|---|
| React portals, authentication and RBAC | Implemented | Admin, Analyst and User paths retain scoped API access; regression suite covers role and cross-user boundaries. |
| Log ingestion and PostgreSQL persistence | Implemented | Normalized upload paths persist evidence before detection. PostgreSQL event time and ingestion time remain distinct. |
| Detection signatures | Implemented, limited | Keyword/event-type rules are classifiers, not a general SIEM query language. See [DETECTION_RULES.md](DETECTION_RULES.md). |
| Brute-force and port-scan correlation | Implemented | PostgreSQL event-time and source/account scope produce a correlated alert with source-log IDs retained as incident evidence. |
| ML models | Implemented, not independently validated | Saved Isolation Forest and Random Forest artifacts run, but recorded training data and metrics are synthetic. No real corpus validation was available. |
| Risk and confidence | Implemented, semantics corrected | Rule confidence is null; Random Forest retains its class probability. Investigation confidence is heuristic, not calibrated probability. |
| PostgreSQL / Neo4j | PostgreSQL authoritative; graph projection live-verified | The persistent outbox supports retries, bounded work and deletion receipts. Live reconciliation matched all current PostgreSQL event/alert IDs to Neo4j; no pending jobs remained. |
| Gemini / LangGraph | Implemented | PostgreSQL evidence is authorized before use; graph relations are accepted only after PostgreSQL checks. Only abstract allowlisted signals are sent externally. Retry behavior and both modes were exercised with bounded probes. |
| Research evaluation | Pending | Requested corpora are unavailable; no final real-data evaluation was performed. |

## Detection audit findings

The original alert-flood path allowed ground-truth columns such as `label` and `attack_type` into raw-record classification and ML length features; generic network records could also reach Isolation Forest and anomalous results could emit alerts alone. The corrected parser removes ground-truth fields from detector inputs while retaining raw evidence locally, restricts generic network ML eligibility to high-risk/denied traffic with endpoints, and routes brute-force and scan events through correlation. These controls passed the backend regression suite. They do not constitute independent real-data performance validation.

## Final integration validation

### Follow-up verification (2026-12-15)

- A corrected read-only check used the actual `graph_sync_outbox` table. It verified `siem_db`, Alembic revision `20261215_01`, 8 users, 1 log, 0 alerts, 0 incidents, 0 incident-evidence rows, and 1,186/1,186 outbox rows in `synced` state. Incident and evidence orphan counts were zero.
- Neo4j authentication and database selection succeeded on configured database `neo4j` (2026.09.0). Comparing the actual projection key `Event.log_id` against PostgreSQL `log_entries.id` yielded the same sole ID, 6785339; both alert sets were empty. The initial verification query used a nonexistent `Event.id` property and was corrected; it was a query defect, not a graph inconsistency.
- A fresh PostgreSQL catalog query confirmed all ten approved PostgreSQL names absent and `siem_test` retained. No additional database was deleted in this follow-up.
- Frontend regression: 119 passed across 26 files. The complete backend suite subsequently passed on `siem_test` after confirming the database had no public base tables; pytest collected 245 tests and completed without failures. The fixture dropped its test schema on teardown.
- No live Gemini request was made in this follow-up. Existing tests verify bounded retries (503, 503, 200), citations constrained to supplied evidence, authorization scoping, sanitized payloads and 503 behavior using mocked HTTP responses. Successful graph-enhanced live provider response and citations remain unverified; the prior live request ended in 503.
- Cold-start of Neo4j via `start-siem.ps1` was not attempted because that would require stopping the running user-managed Desktop DBMS. Its already-running connection path was verified previously. Application ports 8000/5173 were not listening after the test attempts; PostgreSQL and Neo4j were left running.
- Research claims of 2,613,153 records, a 3,000-row synthetic model artifact, perfect stored synthetic metrics, and 27.8/36.5 ms timeline/graph latencies are not substantiated as current end-to-end evaluation results. The 3,000 rows and 1.00 scores describe synthetic artifact metadata. The requested six real datasets remain unavailable, so dataset metrics and rules-only/Isolation Forest-only/hybrid held-out comparisons remain pending. The reproducible 18-example pilot is only fixture evidence; it does not validate those requested claims.

- PostgreSQL server version: 18.6. Configured and connected application database: `siem_db`; migration revision: `20261215_01`.
- Before migration, the database was checked for active uploads, deletions, investigations, transactions and queries; none were active. Existing backup `backend/backups/siem_db_pre_correlation_incidents_20261215.dump` was verified and restored to isolated `siem_test`; a full schema/data comparison matched before upgrade. No existing application data was deleted or reset.
- Approved revision `20261215_01` was applied to `siem_db`. Post-migration counts: users 8 (admin 2, analyst 3, user 3), logs 1, alerts 0, incidents 0, incident evidence 0; the pre-existing graph outbox count was 1186. Incident foreign keys to alerts/users use `SET NULL`; evidence foreign keys to incidents/logs use `CASCADE`. Orphan counts are zero. New incident tables are empty, and existing user/log/role counts are unchanged.
- Migration upgrade, compatibility, downgrade guard and re-upgrade were exercised on isolated PostgreSQL before the application migration. No downgrade was run against `siem_db`.
- Backend suite: 219 passed, 0 failed, 0 skipped, against isolated PostgreSQL `siem_test`. Coverage includes detection, incidents, lifecycle, RBAC, parsers, timelines, notifications, uploads, deletion/re-upload, and dashboard/report consistency. Frontend: 119 passed across 26 files; production build passed.
- The full backend suite passed with 219 tests, 0 failures and 0 skips after the cleanup fixture changes. The preserved `siem_test` database returned to zero application tables.
- Neo4j authentication passed against configured application database `neo4j` on `bolt://127.0.0.1:7687` (Neo4j Enterprise 2026.09.0). The 1,186 PostgreSQL outbox entries were all `synced`: 1,185 completed deletion receipts and one current log projection. The bounded repair pass scanned current PostgreSQL logs and alerts; the existing event ID matched exactly and alert/event ID sets matched. No pending/retrying/processing outbox jobs remained.
- Live upload, duplicate detection, projection, deletion and same-dataset re-upload passed against isolated PostgreSQL `siem_test` and Neo4j test database `siem-test-218024441c3f`. A five-event brute-force upload produced one correlated incident, five evidence links, one alert, five Event nodes and the anchor Event-to-Alert `TRIGGERED` edge. Deletion completed in PostgreSQL and Neo4j; re-upload projected again without duplicate graph nodes. The graph test database was dropped after validation.
- A background worker startup/restart probe on isolated databases recovered queued work after a worker stop/start. All six event jobs and the correlated alert job reached `synced`; event IDs matched PostgreSQL and the `TRIGGERED` relationship was present.
- `start-siem.ps1` was executed against the isolated PostgreSQL and Neo4j test databases. It returned HTTP 200 for both backend and frontend and reported Neo4j authenticated. Only the frontend/backend processes started by that run were stopped afterward. The cold-start branch for Neo4j was not exercised because the user-managed Desktop DBMS was already running; the existing Desktop store and credentials were left intact. The configured Desktop store is owned by the interactive Win11 account, so unattended startup-task creation under the sandbox identity remains unsupported.
- Gemini returned HTTP 503 during the graph-enhanced investigation even after bounded retries. Before the provider call, the actual investigation workflow reported `graph_context_status=verified` for five authorized PostgreSQL evidence records, and all five outbound signals were marked graph-verified; a synthetic raw-log canary was absent from the sanitized payload. Therefore graph retrieval/authorization/privacy passed, but successful live Gemini graph-enhanced output and citations remain unverified. The earlier PostgreSQL-only probe passed. Billing settings were not changed.
- The user confirmed all six requested datasets are unavailable. Research evaluation remains pending; no synthetic replacement or research metric is reported.

## Remaining limitations

- Cold Neo4j startup under the owning Win11 account remains to be tested; current verification connected to the already running Desktop DBMS.
- Successful Gemini graph-enhanced provider output remains blocked by HTTP 503, although PostgreSQL verification of actual graph relations and outbound privacy controls passed.
- Real dataset confusion matrices, accuracy, precision, recall, F1, false-positive rates and per-attack results remain unavailable.
- Production operations still require environment-specific security, monitoring, restore and capacity review.

## Existing temporary databases

Cleanup was performed only after the user's approval. Exactly these ten empty PostgreSQL databases were dropped after verifying zero user tables, active connections, prepared transactions, replication slots and runtime/test references: `siem_auth_graph_test_20261207`, `siem_auth_test_20261207`, `siem_swagger_test_20261207`, `siem_test_account_feedback_03739dd86346`, `siem_test_deploy_777a5917ac9b`, `siem_test_feedback_final_a202eb960e72`, `siem_test_final_c0a0614ccc25`, `siem_test_focus_ba132415a714`, `siem_test_live_73303ab2cdb7`, and `siem_test_portal_a369673b9808`. The empty Neo4j test database `siem-test-218024441c3f` was also dropped after confirming zero nodes, relationships and active transactions. The dedicated `siem_test` was preserved.

PostgreSQL test databases retained: `siem_auth_migration_test_20261207`, `siem_browser_test_babf724a9285`, `siem_test`, `siem_test_browser_35ae0e9731b5`, `siem_test_browser_7b7de5fe4239`, `siem_test_deploy_browser_40139be56431`, `siem_test_feedback_browser_d7dfe13f8858`, and `siem_test_graph_index_29960561f382`. The last large browser/deploy DB contains 20 tables, three users and 113,874 outbox rows (~192 MB). None was modified.

Pre-existing Neo4j test databases retained: `siem-test-35ae0e9731b5` (offline), `siem-test-40139be56431` (online; MITRE reference nodes), `siem-test-73303ab2cdb7` (offline), `siem-test-777a5917ac9b` (offline), `siem-test-7b7de5fe4239` (offline), and `siem-test-a369673b9808` (offline). Their contents were not altered.

The PostgreSQL test fixture now drops its test schema and disposes its engine in `finally`, including failure teardown, while preserving the dedicated database. Opt-in live graph tests require a fresh absent `siem-test-<12 hex>` name; the fixture drops only the database it created in `finally`. Both success and intentional-failure teardown paths were exercised and left no test schema/database behind.
