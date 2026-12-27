"""Legacy graph-context API backed by the shared graph client."""

import asyncio

from app.config import settings
from app.core.scope import DataScope
from app.db.postgres import SessionLocal
from app.graph import graph_client


def get_graph_context(limit: int = 50) -> dict:
    if settings.GRAPH_BACKEND == "postgres":
        from app.graph.postgres_graph_service import visualization

        with SessionLocal() as db:
            graph = visualization(db, DataScope("all", None, 0, 0, "all"),
                                  limit=min(max(1, limit), 500),
                                  edge_limit=min(max(1, limit), 2000))
        nodes = {node["id"]: node for node in graph["nodes"]}
        relationships = [{
            "source_labels": nodes[edge["source"]]["labels"],
            "source_properties": nodes[edge["source"]]["properties"],
            "relationship": edge["type"],
            "relationship_properties": edge["properties"],
            "target_labels": nodes[edge["target"]]["labels"],
            "target_properties": nodes[edge["target"]]["properties"],
        } for edge in graph["edges"] if edge["source"] in nodes and edge["target"] in nodes]
        return {"relationship_count": len(relationships), "relationships": relationships}
    query = """
    MATCH (a)-[r]->(b)
    RETURN labels(a) AS source_labels, properties(a) AS source_properties,
           type(r) AS relationship, properties(r) AS relationship_properties,
           labels(b) AS target_labels, properties(b) AS target_properties
    LIMIT $limit
    """
    relationships = graph_client.run_read(query, {"limit": limit})
    if relationships is None:
        raise RuntimeError("Neo4j is unavailable")
    return {"relationship_count": len(relationships), "relationships": relationships}


async def get_graph_context_async(limit: int = 50) -> dict:
    return await asyncio.to_thread(get_graph_context, limit)


def verify_neo4j():
    if not graph_client.check_connectivity(force=True):
        raise RuntimeError(graph_client.status()["message"])


def close_neo4j():
    graph_client.close_driver()
