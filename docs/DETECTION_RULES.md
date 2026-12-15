# Detection Rules

These are the conditions implemented in `backend/app/services/normalization_service.py` and `rule_engine_service.py`. Keyword matching is case-insensitive against detector-safe text. Ground-truth `label` and `attack_type` fields are excluded from rule text and ML features.

## Signature rules

| Event type | Match conditions | Base risk | Severity | MITRE ATT&CK |
|---|---|---:|---|---|
| `spam` | Explicit normalized spam event alias (`spam`, `spam_alert`, `spam_detected`, `email_spam`), or text matching “blocked as spam” / a `verdict=spam` form | 55 | medium | none |
| `sql_injection` | `union select`, `drop table`, `1=1`, ` or 1`, or `sql injection` | 80 | high | T1190, Exploit Public-Facing Application |
| `ddos` | `ddos`, `flood`, or `udp flood` | 90 | critical | T1498, Network Denial of Service |
| `malware` | A word-boundary match for `malware`, `virus`, `trojan`, or `ransomware`, except clean “no … detected/found” verdicts | 95 | critical | T1204, User Execution |
| `unauthorized_access` | `unauthorized`, `privilege escalation`, or event IDs 4672, 1102, 4720, 4726, 4697, 7045 | 75 | high | T1078, Valid Accounts |
| `powershell_activity` | `event_id=4104` or `powershell`, **and** a suspicious/malicious/unauthorized execution phrase | 65 | high | T1059.001, PowerShell |
| `process_creation` | `event_id=4688`, **and** a suspicious/malicious/unauthorized execution phrase | 60 | medium | none |

Severity maps risk `>=85` to critical, `>=65` to high, `>=40` to medium, and lower scores to low. Rule matching does not itself assign a calibrated probability. Rule alerts now carry null detection confidence.

## Correlation rules

Brute force and port scanning are correlation-only categories; there is no per-event signature alert.

| Incident | Condition | Default window | Grouping scope | Alert |
|---|---|---:|---|---|
| Brute force | 5 or more failed-authentication events | 300 seconds | Same account, upload session and source IP | One `Brute Force Incident`; risk 95 |
| Port scan | 10 or more port-scan events | 120 seconds | Same account, upload session and source IP | One `Port Scan Incident`; risk 85 |

`BRUTE_FORCE_THRESHOLD`, `BRUTE_FORCE_WINDOW_SECONDS`, `PORT_SCAN_THRESHOLD` and `PORT_SCAN_WINDOW_SECONDS` override these defaults at startup. Event time uses the parsed event timestamp, falling back to PostgreSQL ingestion time. A threshold incident records the underlying event IDs in `correlation_incident_evidence`; later events extend that set without another alert while inside the incident window. Individual events remain ordinary log records.

## Administrator-defined rules

An active custom rule compares a configured normalized field to an exact case-folded string value. The stored severity is mapped to risk 25/50/75/90 for low/medium/high/critical. Custom rules are independent of built-in signature and incident rules; an administrator can intentionally define an additional match.

## MITRE mapping scope

Mappings are static and limited to T1110, T1190, T1046, T1498, T1204, T1078 and T1059.001. Process creation and spam are intentionally unmapped. These mappings are labels for context, not proof that ATT&CK behavior was observed.
