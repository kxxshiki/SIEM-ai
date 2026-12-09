import { createContext, useContext, useState, type ReactNode } from "react";
import { Select } from "@/components/ui/select";
import { Input } from "@/components/ui/input";
import { TOKEN_KEY } from "@/lib/api";

const timelines = {
  session: "Current Session",
  "24h": "Last 24 Hours",
  "7d": "Last 7 Days",
  "30d": "Last 30 Days",
  all: "All Time",
  custom: "Custom Date Range",
} as const;

type Selection = { timeline: keyof typeof timelines; date_from?: string; date_to?: string };
const initial: Selection = { timeline: "session" };
const Context = createContext({
  scopeKey: "", selection: initial, select: (_: Selection) => {}, ready: true,
});

export function portalSessionKey(): string {
  const token = localStorage.getItem(TOKEN_KEY);
  try {
    const payload = token?.split(".")[1];
    if (!payload) return "";
    const data = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/")));
    return typeof data.sid === "string" ? data.sid : encodeURIComponent(JSON.stringify([data.sub, data.iat]));
  } catch {
    return "";
  }
}

export function PortalTimelineProvider({ session, children }: { session: string; children: ReactNode }) {
  const storageKey = `siem-portal-timeline:${session}`;
  const [selection, setSelection] = useState<Selection>(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem(storageKey) ?? "null");
      if (saved && Object.prototype.hasOwnProperty.call(timelines, saved.timeline)) return saved;
    } catch { /* browser storage may be unavailable */ }
    return initial;
  });
  const select = (next: Selection) => {
    setSelection(next);
    try { sessionStorage.setItem(storageKey, JSON.stringify(next)); } catch { /* in-memory selection remains usable */ }
  };
  const { timeline, date_from, date_to } = selection;
  const ready = timeline !== "custom" || Boolean(date_from && date_to && date_from <= date_to);
  const scopeKey = `portal:${session}:${JSON.stringify([timeline, date_from, date_to])}`;
  return <Context.Provider value={{ scopeKey, selection, select, ready }}>{children}</Context.Provider>;
}

export const usePortalTimeline = () => useContext(Context);

export function TimelineFilter() {
  const { selection, select, ready } = usePortalTimeline();
  return <div className="flex flex-wrap items-center gap-2">
    <label className="flex items-center gap-2 text-xs font-medium">
      Timeline
      <Select value={selection.timeline} className="w-auto"
        onChange={(event) => select({ timeline: event.target.value as Selection["timeline"] })}>
        {Object.entries(timelines).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </Select>
    </label>
    {selection.timeline === "custom" && <>
      <Input type="date" className="w-auto" aria-label="Start date (UTC)"
        value={selection.date_from ?? ""} onChange={(event) => select({ ...selection, date_from: event.target.value })} />
      <Input type="date" className="w-auto" aria-label="End date (UTC)" min={selection.date_from}
        value={selection.date_to ?? ""} onChange={(event) => select({ ...selection, date_to: event.target.value })} />
      {!ready && <span className="text-xs text-muted-foreground">Select a valid UTC date range.</span>}
    </>}
  </div>;
}
