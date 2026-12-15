"""PostgreSQL-backed time-window correlation for brute force and port scans."""

from collections import defaultdict
from datetime import datetime, timedelta

from sqlalchemy import func, select, text
from sqlalchemy.orm import Session

from app.models.alert import Alert
from app.models.correlation_incident import CorrelationIncident, CorrelationIncidentEvidence
from app.models.graph_sync_outbox import GraphSyncOutbox
from app.models.log_entry import LogEntry
from app.models.upload import Upload
from app.services import mitre_mapping_service
from app.services.rule_engine_service import THRESHOLD_RULES, score_to_severity


INCIDENT_TYPES = frozenset(THRESHOLD_RULES)


def _event_query(upload: Upload, event_type: str, source_ip: str, start: datetime, end: datetime):
    event_time = func.coalesce(LogEntry.timestamp, LogEntry.created_at)
    query = select(LogEntry.id, LogEntry.upload_id, event_time.label("event_time")).join(
        Upload, Upload.id == LogEntry.upload_id,
    ).where(
        LogEntry.event_type == event_type,
        LogEntry.ip_address == source_ip,
        event_time.between(start, end),
    )
    query = query.where(Upload.session_id.is_(None) if upload.session_id is None
                        else Upload.session_id == upload.session_id)
    if upload.owner_id is not None:
        query = query.where(Upload.owner_id == upload.owner_id)
    else:
        query = query.where(Upload.username == upload.username)
    return query.order_by(event_time, LogEntry.id)


def correlate_batch(db: Session, upload_id: int, rows: list[dict], log_ids: list[int]) -> list[int]:
    """Create at most one alert per active incident and retain each evidence log.

    All source events remain ordinary PostgreSQL log rows. Only the threshold
    crossing creates an Alert; subsequent events extend that incident's
    evidence set instead of creating duplicate correlated alerts.
    """
    if len(rows) != len(log_ids):
        raise ValueError("rows and log_ids must contain the same number of items")
    upload = db.get(Upload, upload_id)
    if upload is None:
        return []

    groups = defaultdict(list)
    for row, log_id in zip(rows, log_ids):
        event_type = row.get("event_type")
        source_ip = row.get("ip_address")
        if event_type in INCIDENT_TYPES and source_ip:
            groups[(event_type, source_ip)].append(log_id)
    if not groups:
        return []

    actual_times = dict(db.execute(select(
        LogEntry.id, func.coalesce(LogEntry.timestamp, LogEntry.created_at),
    ).where(LogEntry.id.in_(log_ids))).all())
    created_alert_ids = []

    for (event_type, source_ip), ids in groups.items():
        rule = THRESHOLD_RULES[event_type]
        window = timedelta(seconds=rule["window_seconds"])
        lock_key = f"corr:{upload.owner_id}:{upload.session_id or ''}:{event_type}:{source_ip}"
        # Serialize concurrent uploads for the same account/session/source key.
        if db.get_bind().dialect.name == "postgresql":
            db.execute(text("SELECT pg_advisory_xact_lock(hashtext(:key))"), {"key": lock_key})
        for log_id in sorted(ids, key=lambda item: (actual_times.get(item) or datetime.min, item)):
            event_time = actual_times.get(log_id)
            if event_time is None:
                continue
            candidates = db.execute(_event_query(upload, event_type, source_ip, event_time - window, event_time)).all()
            if not candidates:
                continue
            evidence_ids = [candidate.id for candidate in candidates]
            first_seen, last_seen = candidates[0].event_time, candidates[-1].event_time
            incident = db.scalar(
                select(CorrelationIncident).where(
                    CorrelationIncident.owner_id == upload.owner_id,
                    CorrelationIncident.session_id == upload.session_id,
                    CorrelationIncident.event_type == event_type,
                    CorrelationIncident.source_ip == source_ip,
                    CorrelationIncident.first_seen <= event_time,
                    CorrelationIncident.last_seen >= event_time - window,
                ).order_by(CorrelationIncident.last_seen.desc()).limit(1).with_for_update()
            )
            if incident is None:
                incident = CorrelationIncident(
                    owner_id=upload.owner_id, session_id=upload.session_id,
                    event_type=event_type, source_ip=source_ip,
                    first_seen=first_seen, last_seen=last_seen,
                    event_count=len(evidence_ids), threshold=rule["count"],
                    window_seconds=rule["window_seconds"],
                )
                db.add(incident)
                db.flush()
            else:
                incident.first_seen = min(incident.first_seen, first_seen)
                incident.last_seen = max(incident.last_seen, last_seen)
                incident.event_count = max(incident.event_count, len(evidence_ids))

            existing_evidence = set(db.scalars(select(CorrelationIncidentEvidence.log_id).where(
                CorrelationIncidentEvidence.incident_id == incident.id,
                CorrelationIncidentEvidence.log_id.in_(evidence_ids),
            )).all()) if evidence_ids else set()
            db.add_all([
                CorrelationIncidentEvidence(incident_id=incident.id, log_id=candidate.id,
                                            event_timestamp=candidate.event_time)
                for candidate in candidates if candidate.id not in existing_evidence
            ])
            db.flush()

            if incident.alert_id is None and incident.event_count >= rule["count"]:
                # Anchor the alert to the threshold-crossing event and upload;
                # earlier events stay linked through the incident evidence table.
                anchor = db.get(LogEntry, log_id)
                score = float(rule["escalated_score"])
                alert = Alert(
                    log_id=anchor.id, upload_id=upload.id,
                    alert_type="Brute Force Incident" if event_type == "brute_force" else "Port Scan Incident",
                    rule_name=f"correlation_{event_type}", severity=score_to_severity(score),
                    risk_score=score, confidence=None, ip_address=source_ip,
                    description=(f"{incident.event_count} {event_type.replace('_', ' ')} events from "
                                 f"this source within {rule['window_seconds']} seconds; "
                                 "individual events are retained as incident evidence."),
                    mitre_technique_fk=mitre_mapping_service.get_db_id_for_event_type(event_type),
                    detected_by="rule_engine",
                )
                db.add(alert)
                db.flush()
                incident.alert_id = alert.id
                db.execute(GraphSyncOutbox.__table__.insert().values(
                    sync_key=f"alert:{alert.id}", log_id=anchor.id, alert_id=alert.id,
                ))
                created_alert_ids.append(alert.id)

    return created_alert_ids
