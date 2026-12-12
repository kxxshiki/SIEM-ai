"""Read-only alert evidence used by monitoring and ATT&CK views."""

from collections import Counter
from datetime import datetime, timedelta, timezone
from datetime import date

from fastapi import Query
from sqlalchemy import String, cast, func, literal_column, or_, select, union_all

from app.core.time_range import TimeRange, range_start
from app.models.alert import Alert
from app.models.log_entry import LogEntry
from app.models.upload import Upload
from app.models.mitre_technique import MitreTechnique
from app.schemas.alert import AlertOut, AlertStatus
from app.services.normalization_service import normalize_ip


def observed_ip(column):
    return func.nullif(func.nullif(func.nullif(func.nullif(func.trim(column), ""), "0.0.0.0"), "::"), "unknown")


SOURCE_IP = func.coalesce(observed_ip(LogEntry.ip_address), observed_ip(Alert.ip_address))
EVENT_TIME = func.coalesce(LogEntry.timestamp, func.timezone("UTC", Alert.created_at))
SEVERITY = func.lower(Alert.severity)


def evidence_filters(
    time_range: TimeRange = "24h",
    severity: str = Query("", max_length=32),
    status: AlertStatus | None = None,
    threat_type: str = Query("", max_length=100),
    search: str = Query("", max_length=160),
    ip: str = Query("", max_length=100),
    tactic: str = Query("", max_length=100),
    technique: str = Query("", max_length=50),
    timeline: str | None = None,
    time_basis: str | None = None,
    date_from: date | None = None,
    date_to: date | None = None,
):
    return time_range, severity, status, threat_type, search.strip(), ip, tactic, technique, timeline, time_basis, date_from, date_to


def evidence_query(filters, *, mapped_only=False, upload_ids=None):
    window, severity, status, kind, search, ip, tactic, technique = filters[:8]
    query = (
        select(Alert.id.label("id"), EVENT_TIME.label("event_time"), LogEntry.timestamp.label("observed_at"),
               SOURCE_IP.label("source_ip"), SEVERITY.label("severity"), Alert.status.label("status"),
               Alert.alert_type.label("alert_type"), MitreTechnique.tactic.label("tactic"),
               MitreTechnique.technique_id.label("technique"))
        .select_from(Alert)
        .join(LogEntry, LogEntry.id == Alert.log_id)
        .join(MitreTechnique, MitreTechnique.id == Alert.mitre_technique_fk, isouter=not mapped_only)
        .where(or_(Alert.upload_id.is_(None), ~Alert.upload_id.in_(
            select(Upload.id).where(Upload.status.in_(("deleting", "deleted")))
        )))
    )
    if upload_ids is not None:
        query = query.where(Alert.upload_id.in_(upload_ids), LogEntry.upload_id == Alert.upload_id)
    if severity:
        query = query.where(SEVERITY == severity.lower())
    if status:
        query = query.where(Alert.status == status.value)
    if kind:
        query = query.where(Alert.alert_type == kind)
    if ip:
        query = query.where(SOURCE_IP == ip)
    if tactic:
        query = query.where(MitreTechnique.tactic == tactic)
    if technique:
        query = query.where(MitreTechnique.technique_id == technique)
    if search:
        columns = [MitreTechnique.technique_id, MitreTechnique.name, MitreTechnique.tactic]
        if not mapped_only:
            columns.extend([cast(Alert.id, String), Alert.alert_type, Alert.rule_name, Alert.description,
                            Alert.status, Alert.severity, SOURCE_IP])
        query = query.where(or_(*(column.icontains(search, autoescape=True) for column in columns)))
    timeline = filters[8] if len(filters) > 8 else None
    time_basis = filters[9] if len(filters) > 9 else None
    date_from = filters[10] if len(filters) > 10 else None
    date_to = filters[11] if len(filters) > 11 else None
    start = range_start(window)
    # Older API clients supply only ``time_range`` and historically filtered
    # alert event time. Keep that contract; portal timeline requests pass both
    # timeline and time_basis explicitly.
    explicit_timeline = timeline is not None
    if timeline is None:
        timeline = "legacy"
        time_basis = "event"
    if timeline in {"session", "previous_session"}:
        return query
    if timeline in {"24h", "7d", "30d", "all", "custom"} and explicit_timeline:
        start = None if timeline == "all" else datetime.utcnow() - timedelta(days={"24h": 1, "7d": 7, "30d": 30}.get(timeline, 0))
        if timeline == "custom" and date_from and date_to:
            start = datetime.combine(date_from, datetime.min.time())
            custom_end = datetime.combine(date_to + timedelta(days=1), datetime.min.time())
            window_end = custom_end
        else:
            window_end = datetime.utcnow()
        if time_basis == "upload":
            if upload_ids is not None:
                query = query.join(Upload, Upload.id == Alert.upload_id)
                if start:
                    query = query.where(Upload.created_at >= start)
                query = query.where(Upload.created_at < window_end)
            return query
        now = window_end
        if start is None:
            return query.where(LogEntry.timestamp < now)
        return union_all(
            query.where(LogEntry.timestamp.between(start, now)),
            query.where(LogEntry.timestamp.is_(None),
                        Alert.created_at.between(start.replace(tzinfo=timezone.utc), now.replace(tzinfo=timezone.utc))),
        )
    if start is None:
        return query
    now = datetime.utcnow()
    # Each arm can use its timestamp index. The missing-time arm cannot duplicate
    # observations and falls back only to the actual persisted detection time.
    return union_all(
        query.where(LogEntry.timestamp.between(start, now)),
        query.where(LogEntry.timestamp.is_(None),
                    Alert.created_at.between(start.replace(tzinfo=timezone.utc), now.replace(tzinfo=timezone.utc))),
    )


def iso_utc(value):
    return value.replace(tzinfo=timezone.utc).isoformat() if value else None


def alert_page(db, query, skip, limit, *, detection_order=False):
    evidence = query.subquery()
    ordering = [evidence.c.id.desc()] if detection_order else [evidence.c.event_time.desc(), evidence.c.id.desc()]
    page = select(evidence).order_by(*ordering).offset(skip).limit(limit).subquery()
    final_order = [Alert.id.desc()] if detection_order else [page.c.event_time.desc(), Alert.id.desc()]
    rows = db.execute(select(Alert, page.c.event_time, page.c.observed_at, page.c.source_ip)
                      .join(page, page.c.id == Alert.id)
                      .order_by(*final_order)).all()
    return [
        {**AlertOut.model_validate(alert).model_dump(), "ip_address": ip if normalize_ip(ip) else None,
         "event_time": iso_utc(when), "observed_at": iso_utc(observed)}
        for alert, when, observed, ip in rows
    ]


def timeline(db, evidence, window):
    unit = {"24h": "hour", "7d": "day", "30d": "day", "all": "month"}[window]
    bucket = func.date_trunc(unit, evidence.c.event_time)
    counts = dict(db.execute(select(bucket, func.count()).group_by(bucket).order_by(bucket)).all())
    return format_timeline(counts, window, unit)


def format_timeline(counts, window, unit):
    if not counts:
        return []
    if window == "all":
        # Use yearly buckets only for long archives. Every recorded detection stays represented.
        if (max(counts).year - min(counts).year) * 12 + max(counts).month - min(counts).month > 120:
            years = Counter()
            for date, count in counts.items():
                years[date.replace(month=1)] += count
            counts = years
            unit = "year"
        cursor = min(counts)
        end = max(counts)
    else:
        cursor = range_start(window).replace(minute=0, second=0, microsecond=0)
        if unit == "day":
            cursor = cursor.replace(hour=0)
        end = max(max(counts), datetime.utcnow())
    result = []
    while cursor <= end:
        result.append({"date": iso_utc(cursor), "count": counts.get(cursor, 0), "unit": unit})
        if cursor >= end:
            break
        if unit == "month":
            cursor = (cursor.replace(day=28) + timedelta(days=4)).replace(day=1)
        elif unit == "year":
            cursor = cursor.replace(year=cursor.year + 1)
        else:
            cursor += timedelta(hours=1) if unit == "hour" else timedelta(days=1)
    return result


def monitor_summary(db, query, window):
    evidence = query.cte("matching_alerts").prefix_with("MATERIALIZED", dialect="postgresql")
    e = evidence.c
    stats = select(
        func.count(), func.count().filter(e.severity == "critical"), func.count().filter(e.severity == "high"),
        func.count().filter(e.status == AlertStatus.RESOLVED.value),
    ).select_from(evidence)

    def aggregate(stmt):
        return select(func.json_agg(literal_column("grouped"))).select_from(stmt.subquery("grouped")).scalar_subquery()

    severities = select(e.severity.label("name"), func.count().label("count")).group_by(e.severity)
    category = func.coalesce(e.tactic, e.alert_type)
    categories = (select(category.label("name"), func.count().label("count")).group_by(category)
                  .order_by(func.count().desc(), category).limit(6))
    ranked = (select(e.source_ip.label("ip"), func.count().label("count")).where(e.source_ip.is_not(None))
              .group_by(e.source_ip).order_by(func.count().desc(), e.source_ip).limit(20).cte("ranked_ips"))
    ip_groups = (select(e.source_ip.label("ip"), e.severity, e.alert_type, func.count().label("count"))
                 .where(e.source_ip.in_(select(ranked.c.ip))).group_by(e.source_ip, e.severity, e.alert_type))
    unit = {"24h": "hour", "7d": "day", "30d": "day", "all": "month"}[window]
    bucket = func.date_trunc(unit, e.event_time)
    buckets = select(bucket.label("date"), func.count().label("count")).group_by(bucket)
    total, critical, high, resolved, severity_rows, category_rows, ip_rows, groups, dates = db.execute(
        stats.add_columns(aggregate(severities), aggregate(categories),
                          aggregate(select(ranked).order_by(ranked.c.count.desc(), ranked.c.ip)),
                          aggregate(ip_groups), aggregate(buckets))
    ).one()
    ips = [item for item in (ip_rows or []) if normalize_ip(item["ip"])][:5]
    details = {item["ip"]: {**item, "severities": {}, "threats": Counter()} for item in ips}
    for row in groups or []:
        item = details.get(row["ip"])
        if item:
            severity, count = row["severity"], row["count"]
            item["severities"][severity] = item["severities"].get(severity, 0) + count
            item["threats"][row["alert_type"]] += count
    return {
        "total": total, "critical": critical, "high": high, "resolved": resolved,
        "severity": severity_rows or [],
        "categories": category_rows or [],
        "sources": [{**item, "threats": dict(item["threats"].most_common(5))} for item in details.values()],
        "timeline": format_timeline({datetime.fromisoformat(row["date"]): row["count"] for row in dates or []}, window, unit),
    }
