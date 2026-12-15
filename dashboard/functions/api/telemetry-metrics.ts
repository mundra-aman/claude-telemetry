import { json, sb, type SbEnv } from "../_shared/supabase.js";
import { isDateRange } from "../../src/lib/dateUtils.js";

type Filter = { start: string; end: string; machine: string | null };
type Usage = {
  machine_id: string;
  name: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  cost_usd: number;
};
type Detail = Pick<Usage, "machine_id" | "name" | "model"> & { date: string; cost_micros: number };
type Joined<T> = Omit<T, "name"> & { machines: { name: string } };

class RangeTooLarge extends Error {}

async function read<T>(env: SbEnv, table: string, params: URLSearchParams, consume: (rows: T[]) => void) {
  let offset = 0;
  params.set("limit", "1000");
  for (let page = 0; page < 22; page++) {
    params.set("offset", String(offset));
    const response = await sb(env, table + "?" + params, { headers: { Prefer: "count=exact" } });
    if (!response.ok) {
      if (!page && table.startsWith("hub_") && response.status === 404) {
        const error = await response.json() as { code?: string };
        if (error.code === "PGRST205" || error.code === "42P01") return false;
      }
      throw new Error();
    }
    const rows = await response.json() as T[];
    const range = response.headers.get("content-range");
    const total = Number(range?.match(/\/(\d+)$/)?.[1]);
    if (!Array.isArray(rows) || !Number.isSafeInteger(total)) throw new Error();
    consume(rows);
    offset += rows.length;
    if (offset >= total) return true;
    if (!rows.length) throw new Error();
  }
  throw new RangeTooLarge();
}

async function requestSummary(env: SbEnv, { start, end, machine }: Filter) {
  const p = new URLSearchParams({ p_start: start, p_end: end });
  if (machine) p.set("p_machine", machine);
  const response = await sb(env, "rpc/hub_request_summary?" + p);
  if (!response.ok) {
    const error = await response.json() as { code?: string };
    if (error.code === "PGRST202" || error.code === "42883") return null;
    throw new Error();
  }
  const { count, cost_micros, items } = await response.json() as { count: number; cost_micros: number; items: Detail[] };
  return {
    count, cost_micros,
    items: items.map(({ machine_id, name, model, date, cost_micros }) => ({ machine_id, name, model, date, cost_micros })),
  };
}

async function efficiency(env: SbEnv, filter: Filter) {
  const { start, end, machine } = filter;
  const totals = new Map<string, Usage>();
  const fields = ["input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens", "cost_usd"] as const;
  const p = new URLSearchParams({
    select: "machine_id,model,machines!inner(name)," + fields.join(","),
    "machines.is_active": "eq.true", order: "id.asc",
  });
  if (machine) p.set("machine_id", "eq." + machine);
  p.append("date", "gte." + start);
  p.append("date", "lte." + end);
  const [, requests] = await Promise.all([
    read<Joined<Usage>>(env, "daily_usage", p, rows => {
      for (const row of rows) {
        const { machine_id, model, machines } = row;
        const key = machine_id + ":" + model;
        const total = totals.get(key) ?? {
          machine_id, model, name: machines.name, input_tokens: 0, output_tokens: 0,
          cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd: 0,
        };
        for (const field of fields) total[field] += Number(row[field] ?? 0);
        totals.set(key, total);
      }
    }),
    requestSummary(env, filter),
  ]);
  return json({ usage: [...totals.values()], requests });
}

type SyncLog = {
  synced_at: string;
  source: string;
  records_upserted: number | null;
  duration_ms: number | null;
  errors: string[] | null;
};
type Machine = {
  id: string;
  name: string;
  last_sync_at: string | null;
  sync_interval_minutes: number | null;
  sync_log: SyncLog[];
};
type Snapshot = { machine_id: string; pending: number; reported_at: string };
const sources = new Set(["daily_usage", "sessions", "effort_usage", "rate_limits", "stats_extra", "blocks", "hub-otel"]);

function diagnostic(errors: string[] | null) {
  if (!errors?.length) return null;
  const text = errors.join(" ");
  if (/timeout|timed out/i.test(text)) return "Timeout";
  if (/unauthorized|forbidden|permission denied|\b40[13]\b/i.test(text)) return "Access denied";
  if (/rate limit|\b429\b/i.test(text)) return "Rate limited";
  if (/network|connection|DNS/i.test(text)) return "Connection failure";
  return "Check the local collector";
}

async function sync(env: SbEnv, { start, end, machine }: Filter) {
  const fleet = new URLSearchParams({
    select: "id,name,last_sync_at,sync_interval_minutes,sync_log(synced_at,source,records_upserted,duration_ms,errors)",
    is_active: "eq.true", order: "id.asc", "sync_log.order": "synced_at.desc,id.desc", "sync_log.limit": "20",
  });
  fleet.append("sync_log.synced_at", "gte." + start + "T00:00:00Z");
  fleet.append("sync_log.synced_at", "lte." + end + "T23:59:59.999999Z");
  const queue = new URLSearchParams({ select: "machine_id,pending,reported_at", order: "machine_id.asc" });
  if (machine) {
    fleet.set("id", "eq." + machine);
    queue.set("machine_id", "eq." + machine);
  }
  const rows: Machine[] = [];
  const snapshots = new Map<string, Snapshot>();
  const [, queue_available] = await Promise.all([
    read<Machine>(env, "machines", fleet, page => rows.push(...page)),
    read<Snapshot>(env, "hub_queue_status", queue, page => {
      for (const snapshot of page) snapshots.set(snapshot.machine_id, snapshot);
    }),
  ]);
  const machines = rows.map(({ id, name, last_sync_at, sync_interval_minutes }) => {
    const snapshot = snapshots.get(id);
    return { id, name, last_sync_at, sync_interval_minutes,
      pending: snapshot?.pending ?? null, reported_at: snapshot?.reported_at ?? null };
  });
  const logs = rows.flatMap(({ id, name, sync_log }) =>
    sync_log.map(({ synced_at, source, duration_ms, records_upserted, errors }) => ({
      machine_id: id, name, synced_at, source: sources.has(source) ? source : "unknown",
      duration_ms, records_upserted, error_count: errors?.length ?? 0, diagnostic: diagnostic(errors),
    })),
  ).sort((a, b) => Date.parse(b.synced_at) - Date.parse(a.synced_at));
  return json({ machines, logs, queue_available });
}

export const onRequestGet: PagesFunction<SbEnv> = async ({ env, request }) => {
  const p = new URL(request.url).searchParams;
  const view = p.get("view");
  const filter = { start: p.get("start_date") ?? "", end: p.get("end_date") ?? "", machine: p.get("machine_id") };
  if ((view !== "efficiency" && view !== "sync") || !isDateRange(filter)
    || (filter.machine !== null && !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(filter.machine))) {
    return json({ error: "Invalid telemetry filter." }, 400);
  }
  try {
    return await (view === "efficiency" ? efficiency : sync)(env, filter);
  } catch (error) {
    if (error instanceof RangeTooLarge) return json({ error: "Choose a smaller date range or a single machine." }, 422);
    return json({ error: "Could not load telemetry metrics." }, 502);
  }
};
