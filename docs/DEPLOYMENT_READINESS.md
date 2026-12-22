# Deployment Readiness

## Decisions

| Use | Decision | Evidence |
|---|---|---|
| Application demonstration | **GO with limits** | Backend and frontend regressions passed; `start-siem.ps1` returned HTTP 200 for both portals; live Neo4j authentication, projection, deletion/re-upload, incident correlation and worker restart recovery passed on isolated test databases. Disclose that Gemini returned HTTP 503 in the graph-enhanced live run. |
| Production deployment | **NO-GO** | Cold-start Neo4j startup is unverified; Gemini graph-enhanced output failed with HTTP 503; deployment-specific security/monitoring/restore review and real-dataset evaluation remain outstanding. |
| IEEE research submission | **NO-GO** | All six requested datasets are unavailable; no real-data held-out results or per-attack metrics exist. |

## Database and migration status

- PostgreSQL 18.6. The configured and connected application database was verified as `siem_db` before applying the explicitly approved Alembic revision `20261215_01`.
- Before migration, active uploads, deletions, investigations, transactions and other active queries were absent. The existing custom-format backup `backend/backups/siem_db_pre_correlation_incidents_20261215.dump` was verified by archive listing and full restore to isolated `siem_test`; table names and row counts matched before upgrade.
- Revision `20261215_01` is now applied to `siem_db`. Post-migration counts: 8 users (2 admin, 3 analyst, 3 user), 1 log, 0 alerts, 0 incidents, and 0 incident-evidence rows. The prior graph outbox count is preserved at 1186. Foreign keys were verified and orphan counts are zero. Existing data was not reset or deleted.
- Isolated migration upgrade, downgrade guard and re-upgrade checks passed before the approved application upgrade. No destructive rollback was performed against `siem_db`.
- `siem_test` was isolated by database name and test-harness guard, used for backend regressions and live graph validation, and returned to an empty schema after use.

## Live service consistency

- **Neo4j authentication:** passed against configured database `neo4j`, URI `bolt://127.0.0.1:7687`, Neo4j Enterprise 2026.09.0. The running Desktop instance is user-managed and remains running.
- **Application graph reconciliation:** all 1,186 outbox rows are `synced` (1,185 completed deletion receipts and one current log). A bounded repair pass scanned current PostgreSQL logs and alerts. PostgreSQL and Neo4j Event ID sets matched exactly (one ID); both Alert ID sets were empty. No jobs were pending, retrying or processing.
- **Live graph workflow:** against isolated PostgreSQL `siem_test` and Neo4j test database `siem-test-218024441c3f`, upload/projection, duplicate prevention, deletion and same-dataset re-upload passed. A five-event brute-force upload produced one correlated incident with five evidence links and one alert; Neo4j showed five events, one alert and the anchor `TRIGGERED` edge. Deletion removed the projection, re-upload rebuilt it, and the background worker recovered queued work after stop/start. PostgreSQL/Neo4j IDs matched. The temporary Neo4j test database was dropped after validation.
- **Startup workflow:** `start-siem.ps1` ran against the isolated test targets, returned HTTP 200 for backend and frontend, and reported Neo4j authenticated. Only test-started application processes were stopped. This verified connection to the already running Desktop DBMS, not its cold-start branch. Startup scripts parsed successfully; the PowerShell 5.1 authentication probe quoting was corrected. The existing Desktop data store and credentials were not altered.
- **Gemini:** bounded retries allow two exponential-backoff retries for transport errors and HTTP 500/502/503/504; HTTP 429 is not retried. PostgreSQL-only validation previously succeeded. In the latest graph-enhanced run, authorized PostgreSQL evidence matched real graph relationships (`graph_context_status=verified`) for five evidence rows. Five sanitized outbound signals were graph-verified, and a raw-log canary was absent. Gemini then returned HTTP 503 after bounded retries, so a live graph-enhanced answer and citations remain unverified. Billing settings were not changed.
- **Processes:** frontend/backend processes started by the startup test were stopped. PostgreSQL and Neo4j were left running. No unrelated process or database service was stopped.

## Regression results

- Backend: **219 passed, 0 failed, 0 skipped**, full `app/tests` and `unit_tests` suite on isolated PostgreSQL. The focused live upload/correlation/projection/delete/re-upload test also passed.
- Frontend: **119 passed across 26 files**; production build passed in the prior validation run. No frontend source changed in this run.
- These suites cover authentication/RBAC, detection, incident deduplication/lifecycle, parser behavior, timeline filters, notifications, uploads, deletion/re-upload, graph UI states, AI request handling, and dashboard/report consistency. Live graph projection and worker recovery passed; successful Gemini graph-enhanced output did not.
- Dataset evaluation was not run because all six inputs are unavailable. No research metrics were fabricated.

## Manual validation instructions

1. From the interactive Windows account that owns the existing Neo4j DBMS, test the cold-start path of `start-siem.ps1` while preserving the current store. This validation exercised the already-running connection path.
2. Repeat the isolated graph lifecycle/recovery scenario after future graph-service changes. Compare PostgreSQL IDs and relationships before declaring graph synchronization complete.
3. Retry Gemini graph-enhanced investigation when the configured service is available. Confirm `graph_context_status=verified`, valid evidence citations and absence of raw log fields in outbound requests.
4. Supply the six real datasets and their label definitions. Run rules-only, Isolation Forest-only and hybrid evaluation on one consistent held-out split; report actual confusion matrices and per-attack metrics without forcing alert totals.
5. Complete deployment-environment security, monitoring, backup/restore and capacity review before production approval.

## Remaining blockers

### Follow-up verification status

- Corrected PostgreSQL/Neo4j consistency check: revision `20261215_01`; PostgreSQL `graph_sync_outbox` has 1,186 rows, all `synced`; no incident/evidence orphans; PostgreSQL log ID 6785339 matches Neo4j `Event.log_id` 6785339. Neo4j authentication and configured database access succeeded.
- Frontend suite passed 119/119 across 26 files. Backend suite passed all 245 collected tests on isolated `siem_test` after the fixture verified its public schema was empty; teardown completed.
- A fresh PostgreSQL catalog query confirmed all ten approved PostgreSQL test DB names absent and dedicated `siem_test` present. No new DB deletion was attempted.
- Gemini live success/citations remain unverified (previous HTTP 503). Mocked tests cover structured citations, authorization, privacy, retry backoff and error handling.
- Neo4j cold-start remains pending because verifying it requires stopping the user-managed instance; it was kept running as instructed. The connected startup path was already verified.
- The historical 2,613,153-row and 27.8/36.5 ms performance claims lack reproducible artifacts and are marked unverified. Synthetic 3,000-row training and 1.00 metrics are not real-corpus results. All requested real datasets remain unavailable, so research evaluation is pending.

- Cold Neo4j start through `start-siem.ps1` remains unverified because the DBMS was already running; no user-managed database service was stopped for this check.
- Gemini returned HTTP 503 after bounded retries for the graph-verified investigation.
- The six real datasets and their label definitions are needed for research evaluation.
- Deployment-specific operational security and monitoring review is outstanding.

## Temporary database inventory

With the user's approval, exactly ten verified-empty PostgreSQL databases and the empty Neo4j test database created for this validation were removed. PostgreSQL checks confirmed zero application tables, active connections, prepared transactions, replication slots and runtime/test references before deletion. Neo4j checks confirmed zero nodes, relationships and active transactions. No force disconnect was used.

Removed PostgreSQL databases: `siem_auth_graph_test_20261207`, `siem_auth_test_20261207`, `siem_swagger_test_20261207`, `siem_test_account_feedback_03739dd86346`, `siem_test_deploy_777a5917ac9b`, `siem_test_feedback_final_a202eb960e72`, `siem_test_final_c0a0614ccc25`, `siem_test_focus_ba132415a714`, `siem_test_live_73303ab2cdb7`, and `siem_test_portal_a369673b9808`. Removed Neo4j database: `siem-test-218024441c3f`.

Retained PostgreSQL test databases: `siem_auth_migration_test_20261207`, `siem_browser_test_babf724a9285`, dedicated `siem_test`, `siem_test_browser_35ae0e9731b5`, `siem_test_browser_7b7de5fe4239`, `siem_test_deploy_browser_40139be56431`, `siem_test_feedback_browser_d7dfe13f8858`, and `siem_test_graph_index_29960561f382`. The last large browser/deploy DB contains 20 tables, three users and 113,874 outbox rows (~192 MB). None was modified.

Retained pre-existing Neo4j test databases: `siem-test-35ae0e9731b5` (offline), `siem-test-40139be56431` (online; MITRE reference nodes), `siem-test-73303ab2cdb7` (offline), `siem-test-777a5917ac9b` (offline), `siem-test-7b7de5fe4239` (offline), and `siem-test-a369673b9808` (offline). Their contents were not altered.

Future backend tests now clean up in `finally`: PostgreSQL test tables are dropped and the engine is disposed, while the dedicated `siem_test` database is preserved. Opt-in live Neo4j tests require a new absent test database name and drop only the database created by that run. Both successful and intentional-failure teardown paths were verified.
