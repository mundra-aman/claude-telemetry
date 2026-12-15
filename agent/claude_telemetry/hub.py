from __future__ import annotations

import hashlib
import hmac
import json
import re
import sqlite3
import threading
from contextlib import closing
from datetime import datetime, timedelta, timezone
from decimal import Decimal, ROUND_HALF_UP
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any, Callable, TypedDict
from urllib.parse import urlsplit
from uuid import UUID

import click
import httpx

HUB_EMAIL = "hub@cognerd.ai"
MAX_BODY = 4 * 1024 * 1024
BATCH_SIZE = 100
MAX_COUNTER = 10**12
MODEL_ID = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}")
COUNTERS = ("input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens")
EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)


class Usage(TypedDict):
    event_id: str
    occurred_at: str
    model: str
    cost_micros: int
    input_tokens: int
    output_tokens: int
    cache_read_tokens: int
    cache_creation_tokens: int


def _children(obj: Any, key: str) -> list[dict]:
    items = obj.get(key) if isinstance(obj, dict) else None
    return [item for item in items if isinstance(item, dict)] if isinstance(items, list) else []


def _event_attributes(record: dict) -> dict[str, Any]:
    attrs: dict[str, Any] = {}
    for item in _children(record, "attributes"):
        key, value = item.get("key"), item.get("value")
        if not isinstance(key, str) or key in attrs:
            raise ValueError("Invalid attributes")
        attrs[key] = None
        if isinstance(value, dict) and len(value) == 1:
            kind, raw = next(iter(value.items()))
            if kind in ("stringValue", "intValue", "doubleValue"):
                attrs[key] = raw
    return attrs


def _counter(value: Any, maximum: int = MAX_COUNTER) -> int:
    if isinstance(value, str) and len(value) <= 19 and re.fullmatch(r"[0-9]+", value):
        value = int(value)
    if type(value) is not int or not 0 <= value <= maximum:
        raise ValueError("Invalid counter")
    return value


def _cost_micros(attrs: dict) -> int:
    if "cost_usd_micros" in attrs:
        return _counter(attrs["cost_usd_micros"])
    raw = attrs.get("cost_usd")
    if type(raw) not in (str, int, Decimal) or len(str(raw)) > 32:
        raise ValueError("Invalid cost")
    try:
        dollars = Decimal(raw)
    except ArithmeticError as exc:
        raise ValueError("Invalid cost") from exc
    if not dollars.is_finite() or not 0 <= dollars <= MAX_COUNTER / 1_000_000:
        raise ValueError("Invalid cost")
    return int((dollars * 1_000_000).to_integral_value(rounding=ROUND_HALF_UP))


def _usage(record: dict, account_uuid: UUID) -> Usage | None:
    attrs = _event_attributes(record)
    email, account = attrs.get("user.email"), attrs.get("user.account_uuid")
    if attrs.get("event.name") != "api_request" or not isinstance(email, str):
        return None
    if email.strip().casefold() != HUB_EMAIL or not isinstance(account, str) or UUID(account) != account_uuid:
        return None
    request_id = attrs.get("request_id")
    model = attrs.get("model")
    if not isinstance(request_id, str) or not 1 <= len(request_id) <= 128 or not request_id.isascii():
        return None
    if not isinstance(model, str) or not MODEL_ID.fullmatch(model):
        return None
    nanos = _counter(record.get("timeUnixNano"), 2**63 - 1)
    if not nanos:
        return None
    at = EPOCH + timedelta(microseconds=nanos // 1_000)
    input_tokens, output_tokens, cache_read, cache_creation = (
        _counter(attrs.get(key, 0)) for key in COUNTERS
    )
    return {
        "event_id": hashlib.sha256(request_id.encode()).hexdigest(),
        "occurred_at": at.isoformat(),
        "model": model,
        "cost_micros": _cost_micros(attrs),
        "input_tokens": input_tokens,
        "output_tokens": output_tokens,
        "cache_read_tokens": cache_read,
        "cache_creation_tokens": cache_creation,
    }


def usage_from_otlp(payload: Any, account_uuid: UUID) -> list[Usage]:
    usage = []
    for resource in _children(payload, "resourceLogs"):
        for scope in _children(resource, "scopeLogs"):
            for record in _children(scope, "logRecords"):
                try:
                    event = _usage(record, account_uuid)
                except (ValueError, ArithmeticError):
                    continue
                if event is not None:
                    usage.append(event)
    return usage


class HubQueue:
    def __init__(self, path: Path):
        self.path = path
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with closing(sqlite3.connect(path)) as db, db:
            db.execute("CREATE TABLE IF NOT EXISTS pending (event_id TEXT PRIMARY KEY, usage TEXT NOT NULL)")

    def enqueue(self, events: list[Usage]) -> None:
        if not events:
            return
        with closing(sqlite3.connect(self.path)) as db, db:
            db.executemany("INSERT OR IGNORE INTO pending VALUES (?, ?)", (
                (event["event_id"], json.dumps(event)) for event in events
            ))

    def flush(self, upload: Callable[[list[Usage]], None]) -> int:
        with closing(sqlite3.connect(self.path)) as db, db:
            rows = db.execute("SELECT event_id, usage FROM pending ORDER BY rowid LIMIT ?", (BATCH_SIZE,)).fetchall()
            if rows:
                upload([json.loads(usage) for _, usage in rows])
                db.executemany("DELETE FROM pending WHERE event_id = ?", ((event_id,) for event_id, _ in rows))
            return len(rows)


def hub_receiver(port: int, token: str, account_uuid: UUID, queue: HubQueue) -> HTTPServer:
    authorization = f"Bearer {token}".encode("ascii")

    class Receiver(BaseHTTPRequestHandler):
        def setup(self) -> None:
            self.request.settimeout(5)
            super().setup()

        def log_message(self, format: str, *args: Any) -> None:
            pass

        def do_POST(self) -> None:
            if self.path != "/v1/logs":
                self.send_error(404)
                return
            headers = self.headers.get_all("Authorization", [])
            if len(headers) != 1 or not hmac.compare_digest(headers[0].encode("utf-8"), authorization):
                self.send_error(401)
                return
            if self.headers.get_content_type() != "application/json" or self.headers.get("Content-Encoding", "identity") != "identity":
                self.send_error(415)
                return
            lengths = self.headers.get_all("Content-Length", [])
            if len(lengths) != 1 or self.headers.get("Transfer-Encoding"):
                self.send_error(411)
                return
            try:
                length = _counter(lengths[0], MAX_BODY)
                raw = self.rfile.read(length)
                if len(raw) != length:
                    raise ValueError("Incomplete body")
                payload = json.loads(raw, parse_float=Decimal)
                if not isinstance(payload, dict) or not isinstance(payload.get("resourceLogs"), list):
                    raise ValueError("Invalid OTLP payload")
                queue.enqueue(usage_from_otlp(payload, account_uuid))
            except (ValueError, RecursionError):
                self.send_error(400)
                return
            except sqlite3.Error:
                self.send_error(503)
                return
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", "2")
            self.end_headers()
            self.wfile.write(b"{}")

    return HTTPServer(("127.0.0.1", port), Receiver)


def _send(client: httpx.Client, url: str, machine_key: str, account_uuid: UUID, events: list[Usage]) -> None:
    response = client.post(f"{url}/rest/v1/rpc/ingest_hub_usage", json={
        "p_machine_key": machine_key, "p_account_uuid": str(account_uuid), "p_events": events,
    })
    response.raise_for_status()
    receipt = response.json()
    if type(receipt) is not int or not 0 <= receipt <= len(events):
        raise ValueError("Invalid ingest acknowledgement")


@click.command()
@click.option("--supabase-url", envvar="HUB_SUPABASE_URL", required=True)
@click.option("--publishable-key", envvar="HUB_SUPABASE_PUBLIC_KEY", required=True, prompt=True, hide_input=True)
@click.option("--machine-key", envvar="HUB_MACHINE_KEY", required=True, prompt=True, hide_input=True)
@click.option("--account-uuid", envvar="HUB_ACCOUNT_UUID", required=True, type=click.UUID)
@click.option("--local-token", envvar="HUB_LOCAL_TOKEN", required=True, prompt=True, hide_input=True)
@click.option("--port", type=click.IntRange(1024, 65535), default=4318, show_default=True)
def main(supabase_url: str, publishable_key: str, machine_key: str, account_uuid: UUID, local_token: str, port: int) -> None:
    url = supabase_url.rstrip("/")
    parts = urlsplit(url)
    if (parts.scheme != "https" or not parts.hostname or parts.username is not None
            or parts.path or parts.query or parts.fragment):
        raise click.ClickException("Use the dedicated Hub project's HTTPS base URL.")
    if not publishable_key.startswith("sb_publishable_"):
        raise click.ClickException("Use the project's publishable key.")
    if not re.fullmatch(r"[0-9a-f]{64}", machine_key):
        raise click.ClickException("Use the Hub machine enrollment key.")
    if not re.fullmatch(r"[0-9a-f]{64}", local_token):
        raise click.ClickException("Use 32 random bytes in hex for the loopback token.")

    queue_id = hashlib.sha256(f"{url}\n{account_uuid}\n{machine_key}".encode()).hexdigest()
    stop = threading.Event()
    with httpx.Client(headers={"apikey": publishable_key}, timeout=10, trust_env=False) as client:
        def upload(events: list[Usage]) -> None:
            _send(client, url, machine_key, account_uuid, events)

        try:
            queue = HubQueue(Path.home() / ".claude-telemetry-hub" / f"{queue_id}.sqlite3")
            server = hub_receiver(port, local_token, account_uuid, queue)
        except (OSError, sqlite3.Error) as exc:
            raise click.ClickException("Could not open the local Hub collector.") from exc

        def drain() -> None:
            enrolled = False
            unavailable = False
            while not stop.is_set():
                try:
                    if not enrolled:
                        upload([])
                        enrolled = True
                        click.echo("Hub machine enrollment verified.", err=True)
                    size = queue.flush(upload)
                    if unavailable:
                        click.echo("Hub upload resumed.", err=True)
                    unavailable = False
                except (httpx.HTTPError, ValueError, sqlite3.Error):
                    size = 0
                    if not unavailable:
                        status = "Hub upload unavailable." if enrolled else "Hub enrollment could not be verified."
                        click.echo(f"{status} Eligible events stay queued locally.", err=True)
                    unavailable = True
                if size < BATCH_SIZE:
                    stop.wait(5)

        worker = threading.Thread(target=drain, name="hub-upload", daemon=True)
        try:
            with server as listener:
                worker.start()
                click.echo(f"Listening for {HUB_EMAIL} usage on 127.0.0.1:{port}.")
                listener.serve_forever()
        finally:
            stop.set()
            worker.join()


if __name__ == "__main__":
    main()
