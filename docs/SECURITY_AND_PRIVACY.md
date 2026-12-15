# Security and Privacy Audit

## Verified controls

- API routes use role and upload/session scope checks; investigation retrieval applies the same PostgreSQL scope.
- PostgreSQL remains the authoritative evidence store. Gemini receives only pseudonymous numeric evidence references and a strict set of booleans. No raw logs or direct identifiers are sent.
- Graph context is opt-in, bounded to authorized PostgreSQL evidence IDs, restricted to known labels/relationship types, checked against PostgreSQL and reduced to booleans before provider input.
- Prompt content is server-constructed; log data is never inserted into the prompt as instructions. AI output must pass a strict Pydantic schema and reference/type checks.
- AI output is read-only. No model path applies remediation or changes severity, risk, status or detection configuration.
- AI request quota/rate limits, provider timeouts, bounded output size and tracing disablement are present.
- Production configuration validates secure database/graph endpoints, required secrets, HTTPS and Redis-backed rate limiting.

## Changes in this audit

- Ground-truth labels are excluded from detector classification and ML length features while raw evidence remains local.
- Rule alerts without a calibrated model probability expose null confidence rather than invented fixed probabilities.
- Correlation evidence is stored in PostgreSQL and scoped by owner/session. The evidence endpoint filters returned log IDs by the caller’s visible uploads and does not return raw log text.
- JSON parse errors now include line/column details instead of falling back to treating malformed JSON as plain text.

## Remaining security work

The backend integration suite, live database authorization checks for new incident evidence, live graph authorization tests, prompt-injection tests against an actual provider, threat modeling, dependency audit, secret scan and deployment penetration test were not run. Existing model pickle files must be treated as trusted executable artifacts. AI recommendations and heuristic investigation scores are not independent confirmation of compromise.
