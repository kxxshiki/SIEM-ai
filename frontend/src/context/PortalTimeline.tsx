import { createContext, useContext, useState, type ReactNode } from "react";
import { Select } from "@/components/ui/select";
import { Input } from "@/components/ui/input";
import { TOKEN_KEY } from "@/lib/api";

const timelines = {
  session: "Current Session",
  previous_session: "Previous Session",
  "24h": "Last 24 Hours",
  "7d": "Last 7 Days",
  "30d": "Last 30 Days",
  all: "All Time",
  custom: "Custom Date Range",
} as const;

type Selection = { timeline: keyof typeof timelines; date_from?: string; date_to?: string; time_basis?: "upload" | "event" };
export type TimelinePage = "dashboard" | "logs" | "alerts" | "reports" | "graph" | "ai" | "mitre";
const initial: Selection = { timeline: "session" };
type TimelineContextValue = {
  session: string;
  selections: Partial<Record<TimelinePage, Selection>>;
  select: (page: TimelinePage, next: Selection) => void;
};
const Context = createContext<TimelineContextValue>({ session: "", selections: {}, select: () => {} });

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
  const pages: TimelinePage[] = ["dashboard", "logs", "alerts", "reports", "graph", "ai", "mitre"];
  const [selections, setSelections] = useState<Partial<Record<TimelinePage, Selection>>>(() => {
    const saved: Partial<Record<TimelinePage, Selection>> = {};
    for (const page of pages) {
      try {
        const value = JSON.parse(sessionStorage.getItem(`siem-portal-timeline:${session}:${page}`) ?? "null");
        if (value && Object.prototype.hasOwnProperty.call(timelines, value.timeline)) saved[page] = value;
      } catch { /* browser storage may be unavailable */ }
    }
    return saved;
  });
  const select = (page: TimelinePage, next: Selection) => {
    setSelections((current) => ({ ...current, [page]: next }));
    try { sessionStorage.setItem(`siem-portal-timeline:${session}:${page}`, JSON.stringify(next)); }
    catch { /* in-memory selection remains usable */ }
  };
  return <Context.Provider value={{ session, selections, select }}>{children}</Context.Provider>;
}

export function usePortalTimeline(page: TimelinePage) {
  const context = useContext(Context);
  const selection = context.selections[page] ?? initial;
  const { timeline, date_from, date_to, time_basis } = selection;
  const ready = timeline !== "custom" || Boolean(date_from && date_to && date_from <= date_to);
  const scopeKey = `portal:${context.session}:${page}:${JSON.stringify([timeline, date_from, date_to, time_basis])}`;
  return { scopeKey, selection, select: (next: Selection) => context.select(page, next), ready };
}

export function TimelineFilter({ page }: { page: TimelinePage }) {
  const { selection, select, ready } = usePortalTimeline(page);
  return <div className="flex flex-wrap items-center gap-2">
    <label className="flex items-center gap-2 text-xs font-medium">
      Timeline
      <Select value={selection.timeline} className="w-auto"
        onChange={(event) => select({ timeline: event.target.value as Selection["timeline"] })}>
        {Object.entries(timelines).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </Select>
    </label>
    {selection.timeline !== "session" && selection.timeline !== "previous_session" && <label className="flex items-center gap-2 text-xs font-medium">
      Time basis
      <Select aria-label="Time basis" className="w-auto" value={selection.time_basis ?? "upload"}
        onChange={(event) => select({ ...selection, time_basis: event.target.value as "upload" | "event" })}>
        <option value="upload">Upload Time</option><option value="event">Event Time</option>
      </Select>
    </label>}
    {selection.timeline === "custom" && <>
      <Input type="date" className="w-auto" aria-label="Start date (UTC)"
        value={selection.date_from ?? ""} onChange={(event) => select({ ...selection, date_from: event.target.value })} />
      <Input type="date" className="w-auto" aria-label="End date (UTC)" min={selection.date_from}
        value={selection.date_to ?? ""} onChange={(event) => select({ ...selection, date_to: event.target.value })} />
      {!ready && <span className="text-xs text-muted-foreground">Select a valid UTC date range.</span>}
    </>}
  </div>;
}
