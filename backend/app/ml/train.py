"""
Trains Isolation Forest (anomaly detection) + Random Forest (classification).

IMPORTANT HONESTY NOTE:
If REAL_DATASET_PATH is not set or the file doesn't exist, this falls back
to synthetic data with cleanly-separated classes. A model trained on that
will report 95-99% accuracy easily — that number reflects how artificially
separable the fake data is, NOT real detection skill. Don't quote it as
a real result. To get a metric worth putting on a resume, point
REAL_DATASET_PATH at a prepared extract of a real dataset (CICIDS2017,
UNSW-NB15, etc.) with the same 5 feature columns + a label column.
"""
import os
import pickle
import tempfile
from pathlib import Path
import numpy as np
import pandas as pd
from sklearn.ensemble import IsolationForest, RandomForestClassifier
from sklearn.model_selection import train_test_split
from sklearn.metrics import accuracy_score, precision_score, recall_score, f1_score

from app.ml.feature_engineering import EVENT_TYPE_VOCAB, FEATURE_SCHEMA_VERSION, build_feature_matrix
from app.services.log_parser_service import parse_file_content
from app.services.normalization_service import normalize

MODEL_DIR = os.path.join(os.path.dirname(__file__), "models")
os.makedirs(MODEL_DIR, exist_ok=True)

# Set this env var to a CSV path to train on real data instead of synthetic.
_PROJECT_DATASET = Path(__file__).resolve().parents[3] / "datasets" / "cybersecurity.csv"
REAL_DATASET_PATH = os.environ.get("REAL_DATASET_PATH", str(_PROJECT_DATASET) if _PROJECT_DATASET.is_file() else "")
ISOLATION_FOREST_CONTAMINATION = os.environ.get("ISOLATION_FOREST_CONTAMINATION", "auto").strip().lower()

LABELS = ["Normal", "brute_force", "ddos", "sql_injection", "port_scan", "xss",
          "command_injection", "credential_stuffing", "exploit_attempt", "c2", "other_attack"]


def fit_estimators(X: np.ndarray, y: np.ndarray, contamination=None):
    """Fit the production model pair on a supplied training partition only."""
    X = np.asarray(X, dtype=float)
    y = np.asarray(y, dtype=int)
    if X.ndim != 2 or not len(X) or len(X) != len(y):
        raise ValueError("Training features and labels must be non-empty aligned arrays.")
    normal_training = X[y == 0]
    if not len(normal_training):
        raise ValueError("The training partition contains no Normal examples for Isolation Forest fitting.")
    iso = IsolationForest(contamination=_contamination() if contamination is None else contamination,
                          random_state=42)
    iso.fit(normal_training)
    forest = RandomForestClassifier(n_estimators=200, max_depth=12, random_state=42,
                                    class_weight="balanced_subsample")
    forest.fit(X, y)
    return iso, forest, int(len(normal_training))


def _synthetic_dataset(n: int = 4000):
    rng = np.random.default_rng(42)
    rows = []
    synthetic_labels = ["Normal", "brute_force", "ddos", "sql_injection", "port_scan"]
    per_class = n // len(synthetic_labels)
    for label_idx, label in enumerate(synthetic_labels):
        for _ in range(per_class):
            if label == "Normal":
                hour = rng.integers(8, 18)
                sev = rng.choice([20, 50])
                event_enc = rng.choice([0, 1, 2])
                length = rng.integers(40, 120)
                high_sev = 0
            else:
                hour = rng.integers(0, 24)
                sev = rng.choice([75, 95])
                event_enc = EVENT_TYPE_VOCAB.get(label, 3)
                length = rng.integers(60, 200)
                high_sev = 1
            dst_port = int(rng.choice([22, 80, 443, 445, 1433, 3389, 8080]))
            sent = int(rng.lognormal(8 if label == "Normal" else 11, 1.2))
            received = int(rng.lognormal(8 if label == "Normal" else 10, 1.2))
            rows.append([
                np.sin(2 * np.pi * hour / 24), np.cos(2 * np.pi * hour / 24),
                sev / 100.0, event_enc / 13.0, np.log1p(length),
                rng.integers(1024, 65536) / 65535.0, dst_port / 65535.0,
                np.log1p(sent), np.log1p(received), 1.0, 0.0, 0.0, 0.0,
                np.log1p(40 if label != "Normal" else 20),
                np.log1p(100 if label == "Normal" else 30), 0.0, float(high_sev),
                label_idx,
            ])
    arr = np.array(rows, dtype=float)
    return arr[:, :-1], arr[:, -1].astype(int)


def _load_real_dataset(path: str):
    """Load either structured labeled network CSV or legacy engineered CSV.

    Ground-truth values are used only to build ``y``. Feature extraction is
    applied to normalized event fields, whose detector text strips labels.
    """
    df = pd.read_csv(path)
    normalized_columns = {str(column).strip().lower() for column in df.columns}
    if {"timestamp", "src_ip", "dst_ip", "src_port", "dst_port", "protocol",
        "bytes_sent", "bytes_received", "label", "attack_type"}.issubset(normalized_columns):
        rows = []
        class_names = {name: index for index, name in enumerate(LABELS)}
        targets = []
        for record in df.to_dict(orient="records"):
            record = {str(key).strip().lower(): value for key, value in record.items()}
            is_attack = str(record.get("label", "")).strip().lower() not in {
                "0", "false", "benign", "normal", "clean", "no", ""
            }
            attack_name = str(record.get("attack_type") or "other_attack").strip().lower().replace("-", "_").replace(" ", "_")
            targets.append(class_names.get(attack_name, class_names["other_attack"]) if is_attack else 0)
        source_path = Path(path)
        parsed_rows = parse_file_content(source_path.read_text(encoding="utf-8-sig"), source_path.name)
        if len(parsed_rows) != len(targets):
            raise ValueError("Parsed training rows do not align with dataset labels.")
        rows = [normalize(record) for record in parsed_rows]
        return build_feature_matrix(rows), np.asarray(targets, dtype=int)

    required = ["hour", "severity_score", "event_encoded", "log_length", "is_high_severity"]
    if not set(required + ["label"]).issubset(normalized_columns):
        raise ValueError("Real training CSV must be cybersecurity network rows with labels or the documented engineered feature columns.")
    df.columns = [str(column).strip().lower() for column in df.columns]
    old = df[required].to_numpy(dtype=float)
    hour = old[:, 0]
    X = np.column_stack((
        np.sin(2 * np.pi * hour / 24), np.cos(2 * np.pi * hour / 24),
        old[:, 1] / 100.0, old[:, 2] / max(len(EVENT_TYPE_VOCAB) - 1, 1),
        np.log1p(np.maximum(old[:, 3], 0)), np.zeros((len(old), 2)),
        np.zeros((len(old), 2)), np.ones(len(old)), np.zeros((len(old), 4)),
        np.zeros((len(old), 2)), old[:, 4],
    ))
    try:
        numeric = pd.to_numeric(df["label"], errors="raise").values
    except (TypeError, ValueError) as exc:
        raise ValueError("Real training labels must be integer class codes 0..4 (0 is Normal).") from exc
    if not np.all(np.equal(numeric, np.floor(numeric))) or not set(np.unique(numeric)).issubset(set(range(len(LABELS)))):
        raise ValueError(f"Real training labels must be integer class codes 0..{len(LABELS)-1} (0 is Normal).")
    y = numeric.astype(int)
    return X, y


def _contamination():
    if ISOLATION_FOREST_CONTAMINATION == "auto":
        return "auto"
    try:
        value = float(ISOLATION_FOREST_CONTAMINATION)
    except ValueError as exc:
        raise ValueError("ISOLATION_FOREST_CONTAMINATION must be 'auto' or a number in (0, 0.5].") from exc
    if not 0 < value <= 0.5:
        raise ValueError("ISOLATION_FOREST_CONTAMINATION must be 'auto' or a number in (0, 0.5].")
    return value


def train_models() -> dict:
    if REAL_DATASET_PATH and os.path.exists(REAL_DATASET_PATH):
        X, y = _load_real_dataset(REAL_DATASET_PATH)
        data_source = "real"
    else:
        X, y = _synthetic_dataset()
        data_source = "synthetic"

    X_train, X_holdout, y_train, y_holdout = train_test_split(
        X, y, test_size=0.4, random_state=20261215, stratify=(y > 0)
    )
    X_validation, X_test, y_validation, y_test = train_test_split(
        X_holdout, y_holdout, test_size=0.5, random_state=20261216, stratify=(y_holdout > 0)
    )

    contamination = _contamination()
    iso_forest, rf, normal_training_rows = fit_estimators(X_train, y_train, contamination)

    y_validation_pred = rf.predict(X_validation)
    y_pred = rf.predict(X_test)
    metrics = {
        "accuracy": round(float(accuracy_score(y_test, y_pred)), 4),
        "precision": round(float(precision_score(y_test, y_pred, average="weighted", zero_division=0)), 4),
        "recall": round(float(recall_score(y_test, y_pred, average="weighted", zero_division=0)), 4),
        "f1_score": round(float(f1_score(y_test, y_pred, average="weighted", zero_division=0)), 4),
        "data_source": data_source,
        "feature_schema_version": FEATURE_SCHEMA_VERSION,
        "training_rows": int(len(X_train)),
        "isolation_forest_training_rows": normal_training_rows,
        "validation_rows": int(len(X_validation)),
        "test_rows": int(len(X_test)),
        "random_state_train": 20261215,
        "random_state_validation_test": 20261216,
        "isolation_forest_contamination": contamination,
        "threshold_tuning": False,
        "validation_accuracy": round(float(accuracy_score(y_validation, y_validation_pred)), 4),
    }

    artifacts = {
        "isolation_forest.pkl": iso_forest,
        "random_forest.pkl": rf,
        "metrics.pkl": metrics,
    }
    temporary_paths = []
    try:
        for filename, artifact in artifacts.items():
            with tempfile.NamedTemporaryFile(dir=MODEL_DIR, prefix=f".{filename}.", delete=False) as handle:
                temporary_paths.append((handle.name, os.path.join(MODEL_DIR, filename)))
                pickle.dump(artifact, handle)
        for temporary, destination in temporary_paths:
            os.replace(temporary, destination)
    finally:
        for temporary, _ in temporary_paths:
            if os.path.exists(temporary):
                os.unlink(temporary)

    return metrics


if __name__ == "__main__":
    print(train_models())
