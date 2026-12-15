import { allowedEmails, json, type SbEnv } from "../../_shared/supabase.js";

export const onRequestPost: PagesFunction<SbEnv> = async (context) => {
  const allowed = allowedEmails(context.env);
  if (!allowed.length) return json({ error: "Dashboard access is not configured." }, 503);

  const body = (await context.request.json().catch(() => null)) as {
    access_token?: string;
    password?: string;
  };

  const accessToken = typeof body?.access_token === "string" ? body.access_token : "";
  const password = typeof body?.password === "string" ? body.password : "";

  if (!accessToken || password.length < 6) {
    return json(
      { error: "A valid reset link and a password of at least 6 characters are required." },
      400,
    );
  }

  const headers = {
    apikey: context.env.SUPABASE_SERVICE_KEY,
    Authorization: `Bearer ${accessToken}`,
  };
  const userResponse = await fetch(
    `${context.env.SUPABASE_URL}/auth/v1/user`,
    { headers },
  );

  if (!userResponse.ok) {
    return json({ error: "This password reset link is invalid or has expired." }, 401);
  }

  const user = (await userResponse.json()) as { email?: string };
  const email = user.email?.trim().toLowerCase() || "";
  if (!allowed.includes(email)) {
    return json({ error: "This email is not authorized." }, 403);
  }

  const updateResponse = await fetch(
    `${context.env.SUPABASE_URL}/auth/v1/user`,
    {
      method: "PUT",
      headers: {
        ...headers,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ password }),
    },
  );

  if (!updateResponse.ok) {
    return json({ error: "Unable to update your password." }, 400);
  }

  return json({ success: true });
};
