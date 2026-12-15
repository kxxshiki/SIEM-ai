# SIEM Implementation Audit

Audit date: 2026-12-15. Scope: the checked-out `SIEM-ai` repository. Findings distinguish repository evidence from claims that need runtime data.

## Feature status

| Area | Status | Verified finding |
|---|---|---|
| React portals, authentication and RBAC | Implemented | Existing routes, scoped API dependencies and separate user/admin/analyst flows remain present. The current regression suites include RBAC and cross-user scope coverage. |
| Log ingestion and PostgreSQL persistence | Implemented, with fixes | Both the staged upload worker and synchronous normalized upload route persist logs before detection. PostgreSQL log timestamps are event time; `created_at` records ingestion time; Alert `created_at` is the alert/detection record time. |
| Detection signatures | Implemented, limited | Rules are keyword/event-type classifiers, not a general-purpose SIEM query language. Exact conditions are in [DETECTION_RULES.md](DETECTION_RULES.md). |
| Brute-force and port-scan correlation | Implemented after correction | Thresholds now use PostgreSQL event timestamps, account/session scope and source IP. Events remain stored; one correlated alert is created per active incident, with source-log IDs retained in a separate evidence table. Defaults are configurable. |
| Isolation Forest / Random Forest | Implemented, not validated for production | Both serialized scikit-learn estimators load and predict. The saved metrics identify synthetic training data; no independent real-data validation is recorded. See [ML_CONFIGURATION.md](ML_CONFIGURATION.md). |
| Redis | Partially implemented / optional | Redis supports rate limiting and legacy counters when enabled. `REDIS_ENABLED` defaults to false in development; Redis is not required by the new PostgreSQL correlation service. Production configuration validation requires Redis for distributed rate limiting. |
| Risk, severity and confidence | Implemented, semantics corrected | Rule risk scores and severity are separate from model probability. Rule confidence is now null (not calibrated); Random Forest output retains its class probability. `confidence_score` is a heuristic investigation score, not a statistical probability. |
| PostgreSQL / Neo4j | Implemented | PostgreSQL is authoritative. Neo4j is a derived projection fed by a persistent outbox with retry state, bounded work and deletion receipts. Projection completion is separate from database ingestion completion. |
| Gemini / LangGraph | Implemented, graph mode added | Current graph has retrieve → sanitize → analyze → publish nodes. PostgreSQL evidence is authorized before use; external input consists of abstract pseudonymous boolean signals. `postgres_graph` adds bounded Neo4j relations and includes them only after endpoint and indicator checks against PostgreSQL. |
| Custom detection rules | Implemented | Active rules compare an exact normalized field value; they do not run arbitrary SQL or Cypher. |
| Research evaluation | Partial | A checked-in 18-event hand-authored fixture and a pilot script/report exist under `research/siem_ablation`. The requested CSV/log corpora are absent. A held-out cybersecurity.csv runner is added under `research/evaluation`; it has not been run because its input data is unavailable. |

## Alert flood investigation

The user confirmed `cybersecurity.csv`, `Windows.csv`, `Magnet_CTF_2019_Windows_Desktop_evt.csv`, `Linux_2k_log.txt`, `CloudWatch_Traffic_Web_Attack.csv` and `WEB_APPLICATION_PAYLOADS.jsonl` are unavailable. Thus the reported exact 10,000/10,000 output and web-object syntax count cannot be independently reproduced here.

The code path nevertheless contained a verified mechanism capable of flooding alerts:

1. Structured records without an explicit event message are serialized into `raw_log`.
2. The dataset fields `label` and `attack_type` were included in that serialization. The severity classifier searches for the substring `attack`, which occurs in the field name `attack_type`; this can classify otherwise benign rows as high severity. Event-type keyword detection could also see values in ground-truth columns.
3. The ML feature vector included the serialized record length, so those fields could also affect model input indirectly.
4. Network events such as `General Network Traffic` were treated as specific event types by the ML eligibility gate. This made generic records eligible even without a high-risk signal.
5. The checked-in Isolation Forest reports `contamination=0.25`. Prediction diagnostics using the actual saved artifacts flagged all six representative flow vectors as anomalous while Random Forest classified most as `Normal`; production logic allowed the Isolation Forest result alone to emit an alert.

The parser/classifier and feature path now remove `label` and `attack_type` before detector classification or length calculation. Original `raw_log` remains local PostgreSQL evidence. Generic network events require high/critical severity or a denied action and network endpoints before ML evaluation. The production upload paths now route brute-force and port-scan rows through the incident correlator rather than emitting per-event alerts. The complete backend suite passed after correcting the integration failures described in the final validation.

## Final integration validation

- PostgreSQL 18.6 is running locally. `siem_test` is a distinct empty test database; the test harness now loads its trimmed URL from `backend/.env` and rechecks the actual connected database name before creating or dropping tables.
- All 218 backend tests passed (0 failed, 0 skipped) on `siem_test`, covering RBAC, detection, correlation incidents, lifecycle, parser, timeline, notifications, upload/delete/re-upload, and dashboard/report consistency. Frontend verification from the unchanged frontend revision passed 119 tests across 26 files and the production build.
- The new Alembic migration upgraded, preserved sentinel user/log/alert data, retained a null-confidence alert through a downgrade, refused rollback while incident rows existed, and re-upgraded successfully on the isolated test schema. The test schema was cleaned after validation.
- Application database `siem_db` remains at revision `20261212_01`; no application migration or data mutation was performed. A custom-format pre-migration backup is at `backend/backups/siem_db_pre_correlation_incidents_20261215.dump` (110,090 bytes, 212 archive entries). `pg_restore --list` and a restore to `siem_test` passed; all 21 table names, row counts and the Alembic revision matched. The temporary restored schema was removed and `siem_test` returned to zero tables.
- Neo4j at the configured local Bolt endpoint refused connections. Consequently no live graph projection, incident relationship, deletion, duplicate, outage recovery, restart recovery, or reconciliation test is claimed. Existing mocked graph-worker tests passed.
- The configured Gemini key is present. One bounded request containing only a synthetic abstract signal received HTTP 503 from the provider. No real PostgreSQL evidence or raw log was sent; no retry or billing change was made.
- The user confirmed all six requested datasets are unavailable. Dataset confusion metrics and per-attack performance therefore remain unmeasured.

## Confirmed limitations

- Saved ML artifacts are pickle files. Only load repository-controlled artifacts; pickle is executable serialization.
- Existing model metrics report `data_source=synthetic`, `training_rows=3000`, and perfect held-out metrics on that synthetic split. Those figures are not cybersecurity.csv performance.
- The stored `confidence_score` calculation is heuristic and combines risk, related-event count, an ML agreement flag and prior confirmed activity. It can set investigation status automatically. Manual alert actions remain available; human confirmation is not encoded as a separate approval requirement.
- Neo4j live consistency remains unverified because the endpoint refused connections. Graph retrieval and worker behavior are covered by mocks only.
- Gemini request shape and data minimization are covered by tests; the one live synthetic probe received HTTP 503, so successful provider execution and citation behavior remain unverified.
- The migration has only been exercised against the isolated test schema. Applying it to `siem_db` requires the user's explicit approval; the existing DB is still on its prior revision.
- Dataset validation is blocked by missing inputs, confirmed unavailable by the user.
