import json
from datetime import datetime
from pathlib import Path

import pytest

from app.ml import predict
from app.services import ml_service, normalization_service, rule_engine_service


def _fixtures():
    return json.loads((Path(__file__).parent / "fixtures" / "detection_events.json").read_text())


def _require_trained_models():
    if not all((Path(predict.MODEL_DIR) / model).is_file()
               for model in ("isolation_forest.pkl", "random_forest.pkl")):
        pytest.skip("existing trained model files are required for accuracy measurement")


def _evaluate(detector):
    cases = _fixtures()
    rows = [normalization_service.normalize({
        "timestamp": datetime(2026, 1, 1, 12),
        "raw_log": case["message"],
    }) for case in cases]
    ids = list(range(len(rows)))
    alerts = rule_engine_service.evaluate_batch(rows, ids)
    if detector == "rule_and_ml":
        _require_trained_models()
        incident_rows = {i for i, row in enumerate(rows) if row.get("event_type") in rule_engine_service.THRESHOLD_RULES}
        alerts += ml_service.evaluate_batch(rows, ids, skip_ids={a["log_id"] for a in alerts} | incident_rows)
    predictions = {alert["log_id"]: alert for alert in alerts}
    assert len(predictions) == len(alerts), "one event should not generate duplicate alerts"
    return cases, predictions


def _report(detector, cases, predicted):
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
    return tp, fp


@pytest.mark.parametrize("detector", ["rules", "rule_and_ml"])
def test_labelled_detection_report(detector):
    cases, predicted = _evaluate(detector)
    tp, fp = _report(detector, cases, predicted)
    ssh_failure = next(i for i, case in enumerate(cases) if case["id"] == "ssh-invalid-user")
    assert ssh_failure not in predicted, "one failed login is evidence, not a brute-force incident"
    assert fp == 0, "ordinary activity in the labelled regression set must stay quiet"
    assert tp >= 5, "retain coverage of confirmed stateless signatures in the fixture"


def test_existing_model_on_labelled_network_flows():
    _require_trained_models()
    network_cases = {"web-success", "allowed-connection", "waf-signature", "network-scan", "traffic-flood"}
    cases = [case for case in _fixtures() if case["id"] in network_cases]
    rows = [normalization_service.normalize({
        "timestamp": datetime(2026, 1, 1, 12), "raw_log": case["message"],
        "src_ip": "192.0.2.8", "dst_ip": "192.0.2.9", "protocol": "TCP",
    }) for case in cases]
    alerts = ml_service.evaluate_batch(rows, list(range(len(rows))), skip_ids=set())
    predicted = {alert["log_id"]: alert for alert in alerts}
    assert len(predicted) == len(alerts)
    assert all(0 <= log_id < len(rows) for log_id in predicted)
    tp, fp = _report("ml_only_network_sample", cases, predicted)
    assert fp == 0, "successful or allowed low-severity network traffic must stay quiet"
    assert tp >= 1, "retain trained-model predictions on the suspicious flows"


def test_threshold_escalation_only_affects_the_matching_log(monkeypatch):
    def counts(items):
        assert items == [("corr:account:brute_force:192.0.2.8", 300)] * 2
        return [4, 5]

    monkeypatch.setattr(rule_engine_service, "increment_and_get_counts_batch_per_item", counts)
    ssh = {"event_type": "brute_force", "ip_address": "192.0.2.8"}
    result = rule_engine_service.evaluate_batch([ssh, {"event_type": "general"}, ssh], [21, 22, 23], correlation_scope="account")
    assert result == []  # Individual authentication failures are evidence, not brute-force incidents.


def test_ml_keeps_candidate_row_alignment_and_skips_duplicate_signature_alerts(monkeypatch):
    def classify(matrix):
        assert len(matrix) == 2
        return [False, True], [0, 3], [0.9, 0.95]

    monkeypatch.setattr(predict, "predict_batch", classify)
    network = {"event_type": "general", "src_ip": "192.0.2.8", "dst_ip": "192.0.2.9", "severity": "high"}
    result = ml_service.evaluate_batch([network, {**network, "severity": "low"}, network, network], [1, 2, 3, 4], skip_ids={3})
    assert [(a["log_id"], a["alert_type"], a["severity"]) for a in result] == [(4, "sql_injection", "critical")]


@pytest.mark.parametrize("rows, ids, skip", [([{}], [], set()), ([{}], [True], set()), ([{}], [1], [])])
def test_ml_rejects_malformed_batches(rows, ids, skip):
    with pytest.raises((TypeError, ValueError)):
        ml_service.evaluate_batch(rows, ids, skip_ids=skip)
