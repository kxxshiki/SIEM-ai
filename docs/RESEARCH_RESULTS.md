# Research Results

## Final validation measurements

| Measurement | Result | Method / limit |
|---|---|---|
| Backend tests | 219 passed, 0 failed, 0 skipped | Full `app/tests` and `unit_tests` suite against isolated PostgreSQL `siem_test`. |
| Frontend tests | 119 passed across 26 files | Complete Vitest suite. |
| Frontend production build | Passed | TypeScript check and Vite production build. |
| PostgreSQL application migration | Applied and verified | Approved Alembic revision `20261215_01` on `siem_db`; baseline users, roles and logs preserved; incident tables empty; no orphan relationships. |
| Live Neo4j | Passed on isolated test DB | Configured app graph authenticated; current PostgreSQL/Neo4j IDs matched; 1,186 outbox entries were synced. Isolated upload/delete/re-upload, incident projection and worker restart recovery passed. |
| Gemini PostgreSQL-only mode | Passed with synthetic evidence | Validated bounded provider response and citation; no raw or identifying log fields transmitted. |
| Gemini graph-enhanced mode | Graph verification passed; provider unavailable | Workflow verified five graph relationships against authorized PostgreSQL evidence; all five sanitized outbound signals were graph-verified and the raw-log canary was excluded. Gemini returned HTTP 503 after bounded retries, so no answer/citations were produced. |
| Requested datasets | Unavailable | User confirmed all six files unavailable. No substitute data was used. |

## Dataset results

No held-out evaluation was run. Confusion matrices, accuracy, precision, recall, F1, false-positive rate, per-attack metrics, and alert counts are **NA**, not zero. The user confirmed these requested inputs are unavailable:

- `cybersecurity.csv`
- `Windows.csv`
- `Magnet_CTF_2019_Windows_Desktop_evt.csv`
- `Linux_2k_log.txt`
- `CloudWatch_Traffic_Web_Attack.csv`
- `WEB_APPLICATION_PAYLOADS.jsonl`

No malicious-row/alert-count matching was forced. Ground-truth exclusion from detector inputs is covered by regression tests, but evaluation on the actual corpora remains pending.

| Dataset / system | n | TP | FP | TN | FN | Accuracy | Precision | Recall | F1 | FPR |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| cybersecurity.csv, held-out test | NA | NA | NA | NA | NA | NA | NA | NA | NA | NA |
| Windows.csv incident grouping | NA | NA | NA | NA | NA | NA | NA | NA | NA | NA |
| Magnet CTF Windows events | NA | NA | NA | NA | NA | NA | NA | NA | NA | NA |
| Linux_2k_log.txt correlation | NA | NA | NA | NA | NA | NA | NA | NA | NA | NA |
| CloudWatch web traffic | NA | NA | NA | NA | NA | NA | NA | NA | NA | NA |
| Web payload signatures | NA | NA | NA | NA | NA | NA | NA | NA | NA | NA |

## Interpretation limits

## Audit of earlier reported metrics

| Earlier claim | Audit result |
|---|---|
| 2,613,153 records | Not reproducibly tied to an available labeled input, split manifest, or current evaluation artifact. Treat as unverified; no replacement count is asserted. |
| 3,000 ML samples | Verified only as synthetic training-row metadata in the checked-in model artifact documentation, not as real-world evaluation data. |
| Precision/recall/F1 = 1.00 | Synthetic artifact holdout metadata only; not independently reproduced and not evidence of generalization. The 18-row fixture pilot has its own documented results. |
| 27.8 ms timeline latency; 36.5 ms graph latency | No reproducible raw benchmark output, workload definition, sample count, or percentile method supporting these values was found. Mark unverified. |

No suitable labeled corpus was present among the requested project inputs. Thus actual dataset sizes, train/validation/test counts, confusion matrices, accuracy, precision, recall, F1, FPR, attack-type scores, alert reduction, throughput and hardware-controlled end-to-end latency are pending. Rules-only, Isolation Forest-only and hybrid comparisons must use one held-out set and the production detector; no alert-count matching is performed. LLM quality remains unmeasured because the live graph-enhanced Gemini call returned HTTP 503 before producing a cited answer. The tests simulate valid responses/citations and bounded 503 retries but are not live-provider results.

The only recorded hardware metadata is from the earlier 18-example fixture pilot: Windows host, Python 3.10.0, 12 logical CPUs, 16,849,293,312 bytes RAM; GPU inventory unavailable. It is not a controlled or freshly reproduced benchmark environment. Dataset-specific split sizes, model comparisons, alert reduction, throughput, p50/p95/p99 latency and end-to-end timing therefore remain **pending**. No live corpus size or performance value is inferred from PostgreSQL row totals or the fixture benchmark.

## C. Correlation Results (RQ2)

The requested Linux and Windows correlation experiments could not be run because `Linux_2k_log.txt` and `Windows.csv` are unavailable in the project and were previously confirmed unavailable by the user. No substitute corpus was used, and no dataset records were inserted into PostgreSQL or projected into Neo4j. The current SIEM correlation groups supported events using event type, source IP, account/session scope and event-time window; `IncidentId` is not an input to that grouping. Because there are no dataset observations, alert reduction, cluster count, timing, graph size, or pairwise grouping agreement cannot be calculated. These values are unavailable, not zero.

| RQ2 measurement | Linux_2k_log.txt | Windows.csv |
|---|---:|---:|
| Dataset availability / records evaluated | Unavailable / NA | Unavailable / NA |
| Alerts before correlation (A) | NA | NA |
| Alerts after correlation | NA | NA |
| Correlated clusters (C) | NA | NA |
| Alert reduction (%) | NA | NA |
| Average alerts per cluster | NA | NA |
| Correlation execution time (seconds) | NA | NA |
| IncidentId pairwise precision | Not applicable | NA |
| IncidentId pairwise recall | Not applicable | NA |
| IncidentId pairwise F1 | Not applicable | NA |
| Neo4j nodes for experiment | NA | NA |
| Neo4j relationships for experiment | NA | NA |

For a valid follow-up, measure `A` by running the same dataset through the current detector before correlation, then run the same parsed records through the production correlation path in an isolated PostgreSQL database and a fresh isolated Neo4j database. For Windows, use `IncidentId` only after clustering to form pairwise gold labels; never include it in parser, feature, rule, or grouping inputs. Report clusters and graph counts from the isolated experiment databases and remove only resources created for that run.

The checked-in model artifacts report synthetic training data and perfect metrics on a synthetic holdout. These are not measurements on the requested real datasets. `research/siem_ablation/README.md` contains an earlier 18-example hand-authored pilot; it predates the detector corrections and was not reproduced. No independent human AI-quality ratings are available. Graph retrieval and privacy checks passed on a live isolated graph database, but Gemini returned HTTP 503 before producing an answer, so graph-enhanced AI quality and citations remain unmeasured.
