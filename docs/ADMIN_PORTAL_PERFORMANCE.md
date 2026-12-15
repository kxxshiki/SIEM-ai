# Admin Portal performance baseline

The target is 50 ms from interaction to the corresponding data appearing in the browser. This baseline exceeds the target.

The December 9, 2026 run used headless Microsoft Edge, a production frontend bundle, a local API, and an isolated PostgreSQL database. The benchmark created an administrator and used the application's actual empty results with no injected security events. Neo4j and Gemini were unavailable. The measured build preceded the final animation and System Settings request changes.

Navigation times start at document navigation and end two animation frames after the page's result marker appears. Cold and warm refer to the browser HTTP cache. The API process and PostgreSQL stayed running. Date range times start at selection and end after the corresponding resource request and result marker. Each percentile uses the nearest-rank method. Three observations per cell make p95 and p99 equal to the maximum. One-off observations are labeled separately.

| Page or interaction | Cold p50 / p95 / p99 (ms) | Warm p50 / p95 / p99 (ms) |
| --- | ---: | ---: |
| All measured navigations | 759 / 940 / 2319 | 303 / 509 / 771 |
| Global Dashboard | 537 / 866 / 866 | 309 / 509 / 509 |
| User Management and Audit Logs | 586 / 763 / 763 | 255 / 269 / 269 |
| Log Management, Upload History, and Log Directory | 836 / 888 / 888 | 299 / 553 / 553 |
| Security Alerts and Threat Monitoring | 767 / 935 / 935 | 272 / 441 / 441 |
| Spam Alerts | 735 / 759 / 759 | 165 / 186 / 186 |
| AI Analysis | 761 / 925 / 925 | 305 / 354 / 354 |
| MITRE ATT&CK | 765 / 787 / 787 | 289 / 348 / 348 |
| Detection Rules | 813 / 835 / 835 | 372 / 456 / 456 |
| Security Reports | 825 / 847 / 847 | 367 / 386 / 386 |
| Feedback Management | 833 / 1289 / 1289 | 319 / 400 / 400 |
| System Settings | 940 / 2319 / 2319 | 351 / 431 / 431 |
| Threat Graph connection status | 719 / 780 / 780 | 295 / 486 / 486 |
| Account Information | 689 / 716 / 716 | 253 / 257 / 257 |
| Account Sessions | 394 / 787 / 787 | 333 / 771 / 771 |
| Connected Accounts | 237 / 258 / 258 | 235 / 372 / 372 |
| Security Reports date range | 127 / 130 / 130 | 129 / 146 / 146 |
| Detection Rules date range | 150 / 162 / 162 | 147 / 154 / 154 |
| Feedback Management date range | 141 / 142 / 142 | 130 / 162 / 162 |
| Log Management, Upload History, and Log Directory date range | 105 (one sample) | 110 (one sample) |
| Security Alerts and Threat Monitoring date range | 201 (one sample) | 177 (one sample) |
| MITRE ATT&CK date range | 150 (one sample) | 125 (one sample) |

## Changes and remaining bottlenecks

- Admin Security Reports uses one date-scoped response for metrics, charts, recent records, exports, and readiness evidence. It previously made separate summary, alerts, logs, and uploads requests with different date coverage.
- Detection Rules uses grouped PostgreSQL counts and a bounded timeline. It previously downloaded up to 500 alerts and counted matches in the browser. The migration adds indexes for rule activity, audit history, and feedback retrieval.
- Admin Log Directory search now uses a React transition and removes the fixed 60 ms delay. Updated Admin Portal charts render their data without the animation interval. System Settings checks independent services concurrently.
- Full navigation includes JavaScript loading, application initialization, authenticated requests, and rendering. The benchmark records elapsed user-visible time. Its trace cannot attribute a specific share to each stage.
- PostgreSQL lock contention prevented the configured database from applying its pending graph outbox migration. Later indexes remain pending there. Verification used an isolated PostgreSQL database.
- Populated charts and graph projections, cold API and database caches, all searches and pagination paths, and operation completion times remain unmeasured. Bulk PostgreSQL deletion and manual Gemini analysis still wait for their underlying operations. CSV export is generated from the bounded client-side report. Neo4j cleanup has its own asynchronous completion status.

## Readiness references

The report maps selected controls to records available in the chosen period and lists evidence gaps. It shows **Not Assessed** when evidence is unavailable. [ISO/IEC 27001:2022](https://www.iso.org/standard/27001) · [NIST CSF 2.0](https://tsapps.nist.gov/publication/get_pdf.cfm?pub_id=957258) · [AICPA Trust Services Criteria](https://www.aicpa-cima.com/resources/download/2017-trust-services-criteria-with-revised-points-of-focus-2022) · [PCI DSS v4.0.1](https://blog.pcisecuritystandards.org/just-published-pci-dss-v4-0-1)
