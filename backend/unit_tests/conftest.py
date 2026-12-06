import os


# The standalone unit suite runs without a database or external services.
# The coverage runner can also collect units and integrations in one process.
if not os.environ.get("TEST_DATABASE_URL"):
    os.environ.update({
        "DATABASE_URL": "postgresql+psycopg2://unit:unit@127.0.0.1:1/siem_unit_test",
        "SECRET_KEY": "unit-test-key-for-isolated-service-tests",
        "ENV": "development",
        "REDIS_ENABLED": "false",
        "NEO4J_URI": "bolt://127.0.0.1:1",
        "NEO4J_PASSWORD": "",
        "SMTP_HOST": "",
    })
