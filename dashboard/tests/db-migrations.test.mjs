// Runs the real /api/db-migrations function against real, fresh Postgres databases
// (npm test). Creates and drops databases named migtest_*.
// PostgREST and the Supabase Management API are simulated: REST reads and the
// Management API's queries are executed with psql on the test database.
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import assert from "node:assert/strict";

const slash = (p) => p.split("\\").join("/");
const repo = slash(join(dirname(fileURLToPath(import.meta.url)), "..", ".."));
const outDir = slash(mkdtempSync(join(tmpdir(), "cct-test-")));
const run = promisify(execFile);
// Needs a Postgres you can create databases on: PGHOST/PGPORT/PGUSER/PGPASSWORD,
// and PSQL if psql isn't on the PATH.
const PSQL = process.env.PSQL || "psql";
const CONN = ["-X", "-q"];

const { build } = createRequire(`${repo}/dashboard/package.json`)("esbuild");
await build({ entryPoints: [`${repo}/dashboard/functions/api/db-migrations.ts`], outfile: `${outDir}/dbmig.mjs`, format: "esm", platform: "neutral", bundle: true, logLevel: "error" });
const route = await import(pathToFileURL(`${outDir}/dbmig.mjs`).href);
await build({ entryPoints: [`${repo}/dashboard/functions/_shared/migrations.generated.ts`], outfile: `${outDir}/gen.mjs`, format: "esm", platform: "neutral", logLevel: "error" });
const { MIGRATIONS } = await import(pathToFileURL(`${outDir}/gen.mjs`).href);

const results = [];
const check = (name, cond) => { assert.ok(cond, name); results.push("ok  " + name); };

// --- psql helpers
function psqlStdin(db, sql, extra = []) {
  return new Promise((resolve) => {
    const p = spawn(PSQL, [...CONN, "-d", db, "-v", "ON_ERROR_STOP=1", ...extra, "-f", "-"]);
    let out = "", err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => resolve({ ok: code === 0, out, err }));
    p.stdin.end(sql);
  });
}
async function q(db, sql) {
  const { stdout } = await run(PSQL, [...CONN, "-d", db, "-tA", "-c", sql], { encoding: "utf8" });
  return stdout.trim();
}
const STUB = `DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role; END IF;
END $$;
CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid primary key);
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS 'select null::uuid';`;
async function freshDb(name, upTo = 0) {
  await run(PSQL, [...CONN, "-d", "postgres", "-c", `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`]);
  await run(PSQL, [...CONN, "-d", "postgres", "-c", `CREATE DATABASE ${name}`]);
  const r = await psqlStdin(name, STUB);
  assert.ok(r.ok, r.err);
  // Older installs: migrations run by hand in the SQL Editor, nothing recorded.
  for (const m of MIGRATIONS.filter((x) => x.version <= upTo)) {
    const res = await psqlStdin(name, m.sql);
    assert.ok(res.ok, `${m.name}: ${res.err}`);
  }
}

// --- fake Supabase
const REF = "abcdefghijklmnopqrst";
// Fake tokens, built at run time so secret scanners don't mistake them for real ones.
const fakeToken = (s) => ["sbp", s.repeat(Math.ceil(40 / s.length)).slice(0, 40)].join("_");
const TOKEN = fakeToken("test");
const ALLOWED = "me@example.com";
let db = "migtest_a";
let mgmtCalls = [];
let mutate = (sql) => sql;
let echoTokenInErrors = false;
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === "string" ? input : input.url);
  const json = (d, status = 200) => new Response(JSON.stringify(d), { status, headers: { "Content-Type": "application/json" } });
  if (url.pathname === "/auth/v1/user") {
    const who = (init.headers?.Authorization || "").replace("Bearer ", "");
    return who === "jwt-me" ? json({ email: "Me@Example.com" }) : who === "jwt-other" ? json({ email: "other@example.com" }) : json({}, 401);
  }
  if (url.hostname === `${REF}.supabase.co` && url.pathname.startsWith("/rest/v1/")) {
    assert.equal(init.headers?.apikey, "service-key");
    const rpcMarkers = {
      "/rest/v1/rpc/get_machine_model_summary": ["get_machine_model_summary", "opus_cost"],
      "/rest/v1/rpc/get_machine_family_summary": ["get_machine_family_summary", "fable_cost"],
    };
    const marker = rpcMarkers[url.pathname];
    if (marker) {
      const [rpc, column] = marker;
      assert.equal(url.searchParams.get("select"), column);
      assert.equal(url.searchParams.get("limit"), "0");
      const r = await psqlStdin(db, `select ${column} from public.${rpc}() limit 0`);
      return r.ok ? json([]) : json({ code: "PGRST202" }, 404);
    }
    const table = url.pathname.slice(9);
    assert.match(table, /^[a-z_]+$/);
    const cols = url.searchParams.get("select");
    const order = url.searchParams.get("order");
    const limit = Number(url.searchParams.get("limit") ?? 100);
    const orderSql = order ? `order by ${order.replace(".desc", " desc").replace(".asc", " asc")}` : "";
    const where = url.searchParams.get("key") === "eq.alerts_check" ? "where key='alerts_check'" : "";
    const r = await psqlStdin(db, `select coalesce(json_agg(t), '[]') from (select ${cols} from public.${table} ${where} ${orderSql} limit ${limit}) t;`, ["-tA"]);
    if (r.ok) return json(JSON.parse(r.out.trim()));
    if (/relation .* does not exist/.test(r.err)) return json({ code: "PGRST205" }, 404);
    if (/column .* does not exist/.test(r.err)) return json({ code: "42703" }, 400);
    return json({ message: r.err }, 500);
  }
  if (url.hostname === "api.supabase.com") {
    const body = JSON.parse(init.body);
    mgmtCalls.push({ path: url.pathname, auth: init.headers.Authorization, body });
    if (init.headers.Authorization !== `Bearer ${TOKEN}`) return json({ message: "Unauthorized" }, 401);
    if (url.pathname !== `/v1/projects/${REF}/database/query`) return json({ message: "not found" }, 404);
    const r = await psqlStdin(db, mutate(body.query));
    if (!r.ok) return json({ message: `Failed to run sql query: ${r.err.trim()}${echoTokenInErrors ? " token=" + TOKEN : ""}` }, 400);
    return json([], 201);
  }
  throw new Error("unexpected fetch " + url);
};

let env = { SUPABASE_URL: `https://${REF}.supabase.co`, SUPABASE_SERVICE_KEY: "service-key", ALLOWED_EMAILS: ` ${ALLOWED} , x@y.z` };
const get = async () => {
  const r = await route.onRequestGet({ request: new Request("https://app.test/api/db-migrations", { headers: { Authorization: "Bearer jwt-me" } }), env });
  return { status: r.status, data: await r.json() };
};
const post = async (body, { jwt = "jwt-me", type = "application/json" } = {}) => {
  const r = await route.onRequestPost({
    request: new Request("https://app.test/api/db-migrations", {
      method: "POST", headers: { Authorization: `Bearer ${jwt}`, "Content-Type": type }, body: typeof body === "string" ? body : JSON.stringify(body),
    }), env,
  });
  const text = await r.text();
  return { status: r.status, text, data: JSON.parse(text) };
};
const versions = async () => (await q(db, "select coalesce(string_agg(version || ':' || applied_by, ',' order by version), '') from schema_migrations")).split(",").filter(Boolean);
const exists = async (sql) => (await q(db, `select (${sql}) is not null`)) === "t";
const latest = MIGRATIONS.at(-1).version;
const after = (version) => MIGRATIONS.filter((m) => m.version > version).map((m) => m.version);
const versionsAfter005 = MIGRATIONS.map(({ version }) => `${version}:${version <= 5 ? "found" : "dashboard"}`).join();

// === A. Empty database: everything from 001
db = "migtest_a"; await freshDb(db);
let s = await get();
check("empty database: needs every migration", s.status === 200 && s.data.current === 0 && s.data.pending.length === MIGRATIONS.length && s.data.tracked === false && s.data.project_ref === REF);
mgmtCalls = [];
let r = await post({ token: TOKEN });
check("applies all of them, in order", r.status === 200 && r.data.applied.map((m) => m.version).join() === MIGRATIONS.map((m) => m.version).join() && !r.data.failed && r.data.current === latest);
check("first checks the token with a read-only query", mgmtCalls[0].body.read_only === true && mgmtCalls[0].body.query === "select 1");
check("every Management API call goes to this project with the token", mgmtCalls.every((c) => c.path === `/v1/projects/${REF}/database/query` && c.auth === `Bearer ${TOKEN}`));
check("each migration is one transaction", mgmtCalls.slice(1).every((c) => c.body.query.startsWith("BEGIN;") && c.body.query.trimEnd().endsWith("COMMIT;")));
let v = await versions();
check("recorded in schema_migrations, with checksums", v.length === MIGRATIONS.length && v.every((x) => x.endsWith(":dashboard")) &&
  (await q(db, "select count(*) from schema_migrations where checksum ~ '^[0-9a-f]{64}$'")) === String(MIGRATIONS.length));
check("the schema is complete", await exists("to_regclass('public.retention_settings')") &&
  (await q(db, "select count(*) from information_schema.columns where table_name='rate_limits' and column_name='details'")) === "1" &&
  await exists("to_regclass('public.agent_updates')") &&
  (await q(db, "select count(*) from information_schema.columns where table_name='machines' and column_name='agent_version'")) === "1");
check("agent_updates: row level security on, no access for anon/authenticated",
  (await q(db, "select relrowsecurity from pg_class where relname='agent_updates'")) === "t" &&
  (await q(db, "select has_table_privilege('anon','public.agent_updates','select') or has_table_privilege('authenticated','public.agent_updates','insert')")) === "f");
check("agent_updates: one open request per machine and version, versions must look like 1.2.3", await (async () => {
  const m = await q(db, "with i as (insert into machines (name, api_key) values ('t','t-key') returning id) select id from i");
  const ins = (v, st = "pending") => q(db, `insert into agent_updates (machine_id, target_version, status) values ('${m}', '${v}', '${st}')`).then(() => true, () => false);
  const ok1 = await ins("0.4.1"), dup = await ins("0.4.1"), done = await ins("0.4.1", "done"), bad = await ins("0.4.1; drop table x");
  await q(db, `delete from machines where id='${m}'`);
  return ok1 && !dup && done && !bad && (await q(db, "select count(*) from agent_updates")) === "0";
})());
check("schema_migrations: row level security on, no access for anon/authenticated",
  (await q(db, "select relrowsecurity from pg_class where relname='schema_migrations'")) === "t" &&
  (await q(db, "select has_table_privilege('anon','public.schema_migrations','select') or has_table_privilege('authenticated','public.schema_migrations','select')")) === "f");
check("013: telemetry tables use RLS and public clients lack table, sequence and RPC permissions",
  (await q(db, "select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname=$$public$$ and c.relkind=$$r$$ and not c.relrowsecurity")) === "0" &&
  (await q(db, "select count(*) from information_schema.role_table_grants where table_schema=$$public$$ and grantee in ($$anon$$,$$authenticated$$,$$PUBLIC$$)")) === "0" &&
  (await q(db, "select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname=$$public$$ and c.relkind=$$S$$ and (has_sequence_privilege($$anon$$, c.oid, $$usage$$) or has_sequence_privilege($$authenticated$$, c.oid, $$usage$$))")) === "0" &&
  (await q(db, "select count(*) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname=$$public$$ and (has_function_privilege($$anon$$, p.oid, $$execute$$) or has_function_privilege($$authenticated$$, p.oid, $$execute$$))")) === "0");
check("013: removed public notification and preference write policies and seeded alerts",
  (await q(db, "select count(*) from pg_policies where schemaname=$$public$$ and policyname in ($$Service can insert notifications$$,$$Users insert own preferences$$,$$Users update own preferences$$)")) === "0" &&
  (await q(db, "select count(*) from public.app_settings where key='alerts_check' and updated_at='epoch'")) === "1");
check("machine model summary: inclusive date, independent machine totals, inactive excluded", await (async () => {
  const inserted = await psqlStdin(db, `
    INSERT INTO machines (name, api_key, is_active)
    VALUES ('A', 'split-a', true), ('B', 'split-b', true), ('C', 'split-c', true), ('D', 'split-d', false);
    INSERT INTO daily_usage (machine_id, date, project, model, cost_usd)
    SELECT m.id, v.day::date, 'fixture', v.model, v.cost
    FROM (VALUES
      ('A', '2026-12-08', 'claude-opus-4-8', 10),
      ('A', '2026-12-08', 'claude-3-5-haiku-20241022', 3),
      ('A', '2026-12-08', 'claude-fable-5', 2),
      ('A', '2026-12-08', 'claude-future-5', 1),
      ('A', '2026-12-09', 'claude-opus-4-8', 100),
      ('A', '2026-12-09', 'claude-fable-5', 80),
      ('B', '2026-12-08', 'claude-sonnet-4-6', 5),
      ('D', '2026-12-08', 'claude-opus-4-8', 7)
    ) v(machine, day, model, cost) JOIN machines m ON m.name = v.machine;
  `);
  assert.ok(inserted.ok, inserted.err);
  const actual = await q(db, `
    SELECT machine_name, days_active, total_cost::int, opus_cost::int,
        sonnet_cost::int, haiku_cost::int, other_cost::int
    FROM public.get_machine_model_summary('2026-12-08', '2026-12-08')
    ORDER BY machine_name;
  `);
  return actual.replaceAll("\r\n", "\n") === "A|1|16|10|0|3|3\nB|1|5|0|5|0|0\nC|0|0|0|0|0|0";
})());
check("Fable splits from Other without changing the old cost fields", await (async () => {
  const actual = await q(db, `
    SELECT machine_name, total_cost::int, other_cost::int, fable_cost::int, remaining_cost::int
    FROM public.get_machine_family_summary('2026-12-08', '2026-12-08') ORDER BY machine_name
  `);
  return actual.replaceAll("\r\n", "\n") === "A|16|3|2|1\nB|5|0|0|0\nC|0|0|0|0";
})());
check("Fable summary: server role only",
  (await q(db, `SELECT has_function_privilege('service_role', 'public.get_machine_family_summary(date,date)', 'execute')
    AND NOT has_function_privilege('authenticated', 'public.get_machine_family_summary(date,date)', 'execute')
    AND NOT has_function_privilege('anon', 'public.get_machine_family_summary(date,date)', 'execute')`)) === "t");
check("deleted machines cannot be re-registered by an old agent", await (async () => {
  const retired = await q(db, "WITH deleted AS (DELETE FROM public.machines WHERE name = 'D' RETURNING id) SELECT id FROM deleted");
  assert.match(retired, /^[a-f0-9-]{36}$/);
  assert.equal(await q(db, `SELECT count(*) FROM public.daily_usage WHERE machine_id = '${retired}'`), "0");
  await assert.rejects(() => q(db, `
    INSERT INTO public.machines (id, name, api_key) VALUES ('${retired}', 'D', 'split-d')
    ON CONFLICT (id) DO UPDATE SET name = excluded.name
  `), /Machine has been deleted/);
  return (await q(db, "SELECT count(*) FROM public.machines WHERE name = 'A'")) === "1";
})());
check("machine model costs: server role only",
  (await q(db, `SELECT has_function_privilege('service_role', 'public.get_machine_model_summary(date,date)', 'execute')
    AND NOT has_function_privilege('authenticated', 'public.get_machine_model_summary(date,date)', 'execute')
    AND NOT has_function_privilege('anon', 'public.get_machine_model_summary(date,date)', 'execute')`)) === "t");
s = await get();
check("then: up to date", s.data.current === latest && s.data.pending.length === 0 && s.data.tracked === true);
mgmtCalls = [];
r = await post({ token: TOKEN });
check("running it again changes nothing", r.status === 200 && r.data.applied.length === 0 && mgmtCalls.length === 1);

// === B. A v0.3 database (001-005 run by hand)
db = "migtest_b"; await freshDb(db, 5);
s = await get();
check("hand-updated database: found by its tables (005)", s.data.current === 5 && s.data.tracked === false && s.data.pending.map((m) => m.version).join() === after(5).join());
r = await post({ token: TOKEN });
check("applies all migrations after 005", r.status === 200 && r.data.applied.map((m) => m.version).join() === after(5).join());
v = await versions();
check("earlier ones recorded as found", v.join() === versionsAfter005);

// === C. A failing migration leaves nothing behind and stops
db = "migtest_c"; await freshDb(db, 5);
mutate = (sql) => (sql.includes("-- 007_") ? sql.replace(/\nCOMMIT;\n$/, "\nSELECT 1/0;\nCOMMIT;\n") : sql);
r = await post({ token: TOKEN });
check("stops at the failure and says why", r.status === 422 && r.data.applied.map((m) => m.version).join() === "6" &&
  r.data.failed?.version === 7 && /division by zero/.test(r.data.failed.error));
check("the failed migration left nothing behind", !(await exists("to_regclass('public.retention_settings')")) &&
  (await q(db, "select max(version) from schema_migrations")) === "6");
check("later migrations were not attempted", !(await versions()).some((x) => Number(x.split(":")[0]) > 7));
mutate = (sql) => sql;
r = await post({ token: TOKEN });
check("after the fix, it continues from 007", r.status === 200 && r.data.applied.map((m) => m.version).join() === after(6).join());

// === D. Two updates at the same time
db = "migtest_d"; await freshDb(db, 5);
const [r1, r2] = await Promise.all([post({ token: TOKEN }), post({ token: TOKEN })]);
const done = [...r1.data.applied, ...r2.data.applied].map((m) => m.version).sort((a, b) => a - b).join();
check("two at once: each migration applied exactly once", !r1.data.failed && !r2.data.failed && done === after(5).join() &&
  [...r1.data.skipped, ...r2.data.skipped].every((m) => after(5).includes(m.version)));
check("... and recorded once", (await versions()).join() === versionsAfter005);

// === E. Safety
db = "migtest_e"; await freshDb(db, 5);
mgmtCalls = [];
r = await post({ token: fakeToken("wrong") });
check("wrong token: refused, nothing applied", r.status === 403 && /didn't accept/.test(r.data.error) && mgmtCalls.length === 1 && (await get()).data.current === 5);
check("... and not a 401 (that would sign the user out)", r.status !== 401);
mgmtCalls = [];
for (const bad of [undefined, "", "hello", "eyJhbGciOi.jwt.like", "sbp_short", 123, { token: "x" }]) {
  r = await post({ token: bad });
  assert.equal(r.status, 400, String(bad));
}
check("malformed tokens never reach Supabase", mgmtCalls.length === 0);
r = await post({ token: TOKEN }, { jwt: "jwt-other" });
check("account not in ALLOWED_EMAILS: refused", r.status === 403 && mgmtCalls.length === 0);
r = await post({ token: TOKEN }, { type: "text/plain" });
check("needs JSON", r.status === 415 && mgmtCalls.length === 0);
r = await post("x".repeat(3000));
check("large bodies refused", r.status === 413);
r = await post({ token: TOKEN, sql: "DROP TABLE machines", migrations: [{ version: 99, sql: "DROP TABLE machines" }] });
check("SQL in the request is ignored", r.status === 200 && mgmtCalls.every((c) => !c.body.query.includes("DROP TABLE machines")) &&
  (await exists("to_regclass('public.machines')")));
db = "migtest_c2"; await freshDb(db, 5);
echoTokenInErrors = true;
mutate = (sql) => (sql.includes("-- 006_") ? sql.replace(/\nCOMMIT;\n$/, "\nSELECT 1/0;\nCOMMIT;\n") : sql);
r = await post({ token: TOKEN });
check("the token is never in an answer, even if Supabase echoes it", r.status === 422 && !r.text.includes(TOKEN) && !r.text.includes("sbp_") && r.text.includes("[token]"));
mutate = (sql) => sql; echoTokenInErrors = false;
env = { ...env, SUPABASE_URL: "https://db.example.org" };
s = await route.onRequestGet({ request: new Request("https://app.test/api/db-migrations"), env }).catch((e) => e);
r = await post({ token: TOKEN }).catch((e) => ({ status: "threw", e }));
check("self-hosted Supabase: no automatic update", r.status === 400 && /by hand/.test(r.data.error));
env = { ...env, SUPABASE_URL: `https://${REF}.supabase.co` };
const mw = readFileSync(`${repo}/dashboard/functions/_middleware.ts`, "utf8");
check("the route needs a signed-in user (not a public path)", !mw.includes("db-migrations"));

const hubSql = readFileSync(`${repo}/supabase/hub-only.sql`, "utf8");
db = "migtest_a";
const dirty = await psqlStdin(db, hubSql);
check("Hub setup refuses a database that already has machines", !dirty.ok && /requires a clean telemetry database/.test(dirty.err));
check("aborted Hub setup leaves the old deployment intact", !(await exists("to_regnamespace('hub_telemetry')")));

db = "migtest_collision";
await freshDb(db, 12);
assert.ok((await psqlStdin(db, `
  CREATE TABLE public.schema_migrations(version int primary key);
  INSERT INTO public.schema_migrations VALUES (12);
  CREATE TABLE public.app_settings(key text primary key, value jsonb, updated_at timestamptz);
  INSERT INTO public.app_settings VALUES ('alerts_check','{}',now());
  GRANT SELECT ON public.app_settings TO anon;
`)).ok);
check("013: a same-shaped settings table does not prove notification support", (await get()).data.current === 12);
const collision = await psqlStdin(db, MIGRATIONS.find((m) => m.version === 13).sql);
check("013: refuses to take over existing settings",
  !collision.ok && /already exists/.test(collision.err) &&
  await q(db, "SELECT has_table_privilege('anon','public.app_settings','select')") === "t");
await q(db, "DROP TABLE public.app_settings");
assert.ok((await psqlStdin(db, MIGRATIONS.find((m) => m.version === 13).sql)).ok);
check("013: detects manual application above recorded 012", (await get()).data.current === 13);
await q(db, "DELETE FROM public.app_settings WHERE key='alerts_check'");
check("013: missing alert seed is not marked installed", (await get()).data.current === 12);

db = "migtest_hub";
await freshDb(db, latest);
await q(db, "GRANT INSERT, UPDATE ON public.daily_usage, public.machines TO service_role");
const hub = await psqlStdin(db, hubSql);
assert.ok(hub.ok, hub.err);
const shared = await psqlStdin(db, `
  CREATE TABLE public.unrelated (id serial);
  GRANT SELECT ON public.unrelated TO authenticated;
  GRANT USAGE ON public.unrelated_id_seq TO anon;
  CREATE FUNCTION public.get_usage_summary(text) RETURNS text LANGUAGE sql AS 'SELECT $1';
  REVOKE EXECUTE ON FUNCTION public.get_usage_summary(text) FROM PUBLIC, service_role;
  GRANT EXECUTE ON FUNCTION public.get_usage_summary(text) TO anon;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO anon;
  GRANT SELECT ON public.daily_usage TO anon;
  GRANT USAGE ON public.daily_usage_id_seq TO authenticated;
  UPDATE public.app_settings SET value='{"fixture":1}' WHERE key='alerts_check';
  ${MIGRATIONS.find((m) => m.version === 13).sql}
  CREATE TABLE public.later_table (id int);
`);
assert.ok(shared.ok, shared.err);
check("013: preserves unrelated tables, sequences, overloads and default grants", await q(db, `
  SELECT has_table_privilege('authenticated','public.unrelated','select')
    AND has_sequence_privilege('anon','public.unrelated_id_seq','usage')
    AND has_function_privilege('anon','public.get_usage_summary(text)','execute')
    AND NOT has_function_privilege('service_role','public.get_usage_summary(text)','execute')
    AND has_table_privilege('anon','public.later_table','select')
    AND NOT has_table_privilege('anon','public.daily_usage','select')
    AND NOT has_sequence_privilege('authenticated','public.daily_usage_id_seq','usage')
    AND (SELECT value='{"fixture":1}'::jsonb FROM public.app_settings WHERE key='alerts_check')
`) === "t");
check("013: preserves Hub intake and trigger privileges", await q(db, `
  SELECT has_function_privilege('anon','public.ingest_hub_usage(text,uuid,jsonb)','execute')
    AND NOT has_function_privilege('service_role','public.ingest_hub_usage(text,uuid,jsonb)','execute')
    AND NOT has_function_privilege('service_role','public.remember_deleted_machine()','execute')
    AND NOT has_function_privilege('service_role','public.reject_deleted_machine()','execute')
`) === "t");
check("Hub mode disables the legacy writes", await q(db, `
  SELECT NOT has_table_privilege('service_role', 'public.daily_usage', 'INSERT')
     AND NOT has_table_privilege('service_role', 'public.machines', 'UPDATE')
     AND NOT has_function_privilege('authenticated', 'public.ingest_hub_usage(text,uuid,jsonb)', 'EXECUTE')
`) === "t");
const account = "c01d1a12-1234-4234-8234-0123456789ab";
await q(db, `INSERT INTO hub_telemetry.account(account_uuid) VALUES ('${account}')`);
const machineKey = await q(db, "SELECT machine_key FROM hub_telemetry.enroll_machine('Hub test machine')");
const event = (id, date = "clock_timestamp()") => `jsonb_build_object(
  'event_id', repeat('${id}', 64), 'occurred_at', ${date}, 'model', 'claude-opus-4-8',
  'cost_micros', 23, 'input_tokens', 10, 'output_tokens', 4, 'cache_read_tokens', 3, 'cache_creation_tokens', 2)`;
const batch = `jsonb_build_array(${event("a")}, ${event("a")}, ${event("b")}, ${event("c", "'2000-01-01'")})`;
const sendHub = (key, uuid) => q(db, `SET ROLE anon; SELECT public.ingest_hub_usage('${key}', '${uuid}', ${batch})`);
await assert.rejects(() => sendHub("0".repeat(64), account), /Invalid Hub enrollment/);
await assert.rejects(() => sendHub(machineKey, "00000000-0000-0000-0000-000000000000"), /Invalid Hub enrollment/);
check("Hub requires both the enrollment and pinned Claude account", await q(db, "SELECT count(*) FROM public.daily_usage") === "0");
check("Hub deduplicates requests and excludes events predating enrollment", await sendHub(machineKey, account) === "2");
check("Hub upload retries do not add usage again", await sendHub(machineKey, account) === "0");
check("Hub stores exact microdollar costs and token counters", await q(db, "SELECT sum(cost_usd), sum(total_tokens) FROM public.daily_usage") === "0.000046|38");

for (const name of ["migtest_a", "migtest_b", "migtest_c", "migtest_c2", "migtest_d", "migtest_e", "migtest_hub", "migtest_collision"]) {
  await run(PSQL, [...CONN, "-d", "postgres", "-c", `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`]);
}
console.log(results.join("\n"));
console.log(`\n${results.length} checks passed`);
