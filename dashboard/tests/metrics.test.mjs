import assert from "node:assert/strict";
import { build } from "esbuild";

const { outputFiles } = await build({ entryPoints: ["functions/api/telemetry-metrics.ts"], bundle: true, write: false, format: "esm" });
const { onRequestGet } = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const env = { SUPABASE_URL: "https://test.invalid", SUPABASE_SERVICE_KEY: "fixture" };
const id = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const day = "2026-02-28";
function query(view, machine = id, start = day) {
  const params = new URLSearchParams({ view, machine_id: machine, start_date: start, end_date: day });
  return onRequestGet({ request: new Request("https://site.invalid/api/telemetry-metrics?" + params), env });
}
for (const args of [["invalid"], ["sync", "bad"], ["efficiency", id, "2026-02-29"], ["sync", id, "2026-03-01"]]) {
  assert.equal((await query(...args)).status, 400);
}

const row = { machines: { name: "Test" }, machine_id: id, model: "sonnet" };
const tokens = { input_tokens: 9, output_tokens: 3, cache_read_tokens: 10, cache_creation_tokens: 4, cost_usd: 0.25 };
const pages = [];
globalThis.fetch = async url => {
  const { pathname, searchParams: p } = new URL(url);

  const offset = Number(p.get("offset"));
  if (pathname.endsWith("/daily_usage")) {
    pages.push(p);
    return Response.json([{ ...row, ...tokens }], { headers: { "content-range": offset + "-" + offset + "/2" } });
  }
  assert.ok(pathname.endsWith("/rpc/hub_request_summary"));
  assert.deepEqual(Object.fromEntries(p), { p_start: day, p_end: day, p_machine: id });
  return Response.json({ count: 30000, cost_micros: 505000, items: [
    { machine_id: id, name: "Test", model: "sonnet", date: day, cost_micros: 100, request_id: "private" },
  ] });
};
const result = await (await query("efficiency")).json();
assert.deepEqual(result.usage, [{ machine_id: id, name: "Test", model: "sonnet", input_tokens: 18, output_tokens: 6, cache_read_tokens: 20, cache_creation_tokens: 8, cost_usd: 0.5 }]);
assert.equal(result.requests.count, 30000);
assert.equal(result.requests.cost_micros, 505000);
assert.equal(result.requests.items.length, 1);
assert.equal(result.requests.items[0].cost_micros, 100);
assert.ok(!JSON.stringify(result).includes("private"));
assert.equal(pages.length, 2);
for (const p of pages) {
  assert.equal(p.get("machine_id"), "eq." + id);
  assert.equal(p.get("machines.is_active"), "eq.true");
  assert.deepEqual(p.getAll("date"), ["gte." + day, "lte." + day]);
  assert.ok(p.get("order"));
}

let logParams;
const missing = path => Response.json({ code: path.endsWith("hub_request_summary") ? "PGRST202" : "PGRST205" }, { status: 404 });
const machine = { id, name: "Test", last_sync_at: null, sync_interval_minutes: 5 };
const log = { synced_at: "2026-02-28T23:59:59Z", duration_ms: null, records_upserted: null, source: "private", errors: ["timeout private"] };
function database(optional) {
  return async url => {
    const { pathname, searchParams } = new URL(url);
    if (pathname.endsWith("/machines")) {
      logParams = searchParams;
      return Response.json([{ ...machine, api_key: "private", sync_log: [log] }], { headers: { "content-range": "0-0/1" } });
    }
    if (pathname.endsWith("/daily_usage")) return Response.json([], { headers: { "content-range": "*/0" } });
    return optional(pathname);
  };
}
globalThis.fetch = database(missing);
assert.deepEqual(await (await query("efficiency")).json(), { usage: [], requests: null });
const history = await (await query("sync")).json();
assert.equal(history.queue_available, false);
assert.deepEqual(history.machines, [{ ...machine, pending: null, reported_at: null }]);
assert.deepEqual(history.logs, [{ machine_id: id, name: "Test", synced_at: log.synced_at, source: "unknown", duration_ms: null, records_upserted: null, error_count: 1, diagnostic: "Timeout" }]);
assert.ok(!JSON.stringify(history).includes("private"));
assert.equal(logParams.get("id"), "eq." + id);
assert.equal(logParams.get("is_active"), "eq.true");
assert.equal(logParams.get("sync_log.limit"), "20");
assert.equal(logParams.get("sync_log.order"), "synced_at.desc,id.desc");
assert.deepEqual(logParams.getAll("sync_log.synced_at"), ["gte.2026-02-28T00:00:00Z", "lte.2026-02-28T23:59:59.999999Z"]);
globalThis.fetch = database(() => Response.json([{ machine_id: id, pending: 0, reported_at: log.synced_at }], { headers: { "content-range": "0-0/1" } }));
const live = await (await query("sync")).json();
assert.equal(live.queue_available, true);
assert.equal(live.machines[0].pending, 0);
globalThis.fetch = database(() => Response.json({ message: "private" }, { status: 403 }));
assert.equal((await query("efficiency")).status, 502);
assert.equal((await query("sync")).status, 502);
globalThis.fetch = async url => url.includes("/rpc/") ? missing(new URL(url).pathname) : Response.json([{ ...row, ...tokens }], { headers: { "content-range": "0-0/99999" } });
assert.equal((await query("efficiency")).status, 422);
console.log("Telemetry metrics passed.");
