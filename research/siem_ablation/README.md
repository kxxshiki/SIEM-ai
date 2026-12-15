# SIEM comparative ablation: reproducible pilot

## Run

From the repository root, using the backend virtual environment:

```powershell
.\backend\venv\Scripts\python.exe research\siem_ablation\compare_detection_stages.py
```

The runner uses only the checked-in fixture and existing detection services. It reads no production/test database, starts no service, calls no external API, and writes reproducible outputs to `results/`. Python dependencies are already present in the backend environment; no dependency or production architecture changes are required.

## Experimental arms and scope

| Requested arm | Existing implementation exercised | What the result means |
| --- | --- | --- |
| LLM–KG with Gemini and Neo4j | Current rule + ML detection stage only | The code runs detection before asynchronous Neo4j projection and Gemini investigation. Neither graph nor Gemini changes event-level threat labels. The result must not be attributed to LLM/KG. |
| LLM-only | Not available | The existing Gemini component selects investigation review steps from abstract signals; no LLM event classifier exists. Metrics and latency are `NA`. |
| Traditional rule-based | Existing signature/threshold rule engine | Measured directly with the same fixture and event normalization. |

Gemini investigations retrieve authorized PostgreSQL evidence and send only sanitized booleans for correlation/mapping to the provider. Neo4j maintains a derived projection and supports relationship views. This repository has no LLM-only threat-classification mode, and its investigation code does not use Neo4j as an LLM evidence source. Therefore a full three-way architecture comparison cannot be reported as measured.

## Dataset and split

The only checked-in labeled corpus found was `backend/unit_tests/fixtures/detection_events.json`: 18 hand-authored regression examples (9 positive, 9 negative). All 18 were evaluated; there is no independent development/test split and no claim of external ground truth. It is a smoke/regression fixture with wording close to the rule vocabulary, so its scores are optimistic indicators of this fixture only.

The public [CICIDS2017 dataset](https://www.unb.ca/cic/datasets/ids-2017.html) provides labeled network flows and flow-statistic CSVs. It was not used: the existing SIEM path normalizes log-message text and its ML detector uses a five-field feature vector (hour, severity, event type, raw text length, and high-severity flag). Passing CIC flow feature rows through that pipeline would discard most features and would not be a valid comparison without changing the model/data adapter.

## Controlled procedure

- Same timestamp, normalized rows, fixture labels, and 18-event batch for both measured detector stages.
- Combined detection arm calls the production signature rules, then the existing Isolation Forest/Random Forest ML service while skipping rule-matched records.
- Rule arm calls only the signature/threshold rule engine.
- Five warm-ups per arm, then 30 paired runs. Arm order is shuffled with seed `20261212` within each pair. Timings use `perf_counter_ns` and include in-process detection only.
- Classification proportions use 95% Wilson intervals. F1 uses a stratified event bootstrap (10,000 replicates, seed `20261212`).
- Paired binary correctness uses the exact two-sided McNemar binomial test. Paired latency uses the two-sided Wilcoxon signed-rank test, rank-biserial correlation and paired Cohen's *dz*. Latency mean intervals use a paired *t* interval; each arm's mean interval is a two-sided *t* interval.
- One Windows host: Python 3.10.0, 12 logical CPUs, 16,849,293,312 bytes RAM. GPU inventory was unavailable. No CPU pinning, dedicated host, or load isolation was available; other host activity was not controlled.
- No database, Neo4j query, Gemini API request, upload, persistence, report endpoint, or frontend latency was measured. No application data was read or modified.

## Results summary

Scores below are descriptive for the 18-case fixture. The first row is the existing rules+ML detection stage under the requested LLM–KG application configuration; Gemini and Neo4j are not part of the measured detection path.

| Detection stage | n | TP / FP / TN / FN | Accuracy (95% CI) | Precision (95% CI) | Recall (95% CI) | F1 (95% bootstrap CI) | FPR (95% CI) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Existing rules + ML stage | 18 | 7 / 0 / 10 / 1 | 0.944 (0.742–0.990) | 1.000 (0.646–1.000) | 0.875 (0.529–0.978) | 0.933 (0.769–1.000) | 0.000 (0.000–0.278) |
| LLM-only | — | NA | NA | NA | NA | NA | NA |
| Rule-based only | 18 | 7 / 0 / 10 / 1 | 0.944 (0.742–0.990) | 1.000 (0.646–1.000) | 0.875 (0.529–0.978) | 0.933 (0.769–1.000) | 0.000 (0.000–0.278) |

| Detection-stage latency, warm 18-event batch | n | Mean ± SD (ms) | 95% CI for mean (ms) | Median (ms) |
| --- | ---: | ---: | ---: | ---: |
| Existing rules + ML stage | 30 | 0.06821 ± 0.00523 | 0.06626–0.07017 | 0.06660 |
| LLM-only | 0 | NA | NA | NA |
| Rule-based only | 30 | 0.03162 ± 0.00292 | 0.03053–0.03271 | 0.03040 |

The rules+ML detector produced the same predictions as rules on this fixture: exact McNemar *p*=1.0, matched odds ratio=1, correctness difference=0. The measured rules+ML detection function took 0.03659 ms longer per batch on average than rules alone (paired Wilcoxon *p*=1.73×10⁻⁶; rank-biserial=1.00; Cohen's *dz*=7.07; paired mean-difference 95% *t* interval 0.03466–0.03852 ms). This is a sub-millisecond detector-stage difference, not end-to-end SIEM or Gemini/KG performance. Statistical significance here does not imply practical or population-level benefit.

Threat-correlation accuracy and MITRE mapping accuracy are unavailable because the fixture has no gold event-to-event relationships or expected ATT&CK technique IDs. Investigation latency, database query response, graph response, and Gemini response are unmeasured. Their CSV values are deliberately `NA`.

## Gemini quota handling

The benchmark made **zero Gemini requests**. Current Gemini quota is project/model/tier dependent and Google directs users to view active limits in AI Studio; a configured API key does not establish the current free-tier allowance. See the [official Gemini API rate-limit documentation](https://ai.google.dev/gemini-api/docs/rate-limits). Repeated provider calls would measure an investigation-guidance task, not event classification, so the script does not spend quota on them.

## Output files

- `results/classification_metrics.csv`: observed confusion metrics and interval bounds for all requested arms.
- `results/raw_predictions.csv`: every fixture event, label, and observed prediction by measured detector stage.
- `results/raw_latency.csv`: all 60 measured durations and paired trial order.
- `results/latency_summary.csv`: n, mean, SD, 95% t interval, median, min, max.
- `results/pairwise_tests.csv`: applicable paired tests, effect sizes and p-values; unsupported contrasts marked `NA`.
- `results/environment.json`: runtime, hardware availability, split and service-use metadata.
- `results/classification_f1.svg`, `results/latency.svg`: vector plots with explicit unavailable arm and interval bars.

## Limitations and acceptance

This is a reproducible pilot and architecture ablation, not a research-grade three-system comparison. It cannot support general accuracy claims, LLM/KG efficacy claims, or three-way significance testing. The remaining blocker is methodological and architectural: provide a sizeable independently labeled cybersecurity event-log corpus with relationship and ATT&CK gold labels, and an actual LLM-only event classifier or a specified equivalent existing model path. A full end-to-end comparison would then need isolated databases and controlled Gemini quota/account tier access. No temporary services were started.
