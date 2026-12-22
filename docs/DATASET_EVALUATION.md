# Dataset Evaluation Plan and Availability

## Available inputs

The requested `cybersecurity.csv`, `Linux_2k_log.txt`, `Windows.csv` and `WEB_APPLICATION_PAYLOADS.jsonl` were not present under the SIEM project when audited. No 10,000-row count, benign/attack distribution, web-object count or syntax error count is asserted. `backend/unit_tests/fixtures/detection_events.json` contains 18 hand-authored examples and is only a regression fixture.

## Cybersecurity CSV runner

`research/evaluation/evaluate_cybersecurity.py` reads labels separately from parser output, checks parsed logical-row alignment, creates deterministic stratified 60/20/20 partitions (seeds 20261215 and 20261216), does not train or tune on the dataset, and measures only the held-out test split. It reports class distribution, TP/TN/FP/FN, accuracy, precision, recall, F1 and FPR for all-benign, rules/correlation-only, Isolation-Forest-only and combined production detection, plus per-attack-type values. It uses the current detector and correlation service with an isolated in-memory database. It writes JSON and CSV results when the requested file is supplied.

No model training split from this dataset is claimed. Validation is not used for threshold selection. The checked-in model's recorded synthetic provenance is included in the output.

## Remaining evaluation inputs

| Input | Planned evaluation | Status |
|---|---|---|
| `Linux_2k_log.txt` | Parse logical authentication records; brute-force event grouping and threshold behavior | Not measured; input absent |
| `Windows.csv` | Group events and compare incident IDs only after grouping | Not measured; input absent |
| `WEB_APPLICATION_PAYLOADS.jsonl` | Count valid JSON objects and report malformed line/column; evaluate applicable signatures | Not measured; input absent |
| Graph relationships | Compare detected pairs to independent gold links; measure precision/recall, reductions and misses | No gold relationship labels or live Neo4j test instance |
| Gemini pairwise modes | Same evidence in PostgreSQL-only and verified graph modes; anonymized blinded review | No Gemini calls or human ratings performed |

RQ2 correlation output for Linux and Windows is currently unavailable: both datasets were previously confirmed unavailable. Consequently A, post-correlation alert count, C, alert reduction, average alerts per cluster, execution time, Windows `IncidentId` pairwise precision/recall/F1, and per-experiment Neo4j node/relationship totals are NA (not zero). Do not use `IncidentId` as an input to correlation. See [Research Results](RESEARCH_RESULTS.md#c-correlation-results-rq2) for the paper-ready status paragraph and table.

## Latency and environment

One parse timing and one held-out detection timing are exported by the dataset runner; p50/p95/p99 are marked unavailable because one sample cannot support percentiles. Upload throughput, database latency, timeline query latency, graph latency and provider latency require repeatable isolated service measurements and remain unmeasured. Hardware/library metadata is included where the runner can observe it.
