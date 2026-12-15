/**
 * POST /api/generate-agent-config { name, os } — registers a new machine and
 * returns what its agent needs to sync.
 *
 * The agent writes straight to Supabase, so this hands out the project's
 * service key: only signed-in users on ALLOWED_EMAILS get here (the middleware
 * checks, and so does this route), and the reply is never cached.
 */
import { json, mayChange, signedInUser, sb, type SbEnv } from "../_shared/supabase.js";

async function hubMode(env: SbEnv): Promise<boolean | null> {
  try {
    const response = await sb(env, "rpc/is_hub_telemetry");
    const body = await response.json();
    if (response.ok && body === true) return true;
    if (response.status === 404 && body && typeof body === "object" && "code" in body && body.code === "PGRST202") {
      return false;
    }
  } catch {
    return null;
  }
  return null;
}

export const onRequestGet: PagesFunction<SbEnv> = async ({ env }) => {
  const hubOnly = await hubMode(env);
  if (hubOnly === null) return json({ error: "Could not verify the telemetry deployment mode." }, 503);
  return json({ hub_only: hubOnly });
};

const OSES = new Set(["windows", "linux", "macos"]);
// A label shown in the dashboard: printable, at most 64 characters.
const NAME_RE = /^[^\u0000-\u001f\u007f<>]{1,64}$/;

function generateApiKey(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `ct_${hex}`;
}

export const onRequestPost: PagesFunction<SbEnv> = async (context) => {
  const user = await signedInUser(context.request, context.env);
  if (!user) return json({ error: "Authentication required" }, 401);
  if (!mayChange(context.env, user.email)) return json({ error: "This account isn't allowed on this dashboard." }, 403);

  const body = (await context.request.json().catch(() => ({}))) as { name?: unknown; os?: unknown };
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!NAME_RE.test(name)) return json({ error: "Give the machine a name of 1 to 64 characters." }, 400);
  const os = typeof body.os === "string" && OSES.has(body.os) ? body.os : null;

  const hubOnly = await hubMode(context.env);
  if (hubOnly === null) return json({ error: "Could not verify the telemetry deployment mode." }, 503);
  if (hubOnly) return json({ error: "Use Hub machine enrollment for this dashboard." }, 409);

  const machine_id = crypto.randomUUID();
  const api_key = generateApiKey();

  const response = await fetch(`${context.env.SUPABASE_URL}/rest/v1/machines`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      apikey: context.env.SUPABASE_SERVICE_KEY,
      Authorization: `Bearer ${context.env.SUPABASE_SERVICE_KEY}`,
      Prefer: "return=minimal",
    },
    body: JSON.stringify({ id: machine_id, name, api_key, os, hostname: name }),
  });
  if (!response.ok) {
    return json({ error: `Couldn't register the machine (database error ${response.status}).` }, 502);
  }

  return json({
    machine_id,
    api_key,
    supabase_url: context.env.SUPABASE_URL,
    service_key: context.env.SUPABASE_SERVICE_KEY,
  });
};
