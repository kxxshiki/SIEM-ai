"""Bounded graph views derived from PostgreSQL's authoritative SIEM records.

This adapter intentionally implements the application's fixed graph contract;
it does not emulate arbitrary Cypher or persist a second graph copy.
"""

from datetime import datetime, timedelta

from sqlalchemy import String, cast, exists, func, or_, select
from sqlalchemy.orm import Session, joinedload

from app.core.scope import DataScope
from app.models.alert import Alert
from app.models.log_entry import LogEntry
from app.models.mitre_technique import MitreTechnique
from app.models.upload import Upload


def _node(kind: str, identity: object, labels: list[str], properties: dict) -> dict:
    return {"id": f"{kind}:{identity}", "labels": labels, "properties": properties}


def _edge(kind: str, source: dict, target: dict) -> dict:
    return {"id": f"{kind}:{source['id']}->{target['id']}", "source": source["id"],
            "target": target["id"], "type": kind, "properties": {}}


def _has_alert():
    return exists(select(Alert.id).where(Alert.log_id == LogEntry.id))


def _relationship_filter(query, relationship: str):
    if relationship in {"MAPPED_TO", "BELONGS_TO"}:
        query = query.where(exists(select(Alert.id).where(
            Alert.log_id == LogEntry.id, Alert.mitre_technique_fk.is_not(None),
        )))
    elif relationship == "TRIGGERED":
        query = query.where(_has_alert())
    elif relationship == "GENERATED":
        query = query.where(LogEntry.ip_address.is_not(None), LogEntry.ip_address != "0.0.0.0")
    elif relationship == "PERFORMED":
        query = query.where(LogEntry.username.is_not(None), LogEntry.username != "unknown")
    elif relationship == "INVOLVED_IN":
        query = query.where(LogEntry.device.is_not(None), LogEntry.device != "")
    elif relationship == "SENT_TO":
        query = query.where(or_(*(LogEntry.raw_log.icontains(term, autoescape=True)
                                  for term in ("dst", "destination_ip", "destination.address"))))
    return query


def visualization(
    db: Session,
    scope: DataScope,
    *,
    limit: int = 100,
    edge_limit: int = 500,
    before: int | None = None,
    search: str = "",
    severity: str = "",
    relationship: str = "",
) -> dict:
    """Return the same bounded node/edge payload as the Neo4j graph routes."""
    from app.graph.graph_sync_service import _destination

    query = select(LogEntry, Upload).outerjoin(Upload, Upload.id == LogEntry.upload_id).where(
        or_(LogEntry.upload_id.is_(None), Upload.status == "completed")
    )
    if not scope.unrestricted:
        if scope.is_empty:
            return {"nodes": [], "edges": [], "links": []}
        query = query.where(LogEntry.upload_id.in_(scope.upload_ids))
    if before is not None:
        query = query.where(LogEntry.id < before)
    if severity:
        matching_alert = exists(select(Alert.id).where(
            Alert.log_id == LogEntry.id, func.lower(Alert.severity) == severity.lower(),
        ))
        query = query.where(or_(func.lower(LogEntry.severity) == severity.lower(), matching_alert))
    if term := search.strip():
        matching_alert = exists(select(Alert.id).outerjoin(
            MitreTechnique, MitreTechnique.id == Alert.mitre_technique_fk,
        ).where(Alert.log_id == LogEntry.id, or_(
            Alert.alert_type.icontains(term, autoescape=True),
            cast(Alert.id, String).icontains(term, autoescape=True),
            MitreTechnique.technique_id.icontains(term, autoescape=True),
            MitreTechnique.name.icontains(term, autoescape=True),
            MitreTechnique.tactic.icontains(term, autoescape=True),
        )))
        query = query.where(or_(
            LogEntry.ip_address.icontains(term, autoescape=True),
            LogEntry.username.icontains(term, autoescape=True),
            LogEntry.device.icontains(term, autoescape=True),
            LogEntry.event_type.icontains(term, autoescape=True),
            LogEntry.platform.icontains(term, autoescape=True),
            LogEntry.raw_log.icontains(term, autoescape=True),
            cast(LogEntry.id, String).icontains(term, autoescape=True),
            matching_alert,
        ))
    if relationship and not scope.unrestricted:
        query = _relationship_filter(query, relationship)

    page = db.execute(query.order_by(LogEntry.id.desc()).limit(limit + 1)).all()
    logs = page[:limit]
    next_before = logs[-1][0].id if len(page) > limit and logs else None
    if not logs:
        return {"nodes": [], "edges": [], "links": [], "next_before": None}

    log_by_id = {log.id: (log, upload) for log, upload in logs}
    log_ids = list(log_by_id)
    alerts = []
    if relationship in {"", "TRIGGERED", "MAPPED_TO", "BELONGS_TO"}:
        alerts_query = select(Alert).options(joinedload(Alert.mitre_technique)).join(
            LogEntry, LogEntry.id == Alert.log_id,
        ).outerjoin(Upload, Upload.id == Alert.upload_id).where(
            Alert.log_id.in_(log_ids), or_(Alert.upload_id.is_(None), Upload.status == "completed"),
        )
        if not scope.unrestricted:
            alerts_query = alerts_query.where(Alert.upload_id.in_(scope.upload_ids))
        if relationship in {"MAPPED_TO", "BELONGS_TO"}:
            alerts_query = alerts_query.where(Alert.mitre_technique_fk.is_not(None))
        alerts = list(db.scalars(alerts_query.order_by(Alert.id.desc()).limit(edge_limit)))

    nodes: dict[str, dict] = {}
    edges: dict[str, dict] = {}

    def put_node(node: dict) -> dict:
        nodes.setdefault(node["id"], node)
        return nodes[node["id"]]

    def put_edge(kind: str, source: dict, target: dict) -> None:
        if relationship and kind != relationship:
            return
        edge = _edge(kind, source, target)
        if len(edges) < edge_limit:
            edges.setdefault(edge["id"], edge)

    for log, upload in logs:
        event = put_node(_node("Event", log.id, ["Event"], {
            "log_id": log.id,
            "postgres_id": log.id,
            "event_type": log.event_type,
            "severity": log.severity,
            "timestamp": log.timestamp.isoformat() if log.timestamp else None,
            "source_platform": log.platform,
            "upload_id": log.upload_id,
            "ingested_at": upload.created_at.isoformat() if upload and upload.created_at else None,
        }))
        if log.ip_address and log.ip_address != "0.0.0.0":
            ip = put_node(_node("IP", log.ip_address, ["IP"], {"address": log.ip_address}))
            put_edge("GENERATED", ip, event)
        if log.username and log.username != "unknown":
            user = put_node(_node("User", log.username, ["User"], {"username": log.username}))
            put_edge("PERFORMED", user, event)
        if log.device:
            device = put_node(_node("Device", log.device, ["Device", "Host"],
                                    {"name": log.device, "is_host": True}))
            put_edge("INVOLVED_IN", device, event)
        destination = _destination(log)
        if destination:
            ip = put_node(_node("IP", destination, ["IP"], {"address": destination}))
            put_edge("SENT_TO", event, ip)

    for alert in alerts:
        log, upload = log_by_id.get(alert.log_id, (None, None))
        if log is None:
            continue
        event = nodes.get(f"Event:{log.id}")
        if event is None:
            continue
        alert_node = put_node(_node("Alert", alert.id, ["Alert"], {
            "alert_id": alert.id,
            "postgres_id": alert.id,
            "alert_type": alert.alert_type,
            "severity": alert.severity,
            "status": alert.status,
            "confidence_score": alert.confidence_score,
            "risk_score": alert.risk_score,
            "created_at": alert.created_at.isoformat() if alert.created_at else None,
            "log_id": alert.log_id,
            "upload_id": alert.upload_id,
            "ingested_at": upload.created_at.isoformat() if upload and upload.created_at else None,
        }))
        put_edge("TRIGGERED", event, alert_node)
        technique = alert.mitre_technique
        if technique:
            technique_node = put_node(_node("MitreTechnique", technique.technique_id,
                                            ["MitreTechnique"], {
                                                "technique_id": technique.technique_id,
                                                "name": technique.name,
                                            }))
            put_edge("MAPPED_TO", alert_node, technique_node)
            tactic_node = put_node(_node("MitreTactic", technique.tactic, ["MitreTactic"],
                                         {"name": technique.tactic}))
            put_edge("BELONGS_TO", technique_node, tactic_node)

    visible_edges = list(edges.values())
    if relationship:
        visible_edges = [edge for edge in visible_edges if edge["type"] == relationship]
        endpoint_ids = {identity for edge in visible_edges for identity in (edge["source"], edge["target"])}
        visible_nodes = [node for identity, node in nodes.items() if identity in endpoint_ids]
    else:
        visible_nodes = list(nodes.values())
    return {"nodes": visible_nodes, "edges": visible_edges, "links": visible_edges,
            "next_before": next_before}


def correlation(db: Session, kind: str, value: str) -> list[dict]:
    query = select(Alert, LogEntry, MitreTechnique).join(
        LogEntry, LogEntry.id == Alert.log_id,
    ).outerjoin(Upload, Upload.id == LogEntry.upload_id).outerjoin(
        MitreTechnique, MitreTechnique.id == Alert.mitre_technique_fk,
    ).where(or_(LogEntry.upload_id.is_(None), Upload.status == "completed"))
    if kind == "ip":
        query = query.where(LogEntry.ip_address == value, LogEntry.ip_address != "0.0.0.0")
    elif kind == "user":
        query = query.where(LogEntry.username == value, LogEntry.username != "unknown")
    elif kind == "device":
        query = query.where(LogEntry.device == value, LogEntry.device != "")
    elif kind == "technique":
        query = query.where(MitreTechnique.technique_id == value)
    else:
        raise ValueError("Unsupported graph correlation type")
    rows = db.execute(query.order_by(LogEntry.timestamp.desc().nullslast(), LogEntry.id.desc())).all()
    results = []
    for alert, log, technique in rows:
        row = {"alert_id": alert.id, "alert_type": alert.alert_type, "severity": alert.severity,
               "status": alert.status, "event_type": log.event_type, "timestamp": log.timestamp,
               "technique_id": technique.technique_id if technique else None,
               "technique_name": technique.name if technique else None}
        if kind == "technique":
            row.pop("technique_id", None)
            row.pop("technique_name", None)
            row["ip_address"] = log.ip_address
        results.append(row)
    return results


def shared_entity_pairs(db: Session, log_ids: list[int]) -> tuple[set[tuple[int, int]], bool]:
    """Find in-scope, recent event pairs sharing a projected graph entity."""
    if len(log_ids) < 2:
        return set(), False
    event_time = func.coalesce(LogEntry.timestamp, LogEntry.created_at)
    rows = db.execute(select(
        LogEntry.id, LogEntry.ip_address, LogEntry.username, LogEntry.device, event_time,
    ).where(LogEntry.id.in_(log_ids))).all()
    events = {row.id: row for row in rows}
    pairs: set[tuple[int, int]] = set()
    saw_unverified = len(events) != len(set(log_ids))
    for index, left_id in enumerate(log_ids):
        left = events.get(left_id)
        if left is None:
            continue
        for right_id in log_ids[index + 1:]:
            right = events.get(right_id)
            if right is None:
                continue
            shared = (
                bool(left.ip_address and left.ip_address != "0.0.0.0" and left.ip_address == right.ip_address)
                or bool(left.username and left.username != "unknown" and left.username == right.username)
                or bool(left.device and left.device == right.device)
            )
            if not shared:
                continue
            if left[4] and right[4] and abs(left[4] - right[4]) > timedelta(hours=24):
                saw_unverified = True
                continue
            pairs.add((left_id, right_id))
    return pairs, saw_unverified
