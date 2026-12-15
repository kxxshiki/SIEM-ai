from datetime import datetime, timedelta

from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import Session

from app.db.base import Base
from app.ml.models.user import User, UserRole
from app.models.alert import Alert
from app.models.correlation_incident import CorrelationIncident, CorrelationIncidentEvidence
from app.models.graph_sync_outbox import GraphSyncOutbox
from app.models.log_entry import LogEntry
from app.models.mitre_technique import MitreTechnique
from app.models.upload import Upload
from app.services.correlation_incident_service import correlate_batch
from app.services.rule_engine_service import THRESHOLD_RULES


def test_threshold_creates_one_incident_alert_with_all_source_events():
    engine = create_engine("sqlite:///:memory:")
    # Register the small schema required by the incident writer.
    Base.metadata.create_all(engine)
    try:
        with Session(engine) as db:
            user = User(username="incident-test", email="incident@example.test", hashed_password="x",
                        role=UserRole.user, status="active")
            technique = MitreTechnique(technique_id="T1110", name="Brute Force", tactic="Credential Access")
            db.add_all([user, technique])
            db.flush()
            upload = Upload(username=user.username, owner_id=user.id, session_id="session-a",
                            filename="auth.log", status="completed")
            db.add(upload)
            db.flush()
            threshold = THRESHOLD_RULES["brute_force"]["count"]
            start = datetime(2026, 1, 1, 12)
            events = [LogEntry(upload_id=upload.id, timestamp=start + timedelta(seconds=index * 10),
                               event_type="brute_force", ip_address="192.0.2.8", source="test")
                      for index in range(threshold + 1)]
            db.add_all(events)
            db.flush()
            rows = [{"event_type": "brute_force", "ip_address": "192.0.2.8"} for _ in events]
            ids = [event.id for event in events]

            generated = []
            for end in range(1, threshold + 2):
                generated.extend(correlate_batch(db, upload.id, rows[:end], ids[:end]))
                db.flush()

            assert len(generated) == 1
            incident = db.scalar(select(CorrelationIncident))
            assert incident is not None and incident.event_count == threshold + 1
            assert db.scalar(select(func.count()).select_from(Alert)) == 1
            assert db.scalar(select(func.count()).select_from(GraphSyncOutbox).where(
                GraphSyncOutbox.alert_id == generated[0]
            )) == 1
            assert db.scalar(select(func.count()).select_from(CorrelationIncidentEvidence).where(
                CorrelationIncidentEvidence.incident_id == incident.id
            )) == threshold + 1
    finally:
        Base.metadata.drop_all(engine)
        engine.dispose()
