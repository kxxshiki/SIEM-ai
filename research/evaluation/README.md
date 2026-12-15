# Dataset Evaluation Runner

Run from `SIEM-ai` with the backend virtual environment:

```powershell
.\backend\venv\Scripts\python.exe research\evaluation\evaluate_cybersecurity.py path\to\cybersecurity.csv
```

Optional `--output` selects the output directory. The script does not call Redis, Neo4j, Gemini or the configured application PostgreSQL database. It creates a fresh in-memory SQLite database for the actual correlation incident service, applies the saved Isolation Forest / Random Forest artifacts, and writes `cybersecurity_evaluation.json` and `cybersecurity_metrics.csv`.

The CSV must have `label` and `attack_type` columns. The 60/20/20 deterministic stratified partition is descriptive; only the test partition is scored. The model is not trained or tuned on any of the supplied rows. Labels are read into a parallel evaluation list and excluded from the parser output used for detection. A single timing run is not sufficient for latency percentiles.

The requested input was not present during this audit. `evaluation_status.json` records this unavailability; no metrics are fabricated.
