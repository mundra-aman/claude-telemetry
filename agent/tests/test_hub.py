import hashlib
import json
import threading
from contextlib import nullcontext
from types import SimpleNamespace
from urllib import error, request
from uuid import UUID

import httpx
import pytest
from click.testing import CliRunner

from claude_telemetry.hub import HubQueue, hub_receiver, main, usage_from_otlp


HUB_UUID = UUID("abc12345-1234-4234-8234-0123456789ab")
LOCAL_TOKEN = "fixture" * 6


def api_event(email="hub@cognerd.ai", account_uuid=str(HUB_UUID), request_id="req_fixture"):
    values = {
        "event.name": "api_request",
        "user.email": email,
        "user.account_uuid": account_uuid,
        "request_id": request_id,
        "model": "claude-opus-4-8",
        "cost_usd_micros": 23,
        "input_tokens": 10,
        "output_tokens": 4,
        "cache_read_tokens": 3,
        "cache_creation_tokens": 2,
        "prompt": "private fixture",
    }
    return {
        "timeUnixNano": "1796688000000000000",
        "attributes": [
            {"key": key, "value": {"intValue" if isinstance(value, int) else "stringValue": str(value)}}
            for key, value in values.items() if value is not None
        ],
    }


def payload(*events):
    return {"resourceLogs": [{"scopeLogs": [{"logRecords": list(events)}]}]}


def test_only_signed_in_hub_api_usage_is_kept():
    changed_uuid = api_event(account_uuid="bbc12345-1234-4234-8234-0123456789ab")
    missing_record_identity = api_event(email=None)
    non_usage = api_event()
    non_usage["attributes"][0]["value"]["stringValue"] = "user_prompt"
    ambiguous = api_event()
    ambiguous["attributes"].append({"key": "user.email", "value": {"stringValue": "personal@example.invalid"}})
    mixed = payload(api_event(" HUB@COGNERD.AI "), api_event("personal@example.invalid"),
                    changed_uuid, missing_record_identity, non_usage, ambiguous)
    mixed["resourceLogs"][0]["resource"] = {"attributes": api_event()["attributes"]}
    assert usage_from_otlp(mixed, HUB_UUID) == [{
        "event_id": hashlib.sha256(b"req_fixture").hexdigest(),
        "occurred_at": "2026-12-08T00:00:00+00:00",
        "model": "claude-opus-4-8",
        "cost_micros": 23,
        "input_tokens": 10, "output_tokens": 4, "cache_read_tokens": 3, "cache_creation_tokens": 2,
    }]


def test_missing_id_and_invalid_cost_drop_only_the_bad_records():
    missing_id = api_event(request_id=None)
    bad_cost = api_event()
    next(a for a in bad_cost["attributes"] if a["key"] == "cost_usd_micros")["value"]["intValue"] = "-1"
    assert len(usage_from_otlp(payload(missing_id, bad_cost, api_event()), HUB_UUID)) == 1


def test_queue_keeps_failed_uploads_and_deduplicates_retries(tmp_path):
    path = tmp_path / "queue.sqlite3"
    queue = HubQueue(path)
    usage = usage_from_otlp(payload(api_event()), HUB_UUID)
    queue.enqueue(usage)
    queue.enqueue(usage)
    queue = HubQueue(path)

    def failed(events):
        assert events == usage
        raise RuntimeError("offline")

    with pytest.raises(RuntimeError, match="offline"):
        queue.flush(failed)
    seen = []
    assert queue.flush(seen.extend) == 1
    assert seen == usage
    assert queue.flush(failed) == 0


def test_loopback_requires_local_token_and_acks_only_filtered_usage(tmp_path):
    queue = HubQueue(tmp_path / "queue.sqlite3")
    with hub_receiver(0, LOCAL_TOKEN, HUB_UUID, queue) as server:
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            url = f"http://127.0.0.1:{server.server_port}/v1/logs"
            data = json.dumps(payload(api_event(), api_event("personal@example.invalid"))).encode()
            def export(token):
                return request.urlopen(request.Request(url, data=data, headers={
                    "Content-Type": "application/json", "Authorization": f"Bearer {token}",
                }), timeout=3)

            with pytest.raises(error.HTTPError) as denied:
                export("wrong")
            assert denied.value.code == 401
            assert queue.flush(pytest.fail) == 0
            with export(LOCAL_TOKEN) as accepted:
                assert accepted.status == 200
                assert json.load(accepted) == {}
            seen = []
            assert queue.flush(seen.extend) == 1
            assert seen[0]["model"] == "claude-opus-4-8"
        finally:
            server.shutdown()
            worker.join()


def test_collector_can_start_and_queue_during_destination_outage(tmp_path, monkeypatch):
    attempted = threading.Event()
    usage = usage_from_otlp(payload(api_event()), HUB_UUID)

    def offline(client, url, machine_key, account_uuid, events):
        assert events == []
        attempted.set()
        raise httpx.ConnectError("offline fixture")

    def receiver(port, token, account_uuid, queue):
        def serve():
            assert attempted.wait(2)
            queue.enqueue(usage)
        return nullcontext(SimpleNamespace(serve_forever=serve))

    monkeypatch.setattr("claude_telemetry.hub._send", offline)
    monkeypatch.setattr("claude_telemetry.hub.hub_receiver", receiver)
    monkeypatch.setattr("claude_telemetry.hub.Path.home", lambda: tmp_path)
    result = CliRunner().invoke(main, env={
        "HUB_SUPABASE_URL": "https://fixture.invalid",
        "HUB_SUPABASE_PUBLIC_KEY": "sb_publishable_fixture",
        "HUB_MACHINE_KEY": "1" * 64,
        "HUB_ACCOUNT_UUID": str(HUB_UUID),
        "HUB_LOCAL_TOKEN": "2" * 64,
    })
    assert result.exit_code == 0, result.output
    assert "Hub enrollment could not be verified" in result.output
    path, = (tmp_path / ".claude-telemetry-hub").glob("*.sqlite3")
    seen = []
    assert HubQueue(path).flush(seen.extend) == 1
    assert seen == usage
