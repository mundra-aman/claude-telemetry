import { json, sb, type SbEnv } from "../_shared/supabase.js";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export const onRequestDelete: PagesFunction<SbEnv> = async ({ request, env }) => {
  const id = new URL(request.url).searchParams.get("id");
  if (!id || !UUID.test(id)) return json({ error: "Invalid machine ID." }, 400);

  const failure = () => json({ error: "Could not delete this machine. Try again." }, 502);
  try {
    const response = await sb(env, `machines?id=eq.${id}&select=name`, {
      method: "DELETE",
      headers: { Prefer: "return=representation" },
    });
    if (!response.ok) return failure();

    const removed = (await response.json()) as { name: string }[];
    if (!removed.length) return json({ error: "This machine is no longer registered." }, 404);
    return json({ success: true, deleted: removed[0].name });
  } catch {
    return failure();
  }
};
