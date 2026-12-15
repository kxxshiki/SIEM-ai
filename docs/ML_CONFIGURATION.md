# ML Configuration

## Implemented models

`app/ml/train.py` trains a scikit-learn Isolation Forest and Random Forest over five features: UTC/event hour, severity score, event-type code, sanitized log-text length, and high-severity flag. The vocabulary and numeric transforms live in `feature_engineering.py`.

| Setting | Saved artifact / code value |
|---|---|
| Isolation Forest | 100 estimators, `contamination=0.25`, `random_state=42` |
| Random Forest | 200 estimators, `max_depth=12`, `random_state=42` |
| Classes | Normal, brute_force, ddos, sql_injection, port_scan |
| Saved artifacts | `isolation_forest.pkl`, `random_forest.pkl`, `metrics.pkl` |
| Training data recorded in artifact metadata | synthetic; 3,000 train rows |
| Stored training metrics | accuracy/precision/recall/F1 = 1.0 on the synthetic holdout |

The metrics are not application validation. Synthetic classes were deliberately separated in feature space. The `.pkl` files are loaded directly; if model files are missing, prediction triggers training and writes new artifacts. Do not point `REAL_DATASET_PATH` at a test set or a dataset whose labels leak into feature creation.

The current training code uses stratified 60/20/20 train/validation/test partitions and fits Isolation Forest only on Normal training rows. Its default contamination is `auto`; `ISOLATION_FOREST_CONTAMINATION` may set `auto` or a number in (0, 0.5]. This configuration does not rewrite the checked-in pickle files; the table above describes those existing artifacts.

## Prediction behavior

Isolation Forest returns an anomaly boolean. Random Forest returns a class and the maximum `predict_proba` class probability. The service can emit `Anomalous Behavior` when Isolation Forest reports anomaly while the classifier returns `Normal`; that is a distinct anomaly interpretation, not a threat-class prediction. Generic network rows now need high/critical severity or a denied action plus source and destination IPs before entering this path. Ground-truth labels and attack types are stripped before classification and the length feature.

Combined production detection first runs signature rules, then ML for eligible records not already represented by rules or correlation incidents. Random Forest probability is retained as model confidence. Rule and incident alerts leave confidence null. Severity and numeric risk score remain separate outputs.

## Evaluation and limits

No cybersecurity.csv training, validation or held-out testing was possible because the file is absent. The new `research/evaluation/evaluate_cybersecurity.py` applies deterministic stratified 60/20/20 indices, evaluates only the held-out partition, never trains/tunes on its labels, and isolates PostgreSQL correlation logic in an in-memory SQLite database. The saved model artifact must be treated as the model under evaluation; its training provenance remains synthetic.
