import { json, sb, type SbEnv } from "../_shared/supabase.js";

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

function generateUUID(): string {
  return crypto.randomUUID();
}

function generateApiKey(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `ct_${hex}`;
}

export const onRequestPost: PagesFunction<SbEnv> = async (context) => {
  const body = (await context.request.json()) as {
    name?: string;
    os?: string;
  };

  if (!body.name) {
    return new Response(
      JSON.stringify({ error: "name is required" }),
      { status: 400, headers: { "Content-Type": "application/json" } },
    );
  }

  const hubOnly = await hubMode(context.env);
  if (hubOnly === null) return json({ error: "Could not verify the telemetry deployment mode." }, 503);
  if (hubOnly) return json({ error: "Use Hub machine enrollment for this dashboard." }, 409);

  const machine_id = generateUUID();
  const api_key = generateApiKey();

  // Insert machine into Supabase
  const response = await fetch(
    `${context.env.SUPABASE_URL}/rest/v1/machines`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: context.env.SUPABASE_SERVICE_KEY,
        Authorization: `Bearer ${context.env.SUPABASE_SERVICE_KEY}`,
        Prefer: "return=representation",
      },
      body: JSON.stringify({
        id: machine_id,
        name: body.name,
        api_key,
        os: body.os || null,
        hostname: body.name,
      }),
    },
  );

  if (!response.ok) {
    const err = await response.text();
    return new Response(
      JSON.stringify({ error: `Failed to register machine: ${err}` }),
      { status: 500, headers: { "Content-Type": "application/json" } },
    );
  }

  return new Response(
    JSON.stringify({
      machine_id,
      api_key,
      supabase_url: context.env.SUPABASE_URL,
      service_key: context.env.SUPABASE_SERVICE_KEY,
    }),
    { headers: { "Content-Type": "application/json" } },
  );
};
