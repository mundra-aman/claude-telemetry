import { allowedEmails, json, type SbEnv } from "../../_shared/supabase.js";

export const onRequestPost: PagesFunction<SbEnv> = async ({ request, env }) => {
  const allowed = allowedEmails(env);
  if (!allowed.length) return json({ error: "Dashboard access is not configured." }, 503);
  const body = await request.json().catch(() => null) as { email?: unknown; password?: unknown } | null;
  const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!email) return json({ error: "Email is required." }, 400);
  if (!allowed.includes(email)) return json({ error: "Unauthorized email" }, 403);

  const password = body?.password;
  const link = password === undefined;
  if (!link && (typeof password !== "string" || !password)) {
    return json({ error: "Password is required." }, 400);
  }

  const path = link ? "magiclink" : "token?grant_type=password";
  const response = await fetch(`${env.SUPABASE_URL}/auth/v1/${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      apikey: env.SUPABASE_SERVICE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`,
    },
    body: JSON.stringify(link ? { email, data: {}, gotrue_meta_security: { captcha_token: "" },
      code_challenge: null, code_challenge_method: null } : { email, password }),
  });
  if (response.status === 429) return json({ error: "Too many attempts. Try again in a minute." }, 429);
  if (link) return response.ok ? json({ success: true }) : json({ error: "Couldn't send the sign-in link." }, 502);
  if (!response.ok) return json({ error: "Invalid email or password." }, 401);
  const session = await response.json() as { access_token: string; refresh_token?: string; user?: { email?: string } };
  if (session.user?.email?.toLowerCase() !== email) return json({ error: "Invalid email or password." }, 401);
  return json({ success: true, access_token: session.access_token, refresh_token: session.refresh_token });
};
