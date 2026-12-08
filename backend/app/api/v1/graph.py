from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import String, cast, func
from sqlalchemy.orm import Session

from app.api.deps import get_db, get_current_user, require_admin
from app.core.scope import DataScope, get_data_scope
from app.core.security import require_staff
from app.models.alert import Alert
from app.models.log_entry import LogEntry
from app.models.graph_sync_outbox import GraphSyncOutbox
from app.ml.models.user import User
from app.schemas.graph import (
    GraphHealthResponse,
    GraphSyncResponse,
    GraphBackfillResponse,
    GraphCorrelationResponse,
)
from app.graph import graph_client, graph_sync_service
from app.services import graph_sync_worker

router = APIRouter(prefix="/graph", tags=["Graph"])


@router.get("/connection")
def graph_connection(_: User = Depends(get_current_user)):
    """Return the worker's authenticated connection observation without a network probe."""
    status = graph_client.status(probe=False)
    last_success = status["last_success_at"]
    return {
        "available": status["available"],
        "checked": status["checked"],
        "message": status["message"] if status["checked"] else "Checking Neo4j connectivity.",
        "last_success_at": datetime.fromtimestamp(last_success, timezone.utc).isoformat() if last_success else None,
    }


@router.get("/health", response_model=GraphHealthResponse)
def graph_health(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    scope: DataScope = Depends(get_data_scope),
):
    """Report Neo4j reachability and PostgreSQL-to-graph projection backlog."""
    status = graph_client.status()
    jobs = db.query(GraphSyncOutbox).filter(GraphSyncOutbox.deletion_batch.is_(None))
    logs = db.query(LogEntry)
    alerts = db.query(Alert)
    if not scope.unrestricted:
        jobs = jobs.join(LogEntry, LogEntry.id == GraphSyncOutbox.log_id).filter(
            LogEntry.upload_id.in_(scope.upload_ids)
        )
        logs = logs.filter(LogEntry.upload_id.in_(scope.upload_ids))
        alerts = alerts.filter(Alert.upload_id.in_(scope.upload_ids))

    count = func.count(GraphSyncOutbox.id)
    pending_jobs, retrying, tracked_logs, tracked_alerts = jobs.with_entities(
        count.filter(GraphSyncOutbox.status != "synced"),
        count.filter(GraphSyncOutbox.status == "retry"),
        count.filter(GraphSyncOutbox.alert_id.is_(None)),
        count.filter(GraphSyncOutbox.alert_id.isnot(None)),
    ).one()
    total_logs = logs.count()
    total_alerts = alerts.count()
    untracked = max(0, total_logs - tracked_logs) + max(0, total_alerts - tracked_alerts)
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
    elif pending:
        message = f"Neo4j connected; {pending} PostgreSQL record(s) are waiting for graph projection."
    elif not has_postgres_events:
        message = "PostgreSQL has no operational records; graph data is hidden until real logs are processed."
    else:
        message = "Neo4j connected and the graph outbox is synchronized."
    last_success = status["last_success_at"]
    return GraphHealthResponse(
        available=available,
        message=message,
        uri=status["uri"],
        database=status["database"],
        synchronized=synchronized,
        pending_syncs=pending,
        retrying=retrying,
        last_success_at=datetime.fromtimestamp(last_success, timezone.utc).isoformat() if last_success else None,
        sync_error=last_error_row[0] if last_error_row else None,
    )


@router.get("/visualization")
def graph_visualization(
    limit: int = Query(default=100, ge=1, le=500),
    edge_limit: int = Query(default=500, ge=1, le=2000),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    scope: DataScope = Depends(get_data_scope),
):
    """
    Return Neo4j nodes and relationships for the React graph.

    Response:
      {
        "nodes": [...],
        "edges": [...],
        "links": [...]
      }

    The links field supports graph libraries such as
    react-force-graph-2d.
    """
    # PostgreSQL is authoritative. Only graph entities linked to current
    # PostgreSQL records in this user's data scope may be returned. This hides
    # stale nodes left in Neo4j after an approved PostgreSQL-only reset.
    if scope.is_empty:
        return {"nodes": [], "edges": [], "links": []}

    logs_query = db.query(LogEntry.id)
    alerts_query = db.query(Alert.id)
    if not scope.unrestricted:
        logs_query = logs_query.filter(LogEntry.upload_id.in_(scope.upload_ids))
        alerts_query = alerts_query.filter(Alert.upload_id.in_(scope.upload_ids))
    log_ids = [row[0] for row in logs_query.order_by(LogEntry.id.desc()).limit(limit).all()]
    alert_ids = [row[0] for row in alerts_query.order_by(Alert.id.desc()).limit(limit).all()]
    if not log_ids:
        return {"nodes": [], "edges": [], "links": []}

    if not graph_client.is_available():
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

    node_query = """
    MATCH (e:Event)
    WHERE e.log_id IN $log_ids
    WITH collect(e) AS events
    UNWIND events AS e
    OPTIONAL MATCH (e)-[rel]-(related)
    WITH collect(DISTINCT e) + collect(DISTINCT related) AS candidates
    UNWIND candidates AS n
    WITH DISTINCT n
    WHERE CASE
      WHEN 'Event' IN labels(n) THEN n.log_id IN $log_ids
      WHEN 'Alert' IN labels(n) THEN n.alert_id IN $alert_ids
      ELSE true
    END
    RETURN
        elementId(n) AS id,
        labels(n) AS labels,
        properties(n) AS properties
    LIMIT $limit
    """

    nodes_result = graph_client.run_read(
        node_query,
        {"log_ids": log_ids, "alert_ids": alert_ids, "limit": limit},
    )

    if nodes_result is None:
        raise HTTPException(
            status_code=503,
            detail="Failed to read graph nodes from Neo4j.",
        )

    nodes = [
        {
            "id": str(record["id"]),
            "labels": record["labels"] or [],
            "properties": record["properties"] or {},
        }
        for record in nodes_result
    ]

    if not nodes:
        return {"nodes": [], "edges": [], "links": []}

    node_ids = [node["id"] for node in nodes]

    edge_query = """
    MATCH (a)-[r]->(b)
    WHERE elementId(a) IN $node_ids
      AND elementId(b) IN $node_ids
    RETURN
        elementId(r) AS id,
        elementId(a) AS source,
        elementId(b) AS target,
        type(r) AS type,
        properties(r) AS properties
    LIMIT $edge_limit
    """

    edges_result = graph_client.run_read(
        edge_query,
        {
            "node_ids": node_ids,
            "edge_limit": edge_limit,
        },
    )

    if edges_result is None:
        raise HTTPException(
            status_code=503,
            detail="Failed to read graph relationships from Neo4j.",
        )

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
    """Manually synchronize one alert into Neo4j."""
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

    synced = graph_sync_service.sync_alert_to_graph(alert, log)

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
    """Queue missing PostgreSQL projections; graph writes remain retryable."""
    queued = 0
    total = (db.query(func.count(LogEntry.id)).scalar() or 0) + (db.query(func.count(Alert.id)).scalar() or 0)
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
    current_user: User = Depends(require_staff),
):
    results = graph_sync_service.get_correlation_by_ip(ip)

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
    current_user: User = Depends(require_staff),
):
    results = graph_sync_service.get_correlation_by_user(username)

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
    current_user: User = Depends(require_staff),
):
    results = graph_sync_service.get_correlation_by_device(device)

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
    current_user: User = Depends(require_staff),
):
    results = graph_sync_service.get_correlation_by_technique(
        technique_id
    )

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
