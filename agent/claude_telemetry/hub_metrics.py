import sqlite3
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

import httpx


def publish_metrics(path: Path, client: httpx.Client, machine: str) -> None:
    with closing(sqlite3.connect(path)) as db:
        db.execute("""
            CREATE TABLE IF NOT EXISTS request_uploads (
                event_id TEXT PRIMARY KEY, request_id TEXT UNIQUE NOT NULL, sent INTEGER DEFAULT 0
            )
        """)
        rows = db.execute("""
            SELECT e.id, e.day, e.model, e.cost, u.request_id
            FROM events e LEFT JOIN request_uploads u ON e.id = u.event_id
            WHERE coalesce(u.sent, 0) = 0 ORDER BY e.rowid LIMIT 500
        """).fetchall()
        batch = [(rid or str(uuid4()), day, model, cost) for _, day, model, cost, rid in rows]
        with db:
            db.executemany("INSERT INTO request_uploads(event_id, request_id) VALUES (?, ?)",
                           ((row[0], item[0]) for row, item in zip(rows, batch) if row[4] is None))
        try:
            if batch:
                client.post(
                    "hub_request_metrics", params={"on_conflict": "request_id"},
                    headers={"Prefer": "resolution=ignore-duplicates,return=minimal"},
                    json=[dict(machine_id=machine, request_id=rid, date=day, model=model, cost_micros=cost)
                          for rid, day, model, cost in batch],
                ).raise_for_status()
                with db:
                    db.executemany("UPDATE request_uploads SET sent=1 WHERE request_id=?",
                                   ((row[0],) for row in batch))
        finally:
            pending = db.execute("""
                SELECT count(*) FROM events e LEFT JOIN request_uploads u ON e.id = u.event_id
                WHERE e.dirty = 1 OR coalesce(u.sent, 0) = 0
            """).fetchone()[0]
            client.post(
                "hub_queue_status", params={"on_conflict": "machine_id"},
                headers={"Prefer": "resolution=merge-duplicates,return=minimal"},
                json=dict(machine_id=machine, pending=pending, reported_at=datetime.now(timezone.utc).isoformat()),
            ).raise_for_status()
