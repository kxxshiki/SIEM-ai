from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import String, cast, func, literal, or_, select
from sqlalchemy.orm import Session

from app.api.deps import get_db, get_current_user, require_admin
from app.config import settings
from app.core import ttl_cache
from app.core.scope import DataScope, get_data_scope, get_timeline_scope
from app.core.security import require_staff
from app.models.alert import Alert
from app.models.log_entry import LogEntry
from app.models.mitre_technique import MitreTechnique
from app.models.upload import Upload
from app.models.graph_sync_outbox import GraphSyncOutbox
from app.ml.models.user import User
from app.schemas.graph import (
    GraphHealthResponse,
    GraphSyncResponse,
    GraphBackfillResponse,
    GraphCorrelationResponse,
)
from app.graph import graph_client, graph_sync_service
from app.graph import postgres_graph_service
from app.services import graph_sync_worker

router = APIRouter(prefix="/graph", tags=["Graph"])
RELATIONSHIP_TYPES = ("GENERATED", "SENT_TO", "PERFORMED", "INVOLVED_IN", "TRIGGERED", "MAPPED_TO", "BELONGS_TO")


def _admin_graph_projection_query() -> str:
    """Read bounded event neighborhoods with their real edges intact.

    The previous node query expanded event neighbors and then applied LIMIT to
    the unordered node list. With a busy graph this often returned only the
    seed Events, so the subsequent edge query correctly found no edges. The
    seed log IDs remain PostgreSQL-authorized and bounded; Neo4j now returns
    their direct neighbors and mapped MITRE nodes in the same transaction.
    """
    return """
    MATCH (e:Event)
    WHERE e.log_id IN $log_ids
      AND ($owner_id IS NULL OR e.owner_id IS NULL OR e.owner_id = $owner_id)
    OPTIONAL MATCH (e)-[near]-(neighbor)
    WHERE neighbor IS NULL OR CASE
      WHEN 'Event' IN labels(neighbor) THEN neighbor.log_id IN $log_ids
        AND ($owner_id IS NULL OR neighbor.owner_id IS NULL OR neighbor.owner_id = $owner_id)
      WHEN 'Alert' IN labels(neighbor) THEN neighbor.alert_id IN $alert_ids
        AND ($owner_id IS NULL OR neighbor.owner_id IS NULL OR neighbor.owner_id = $owner_id)
      ELSE true
    END
    OPTIONAL MATCH (neighbor:Alert)-[mapped:MAPPED_TO]->(technique:MitreTechnique)
    OPTIONAL MATCH (technique)-[belongs:BELONGS_TO]->(tactic:MitreTactic)
    WITH collect(DISTINCT e) + collect(DISTINCT neighbor)
           + collect(DISTINCT technique) + collect(DISTINCT tactic) AS nodes,
         collect(DISTINCT near) + collect(DISTINCT mapped)
           + collect(DISTINCT belongs) AS relationships
    WITH nodes, [r IN relationships WHERE $relationship = '' OR type(r) = $relationship][..$edge_limit] AS edges
    WITH edges, CASE WHEN $relationship = '' THEN nodes
         ELSE reduce(result = [], r IN edges | result + [startNode(r), endNode(r)]) END AS candidates
    UNWIND CASE WHEN size(candidates) = 0 THEN [null] ELSE candidates END AS n
    WITH DISTINCT n, edges
    RETURN collect(CASE WHEN n IS NULL THEN null ELSE
               {id: elementId(n), labels: labels(n), properties: properties(n)} END) AS nodes,
           [r IN edges | {id: elementId(r), source: elementId(startNode(r)), target: elementId(endNode(r)),
                          type: type(r), properties: properties(r)}] AS edges
    """


@router.get("/connection")
def graph_connection(_: User = Depends(get_current_user)):
    """Return the worker's authenticated connection observation without a network probe."""
    if settings.GRAPH_BACKEND == "postgres":
        return {"available": True, "checked": True, "relationship_types": RELATIONSHIP_TYPES,
                "backend": "postgres", "message": "Graph views are derived from PostgreSQL.",
                "last_success_at": None}
    status = graph_client.status(probe=False)
    last_success = status["last_success_at"]
    return {
        "available": status["available"],
        "checked": status["checked"],
        "relationship_types": RELATIONSHIP_TYPES,
        "backend": "neo4j",
        "message": status["message"] if status["checked"] else "Checking Neo4j connectivity.",
        "last_success_at": datetime.fromtimestamp(last_success, timezone.utc).isoformat() if last_success else None,
    }


@router.get("/health", response_model=GraphHealthResponse)
def graph_health(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    scope: DataScope = Depends(get_timeline_scope),
):
    """Report graph backend reachability and any asynchronous projection backlog."""
    if settings.GRAPH_BACKEND == "postgres":
        log_query = db.query(func.count(LogEntry.id)).outerjoin(Upload, Upload.id == LogEntry.upload_id).filter(
            or_(LogEntry.upload_id.is_(None), Upload.status == "completed")
        )
        alert_query = db.query(func.count(Alert.id)).join(LogEntry, LogEntry.id == Alert.log_id).outerjoin(
            Upload, Upload.id == LogEntry.upload_id,
        ).filter(or_(LogEntry.upload_id.is_(None), Upload.status == "completed"))
        if not scope.unrestricted:
            if scope.is_empty:
                log_query = log_query.filter(False)
                alert_query = alert_query.filter(False)
            else:
                log_query = log_query.filter(LogEntry.upload_id.in_(scope.upload_ids))
                alert_query = alert_query.filter(Alert.upload_id.in_(scope.upload_ids))
        has_records = bool((log_query.scalar() or 0) + (alert_query.scalar() or 0))
        return GraphHealthResponse(
            available=True,
            message=("Graph views are served from PostgreSQL." if has_records else
                     "PostgreSQL has no operational records; graph data is hidden until real logs are processed."),
            backend="postgres",
            uri="postgresql", database="postgres", synchronized=has_records,
            pending_syncs=0, retrying=0, last_success_at=None, sync_error=None,
        )

    def build_health():
        status = graph_client.status(probe=scope.unrestricted)
        jobs = db.query(GraphSyncOutbox).filter(GraphSyncOutbox.deletion_batch.is_(None))
        total_logs, total_alerts = scope.logs, scope.alerts

        if scope.unrestricted:
            total_logs, total_alerts = db.query(
                func.coalesce(func.sum(Upload.logs_parsed), 0),
                func.coalesce(func.sum(Upload.alerts_created), 0),
            ).filter(Upload.status == "completed").one()
            orphan_logs = db.query(func.count(LogEntry.id)).filter(LogEntry.upload_id.is_(None)).scalar() or 0
            orphan_alerts = db.query(func.count(Alert.id)).filter(Alert.upload_id.is_(None)).scalar() or 0
            total_logs += orphan_logs
            total_alerts += orphan_alerts
            expected_logs, expected_alerts = db.query(
                func.coalesce(func.sum(Upload.logs_parsed), 0),
                func.coalesce(func.sum(Upload.alerts_created), 0),
            ).filter(Upload.status == "completed", Upload.graph_compacted_at.is_(None)).one()
            expected_logs += orphan_logs
            expected_alerts += orphan_alerts
            jobs = jobs.outerjoin(LogEntry, LogEntry.id == GraphSyncOutbox.log_id).outerjoin(
                Upload, Upload.id == LogEntry.upload_id
            )
            receipt_visible = or_(Upload.id.is_(None), Upload.graph_compacted_at.is_(None))
        else:
            if scope.is_empty:
                return GraphHealthResponse(
                    available=status["available"], message="PostgreSQL has no operational records; graph data is hidden until real logs are processed.",
                    uri=status["uri"], database=status["database"], synchronized=False,
                    pending_syncs=0, retrying=0, last_success_at=None, sync_error=None,
                )
            expected_logs, expected_alerts = db.query(
                func.coalesce(func.sum(Upload.logs_parsed), 0),
                func.coalesce(func.sum(Upload.alerts_created), 0),
            ).filter(Upload.id.in_(scope.upload_ids), Upload.graph_compacted_at.is_(None)).one()
            jobs = jobs.join(LogEntry, LogEntry.id == GraphSyncOutbox.log_id).outerjoin(
                Upload, Upload.id == LogEntry.upload_id
            ).filter(LogEntry.upload_id.in_(scope.upload_ids))
            receipt_visible = or_(Upload.id.is_(None), Upload.graph_compacted_at.is_(None))

        count = func.count(GraphSyncOutbox.id)
        pending_jobs, retrying, tracked_logs, tracked_alerts = jobs.with_entities(
            count.filter(GraphSyncOutbox.status != "synced"),
            count.filter(GraphSyncOutbox.status == "retry"),
            count.filter(GraphSyncOutbox.alert_id.is_(None) & receipt_visible),
            count.filter(GraphSyncOutbox.alert_id.isnot(None) & receipt_visible),
        ).one()
        untracked = max(0, int(expected_logs) - tracked_logs) + max(0, int(expected_alerts) - tracked_alerts)
        pending = pending_jobs + untracked
        last_error_row = None
        if scope.unrestricted:
            last_error_row = jobs.with_entities(GraphSyncOutbox.last_error).filter(
                GraphSyncOutbox.last_error.isnot(None), GraphSyncOutbox.status != "synced"
            ).order_by(GraphSyncOutbox.id.desc()).first()
        available = status["available"]
        has_postgres_events = total_logs > 0 or total_alerts > 0
        synchronized = available and pending == 0 and has_postgres_events
        if not available:
            message = f"Neo4j unavailable at {status['uri']}: {status['message']}"
        elif untracked:
            message = f"Graph projection is incomplete for {untracked} record(s). {pending_jobs} projection(s) queued or retrying."
        elif pending:
            message = f"Neo4j connected; {pending} PostgreSQL record(s) are waiting for graph projection."
        elif not has_postgres_events:
            message = "PostgreSQL has no operational records; graph data is hidden until real logs are processed."
        else:
            message = "Neo4j connected and the graph outbox is synchronized."
        last_success = status["last_success_at"]
        return GraphHealthResponse(
            available=available, message=message, backend="neo4j", uri=status["uri"], database=status["database"],
            synchronized=synchronized, pending_syncs=pending, retrying=retrying,
            last_success_at=datetime.fromtimestamp(last_success, timezone.utc).isoformat() if last_success else None,
            sync_error=last_error_row[0] if last_error_row else None,
        )

    return ttl_cache.cached(f"graph-health:{scope.key}", 5, build_health)


@router.get("/visualization")
def graph_visualization(
    limit: int = Query(default=100, ge=1, le=500),
    edge_limit: int = Query(default=500, ge=1, le=2000),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    scope: DataScope = Depends(get_timeline_scope),
    refresh: bool = False,
    before: int | None = Query(None, gt=0),
    search: str = Query("", max_length=150),
    severity: str = Query("", max_length=30),
    relationship: str = Query("", max_length=32),
):
    if settings.GRAPH_BACKEND == "postgres":
        if relationship and relationship not in RELATIONSHIP_TYPES:
            raise HTTPException(422, "Unsupported relationship type.")
        return ttl_cache.cached(
            f"pg-graph-view:{scope.key}:{limit}:{edge_limit}:{before}:{severity}:{relationship}:{search}", 3,
            lambda: postgres_graph_service.visualization(
                db, scope, limit=limit, edge_limit=edge_limit, before=before,
                search=search, severity=severity, relationship=relationship,
            ),
            force=refresh,
        )
    if scope.is_empty:
        return {"nodes": [], "edges": [], "links": []}
    owner_id = None if scope.unrestricted else current_user.id
    if scope.unrestricted:
        return _visualization(db, scope, owner_id, limit, edge_limit, relationship)

    if relationship and relationship not in RELATIONSHIP_TYPES:
        raise HTTPException(422, "Unsupported relationship type.")
    if not graph_client.status(probe=False)["available"]:
        raise HTTPException(503, "Neo4j is unavailable. Check /graph/health.")
    return ttl_cache.cached(
        f"graph-view:{scope.key}:{limit}:{edge_limit}:{before}:{severity}:{relationship}:{search}", 3,
        lambda: _portal_visualization(db, scope, owner_id, limit, edge_limit, before, search, severity, relationship),
        force=refresh,
    )


def _portal_visualization(db, scope, owner_id, limit, edge_limit, before, search, severity, relationship):
    """Page authorized event IDs first, then read their actual graph neighborhood."""
    logs = select(LogEntry.id).where(LogEntry.upload_id.in_(scope.upload_ids))
    alert_status = select(GraphSyncOutbox.status).where(
        GraphSyncOutbox.sync_key == literal("alert:") + cast(Alert.id, String),
    ).correlate(Alert).scalar_subquery()
    visible_alert = func.coalesce(alert_status, "synced") == "synced"
    alerts = select(Alert.id).where(Alert.upload_id.in_(scope.upload_ids),
                                   Alert.log_id == LogEntry.id, visible_alert)
    if before:
        logs = logs.where(LogEntry.id < before)
    if term := search.strip():
        def contains(column):
            return column.icontains(term, autoescape=True)

        logs = logs.where(or_(
            *(contains(column) for column in (LogEntry.ip_address, LogEntry.username, LogEntry.device,
                                             LogEntry.event_type, LogEntry.platform, LogEntry.raw_log,
                                             cast(LogEntry.id, String))),
            alerts.where(or_(contains(Alert.alert_type), contains(cast(Alert.id, String)),
                             Alert.mitre_technique.has(or_(contains(MitreTechnique.technique_id),
                                                           contains(MitreTechnique.name),
                                                           contains(MitreTechnique.tactic))))).exists(),
        ))
    if severity:
        logs = logs.where(or_(func.lower(LogEntry.severity) == severity.lower(),
                              alerts.where(func.lower(Alert.severity) == severity.lower()).exists()))
    if relationship in {"MAPPED_TO", "BELONGS_TO"}:
        logs = logs.where(alerts.where(Alert.mitre_technique_fk.isnot(None)).exists())
    elif relationship == "TRIGGERED":
        logs = logs.where(alerts.exists())
    elif relationship == "GENERATED":
        logs = logs.where(LogEntry.ip_address.isnot(None), LogEntry.ip_address != "0.0.0.0")
    elif relationship == "PERFORMED":
        logs = logs.where(LogEntry.username.isnot(None), LogEntry.username != "unknown")
    elif relationship == "INVOLVED_IN":
        logs = logs.where(LogEntry.device.isnot(None))
    elif relationship == "SENT_TO":
        logs = logs.where(or_(*(LogEntry.raw_log.icontains(key, autoescape=True)
                                for key in ("dst", "destination_ip", "destination.address"))))

    # Check a bounded page first. This avoids joining the historical outbox for
    # a fresh upload, while a set-based fallback handles large unsynced gaps.
    candidates = logs.order_by(LogEntry.id.desc()).limit(max(128, limit * 2)).subquery()
    ids = db.scalars(select(candidates.c.id).outerjoin(
        GraphSyncOutbox, GraphSyncOutbox.sync_key == literal("log:") + cast(candidates.c.id, String),
    ).where(func.coalesce(GraphSyncOutbox.status, "synced") == "synced")
        .order_by(candidates.c.id.desc()).limit(limit + 1)).all()
    if len(ids) <= limit:
        pending_event = select(GraphSyncOutbox.id).where(
            GraphSyncOutbox.log_id == LogEntry.id, GraphSyncOutbox.alert_id.is_(None),
            GraphSyncOutbox.status != "synced",
        ).exists()
        ids = db.scalars(logs.where(~pending_event).order_by(LogEntry.id.desc()).limit(limit + 1)).all()
    log_ids = ids[:limit]
    next_before = log_ids[-1] if len(ids) > limit else None
    if not log_ids:
        return {"nodes": [], "edges": [], "links": [], "next_before": None}
    alert_ids = db.scalars(select(Alert.id).where(
        Alert.upload_id.in_(scope.upload_ids), Alert.log_id.in_(log_ids), visible_alert,
    ).order_by(Alert.id.desc()).limit(edge_limit)).all()

    rows = graph_client.run_read("""
        MATCH (e:Event) WHERE e.log_id IN $log_ids
            AND (e.owner_id IS NULL OR e.owner_id = $owner_id)
        OPTIONAL MATCH (e)-[near:GENERATED|SENT_TO|PERFORMED|INVOLVED_IN|TRIGGERED]-(neighbor)
        WHERE (type(near) IN ['GENERATED','SENT_TO','PERFORMED','INVOLVED_IN']
               AND (neighbor:IP OR neighbor:User OR neighbor:Device OR neighbor:Host))
            OR (type(near) = 'TRIGGERED' AND neighbor:Alert AND neighbor.alert_id IN $alert_ids
                AND (neighbor.owner_id IS NULL OR neighbor.owner_id = $owner_id))
        OPTIONAL MATCH (neighbor:Alert)-[mapped:MAPPED_TO]->(technique:MitreTechnique)
        OPTIONAL MATCH (technique)-[belongs:BELONGS_TO]->(tactic:MitreTactic)
        WITH collect(DISTINCT e) + collect(DISTINCT neighbor) + collect(DISTINCT technique)
                + collect(DISTINCT tactic) AS nodes,
             collect(DISTINCT near) + collect(DISTINCT mapped) + collect(DISTINCT belongs) AS relationships
        WITH nodes, [r IN relationships WHERE $relationship = '' OR type(r) = $relationship][..$edge_limit] AS edges
        WITH edges, CASE WHEN $relationship = '' THEN nodes ELSE
             reduce(result = [], r IN edges | result + [startNode(r), endNode(r)]) END AS candidates
        UNWIND CASE WHEN size(candidates) = 0 THEN [null] ELSE candidates END AS n
        WITH DISTINCT n, edges
        RETURN collect(CASE WHEN n IS NULL THEN null ELSE
                   {id: elementId(n), labels: labels(n), properties: properties(n)} END) AS nodes,
               [r IN edges | {id: elementId(r), source: elementId(startNode(r)), target: elementId(endNode(r)),
                              type: type(r), properties: properties(r)}] AS edges
    """, {"log_ids": log_ids, "alert_ids": alert_ids, "owner_id": owner_id,
          "relationship": relationship, "edge_limit": edge_limit})
    if rows is None:
        raise HTTPException(503, "Failed to read the selected projection from Neo4j.")
    graph = rows[0] if rows else {"nodes": [], "edges": []}
    for node in graph["nodes"]:
        node["properties"].pop("session_id", None)
        node["properties"].pop("owner_id", None)
    return {**graph, "links": graph["edges"], "next_before": next_before}


def _visualization(db: Session, scope: DataScope, owner_id: int | None, limit: int, edge_limit: int,
                   relationship: str = ""):
    """Use PostgreSQL-authorized IDs to read the existing Neo4j projection."""
    logs_query = db.query(LogEntry.id)
    alerts_query = db.query(Alert.id)
    if not scope.unrestricted:
        logs_query = logs_query.filter(LogEntry.upload_id.in_(scope.upload_ids))
        alerts_query = alerts_query.filter(Alert.upload_id.in_(scope.upload_ids))
    log_ids = [row[0] for row in logs_query.order_by(LogEntry.id.desc()).limit(limit).all()]
    alert_ids = [row[0] for row in alerts_query.order_by(Alert.id.desc()).limit(limit).all()]
    if not log_ids:
        return {"nodes": [], "edges": [], "links": []}

    if scope.unrestricted and not graph_client.is_available():
        raise HTTPException(
            status_code=503,
            detail="Neo4j is unavailable. Check /graph/health.",
        )

    # Recent PostgreSQL records may be ahead of the projection. Include
    # already-synced IDs so an active backlog doesn't hide the available graph.
    projected_logs = logs_query.join(
        GraphSyncOutbox,
        (GraphSyncOutbox.log_id == LogEntry.id) & GraphSyncOutbox.alert_id.is_(None),
    ).filter(GraphSyncOutbox.status == "synced").order_by(LogEntry.id.desc()).limit(limit).all()
    projected_alerts = alerts_query.join(
        GraphSyncOutbox, GraphSyncOutbox.alert_id == Alert.id,
    ).filter(GraphSyncOutbox.status == "synced").order_by(Alert.id.desc()).limit(limit).all()
    log_ids = list(dict.fromkeys([*log_ids, *(row[0] for row in projected_logs)]))
    alert_ids = list(dict.fromkeys([*alert_ids, *(row[0] for row in projected_alerts)]))

    if not scope.unrestricted and alert_ids:
        alert_sources = alerts_query.with_entities(Alert.log_id).filter(Alert.id.in_(alert_ids))
        source_ids = db.query(LogEntry.id).filter(
            LogEntry.upload_id.in_(scope.upload_ids), LogEntry.id.in_(alert_sources.statement),
        )
        log_ids = list(dict.fromkeys([*log_ids, *(row[0] for row in source_ids)]))

    params = {
        "log_ids": log_ids, "alert_ids": alert_ids, "owner_id": owner_id,
        "relationship": relationship, "edge_limit": edge_limit,
    }
    rows = graph_client.run_read(_admin_graph_projection_query(), params)
    if rows is None:
        raise HTTPException(503, "Failed to read the selected projection from Neo4j.")
    graph = rows[0] if rows else {"nodes": [], "edges": []}
    nodes_result = graph["nodes"] or []
    edges_result = graph["edges"] or []
    if edges_result is None:
        raise HTTPException(503, "Failed to read graph relationships from Neo4j.")

    nodes = [
        {
            "id": str(record["id"]),
            "labels": record["labels"] or [],
            "properties": {
                key: value for key, value in (record["properties"] or {}).items()
                if key not in {"session_id", "owner_id"}
            },
        }
        for record in nodes_result
    ]

    edges = [
        {
            "id": str(record["id"]),
            "source": str(record["source"]),
            "target": str(record["target"]),
            "type": record["type"],
            "properties": record["properties"] or {},
        }
        for record in edges_result
    ]

    return {
        "nodes": nodes,
        "edges": edges,
        "links": edges,
    }


@router.post("/sync/{alert_id}", response_model=GraphSyncResponse)
def sync_alert(
    alert_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    scope: DataScope = Depends(get_data_scope),
):
    """Confirm an alert is represented in the configured graph backend."""
    if settings.GRAPH_BACKEND == "postgres":
        query = db.query(Alert).filter(Alert.id == alert_id)
        if not scope.unrestricted:
            query = query.filter(Alert.upload_id.in_(scope.upload_ids))
        alert = query.first()
        if not alert:
            raise HTTPException(status_code=404, detail="Alert not found")
        log = db.get(LogEntry, alert.log_id)
        if log is None:
            raise HTTPException(status_code=404, detail="Related log entry not found")
        upload = db.get(Upload, log.upload_id) if log.upload_id else None
        if upload and upload.status != "completed":
            raise HTTPException(status_code=409, detail="Upload graph view is available after ingestion completes")
        return GraphSyncResponse(alert_id=alert_id, synced=True,
                                 message="Graph view is derived from PostgreSQL records.")
    graph_sync_worker.lock_graph_projection(db)
    query = db.query(Alert).filter(Alert.id == alert_id)
    if not scope.unrestricted:
        query = query.filter(Alert.upload_id.in_(scope.upload_ids))
    alert = query.first()

    if not alert:
        raise HTTPException(status_code=404, detail="Alert not found")

    log = db.query(LogEntry).filter(
        LogEntry.id == alert.log_id
    ).first()

    if not log:
        raise HTTPException(
            status_code=404,
            detail="Related log entry not found",
        )

    synced = graph_sync_service.sync_alert_to_graph(alert, log, db.get(Upload, log.upload_id) if log.upload_id else None)

    return GraphSyncResponse(
        alert_id=alert_id,
        synced=synced,
        message=(
            "Synced to graph"
            if synced
            else "Sync failed or Neo4j unavailable — check /graph/health"
        ),
    )


@router.post("/backfill", response_model=GraphBackfillResponse)
def backfill(
    db: Session = Depends(get_db),
    current_user: User = Depends(require_admin),
):
    """Queue missing graph projections when the selected backend needs them."""
    queued = 0
    total = (db.query(func.count(LogEntry.id)).scalar() or 0) + (db.query(func.count(Alert.id)).scalar() or 0)
    if settings.GRAPH_BACKEND == "postgres":
        complete_logs = db.query(func.count(LogEntry.id)).outerjoin(
            Upload, Upload.id == LogEntry.upload_id,
        ).filter(or_(LogEntry.upload_id.is_(None), Upload.status == "completed")).scalar() or 0
        complete_alerts = db.query(func.count(Alert.id)).join(
            LogEntry, LogEntry.id == Alert.log_id,
        ).outerjoin(Upload, Upload.id == LogEntry.upload_id).filter(
            or_(LogEntry.upload_id.is_(None), Upload.status == "completed")
        ).scalar() or 0
        total = complete_logs + complete_alerts
        return GraphBackfillResponse(total_candidates=total, queued=0, synced=total,
                                     failed=0, skipped_graph_unavailable=False)
    last_log_id = 0
    while True:
        log_ids = [row[0] for row in db.query(LogEntry.id).filter(
            LogEntry.id > last_log_id,
            ~db.query(GraphSyncOutbox.id).filter(
                GraphSyncOutbox.sync_key == func.concat("log:", cast(LogEntry.id, String))
            ).exists(),
        ).order_by(LogEntry.id).limit(1000).all()]
        if not log_ids:
            break
        db.add_all([GraphSyncOutbox(sync_key=f"log:{log_id}", log_id=log_id) for log_id in log_ids])
        db.commit()
        queued += len(log_ids)
        last_log_id = log_ids[-1]

    last_alert_id = 0
    while True:
        alert_rows = db.query(Alert.id, Alert.log_id).filter(
            Alert.id > last_alert_id,
            ~db.query(GraphSyncOutbox.id).filter(
                GraphSyncOutbox.sync_key == func.concat("alert:", cast(Alert.id, String))
            ).exists(),
        ).order_by(Alert.id).limit(1000).all()
        if not alert_rows:
            break
        db.add_all([
            GraphSyncOutbox(sync_key=f"alert:{alert_id}", log_id=log_id, alert_id=alert_id)
            for alert_id, log_id in alert_rows
        ])
        db.commit()
        queued += len(alert_rows)
        last_alert_id = alert_rows[-1][0]
    graph_sync_worker.notify()
    return GraphBackfillResponse(
        total_candidates=total,
        queued=queued,
        synced=0,
        failed=0,
        skipped_graph_unavailable=False,
    )


@router.get(
    "/correlation/ip/{ip}",
    response_model=GraphCorrelationResponse,
)
def correlation_by_ip(
    ip: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_staff),
):
    results = (postgres_graph_service.correlation(db, "ip", ip) if settings.GRAPH_BACKEND == "postgres"
               else graph_sync_service.get_correlation_by_ip(ip))

    if results is None:
        raise HTTPException(
            status_code=503,
            detail="Graph database unavailable",
        )

    return GraphCorrelationResponse(
        query_type="ip",
        query_value=ip,
        count=len(results),
        results=results,
    )


@router.get(
    "/correlation/user/{username}",
    response_model=GraphCorrelationResponse,
)
def correlation_by_user(
    username: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_staff),
):
    results = (postgres_graph_service.correlation(db, "user", username) if settings.GRAPH_BACKEND == "postgres"
               else graph_sync_service.get_correlation_by_user(username))

    if results is None:
        raise HTTPException(
            status_code=503,
            detail="Graph database unavailable",
        )

    return GraphCorrelationResponse(
        query_type="user",
        query_value=username,
        count=len(results),
        results=results,
    )


@router.get(
    "/correlation/device/{device}",
    response_model=GraphCorrelationResponse,
)
def correlation_by_device(
    device: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_staff),
):
    results = (postgres_graph_service.correlation(db, "device", device) if settings.GRAPH_BACKEND == "postgres"
               else graph_sync_service.get_correlation_by_device(device))

    if results is None:
        raise HTTPException(
            status_code=503,
            detail="Graph database unavailable",
        )

    return GraphCorrelationResponse(
        query_type="device",
        query_value=device,
        count=len(results),
        results=results,
    )


@router.get(
    "/correlation/technique/{technique_id}",
    response_model=GraphCorrelationResponse,
)
def correlation_by_technique(
    technique_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_staff),
):
    results = (postgres_graph_service.correlation(db, "technique", technique_id)
               if settings.GRAPH_BACKEND == "postgres"
               else graph_sync_service.get_correlation_by_technique(technique_id))

    if results is None:
        raise HTTPException(
            status_code=503,
            detail="Graph database unavailable",
        )

    return GraphCorrelationResponse(
        query_type="technique",
        query_value=technique_id,
        count=len(results),
        results=results,
    )
