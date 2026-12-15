import assert from "node:assert/strict";
import { build } from "esbuild";

async function endpoint(name) {
  const { outputFiles } = await build({ entryPoints: ["functions/api/auth/" + name + ".ts"], format: "esm", bundle: true, write: false });
  return (await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"))).onRequestPost;
}

const login = await endpoint("login");
const reset = await endpoint("reset-password");
const calls = [];
const email = "owner@example.com";
const password = "fixture";
globalThis.fetch = async (url, init) => {
  calls.push([url, init.method || "GET"]);
  return Response.json(url.includes("/token?") ? { access_token: "fixture", user: { email } } : { email });
};
async function call(handler, allow, body) {
  calls.length = 0;
  const env = { SUPABASE_URL: "https://sb.test", SUPABASE_SERVICE_KEY: "test", ALLOWED_EMAILS: allow };
  return handler({ request: new Request("https://dash.test/", { method: "POST", body: JSON.stringify(body) }), env });
}
const credentials = { email, password };
const recovery = { access_token: "fixture", password };
for (const [handler, payload] of [[login, credentials], [reset, recovery]]) {
  assert.equal((await call(handler, "", payload)).status, 503);
  assert.equal(calls.length, 0);
  assert.equal((await call(handler, "other@example.com", payload)).status, 403);
  assert.ok(!calls.some(([, method]) => method !== "GET"));
}
const valid = await call(login, email.toUpperCase(), credentials);
assert.equal(valid.status, 200);
assert.equal((await valid.json()).access_token, "fixture");
assert.deepEqual(calls, [["https://sb.test/auth/v1/token?grant_type=password", "POST"]]);
assert.equal((await call(login, email, { email, password: "" })).status, 400);
assert.equal(calls.length, 0);
assert.equal((await call(reset, email, recovery)).status, 200);
assert.deepEqual(calls.map(([, method]) => method), ["GET", "PUT"]);
console.log("Password login and recovery allowlist tests passed.");
