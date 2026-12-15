# Deployment Readiness

## Decisions

| Use | Decision | Evidence |
|---|---|---|
| Application demonstration | **GO with limits** | 218 backend tests passed, 119 frontend tests passed, frontend build passed, and the isolated migration was validated. Use non-sensitive demo data; disclose that live Neo4j is unavailable and Gemini returned HTTP 503. |
| Production deployment | **NO-GO** | Application migration is pending approval; Neo4j consistency/recovery is unverified; Gemini's live request failed; real dataset evaluation and deployment-environment security/monitoring review are outstanding. |
| IEEE research submission | **NO-GO** | All six requested datasets are unavailable, so there are no held-out metrics or per-attack results. No independent AI quality ratings exist. |

## Database and migration status

- Local PostgreSQL is version 18.6. `siem_test` is a separate empty test database, and the test fixture checks the connected database name before managing its schema.
- The full backend suite passed: 218 passed, 0 failed, 0 skipped. The new migration was applied and rolled back only on an isolated compatibility schema; sentinel records survived, and downgrade refuses to discard stored incidents. The test database was cleaned afterward.
- Existing application database `siem_db` remains at Alembic revision `20261212_01`; no schema or data migration was applied.
- A custom-format backup was created at `backend/backups/siem_db_pre_correlation_incidents_20261215.dump` (110,090 bytes, 212 archive entries). It passed `pg_restore --list` and a full restore to `siem_test`; all 21 table names, row counts, and Alembic revision matched `siem_db`. The temporary restored schema was removed, leaving `siem_test` empty.
- **Approval required:** applying `alembic upgrade head` to `siem_db`. This is the only existing application database migration requested; it has not been run.

## Live service consistency

- **PostgreSQL:** isolated test schema migration checks passed. Production application schema remains at its prior revision and was not changed.
- **Neo4j:** the configured local Bolt endpoint refused connections. No live graph projections or PostgreSQL/Neo4j consistency checks were possible. The backend's mocked graph tests cover queue behavior but do not establish live consistency.
- **Gemini:** the configured model received one bounded probe containing one synthetic allowlisted signal and returned HTTP 503. No actual event text, raw logs, IPs, or database records were transmitted. No retry or billing-setting change was made.
- **Processes:** no frontend/backend server was started. Test commands exited; the PostgreSQL service was left running and untouched. No Neo4j process was started or stopped.

## Test results

- Backend: **218 passed, 0 failed, 0 skipped** across `app/tests` and `unit_tests`, using the isolated PostgreSQL test DB.
- Frontend: **119 passed across 26 files**; TypeScript and Vite production build passed on the unchanged frontend revision.
- Live Neo4j scenarios and successful live Gemini investigations were blocked by the service results above, not counted as passing tests.
- Dataset evaluation: not run because all six requested datasets are unavailable. No substitute datasets or synthetic benchmark results are presented as final research evidence.

## Manual verification steps

1. Start the existing Neo4j DBMS and confirm the configured database and credentials can run `RETURN 1`; do not point live graph tests at the application graph database.
2. Configure a separate Neo4j test database named `siem-test-<12 hex digits>` and its `SIEM_TEST_NEO4J_*` credentials. Run graph upload, incident/evidence projection, duplicate upload, delete, re-upload, outage/restart recovery, and pending-outbox reconciliation checks. Compare PostgreSQL IDs/relationships with Neo4j before declaring sync complete.
3. Confirm Gemini service availability through the configured model using only synthetic or authorized minimal evidence. For workflow-level validation, compare PostgreSQL-only and PostgreSQL-verified graph modes and inspect citations and outbound allowlisted fields.
4. Provide the six real datasets and their ground-truth definitions. Run the held-out evaluation with a consistent split and report confusion matrices and per-attack metrics without matching alert totals to malicious-row totals.
5. After reviewing this report and confirming the backup/rollback plan, approve or decline the migration of `siem_db`. No production migration runs without that approval.

## Remaining blockers

- Approval to migrate `siem_db`.
- Live Neo4j test database and connectivity.
- Successful bounded Gemini request using the configured model.
- The six requested datasets and label definitions for real evaluation.
- Operational monitoring, restore, and security review for the deployment environment.
