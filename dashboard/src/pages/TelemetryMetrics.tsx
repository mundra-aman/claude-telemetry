import { useEffect, useState, type ReactNode } from "react";
import { DateRangePicker } from "../components/filters/DateRangePicker";
import { useMachineFilter } from "../hooks/useMachineFilter";
import { fetchMetrics, type EfficiencyData, type SyncData } from "../lib/api";
import { rangeToDate, formatTokens, type DateFilter } from "../lib/dateUtils";
import { summarize } from "../lib/efficiency";
import { formatDateTime, getStatusDisplay } from "../lib/machineStatus";

type View = "efficiency" | "sync";

export function TelemetryMetrics({ view }: { view: View }) {
  const { machineId } = useMachineFilter();
  const [range, setRange] = useState<DateFilter>("7d");
  const [refresh, setRefresh] = useState(0);
  const { start, end } = rangeToDate(range);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold">{view === "sync" ? "Sync Health" : "Efficiency"}</h2>
          <p className="text-xs text-slate-400">{start} – {end} UTC · Active machines</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <DateRangePicker value={range} onChange={setRange} />
          <button className="rounded-lg border border-sky-400/25 bg-sky-500/10 px-3 py-2 text-xs font-medium text-sky-300 hover:bg-sky-500/20" onClick={() => setRefresh(n => n + 1)}>Refresh</button>
        </div>
      </div>
      <Results key={[view, machineId, start, end, refresh].join("/")} view={view} machineId={machineId} start={start} end={end} />
    </div>
  );
}

function Results({ view, machineId, start, end }: { view: View; machineId?: string; start: string; end: string }) {
  const [data, setData] = useState<EfficiencyData | SyncData>();
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    fetchMetrics(view, start, end, machineId)
      .then(result => { if (active) setData(result); })
      .catch(err => {
        if (active) setError(String(err).includes("API error 422")
          ? "Too many records. Choose fewer days or a single machine."
          : "Could not load metrics. Refresh to try again.");
      });
    return () => { active = false; };
  }, [view, start, end, machineId]);

  if (error) return <p role="alert" className="card p-5 text-sm text-rose-400">{error}</p>;
  if (!data) return <p role="status" className="text-sm text-slate-400">Loading metrics…</p>;
  return "usage" in data ? <Efficiency {...data} /> : <SyncHealth {...data} />;
}

function Highlights({ items }: { items: [string, string, string][] }) {
  return (
    <dl className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      {items.map(([label, value, detail]) => (
        <div key={label} className="card px-4 py-4">
          <dt className="text-xs font-medium text-slate-400">{label}</dt>
          <dd className="mt-2 text-xl font-semibold tabular-nums tracking-tight sm:text-2xl">{value}</dd>
          <dd className="mt-1 text-xs text-slate-400">{detail}</dd>
        </div>
      ))}
    </dl>
  );
}

function Panel({ title, hint, columns, rows }: { title: string; hint: string; columns: string[]; rows: ReactNode[][] }) {
  return (
    <section className="card overflow-hidden">
      <div className="space-y-1 p-5">
        <h3 className="card-title">{title}</h3>
        <p className="text-xs leading-relaxed text-slate-400">{hint}</p>
      </div>
      {rows.length > 0 && (
        <div className="max-h-96 overflow-auto">
          <table aria-label={title} className="w-full whitespace-nowrap text-right text-xs tabular-nums">
            <thead className="sticky top-0 bg-slate-900 text-slate-400">
              <tr>{columns.map(col => <th key={col} scope="col" className="px-5 py-3 font-medium first:text-left">{col}</th>)}</tr>
            </thead>
            <tbody>
              {rows.map((cells, i) => (
                <tr key={i} className="border-t border-white/[0.05] hover:bg-white/[0.025]">
                  {cells.map((cell, j) => <td key={j} className="px-5 py-3 text-slate-300 first:text-left first:font-medium first:text-slate-100">{cell}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

const percent = (value: number | null) => value === null ? "—" : (value * 100).toFixed(1) + "%";
const money = (value: number | null) => value === null ? "—" : value > 0 && value < 0.01 ? "<$0.01" : "$" + value.toFixed(2);
const ratio = (value: number | null) => value === null ? "—" : value.toFixed(2) + "×";

function Breakdown({ label, groups }: { label: string; groups: ReturnType<typeof summarize>["models"] }) {
  return <Panel title={"By " + label.toLowerCase()} hint="Cache share is reads divided by fresh input, reads and writes combined. Cost includes all tokens."
    columns={[label, "Cache share", "Reads", "Writes", "Fresh input", "Output", "In / out", "Cost / 1M", "Cost"]}
    rows={groups.map(g => [
      g.name,
      <div className="flex items-center justify-end gap-2">
        <div className="h-1.5 w-16 overflow-hidden rounded-full bg-slate-700/60">
          <div className="h-full rounded-full bg-sky-400" style={{ width: percent(g.reuse ?? 0) }} />
        </div>
        <span className="w-12 text-sky-300">{percent(g.reuse)}</span>
      </div>,
      ...[g.reads, g.writes, g.input, g.output].map(formatTokens), ratio(g.ratio), money(g.perMillion), money(g.cost),
    ])} />;
}

function Efficiency({ usage, requests }: EfficiencyData) {
  const { total, machines, models } = summarize(usage);
  return (
    <>
      {usage.length ? <>
        <Highlights items={[
          ["Cache read share", percent(total.reuse), formatTokens(total.reads) + " tokens reused"],
          ["Cache writes", formatTokens(total.writes), "Tokens added to cache"],
          ["Input / output", ratio(total.ratio), "Fresh input per output token"],
          ["Cost per 1M", money(total.perMillion), formatTokens(total.tokens) + " total tokens"],
        ]} />
        <p className="text-xs text-slate-400">Includes all reported usage. Older collectors may combine accounts.</p>
        <Breakdown label="Machine" groups={machines} />
        <Breakdown label="Model" groups={models} />
      </> : <p className="card p-5 text-sm text-slate-400">No daily usage reported for this selection.</p>}
      <Panel title="Hub requests"
        hint={!requests ? "Apply database migration 013 to enable request details."
          : !requests.count ? "No individual requests reported for this selection. Requires a compatible Hub collector."
          : requests.count.toLocaleString() + " reported · $" + (requests.cost_micros / requests.count / 1e6).toFixed(6) + " average · Highest costs first, up to 100 requests. Already included in usage when synced."}
        columns={["Machine", "Day (UTC)", "Model", "Request cost"]}
        rows={requests?.items.map(item => [item.name, item.date, item.model, "$" + (item.cost_micros / 1e6).toFixed(6)]) ?? []} />
    </>
  );
}

function SyncHealth({ machines, logs, queue_available }: SyncData) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  if (!machines.length) return <p className="card p-5 text-sm text-slate-400">No active machines for this selection.</p>;

  const failed = logs.filter(log => log.error_count > 0);
  const durations = logs.flatMap(log => log.duration_ms === null ? [] : [log.duration_ms]);
  const counts = logs.flatMap(log => log.records_upserted === null ? [] : [log.records_upserted]);
  const fleet = machines.map(m => ({
    ...m, status: getStatusDisplay(m.last_sync_at, true, m.sync_interval_minutes),
    failure: failed.find(log => log.machine_id === m.id),
  }));
  return (
    <>
      <Highlights items={[
        ["Online now", fleet.filter(m => m.status.label === "Online").length + " / " + fleet.length, "Based on last sync"],
        ["Logs with errors", logs.length ? String(failed.length) : "—", logs.length + " entries shown"],
        ["Records uploaded", counts.length ? counts.reduce((a, b) => a + b).toLocaleString() : "—", "Rows across shown entries"],
        ["Mean duration", durations.length ? Math.round(durations.reduce((a, b) => a + b) / durations.length) + " ms" : "—", durations.length + " timed entries"],
      ]} />
      {failed.length > 0 && (
        <p role="alert" className="rounded-xl border border-rose-400/25 bg-rose-400/10 p-4 text-sm text-rose-400">
          Latest reported error · {failed[0].name} · {failed[0].diagnostic} · {formatDateTime(failed[0].synced_at)}
        </p>
      )}
      <Panel title="Fleet status"
        hint={"Last sync and queue snapshots are independent of date filters. " + (queue_available
          ? "Pending uploads are last reported by Hub collectors. Snapshots over 15 minutes old are marked stale."
          : "Apply database migration 013 to see pending uploads.")}
        columns={["Machine", "Status", "Last sync", "Pending", "Queue as of", "Latest error in range"]}
        rows={fleet.map(m => [
          m.name,
          <span className="inline-flex items-center gap-2"><span className={"size-2 rounded-full " + m.status.color} />{m.status.label}</span>,
          formatDateTime(m.last_sync_at) ?? "Never", m.pending ?? "—",
          m.reported_at ? <span>
            {now - Date.parse(m.reported_at) > 900_000 && <span className="text-amber-400">Stale · </span>}
            {formatDateTime(m.reported_at)}
          </span> : "—",
          m.failure ? <span className="text-rose-400">{m.failure.diagnostic} · {formatDateTime(m.failure.synced_at)}</span> : "—",
        ])} />
      <Panel title="Upload history"
        hint={logs.length ? "Latest 20 entries per machine within the selected UTC dates. Timestamps use local time. A dash means unavailable." : "No upload logs reported for these dates."}
        columns={["Machine", "Synced", "Collector · source", "Records", "Duration", "Result"]}
        rows={logs.map(log => [
          log.name, formatDateTime(log.synced_at),
          log.source === "hub-otel" ? "Hub · hub-otel" : log.source === "unknown" ? "Unknown" : "Legacy · " + log.source,
          log.records_upserted ?? "—",
          log.duration_ms === null ? "—" : log.duration_ms + " ms",
          log.error_count ? <span className="text-rose-400">{log.error_count} · {log.diagnostic}</span> : <span className="text-emerald-400">No errors logged</span>,
        ])} />
    </>
  );
}
