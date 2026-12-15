# Research Results

## Final validation measurements

| Measurement | Result | Method / limit |
|---|---|---|
| Backend tests | 218 passed, 0 failed, 0 skipped | Complete `app/tests` and `unit_tests` suite against isolated PostgreSQL 18.6 database `siem_test`. |
| Frontend tests | 119 passed across 26 files | Vitest; no frontend source changed during final backend validation. |
| Frontend production build | Passed | TypeScript check and Vite production build. |
| Isolated migration validation | Passed | Upgraded new migration, checked preserved sentinel records and nullable confidence, tested rollback guard, and re-upgraded. No application DB migration was run. |
| Application database | Not migrated | `siem_db` remains at Alembic revision `20261212_01`; final migration requires user approval. |
| Neo4j live integration | Blocked | Configured local endpoint refused the connection. No graph consistency claim is made. |
| Gemini live probe | HTTP 503 | One request with a synthetic abstract signal only; no raw log or real evidence was sent, and no retry was made. |
| Requested datasets | Unavailable | User confirmed all six inputs are unavailable. No synthetic substitute was used. |

## Dataset results

No held-out evaluation was run. Therefore confusion matrices, accuracy, precision, recall, F1, false positive rate, per-attack metrics, and alert counts are all **NA**, not zero. The six requested datasets were confirmed unavailable:

- `cybersecurity.csv`
- `Windows.csv`
- `Magnet_CTF_2019_Windows_Desktop_evt.csv`
- `Linux_2k_log.txt`
- `CloudWatch_Traffic_Web_Attack.csv`
- `WEB_APPLICATION_PAYLOADS.jsonl`

The checked-in model artifact still reports synthetic training data and perfect metrics on its synthetic holdout. Those values are not evidence of real-world performance. Ground-truth field exclusion is covered by the backend tests; the evaluation must still be rerun against approved real inputs.

| Dataset / system | n | TP | FP | TN | FN | Accuracy | Precision | Recall | F1 | FPR |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| cybersecurity.csv, held-out test | NA | NA | NA | NA | NA | NA | NA | NA | NA | NA |
| Windows.csv incident grouping | NA | NA | NA | NA | NA | NA | NA | NA | NA | NA |
| Magnet CTF Windows events | NA | NA | NA | NA | NA | NA | NA | NA | NA | NA |
| Linux_2k_log.txt correlation | NA | NA | NA | NA | NA | NA | NA | NA | NA | NA |
| CloudWatch web traffic | NA | NA | NA | NA | NA | NA | NA | NA | NA | NA |
| Web payload signatures | NA | NA | NA | NA | NA | NA | NA | NA | NA | NA |

## Existing pilot report

`research/siem_ablation/README.md` contains a previous pilot report on an 18-example hand-authored fixture. Its reported results predate the detector changes and were not reproduced here; they are not cybersecurity.csv results. No human AI-quality ratings are available. A live Gemini request returned HTTP 503, and Neo4j was unavailable, so graph-enhanced provider quality was not evaluated.
