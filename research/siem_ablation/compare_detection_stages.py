"""Run a reproducible descriptive ablation of the existing detection stage.

Gemini and Neo4j are post-detection in this codebase. The measured combined
arm therefore means rules+ML detection; no result is attributed to LLM/KG.
"""
from __future__ import annotations

import json
import random
import statistics
import time
from datetime import datetime, timezone
from pathlib import Path

from scipy.stats import binomtest, rankdata, wilcoxon

import benchmark_utils as pilot
from app.services import ml_service

OUT = pilot.OUT
REPEATS = pilot.REPEATS
WARMUPS = pilot.WARMUPS
SEED = pilot.SEED


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    cases = json.loads(pilot.FIXTURE.read_text(encoding="utf-8"))
    rows = [pilot.normalization_service.normalize({
        "timestamp": datetime(2026, 1, 1, 12), "raw_log": case["message"],
    }) for case in cases]
    labels = [bool(case["threat"]) for case in cases]
    ids = list(range(len(rows)))

    def rules():
        return pilot.rule_engine_service.evaluate_batch(rows, ids, correlation_scope="pilot")

    def current_detector():
        rule_alerts = rules()
        skip = {int(alert["log_id"]) for alert in rule_alerts}
        return rule_alerts + ml_service.evaluate_batch(rows, ids, skip_ids=skip)

    detectors = {"current_stack_rules_plus_ml": current_detector, "rule_based_only": rules}
    predictions_by_config = {}
    raw_prediction_rows = []
    for config, detect in detectors.items():
        alerts = detect()
        alert_ids = [int(alert["log_id"]) for alert in alerts]
        if len(alert_ids) != len(set(alert_ids)):
            raise RuntimeError(f"Duplicate alerts from {config}")
        predicted = [i in set(alert_ids) for i in ids]
        predictions_by_config[config] = predicted
    for i, case in enumerate(cases):
        row = {"case_id": case["id"], "fixture_label_threat": labels[i],
               "event_type": rows[i]["event_type"], "severity": rows[i]["severity"]}
        for config, predicted in predictions_by_config.items():
            row[f"{config}_predicted_threat"] = predicted[i]
            row[f"{config}_correct"] = labels[i] == predicted[i]
        raw_prediction_rows.append(row)
    pilot.write_csv(OUT / "raw_predictions.csv", raw_prediction_rows, list(raw_prediction_rows[0]))

    metric_rows, metric_by_config = [], {}
    for config, predicted in predictions_by_config.items():
        tp = sum(y and p for y, p in zip(labels, predicted))
        fp = sum((not y) and p for y, p in zip(labels, predicted))
        tn = sum((not y) and (not p) for y, p in zip(labels, predicted))
        fn = sum(y and (not p) for y, p in zip(labels, predicted))
        accuracy = (tp + tn) / len(labels)
        precision = tp / (tp + fp) if tp + fp else 0.0
        recall = tp / (tp + fn) if tp + fn else 0.0
        f1 = 2 * precision * recall / (precision + recall) if precision + recall else 0.0
        fpr = fp / (fp + tn) if fp + tn else 0.0
        c = {"accuracy": pilot.wilson(tp + tn, len(labels)),
             "precision": pilot.wilson(tp, tp + fp), "recall": pilot.wilson(tp, tp + fn),
             "false_positive_rate": pilot.wilson(fp, fp + tn)}
        f1_ci = pilot.bootstrap_f1_interval(predicted, labels)
        output_name = "llm_kg_gemini_neo4j" if config.startswith("current_stack") else config
        status = ("measured_current_rules_plus_ML_detection_stage; Gemini/Neo4j are post-detection and excluded"
                  if output_name == "llm_kg_gemini_neo4j" else "measured_rule_engine_only")
        record = {
            "configuration": output_name, "status": status, "n_events": len(labels),
            "tp": tp, "fp": fp, "tn": tn, "fn": fn,
            "accuracy": accuracy, "accuracy_ci95_low": c["accuracy"][0], "accuracy_ci95_high": c["accuracy"][1],
            "precision": precision, "precision_ci95_low": c["precision"][0], "precision_ci95_high": c["precision"][1],
            "recall": recall, "recall_ci95_low": c["recall"][0], "recall_ci95_high": c["recall"][1],
            "f1": f1, "f1_ci95_low": f1_ci[0], "f1_ci95_high": f1_ci[1],
            "false_positive_rate": fpr, "fpr_ci95_low": c["false_positive_rate"][0],
            "fpr_ci95_high": c["false_positive_rate"][1],
            "threat_correlation_accuracy": "NA_no_gold_relationship_labels",
            "mitre_mapping_accuracy": "NA_no_gold_technique_labels",
            "investigation_latency": "NA_not_measured", "database_query_latency": "NA_not_measured",
        }
        metric_rows.append(record)
        metric_by_config[output_name] = {"row": record, "pred": predicted}
    na = {key: "NA" for key in metric_rows[0]}
    na.update({"configuration": "llm_only", "status": "No LLM event classifier exists in current code"})
    metric_rows.insert(1, na)
    pilot.write_csv(OUT / "classification_metrics.csv", metric_rows, list(metric_rows[0]))

    # Paired correctness comparison: exact McNemar/binomial test.
    a = metric_by_config["llm_kg_gemini_neo4j"]["pred"]
    b = metric_by_config["rule_based_only"]["pred"]
    correct_a = [y == p for y, p in zip(labels, a)]
    correct_b = [y == p for y, p in zip(labels, b)]
    a_only = sum(x and not y for x, y in zip(correct_a, correct_b))
    b_only = sum(y and not x for x, y in zip(correct_a, correct_b))
    discordant = a_only + b_only
    mc_p = binomtest(min(a_only, b_only), discordant, 0.5).pvalue if discordant else 1.0
    comparison_rows = [{
        "comparison": "rules_plus_ML_vs_rules_only_classification",
        "test": "exact_two_sided_McNemar_binomial", "n_pairs": len(labels),
        "effect_size": f"matched_odds_ratio={(a_only+0.5)/(b_only+0.5):.6g}; correctness_difference={(sum(correct_a)-sum(correct_b))/len(labels):.6g}",
        "p_value": mc_p,
        "reason": f"Exploratory paired comparison on 18 hand-authored regression examples; discordant pairs={discordant}",
    }, {
        "comparison": "LLM-KG_vs_LLM-only_classification", "test": "NA", "n_pairs": "NA", "effect_size": "NA", "p_value": "NA",
        "reason": "Current Gemini and Neo4j paths do not emit event-level threat labels",
    }, {
        "comparison": "LLM-only_vs_rules_classification", "test": "NA", "n_pairs": "NA", "effect_size": "NA", "p_value": "NA",
        "reason": "No LLM event classifier exists in current code",
    }]

    for detect in detectors.values():
        for _ in range(WARMUPS):
            detect()
    samples = {name: [] for name in detectors}
    raw_latency = []
    rng = random.Random(SEED)
    for trial in range(1, REPEATS + 1):
        order = list(detectors)
        rng.shuffle(order)
        for sequence, config in enumerate(order, 1):
            start = time.perf_counter_ns()
            detectors[config]()
            elapsed_ms = (time.perf_counter_ns() - start) / 1_000_000
            samples[config].append(elapsed_ms)
            raw_latency.append({
                "configuration": "llm_kg_gemini_neo4j" if config.startswith("current_stack") else config,
                "trial": trial, "sequence": sequence, "warmup_excluded": True,
                "batch_events": len(labels), "duration_ms": elapsed_ms,
                "measurement": "in_process_detection_only_no_Gemini_Neo4j_or_database",
            })
    pilot.write_csv(OUT / "raw_latency.csv", raw_latency, list(raw_latency[0]))

    latency_rows, summary_by_config = [], {}
    for config, values in samples.items():
        name = "llm_kg_gemini_neo4j" if config.startswith("current_stack") else config
        mean, sd, low, high = pilot.mean_ci(values)
        row = {"configuration": name, "n": REPEATS, "mean_ms": mean, "sd_ms": sd,
               "ci95_mean_low_ms": low, "ci95_mean_high_ms": high,
               "median_ms": statistics.median(values), "min_ms": min(values), "max_ms": max(values),
               "status": "warm_in_process_detection_only_no_persistence_or_external_calls"}
        latency_rows.append(row)
        summary_by_config[name] = values
    latency_rows.insert(1, {"configuration": "llm_only", "n": 0, "mean_ms": "NA", "sd_ms": "NA",
                            "ci95_mean_low_ms": "NA", "ci95_mean_high_ms": "NA", "median_ms": "NA",
                            "min_ms": "NA", "max_ms": "NA", "status": "No LLM event classifier exists"})
    pilot.write_csv(OUT / "latency_summary.csv", latency_rows, list(latency_rows[0]))

    paired_diffs = [x-y for x, y in zip(summary_by_config["llm_kg_gemini_neo4j"], summary_by_config["rule_based_only"])]
    ranks = rankdata([abs(d) for d in paired_diffs])
    wplus = sum(r for r, d in zip(ranks, paired_diffs) if d > 0)
    wminus = sum(r for r, d in zip(ranks, paired_diffs) if d < 0)
    try:
        latency_p = float(wilcoxon(summary_by_config["llm_kg_gemini_neo4j"],
                                   summary_by_config["rule_based_only"], method="auto").pvalue)
    except ValueError:
        latency_p = 1.0
    dmean, dsd, dlow, dhigh = pilot.mean_ci(paired_diffs)
    dz = dmean / dsd if dsd else 0.0
    comparison_rows.append({
        "comparison": "rules_plus_ML_vs_rules_only_detection_latency",
        "test": "paired_two_sided_Wilcoxon_signed_rank", "n_pairs": REPEATS,
        "effect_size": f"rank_biserial={(wplus-wminus)/(wplus+wminus) if wplus+wminus else 0:.6g}; Cohen_dz={dz:.6g}",
        "p_value": latency_p,
        "reason": f"Randomized paired order; mean difference (rules+ML minus rules)={dmean:.6g} ms; paired t 95% CI [{dlow:.6g},{dhigh:.6g}] ms",
    })
    comparison_rows.extend([{
        "comparison": "LLM-KG_vs_LLM-only_latency", "test": "NA", "n_pairs": "NA", "effect_size": "NA", "p_value": "NA",
        "reason": "No valid Gemini/KG detector path; no Gemini API calls made",
    }, {
        "comparison": "LLM-only_vs_rules_latency", "test": "NA", "n_pairs": "NA", "effect_size": "NA", "p_value": "NA",
        "reason": "No LLM-only event classifier exists",
    }])
    pilot.write_csv(OUT / "pairwise_tests.csv", comparison_rows, list(comparison_rows[0]))

    metadata = {
        "generated_utc": datetime.now(timezone.utc).isoformat(),
        "python": __import__("platform").python_version(), "platform": __import__("platform").platform(),
        "cpu_model": __import__("platform").processor() or "unavailable", "logical_cpu_count": __import__("os").cpu_count(),
        "physical_memory_bytes": pilot.physical_memory_bytes(), "gpu": "unavailable in restricted environment",
        "dataset": "backend/unit_tests/fixtures/detection_events.json", "dataset_rows": len(cases),
        "independent_holdout": False, "repetitions_per_measured_latency_arm": REPEATS,
        "warmups_excluded_per_arm": WARMUPS, "seed": SEED,
        "gemini_requests": 0, "database_queries": 0,
        "note": "No production/test DB accessed. Combined arm measures existing rules+ML detector only; Gemini/Neo4j are post-detection.",
    }
    (OUT / "environment.json").write_text(json.dumps(metadata, indent=2) + "\n", encoding="utf-8")
    make_figures(metric_by_config, latency_rows)
    print(json.dumps({
        "fixture_events": len(cases), "metrics": {k: v["row"] for k, v in metric_by_config.items()},
        "latency": {k: {"mean_ms": statistics.mean(v), "sd_ms": statistics.stdev(v), "n": len(v)}
                    for k, v in summary_by_config.items()},
        "pairwise_tests": comparison_rows, "output": str(OUT),
    }, indent=2))


def make_figures(metrics, latency_rows):
    OUT.mkdir(parents=True, exist_ok=True)
    # SVG keeps the plots publication-ready and avoids adding runtime dependencies.
    configs = ["llm_kg_gemini_neo4j", "llm_only", "rule_based_only"]
    labels = ["Current stack (rules + ML)", "LLM-only", "Rule-based"]
    colors = ["#2563eb", "#8b5cf6", "#0f766e"]

    def chart(filename, title, subtitle, metric_key, summary=False):
        w, h, left, base, plot_h = 1100, 600, 150, 455, 335
        parts = [f'<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}" viewBox="0 0 {w} {h}">',
                 '<rect width="100%" height="100%" fill="white"/>',
                 '<style>text{font-family:Arial,sans-serif;fill:#172033}.title{font-size:25px;font-weight:bold}.sub{font-size:14px;fill:#596579}.axis{font-size:13px;fill:#596579}.lab{font-size:15px;font-weight:600}.na{font-size:15px;fill:#6b7280;font-style:italic}</style>',
                 f'<text class="title" x="550" y="38" text-anchor="middle">{title}</text>',
                 f'<text class="sub" x="550" y="64" text-anchor="middle">{subtitle}</text>']
        for tick in range(0, 11, 2):
            y = base - plot_h*tick/10
            parts += [f'<line x1="{left}" y1="{y:.1f}" x2="1040" y2="{y:.1f}" stroke="#e5e7eb"/>',
                      f'<text class="axis" x="{left-14}" y="{y+4:.1f}" text-anchor="end">{tick/10:.1f}</text>']
        parts += [f'<line x1="{left}" y1="110" x2="{left}" y2="{base}" stroke="#64748b"/>',
                  f'<line x1="{left}" y1="{base}" x2="1040" y2="{base}" stroke="#64748b"/>']
        for i, config in enumerate(configs):
            x = 235 + i*270
            if config == "llm_only":
                parts += [f'<rect x="{x}" y="{base-120}" width="110" height="120" fill="#f3f4f6" stroke="#9ca3af" stroke-dasharray="6 5"/>',
                          f'<text class="na" x="{x+55}" y="{base-58}" text-anchor="middle">N/A</text>']
            elif summary:
                row = next(r for r in latency_rows if r["configuration"] == config)
                value = float(row["mean_ms"])
                scale = max(float(r["mean_ms"]) for r in latency_rows if r["mean_ms"] != "NA")
                bh = plot_h*value/(scale*1.2)
                err = plot_h*(float(row["ci95_mean_high_ms"])-float(row["ci95_mean_low_ms"]))/(2*scale*1.2)
                parts += [f'<rect x="{x}" y="{base-bh:.2f}" width="110" height="{bh:.2f}" fill="{colors[i]}"/>',
                          f'<line x1="{x+55}" y1="{base-bh-err:.2f}" x2="{x+55}" y2="{base-bh+err:.2f}" stroke="#111827" stroke-width="2"/>',
                          f'<text class="lab" x="{x+55}" y="{base-bh-12:.2f}" text-anchor="middle">{value:.4f} ms</text>']
            else:
                row = metrics[config]["row"]
                value = float(row[metric_key])
                lo, hi = float(row[f"{metric_key}_ci95_low"]), float(row[f"{metric_key}_ci95_high"])
                bh = plot_h*value
                parts += [f'<rect x="{x}" y="{base-bh:.2f}" width="110" height="{bh:.2f}" fill="{colors[i]}"/>',
                          f'<line x1="{x+55}" y1="{base-plot_h*hi:.2f}" x2="{x+55}" y2="{base-plot_h*lo:.2f}" stroke="#111827" stroke-width="2"/>',
                          f'<text class="lab" x="{x+55}" y="{base-bh-12:.2f}" text-anchor="middle">{value:.3f}</text>']
            parts.append(f'<text class="lab" x="{x+55}" y="{base+28}" text-anchor="middle">{labels[i]}</text>')
        parts += ['<text class="sub" x="550" y="550" text-anchor="middle">Fixture-only descriptive results; LLM-only unavailable; error bars are 95% intervals</text>', '</svg>']
        (OUT / filename).write_text("\n".join(parts), encoding="utf-8")

    chart("classification_f1.svg", "Threat classification F1 by available detection stage",
          "18 hand-authored regression cases · LLM and graph run after event detection · N/A is unavailable", "f1")
    chart("latency.svg", "Warm in-process detection latency",
          "30 paired repetitions · batch of 18 · excludes PostgreSQL, Neo4j and Gemini network operations", "mean_ms", True)


if __name__ == "__main__":
    main()
