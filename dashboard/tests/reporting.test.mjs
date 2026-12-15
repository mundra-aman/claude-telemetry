import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build, transform } from "esbuild";

async function loadTypeScript(path) {
  const source = await readFile(new URL(path, import.meta.url), "utf8");
  const { code } = await transform(source, { loader: "ts", format: "esm" });
  return import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
}

const { isDateRange, rangeToDate } = await loadTypeScript("../src/lib/dateUtils.ts");

const now = new Date("2026-03-09T00:30:00Z");
assert.deepEqual(rangeToDate("today", now), { start: "2026-03-09", end: "2026-03-09" });
assert.deepEqual(rangeToDate("7d", now), { start: "2026-03-03", end: "2026-03-09" });
assert.deepEqual(rangeToDate("30d", now), { start: "2026-02-08", end: "2026-03-09" });
assert.deepEqual(rangeToDate("90d", now), { start: "2025-12-10", end: "2026-03-09" });
const leapDay = { start: "2024-02-29", end: "2024-02-29" };
assert.equal(isDateRange(leapDay), true);
assert.deepEqual(rangeToDate(leapDay, now), leapDay);
assert.equal(isDateRange({ start: "2025-02-29", end: "2025-03-01" }), false);
assert.equal(isDateRange({ start: "2026-03-10", end: "2026-03-09" }), false);
assert.equal(isDateRange({ start: "", end: "2026-03-09" }), false);
assert.equal(isDateRange({ start: "0000-01-01", end: "2026-03-09" }), false);
console.log("Date filters passed.");

const { onRequestGet } = await loadTypeScript("../functions/api/machine-summary.ts");
const machine = { machine_id: "fixture", total_cost: 10 };
for (const { upstream, expected, fallback } of [
  { upstream: Response.json([{ ...machine, opus_cost: 10 }]), expected: [{ ...machine, opus_cost: 10 }], fallback: false },
  { upstream: Response.json({ code: "PGRST202" }, { status: 404 }), expected: [machine], fallback: true },
  { upstream: Response.json({ code: "error" }, { status: 500 }), expected: { code: "error" }, fallback: false },
]) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    assert.deepEqual(JSON.parse(init.body), { p_start_date: "2026-12-08", p_end_date: "2026-12-08" });
    calls.push(new URL(url).pathname);
    return calls.length === 1 ? upstream : Response.json([machine]);
  };
  const response = await onRequestGet({
    env: { SUPABASE_URL: "https://fixture.invalid", SUPABASE_SERVICE_KEY: "fixture" },
    request: new Request("https://dashboard.invalid/api/machine-summary?start_date=2026-12-08&end_date=2026-12-08"),
  });
  assert.deepEqual(calls, fallback
    ? ["/rest/v1/rpc/get_machine_model_summary", "/rest/v1/rpc/get_machine_summary"]
    : ["/rest/v1/rpc/get_machine_model_summary"]);
  assert.equal(response.status, fallback ? 200 : upstream.status);
  assert.deepEqual(await response.json(), expected);
}
console.log("Machine summary API passed.");

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL("../functions/api/generate-agent-config.ts", import.meta.url))],
  bundle: true, format: "esm", platform: "neutral", write: false,
});
const deploy = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`);
for (const { status, marker, expected } of [
  { status: 200, marker: true, expected: 409 },
  { status: 404, marker: { code: "PGRST202" }, expected: 200 },
  { status: 503, marker: {}, expected: 503 },
]) {
  const paths = [];
  globalThis.fetch = async (url) => {
    const pathname = new URL(url).pathname;
    paths.push(pathname);
    return pathname.endsWith("/is_hub_telemetry") ? Response.json(marker, { status }) : Response.json([]);
  };
  const env = { SUPABASE_URL: "https://fixture.invalid", SUPABASE_SERVICE_KEY: "test-only" };
  const get = await deploy.onRequestGet({ env });
  assert.equal(get.status, status === 503 ? 503 : 200);
  if (get.ok) assert.deepEqual(await get.json(), { hub_only: marker === true });
  paths.length = 0;
  const response = await deploy.onRequestPost({
    env,
    request: new Request("https://dashboard.invalid/api/generate-agent-config", {
      method: "POST", body: JSON.stringify({ name: "fixture" }),
    }),
  });
  assert.equal(response.status, expected);
  assert.deepEqual(paths, expected === 200
    ? ["/rest/v1/rpc/is_hub_telemetry", "/rest/v1/machines"]
    : ["/rest/v1/rpc/is_hub_telemetry"]);
  if (!response.ok) assert.ok(!(await response.text()).includes("test-only"));
}
console.log("Hub dashboard registration guard passed.");
