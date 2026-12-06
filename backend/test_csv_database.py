"""Report potential legacy CSV duplicates without modifying records."""

from sqlalchemy import func, select

from app.db.postgres import engine
from app.models.log_entry import LogEntry


if __name__ == "__main__":
    with engine.connect() as db:
        count = db.scalar(select(func.count()).select_from(LogEntry).where(
            LogEntry.source == "network_csv",
            LogEntry.source_file == "cybersecurity.csv",
            LogEntry.id > 10000,
        ))
        print(f"Legacy CSV rows matching the old cleanup filter: {count}")
