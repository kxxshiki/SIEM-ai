"""Legacy graph-context API backed by the shared graph client."""

import asyncio

from app.graph import graph_client


def get_graph_context(limit: int = 50) -> dict:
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
