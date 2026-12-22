# Graph Schema

## PostgreSQL source schema

Relevant source tables are `uploads`, `log_entries`, `alerts`, `correlation_incidents`, `correlation_incident_evidence`, `graph_sync_outbox`, `users` and `mitre_techniques`. A correlation incident stores account/session scope, event type, source IP, first/last event time, event count, configured threshold/window, and its one alert ID. The evidence table links incident IDs to the original log IDs and event times. These tables were added without a PostgreSQL server-version upgrade.

## Neo4j projection

The graph writer uses idempotent `MERGE` operations and uniqueness constraints for:

- Nodes: `Event(log_id)`, `Alert(alert_id)`, `IP(address)`, `User(username)`, `Device(name)`, `MitreTechnique(technique_id)`, and `MitreTactic(name)`.
- Relationships: `GENERATED`, `PERFORMED`, `INVOLVED_IN`, `SENT_TO`, `TRIGGERED`, `MAPPED_TO`, and `BELONGS_TO`.
- Projection metadata: upload ID, owner ID, session ID, and ingestion time are set on projected events and alerts where available.

PostgreSQL is authoritative; Neo4j is rebuildable projection data. Retry state lives in PostgreSQL. Deletion operations preserve graph deletion receipts until graph deletion succeeds. Removing source events also removes any correlation incident depending on those evidence rows and includes its alert in the graph deletion batch.

## Graph-grounded investigation

`postgres_graph` queries at most the selected PostgreSQL evidence IDs, up to 64 local graph relationships, and only the allowed entity/relationship types. The query does not run arbitrary Cypher and does not return graph properties to Gemini. The backend compares graph endpoints and indicator values against authorized PostgreSQL rows and checks the 24-hour relationship window. Stale or unmatched graph edges are rejected. Gemini receives only numeric evidence references and booleans indicating correlation, mapping and verified graph support.

## Live integration validation (2026-12-15)

The configured Neo4j Desktop instance authenticated on database `neo4j` (Enterprise 2026.09.0). The application PostgreSQL database had 1,186 synced outbox rows: 1,185 completed deletion receipts and one current log projection. The bounded repair pass found the PostgreSQL log ID in Neo4j and no missing alert projections; no pending or retrying jobs remained.

An isolated database `siem-test-218024441c3f` was used for API upload, duplicate prevention, deletion, re-upload, brute-force incident correlation and worker restart recovery. Five incident evidence logs and one correlated alert projected as five `Event` nodes, one `Alert` node and the triggering Event-to-Alert edge. PostgreSQL and Neo4j IDs matched, and delete/re-upload restored the expected projection. The empty temporary Neo4j database was dropped after validation.

Graph-enhanced investigation retrieved five PostgreSQL-authorized evidence records and verified common-entity graph relationships for all five; the sanitized outbound signals included only abstract booleans and omitted a raw-log canary. The configured Gemini provider returned HTTP 503 after bounded retries, so a live graph-enhanced answer was not produced. See [DEPLOYMENT_READINESS.md](DEPLOYMENT_READINESS.md) for the remaining provider and cold-start limitations.
