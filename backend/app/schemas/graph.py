from pydantic import BaseModel
from typing import List, Dict, Any


class GraphHealthResponse(BaseModel):
    available: bool
    message: str
    backend: str = "neo4j"
    uri: str = ""
    database: str = "neo4j"
    synchronized: bool = False
    pending_syncs: int = 0
    retrying: int = 0
    last_success_at: str | None = None
    sync_error: str | None = None


class GraphSyncResponse(BaseModel):
    alert_id: int
    synced: bool
    message: str


class GraphBackfillResponse(BaseModel):
    total_candidates: int
    queued: int = 0
    synced: int
    failed: int
    skipped_graph_unavailable: bool


class GraphCorrelationResponse(BaseModel):
    query_type: str
    query_value: str
    count: int
    results: List[Dict[str, Any]]
