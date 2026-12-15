from datetime import datetime

import numpy as np

from app.ml.feature_engineering import build_feature_matrix
from app.services import ml_service, normalization_service


def test_dataset_ground_truth_does_not_change_classification_or_features():
    records = [
        {"timestamp": "2026-01-01T12:00:00", "src_ip": "192.0.2.8", "dst_ip": "192.0.2.9",
         "severity": "low", "message": "accepted connection", "label": label,
         "attack_type": attack_type}
        for label, attack_type in (("0", "benign"), ("1", "ddos"))
    ]
    rows = [normalization_service.normalize({
        "timestamp": datetime(2026, 1, 1, 12), "raw_log": str(record),
    }) for record in records]

    assert [row["event_type"] for row in rows] == ["general", "general"]
    assert [row["severity"] for row in rows] == ["low", "low"]
    assert np.array_equal(build_feature_matrix(rows[:1]), build_feature_matrix(rows[1:]))


def test_generic_network_rows_need_a_detection_signal(monkeypatch):
    def anomalous(matrix):
        return [True] * len(matrix), [0] * len(matrix), [1.0] * len(matrix)

    monkeypatch.setattr("app.services.ml_service.ml_predict.predict_batch", anomalous)
    benign = {"event_type": "General Network Traffic", "src_ip": "192.0.2.8",
              "dst_ip": "192.0.2.9", "severity": "low", "raw_log": "ordinary connection"}
    assert not ml_service._has_detection_context(benign)
    assert ml_service.evaluate_batch([benign], [7], skip_ids=set()) == []

    denied = {**benign, "action": "denied"}
    assert ml_service._has_detection_context(denied)
