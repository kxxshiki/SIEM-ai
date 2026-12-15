# AI Investigation Workflow

## Modes

The API and AI Analysis UI expose two deterministic evidence modes:

1. `postgres`: authorized PostgreSQL evidence only.
2. `postgres_graph`: the same PostgreSQL retrieval plus a bounded Neo4j neighborhood, verified against PostgreSQL before use.

Both modes retain the existing user scope. In graph mode, unavailable Neo4j, no matching relationships, and stale/unverified context are represented in `graph_context_status` and the result text. Graph context does not replace PostgreSQL evidence.

## LangGraph nodes

1. **retrieve** selects no more than eight events and recorded alert/mapping fields under the caller’s upload/session scope. For a correlation alert, evidence comes from the incident evidence links. Graph mode additionally queries selected event IDs and verifies candidate relationships against PostgreSQL.
2. **sanitize** releases the PostgreSQL transaction and creates an outbound allowlist containing only evidence numbers, correlation/mapping booleans and graph-verification booleans. No raw logs, IPs, usernames, devices, filenames, timestamps or database IDs are sent.
3. **analyze** asks the configured provider to select up to three allowlisted review steps. Gemini model setting defaults to `gemini-3.5-flash-lite`; Ollama is the local alternative. Tracing is disabled; requests have size/time/rate limits and provider error bodies are not returned.
4. **publish** validates structured JSON, rejects unknown references or unsupported step/evidence combinations, and returns read-only review guidance. It does not mutate status, severity, risk score or remediation.

Logs are data, never prompt instructions. The model does not receive database access, arbitrary Cypher or untrusted free-form prompts.

## Reproducibility and validation

The mode is included in the result, cache key and stored analysis output. Use the same alert, scope and focus with each mode for paired evaluation. Human assessment exports remain a future task; no human ratings are claimed. Mock tests cover stale-edge rejection and pseudonymous output, but live Gemini and Neo4j comparisons have not been run.
