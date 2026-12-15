import json
import sqlite3
from contextlib import closing
from datetime import datetime
from uuid import UUID

import httpx
import pytest

from claude_telemetry.hub_metrics import publish_metrics


MACHINE = "ed8fb8be-2b43-4717-a3d9-786606fae9fe"


def test_publish_metrics(tmp_path):
    path = tmp_path / "usage.db"
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("CREATE TABLE events(id TEXT PRIMARY KEY,day TEXT,model TEXT,cost INTEGER,dirty INTEGER)")
        db.execute("INSERT INTO events VALUES('private','2026-12-15','claude-sonnet',987654,1)")
        db.execute("INSERT INTO events VALUES('private2','2026-12-15','claude-sonnet',31,0)")

    details, statuses = [], []

    def post(req):
        assert req.method == "POST"
        body = json.loads(req.content)
        if req.url.path == "/hub_request_metrics":
            assert req.url.params["on_conflict"] == "request_id"
            assert "resolution=ignore-duplicates" in req.headers["Prefer"]
            details.append(body)
            return httpx.Response(404 if len(details) == 1 else 201)
        assert req.url.path == "/hub_queue_status"
        assert req.url.params["on_conflict"] == "machine_id"
        assert "resolution=merge-duplicates" in req.headers["Prefer"]
        assert body["machine_id"] == MACHINE
        assert datetime.fromisoformat(body["reported_at"]).tzinfo
        statuses.append(body["pending"])
        return httpx.Response(201)

    with httpx.Client(base_url="https://example.invalid", transport=httpx.MockTransport(post)) as client:
        with pytest.raises(httpx.HTTPStatusError):
            publish_metrics(path, client, MACHINE)
        publish_metrics(path, client, MACHINE)
        with closing(sqlite3.connect(path)) as db, db:
            db.execute("UPDATE events SET dirty=0")
        publish_metrics(path, client, MACHINE)

    assert statuses == [2, 1, 0]
    assert len(details) == 2
    assert details[0] == details[1]
    assert len({UUID(row["request_id"]) for row in details[0]}) == 2
    for row, cost in zip(details[0], [987654, 31]):
        assert UUID(row["request_id"]).version == 4
        assert row == dict(machine_id=MACHINE, request_id=row["request_id"], date="2026-12-15",
                           model="claude-sonnet", cost_micros=cost)
