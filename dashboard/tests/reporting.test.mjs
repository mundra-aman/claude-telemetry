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
const split = { ...machine, opus_cost: 6, other_cost: 4 };
const withFable = { ...split, fable_cost: 3, remaining_cost: 1 };
const summaryRpcs = ["get_machine_family_summary", "get_machine_model_summary", "get_machine_summary"];
for (const { missing, expected, status } of [
  { missing: 0, expected: [withFable], status: 200 },
  { missing: 1, expected: [split], status: 200 },
  { missing: 2, expected: [machine], status: 200 },
  { missing: 0, expected: { code: "error" }, status: 500 },
]) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    assert.deepEqual(JSON.parse(init.body), { p_start_date: "2026-12-08", p_end_date: "2026-12-08" });
    calls.push(new URL(url).pathname);
    if (calls.length <= missing) return Response.json({ code: "PGRST202" }, { status: 404 });
    return Response.json(expected, { status });
  };
  const response = await onRequestGet({
    env: { SUPABASE_URL: "https://fixture.invalid", SUPABASE_SERVICE_KEY: "fixture" },
    request: new Request("https://dashboard.invalid/api/machine-summary?start_date=2026-12-08&end_date=2026-12-08"),
  });
  assert.deepEqual(calls, summaryRpcs.slice(0, missing + 1).map((rpc) => `/rest/v1/rpc/${rpc}`));
  assert.equal(response.status, status);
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
    if (pathname === "/auth/v1/user") return Response.json({ id: "fixture", email: "owner@example.com" });
    return pathname.endsWith("/is_hub_telemetry") ? Response.json(marker, { status }) : Response.json([]);
  };
  const env = { SUPABASE_URL: "https://fixture.invalid", SUPABASE_SERVICE_KEY: "test-only", ALLOWED_EMAILS: "owner@example.com" };
  const get = await deploy.onRequestGet({ env });
  assert.equal(get.status, status === 503 ? 503 : 200);
  if (get.ok) assert.deepEqual(await get.json(), { hub_only: marker === true });
  paths.length = 0;
  const response = await deploy.onRequestPost({
    env,
    request: new Request("https://dashboard.invalid/api/generate-agent-config", {
      method: "POST", headers: { Authorization: "Bearer fixture" }, body: JSON.stringify({ name: "fixture" }),
    }),
  });
  assert.equal(response.status, expected);
  assert.deepEqual(paths, expected === 200
    ? ["/auth/v1/user", "/rest/v1/rpc/is_hub_telemetry", "/rest/v1/machines"]
    : ["/auth/v1/user", "/rest/v1/rpc/is_hub_telemetry"]);
  if (!response.ok) assert.ok(!(await response.text()).includes("test-only"));
}
console.log("Hub dashboard registration guard passed.");

const deleteBuild = await build({
  entryPoints: [fileURLToPath(new URL("../functions/api/delete-machine.ts", import.meta.url))],
  bundle: true, format: "esm", platform: "neutral", write: false,
});
const removal = await import(`data:text/javascript;base64,${Buffer.from(deleteBuild.outputFiles[0].text).toString("base64")}`);
const machineId = "e1b8e9a9-c811-4712-a85d-64c171af50b0";
for (const { id, upstream, expected, message } of [
  { id: "invalid", upstream: null, expected: 400, message: "Invalid machine ID." },
  { id: machineId, upstream: Response.json([{ name: "Fixture" }]), expected: 200 },
  { id: machineId, upstream: Response.json([]), expected: 404, message: "This machine is no longer registered." },
  { id: machineId, upstream: Response.json({ message: "database detail" }, { status: 500 }), expected: 502, message: "Could not delete this machine. Try again." },
]) {
  let calls = 0;
  globalThis.fetch = async (url, init) => {
    calls++;
    assert.equal(init.method, "DELETE");
    assert.equal(new URL(url).searchParams.get("id"), `eq.${machineId}`);
    assert.equal(init.headers.Prefer, "return=representation");
    return upstream;
  };
  const response = await removal.onRequestDelete({
    env: { SUPABASE_URL: "https://fixture.invalid", SUPABASE_SERVICE_KEY: "test-only" },
    request: new Request(`https://dashboard.invalid/api/delete-machine?id=${id}`, { method: "DELETE" }),
  });
  assert.equal(calls, upstream ? 1 : 0);
  assert.equal(response.status, expected);
  assert.deepEqual(await response.json(), message ? { error: message } : { success: true, deleted: "Fixture" });
}
console.log("Machine deletion API passed.");
