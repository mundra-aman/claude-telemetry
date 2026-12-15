import { useState } from "react";
import { isDateRange, rangeToDate, type DateFilter, type DateRange } from "../../lib/dateUtils";

interface DateRangePickerProps {
  value: DateFilter;
  onChange: (range: DateFilter) => void;
}

const PRESETS = [
  { label: "Today", value: "today" },
  { label: "7d", value: "7d" },
  { label: "30d", value: "30d" },
  { label: "90d", value: "90d" },
] as const;

export function DateRangePicker({ value, onChange }: DateRangePickerProps) {
  const [draft, setDraft] = useState<DateRange | null>(null);
  const customSelected = typeof value !== "string";

  return (
    <div className="flex flex-wrap items-center gap-1 rounded-lg border border-white/[0.06] bg-white/[0.02] p-1">
      {PRESETS.map(({ label, value: preset }) => (
        <button
          type="button"
          key={preset}
          aria-pressed={value === preset}
          onClick={() => { setDraft(null); onChange(preset); }}
          className={`rounded-md px-3 py-1 text-xs font-medium transition-colors ${
            value === preset
              ? "bg-white/[0.08] text-white"
              : "text-slate-400 hover:text-slate-200"
          }`}
        >
          {label}
        </button>
      ))}
      <button
        type="button"
        aria-expanded={draft !== null}
        onClick={() => setDraft(draft ? null : rangeToDate(value))}
        className={`rounded-md px-3 py-1 text-xs font-medium ${
          customSelected ? "bg-white/[0.08] text-white" : "text-slate-400 hover:text-slate-200"
        }`}
      >
        {customSelected ? [value.start, value.end === value.start ? "" : value.end].filter(Boolean).join(" – ") : "Custom"}
      </button>
      {draft && (
        <form className="flex w-full flex-wrap items-end gap-2 px-2 py-1 text-xs" onSubmit={(event) => {
          event.preventDefault();
          if (!isDateRange(draft)) return;
          onChange(draft);
          setDraft(null);
        }}>
          <label className="grid gap-1">
            Start date
            <input type="date" required value={draft.start} max={draft.end || undefined}
              className="rounded border border-white/10 bg-transparent px-2 py-1"
              onChange={(event) => setDraft({ ...draft, start: event.target.value })} />
          </label>
          <label className="grid gap-1">
            End date
            <input type="date" required value={draft.end} min={draft.start || undefined}
              className="rounded border border-white/10 bg-transparent px-2 py-1"
              onChange={(event) => setDraft({ ...draft, end: event.target.value })} />
          </label>
          <button type="submit" disabled={!isDateRange(draft)}
            className="rounded bg-sky-500 px-3 py-1 font-medium text-white disabled:opacity-50">
            Apply
          </button>
        </form>
      )}
    </div>
  );
}
