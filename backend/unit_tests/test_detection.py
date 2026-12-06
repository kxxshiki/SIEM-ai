import json
from datetime import datetime
from pathlib import Path

import pytest

from app.ml import predict
from app.services import ml_service, normalization_service, rule_engine_service


def _evaluate(detector):
    cases = json.loads((Path(__file__).parent / "fixtures" / "detection_events.json").read_text())
    rows = [normalization_service.normalize({
        "timestamp": datetime(2026, 1, 1, 12),
        "raw_log": case["message"],
    }) for case in cases]
    ids = list(range(len(rows)))
    alerts = rule_engine_service.evaluate_batch(rows, ids)
    if detector == "rule_and_ml":
        if not all((Path(predict.MODEL_DIR) / model).is_file()
                   for model in ("isolation_forest.pkl", "random_forest.pkl")):
            pytest.skip("existing trained model files are required for accuracy measurement")
        alerts += ml_service.evaluate_batch(rows, ids, skip_ids={a["log_id"] for a in alerts})
    predictions = {alert["log_id"]: alert for alert in alerts}
    assert len(predictions) == len(alerts), "one event should not generate duplicate alerts"
    return cases, predictions


@pytest.mark.parametrize("detector", ["rules", "rule_and_ml"])
def test_labelled_detection_report(detector):
    cases, predicted = _evaluate(detector)
    tp = sum(case["threat"] and i in predicted for i, case in enumerate(cases))
    fp = sum(not case["threat"] and i in predicted for i, case in enumerate(cases))
    tn = sum(not case["threat"] and i not in predicted for i, case in enumerate(cases))
    fn = sum(case["threat"] and i not in predicted for i, case in enumerate(cases))
    precision = tp / (tp + fp) if tp + fp else 0
    recall = tp / (tp + fn) if tp + fn else 0
    f1 = 2 * precision * recall / (precision + recall) if precision + recall else 0
    print(json.dumps({
        "detector": detector, "tp": tp, "fp": fp, "tn": tn, "fn": fn,
        "precision": precision, "recall": recall, "f1": f1,
        "false_positives": [case["id"] for i, case in enumerate(cases) if not case["threat"] and i in predicted],
        "false_negatives": [case["id"] for i, case in enumerate(cases) if case["threat"] and i not in predicted],
    }))
    ssh_failure = next(i for i, case in enumerate(cases) if case["id"] == "ssh-invalid-user")
    assert predicted[ssh_failure]["severity"] == "high"
