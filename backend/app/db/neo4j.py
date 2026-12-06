"""Backward-compatible facade over the application's single Neo4j driver."""

from app.graph import graph_client

DATABASE = graph_client.DATABASE


class _DriverFacade:
    def verify_connectivity(self):
        if not graph_client.check_connectivity(force=True):
            raise RuntimeError(graph_client.status()["message"])

    def session(self, *args, **kwargs):
        driver = graph_client.get_driver()
        if driver is None:
            raise RuntimeError(graph_client.status()["message"])
        return driver.session(*args, **kwargs)

    def close(self):
        graph_client.close_driver()


driver = _DriverFacade()


def verify_neo4j_connection():
    driver.verify_connectivity()


def close_neo4j_connection():
    driver.close()
