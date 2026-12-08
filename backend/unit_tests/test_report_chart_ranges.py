from datetime import datetime, timedelta

from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app.api.v1.dashboard import _build_summary
from app.core.scope import DataScope
from app.db.base import Base
from app.models.alert import Alert
from app.models.log_entry import LogEntry
from app.models.mitre_technique import MitreTechnique
from app.models.upload import Upload


def test_older_report_charts_exclude_recent_ingestion():
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine, tables=[
        Upload.__table__, MitreTechnique.__table__, LogEntry.__table__, Alert.__table__,
    ])
    scope = DataScope(mode="all", upload_ids=None, logs=0, alerts=0, key="test")
    created_at = datetime.utcnow() - timedelta(days=1)

    with Session(engine) as db:
        log = LogEntry(created_at=created_at)
        db.add(log)
        db.flush()
        db.add(Alert(log_id=log.id, created_at=created_at, alert_type="Test", rule_name="Test", severity="high"))
        db.flush()

        recent = _build_summary(db, scope, 7, chart_offset=0)
        assert sum(point["count"] for point in recent["log_volume"]) == 1
        assert sum(point["count"] for point in recent["threat_trend"]) == 1

        breakdowns = ("attack_types", "severity_breakdown", "status_breakdown")
        assert all(recent[key] for key in breakdowns)

        for days, offset in [(23, 7), (60, 30)]:
            older = _build_summary(db, scope, days, chart_offset=offset)
            assert len(older["log_volume"]) == days
            assert all(point["count"] == 0 for point in older["log_volume"] + older["threat_trend"])
            assert all(older[key] == [] for key in breakdowns)
            assert older["total_logs"] == older["total_alerts"] == 1
