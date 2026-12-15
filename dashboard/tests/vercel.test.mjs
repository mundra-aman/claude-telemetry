import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { build } from "esbuild";

const { outputFiles } = await build({
  entryPoints: ["api/[...path].ts"], bundle: true, format: "esm", platform: "node", write: false,
});
const { default: handler } = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].text).toString("base64"));
Object.assign(process.env, {
  ALLOWED_EMAILS: "owner@example.com", SUPABASE_URL: "https://database.invalid",
  SUPABASE_SERVICE_KEY: "fixture", VERCEL_ENV: "production",
});
const calls = [];
globalThis.fetch = async (url, init) => {
  const path = new URL(url).pathname;
  calls.push([init?.method ?? "GET", path]);
  if (path === "/auth/v1/user") return Response.json({ id: "fixture", email: "owner@example.com" });
  if (path === "/auth/v1/logout") return new Response(null, { status: 204 });
  if (path === "/rest/v1/notification_history") return Response.json([]);
  throw new Error("Unexpected call to " + path);
};
async function api(route, method = "GET", signedIn = false) {
  const headers = { host: "dashboard.invalid", ...(signedIn && { authorization: "Bearer fixture" }) };
  const res = { setHeader() {}, end(body) { this.body = body.toString(); } };
  await handler({ url: "/api/" + route, method, headers }, res);
  return res;
}
assert.equal((await api("notifications")).statusCode, 401);
assert.equal((await api("agent-check", "POST")).statusCode, 401);
assert.equal((await api("auth/logout", "POST", true)).statusCode, 204);
assert.ok(calls.some(([method,path]) => method === "POST" && path === "/auth/v1/logout"));
assert.deepEqual(JSON.parse((await api("notifications", "GET", true)).body), { history: [] });
assert.equal((await api("telemetry-metrics")).statusCode, 401);
process.env.VERCEL_ENV = "preview";
calls.length = 0;
for (const route of ["versions", "agent-check", "notifications", "telegram-webhook", "db-migrations"]) {
  assert.equal((await api(route, "POST", true)).statusCode, 403);
}
assert.equal((await api("cron-check-notifications")).statusCode, 403);
assert.equal(calls.length, 0);
const config = JSON.parse(await readFile("vercel.json", "utf8"));
const rule = config.routes.find(r => r.headers && r.continue);
for (const line of (await readFile("public/_headers", "utf8")).split(/\r?\n/)) {
  const pair = line.trim().match(/^([\w-]+): (.*)$/);
  if (pair) assert.equal(rule.headers[pair[1]], pair[2]);
}
console.log("Vercel routes, preview isolation and response headers passed.");
