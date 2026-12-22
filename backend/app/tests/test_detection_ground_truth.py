from datetime import datetime
import json

import numpy as np

from app.ml.feature_engineering import build_feature_matrix
from app.services import ml_service, normalization_service
from app.services.rule_engine_service import annotate_behavioral_network_events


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


def test_structured_network_fields_are_canonical_and_enable_well_formed_flow():
    row = normalization_service.normalize({
        "timestamp": "2025-10-01T00:12:54", "src_ip": "188.176.27.165",
        "dst_ip": "253.240.113.218", "src_port": "56377", "dst_port": "445",
        "protocol": "tcp", "bytes_sent": "8,029", "bytes_received": "17204",
        "is_internal_traffic": "False", "raw_log": "ordinary network flow",
    })
    assert row["src_port"] == 56377 and row["dst_port"] == 445
    assert row["bytes_sent"] == 8029 and row["bytes_received"] == 17204
    assert row["protocol"] == "TCP" and row["is_internal_traffic"] is False
    assert ml_service._has_detection_context(row)
    assert not ml_service._has_detection_context({**row, "dst_port": None})


def test_payload_rules_use_event_content_and_ignore_ground_truth():
    payloads = {
        "sql_injection": "GET /?q=%27%20UNION%20SELECT%20password%20FROM%20users",
        "xss": "GET /?q=%3Cscript%3Ealert(1)%3C/script%3E",
        "command_injection": "GET /?cmd=x%3B%20cat%20%2Fetc%2Fpasswd",
    }
    for expected, message in payloads.items():
        assert normalization_service.classify_event_type(message) == expected
    raw = '{"message":"ordinary flow","label":"1","attack_type":"xss","is_malicious":true,"targetClass":"malware"}'
    assert normalization_service.classify_event_type(raw) == "general"
    assert "xss" not in normalization_service.detection_text(raw).lower()
    assert "malware" not in normalization_service.detection_text(raw).lower()
    m365 = '{"AlertTitle":"Malware alert","Category":"Malware","IncidentGrade":"TruePositive","IncidentId":42,"message":"neutral event"}'
    clean_m365 = normalization_service.detection_text(m365).lower()
    assert all(value not in clean_m365 for value in ("malware", "truepositive", "incidentid"))


def test_port_scan_rule_requires_configured_distinct_ports_and_window():
    from app.services.rule_engine_service import THRESHOLD_RULES
    from datetime import timedelta

    threshold = THRESHOLD_RULES["port_scan"]["count"]
    start = datetime(2025, 1, 1)
    rows = [{"timestamp": start + timedelta(seconds=i), "src_ip": "192.0.2.3",
             "ip_address": "192.0.2.3", "dst_port": 1000 + i,
             "event_type": "general", "severity": "low"} for i in range(threshold - 1)]
    assert annotate_behavioral_network_events(rows) == set()
    rows.append({"timestamp": start + timedelta(seconds=threshold - 1), "src_ip": "192.0.2.3",
                 "ip_address": "192.0.2.3", "dst_port": 2000,
                 "event_type": "general", "severity": "low"})
    marked = annotate_behavioral_network_events(rows)
    assert len(marked) == threshold
    assert all(rows[index]["event_type"] == "port_scan" for index in marked)


def test_feature_engineering_uses_network_features_without_ground_truth_leakage():
    first = normalization_service.normalize({
        "timestamp": datetime(2025, 1, 1, 1), "src_ip": "192.0.2.1", "dst_ip": "192.0.2.2",
        "src_port": 12345, "dst_port": 443, "protocol": "TCP", "bytes_sent": 100,
        "bytes_received": 200, "url": "/", "user_agent": "browser", "raw_log": "flow",
        "label": "0", "attack_type": "benign",
    })
    second = {**first, "src_port": 54321, "bytes_sent": 10000, "label": "1", "attack_type": "ddos"}
    a, b = build_feature_matrix([first]), build_feature_matrix([second])
    assert a.shape == (1, 17)
    assert np.isfinite(a).all() and np.isfinite(b).all()
    assert not np.array_equal(a, b)  # flow fields changed
    no_leak_a = {**first, "label": "0", "attack_type": "benign"}
    no_leak_b = {**first, "label": "1", "attack_type": "ddos"}
    assert np.array_equal(build_feature_matrix([no_leak_a]), build_feature_matrix([no_leak_b]))


def test_reprocessed_log_recovers_flow_fields_without_exposing_ground_truth():
    stored = {"timestamp": "2025-01-01T01:00:00", "src_ip": "192.0.2.1",
              "dst_ip": "192.0.2.2", "src_port": "1234", "dst_port": "443",
              "protocol": "tcp", "bytes_sent": "100", "bytes_received": "200",
              "label": "1", "attack_type": "ddos", "raw_log": "ordinary flow"}
    # This mirrors a reprocess row loaded from log_entries: structured columns
    # are absent, while the original structured event remains in raw_log.
    persisted = {"timestamp": datetime(2025, 1, 1, 1), "event_type": "general", "severity": "low",
                 "raw_log": json.dumps(stored)}
    assert ml_service._has_detection_context(persisted)
    recovered_features = build_feature_matrix([persisted])
    without_truth = {**stored}
    without_truth.pop("label")
    without_truth.pop("attack_type")
    expected = build_feature_matrix([{"timestamp": datetime(2025, 1, 1, 1), "event_type": "general", "severity": "low",
                                      "raw_log": json.dumps(without_truth)}])
    assert np.array_equal(recovered_features, expected)
