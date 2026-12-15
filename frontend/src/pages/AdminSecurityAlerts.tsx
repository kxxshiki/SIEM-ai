import { AreaPlot, BarPlot, CHART_ACTIVE_BAR } from "@/components/ui/ChartPlot";
import { CHART_AXIS, CHART_GRID, CHART_COLORS, CHART_TOOLTIP, CHART_SEVERITY, chartArea, chartGradients, chartPaint, severityColor, useChartTheme } from "@/components/ui/chartTheme";
import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { Activity, AlertTriangle, CheckCircle2, Clock3, Search, ShieldAlert, X } from "lucide-react";
import {
  Area, Bar, CartesianGrid, Cell, Pie, PieChart,
  ResponsiveContainer, Tooltip, XAxis, YAxis,
} from "recharts";
import { Button } from "@/components/ui/button";
import { TimeRangeSelect, type TimeRange } from "@/components/TimeRangeSelect";
import { useSearchParams } from "react-router-dom";
import { bucketLabel, type EvidenceBucket } from "@/lib/evidenceTimeline";
import { invalidateCachedQueries, useCachedQuery } from "@/lib/queryCache";
import { usePageRefresh } from "@/lib/pageRefresh";
import { formatDateTime } from "@/lib/utils";
import { api, getErrorMessage } from "@/lib/api";
import { alertsApi } from "@/api/alertsApi";
import type { Alert, AlertStatus } from "@/types/alert.types";
import { TimelineFilter, usePortalTimeline } from "@/context/PortalTimeline";
import { useOperationNotifications } from "@/context/OperationNotificationContext";

type Source = { ip: string; count: number; severities: Record<string, number>; threats: Record<string, number> };
type Summary = { total: number; critical: number; high: number; resolved: number; timeline: EvidenceBucket[];
  severity: { name: string; count: number }[]; categories: { name: string; count: number }[]; sources: Source[] };
type Workspace = { alerts: Alert[]; has_more: boolean; threat_types: string[] };
const FILTER = "rounded-md border border-border bg-card px-3 py-2 text-sm";
const PAGE_SIZE = 25;
const severityClass = (severity: string) => {
  const level = severity.toUpperCase();
  return level === "CRITICAL" ? "bg-rose-500/15 text-rose-300" : level === "HIGH" ? "bg-orange-500/15 text-orange-300" : level === "MEDIUM" ? "bg-amber-400/15 text-amber-300" : "bg-sky-500/15 text-sky-300";
};
const statusLabel = (status: AlertStatus) => status.replace(/_/g, " ").toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
const fmtDate = formatDateTime;

function ChartAvailability({ empty, error, loading, children, emptyMessage = "No matching alert data." }: {
  empty: boolean; error: boolean; loading: boolean; children: React.ReactNode; emptyMessage?: string;
}) {
  if (error) return <div className="grid h-36 place-items-center text-xs text-amber-300">Alert data unavailable.</div>;
  if (loading) return <div className="grid h-36 place-items-center text-xs text-muted-foreground">Loading threat evidence...</div>;
  if (empty) return <div className="grid h-36 place-items-center px-2 text-center text-xs text-muted-foreground">{emptyMessage}</div>;
  return <div className="h-36">{children}</div>;
}

export default function AdminSecurityAlerts() {
  const timeline = usePortalTimeline("alerts");
  const operations = useOperationNotifications();
  const [params] = useSearchParams();
  const alertLink = params.get("alert");
  const [page, setPage] = useState(1);
  const [advice, setAdvice] = useState<{ id: number; analysis: string } | null>(null);
  const [selected, setSelected] = useState<Alert | null>(null);
  const [search, setSearch] = useState("");
  const [severity, setSeverity] = useState("");
  const [status, setStatus] = useState("");
  const [threatType, setThreatType] = useState("");
  const [sourceIp, setSourceIp] = useState(params.get("ip") ?? "");
  const [dateWindow, setDateWindow] = useState<TimeRange>(params.has("ip") || alertLink ? "all" : "24h");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const term = useDeferredValue(search.trim());
  const filters = { ...timeline.selection, time_range: dateWindow, severity, status: status || undefined, threat_type: threatType, search: term, ip: sourceIp };
  const signature = JSON.stringify(filters);
  const key = `admin-alert-workspace:${timeline.scopeKey}:${signature}:${page}`;
  const workspace = useCachedQuery(key, (fresh, signal) => api.get<Workspace>("/alerts/admin/workspace", {
    params: { ...filters, table_only: true, skip: (page - 1) * PAGE_SIZE, limit: PAGE_SIZE, refresh: fresh || undefined },
    signal,
  }).then(({ data }) => data), { staleMs: 15_000, pollMs: 30_000 });
  const loading = !workspace.data && !workspace.error;
  const monitoring = useCachedQuery(`admin-monitoring:${timeline.scopeKey}:${signature}`, (fresh, signal) =>
    api.get<Summary>("/alerts/admin/monitoring", { params: { ...filters, refresh: fresh || undefined }, signal }).then(({ data }) => data),
    { staleMs: 15_000, pollMs: 30_000 });
  const summary = monitoring.data;
  const visible = workspace.data?.alerts ?? [];
  const total = summary?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const typeOptions = useRef<string[]>([]);
  if (workspace.data) typeOptions.current = workspace.data.threat_types;
  const linked = useCachedQuery(`admin-alert-detail:${alertLink ?? ""}`, () =>
    alertLink && /^\d+$/.test(alertLink) ? alertsApi.getAlertById(alertLink) : Promise.resolve(null),
    { staleMs: 15_000, registerRefresh: false });
  useEffect(() => { if (linked.data) setSelected(linked.data); }, [linked.data]);

  const selectedId = selected?.id;
  async function refreshSelected() {
    if (!selectedId) return linked.error ? linked.refetch() : true;
    const alert = await alertsApi.getAlertById(String(selectedId));
    setSelected((current) => current?.id === selectedId ? { ...current, ...alert } : current);
    return true;
  }
  usePageRefresh(refreshSelected);
  const needsInvestigationPoll = selected?.status === "UNDER_INVESTIGATION" && !selected.investigation_reason;
  useEffect(() => {
    if (!selectedId || !needsInvestigationPoll) return;
    let active = true;
    const timer = window.setInterval(async () => {
      try {
        const alert = await alertsApi.getAlertById(String(selectedId));
        if (active) setSelected((current) => current?.id === selectedId ? { ...current, ...alert } : current);
      } catch { /* The selected evidence stays visible during a transient failure. */ }
    }, 3000);
    return () => { active = false; window.clearInterval(timer); };
  }, [selectedId, needsInvestigationPoll]);

  const drillIntoIp = useCallback((ip: string) => {
    setSourceIp(ip);
    setSeverity("");
    setStatus("");
    setThreatType("");
    setSearch("");
    setDateWindow("all");
    setPage(1);
    document.getElementById("admin-alert-table")?.scrollIntoView({ block: "nearest" });
  }, []);

  async function updateAlert(alert: Alert, action: "investigate" | AlertStatus) {
    const operationId = `alert-action:${alert.id}:${action}:${crypto.randomUUID()}`;
    operations.notify({ id: operationId, title: action === "investigate" ? "AI threat investigation" : "Alert status update",
      message: action === "investigate" ? "Investigation is processing." : `Updating alert ${alert.id} status.`, status: "processing" });
    setBusy(true); setError("");
    try {
      if (action === "investigate") {
        const result = await alertsApi.investigateAlert(String(alert.id));
        setAdvice({ id: alert.id, analysis: result.analysis });
        operations.update(operationId, { status: "success", message: "Threat investigation completed." });
        return;
      }
      const updated = await alertsApi.updateAlertStatus(String(alert.id), action);
      invalidateCachedQueries("admin-alert-workspace:");
      invalidateCachedQueries("admin-alert-detail:");
      invalidateCachedQueries("mitre-");
      invalidateCachedQueries("ai-workspace:");
      invalidateCachedQueries("admin-monitoring:");
      invalidateCachedQueries("admin-report:");
      setSelected((current) => current?.id === updated.id ? { ...current, ...updated } : current);
      await Promise.all([workspace.refresh(), monitoring.refresh()]);
      operations.update(operationId, { status: "success", message: `Alert ${alert.id} updated to ${updated.status.replace(/_/g, " ").toLowerCase()}.` });
    } catch (err) {
      const detail = (err as { response?: { data?: { detail?: string } } }).response?.data?.detail;
      const message = typeof detail === "string" ? detail : "The alert action could not be completed.";
      setError(message);
      operations.update(operationId, { status: "failure", message });
    } finally { setBusy(false); }
  }

  const cards = [
    { label: "Total Alerts", value: loading ? "—" : total, icon: Activity, color: "text-sky-300" },
    { label: "Critical Alerts", value: summary?.critical ?? "?", icon: AlertTriangle, color: "text-rose-300" },
    { label: "High-Severity Alerts", value: summary?.high ?? "?", icon: ShieldAlert, color: "text-orange-300" },
    { label: "Unresolved Alerts", value: summary ? summary.total - summary.resolved : "?", icon: Clock3, color: "text-blue-300" },
    { label: "Resolved Alerts", value: summary?.resolved ?? "?", icon: CheckCircle2, color: "text-emerald-300" },
  ];

  return <main className="w-full min-w-0 space-y-4 border border-transparent p-3 text-foreground sm:p-5">
    <header className="flex flex-wrap items-end justify-between gap-3"><div><p className="text-xs font-semibold uppercase tracking-[.2em] text-sky-300">Admin Portal</p><h1 className="mt-1 text-2xl font-bold">Security Alerts</h1><p className="text-sm text-muted-foreground">Monitor detections, review evidence, and manage investigations.</p></div><div className="flex flex-wrap items-center gap-2"><TimelineFilter page="alerts" /><Button variant="outline" onClick={() => { void workspace.refetch(); void monitoring.refetch(); void refreshSelected().catch(() => setError("The selected alert could not be refreshed.")); }} className="border-border bg-card text-foreground">Refresh</Button></div></header>
    {Boolean(workspace.error || linked.error) && <p role="alert" className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm text-rose-200">{getErrorMessage(workspace.error ?? linked.error, "Security evidence could not be loaded.")}</p>}
    {error && <div role="alert" className="flex items-center justify-between rounded-lg border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm text-rose-200">{error}<button aria-label="Dismiss error" onClick={() => setError("")}><X size={16} /></button></div>}
    <section className="grid gap-2 sm:grid-cols-2 xl:grid-cols-5">{cards.map(({ label, value, icon: Icon, color }) => <div key={label} className="flex min-h-[82px] items-center justify-between rounded-lg border border-border bg-card px-4 py-3"><div><p className="text-xs text-muted-foreground">{label}</p><p className={`mt-1 text-2xl font-bold ${color}`}>{value}</p></div><Icon className={color} size={23} /></div>)}</section>

    <section className="rounded-lg border border-border bg-card p-3">
      <h2 className="mb-2 text-sm font-semibold">Alert Filters</h2><div className="grid gap-2 lg:grid-cols-[minmax(220px,1fr)_repeat(4,minmax(0,1fr))]">
        <label className="relative"><Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" /><input aria-label="Global search" value={search} maxLength={160} onChange={(e) => { setSearch(e.target.value); setPage(1); }} placeholder="Search alerts, IPs, or rules" className="w-full rounded-md border border-border bg-card py-2 pl-9 pr-3 text-sm outline-none focus:border-sky-500" /></label>
        <select aria-label="Severity" value={severity} onChange={(e) => { setSeverity(e.target.value); setPage(1); }} className="rounded-md border border-border bg-card px-3 py-2 text-sm"><option value="">All severities</option><option>CRITICAL</option><option>HIGH</option><option>MEDIUM</option><option>LOW</option></select>
        <select aria-label="Status" value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }} className="rounded-md border border-border bg-card px-3 py-2 text-sm"><option value="">All statuses</option><option value="NEW">New</option><option value="UNDER_INVESTIGATION">Investigating</option><option value="CONFIRMED_THREAT">Confirmed threat</option><option value="FALSE_POSITIVE">False positive</option><option value="RESOLVED">Resolved</option></select>
        <select aria-label="Threat type" value={threatType} onChange={(e) => { setThreatType(e.target.value); setPage(1); }} className={FILTER}>
          <option value="">All threat types</option>{typeOptions.current.map((value) => <option key={value}>{value}</option>)}
        </select>
        <TimeRangeSelect label="Date range" includeMonth value={dateWindow} onChange={(value) => { setDateWindow(value); setPage(1); }} className={FILTER} />
      </div>
      {sourceIp && <button type="button" className="mt-2 rounded border border-border px-2 py-1 text-xs text-sky-300" onClick={() => { setSourceIp(""); setPage(1); }}>Clear source IP {sourceIp}</button>}
    </section>

    <div className="grid gap-4 2xl:grid-cols-[minmax(0,1fr)_330px]">
      <section id="admin-alert-table" aria-busy={loading || term !== search.trim()} className="min-w-0 overflow-hidden rounded-lg border border-border bg-card">
        <div className="flex items-center justify-between border-b border-border px-4 py-3"><div><h2 className="font-semibold">Security Alert Table</h2><p role="status" className="text-xs text-muted-foreground">{loading ? "Loading security alerts..." : summary ? `${total.toLocaleString()} matching alerts - Page ${page} of ${pages}` : `Showing ${visible.length} alerts - Page ${page}`}</p></div></div>
        <div className="max-h-[430px] overflow-auto"><table className="w-full min-w-[900px] text-left text-xs"><thead className="sticky top-0 z-10 bg-card text-muted-foreground"><tr>{["Alert ID", "Alert Title", "Severity", "Threat Category", "Event Time", "Source IP", "Detection Rule", "Status"].map((col) => <th key={col} className="whitespace-nowrap px-3 py-2.5 font-semibold">{col}</th>)}</tr></thead><tbody>
          {visible.map((alert) => <tr key={alert.id} onClick={() => setSelected(alert)} className={`cursor-pointer border-b border-border hover:bg-sky-500/5 ${selected?.id === alert.id ? "bg-sky-500/10" : ""}`}><td className="px-3 py-2.5 font-mono text-sky-300"><button type="button" className="hover:underline" onClick={() => setSelected(alert)}>A-{alert.id}</button></td><td className="px-3 py-2.5 font-medium">{alert.alert_type}</td><td className="px-3 py-2.5"><span className={`rounded-full px-2 py-1 ${severityClass(alert.severity)}`}>{alert.severity}</span></td><td className="px-3 py-2.5">{alert.mitre_tactic || alert.mitre_technique_name || "—"}</td><td className="whitespace-nowrap px-3 py-2.5 text-muted-foreground" title={`Detected ${fmtDate(alert.created_at)}`}>{fmtDate(alert.event_time ?? alert.created_at)}</td><td className="px-3 py-2.5 font-mono">{alert.ip_address || "—"}</td><td className="max-w-[200px] truncate px-3 py-2.5" title={alert.rule_name}>{alert.rule_name}</td><td className="px-3 py-2.5">{statusLabel(alert.status)}</td></tr>)}
          {!loading && !workspace.error && visible.length === 0 && <tr><td colSpan={8} className="px-4 py-12 text-center text-muted-foreground">No alerts match these filters.</td></tr>}
          {loading && <tr><td colSpan={8} className="px-4 py-12 text-center text-muted-foreground">Loading security alerts…</td></tr>}
        </tbody></table></div>
        <footer className="flex justify-end gap-2 border-t border-border px-3 py-2">
          <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous alerts</Button>
          <Button size="sm" variant="outline" disabled={loading || !workspace.data?.has_more} onClick={() => setPage(page + 1)}>Next alerts</Button>
        </footer>
      </section>

      <aside className="space-y-3 rounded-lg border border-border bg-card p-4 2xl:sticky 2xl:top-20 2xl:max-h-[560px] 2xl:overflow-y-auto">
        <div className="flex items-center justify-between"><div><p className="text-xs font-semibold uppercase tracking-wider text-sky-300">Alert Investigation Panel</p><h2 className="mt-1 font-semibold">{selected ? `Alert A-${selected.id}` : "Select an alert"}</h2></div>{selected && <button aria-label="Close selected alert" onClick={() => setSelected(null)} className="text-muted-foreground hover:text-white"><X size={17} /></button>}</div>
        {selected ? <>
          <div className="rounded-md border border-border bg-card p-3"><p className="font-semibold">{selected.alert_type}</p><p className="mt-1 text-xs text-muted-foreground">{selected.rule_name}</p><div className="mt-3 grid grid-cols-2 gap-2 text-xs"><div><p className="text-muted-foreground">Severity</p><span className={`mt-1 inline-block rounded-full px-2 py-1 ${severityClass(selected.severity)}`}>{selected.severity}</span></div><div><p className="text-muted-foreground">Status</p><p className="mt-1">{statusLabel(selected.status)}</p></div><div><p className="text-muted-foreground">Detection time</p><p className="mt-1">{fmtDate(selected.created_at)}</p></div><div><p className="text-muted-foreground">Source IP</p><p className="mt-1 font-mono">{selected.ip_address || "—"}</p></div></div></div>
          {selected.description && <div><h3 className="mb-1 text-xs font-semibold text-muted-foreground">Alert Details</h3><p className="rounded-md border border-border bg-card p-3 text-xs leading-relaxed text-muted-foreground">{selected.description}</p></div>}
          <div><h3 className="mb-1 text-xs font-semibold text-muted-foreground">Related Log</h3><p className="rounded-md border border-border bg-card p-3 text-xs text-muted-foreground">Log record #{selected.log_id}{selected.source_filename ? ` · ${selected.source_filename}` : ""}</p></div>
          {(selected.mitre_technique_id || selected.mitre_tactic) && <div><h3 className="mb-1 text-xs font-semibold text-muted-foreground">Detection Evidence</h3><p className="rounded-md border border-border bg-card p-3 text-xs text-muted-foreground">{selected.mitre_technique_id ? `${selected.mitre_technique_id} · ${selected.mitre_technique_name || "MITRE ATT&CK"}` : selected.mitre_tactic}</p></div>}
          <div className="grid grid-cols-2 gap-2"><Button size="sm" disabled={busy || selected.status === "RESOLVED" || selected.status === "UNDER_INVESTIGATION"} onClick={() => void updateAlert(selected, "investigate")}>Investigate Alert</Button><Button size="sm" variant="outline" disabled={busy || selected.status === "RESOLVED"} onClick={() => void updateAlert(selected, "CONFIRMED_THREAT")}>Confirm Threat</Button><Button size="sm" variant="outline" disabled={busy || selected.status === "RESOLVED"} onClick={() => void updateAlert(selected, "FALSE_POSITIVE")}>False Positive</Button><Button size="sm" variant="outline" disabled={busy || selected.status === "RESOLVED"} onClick={() => void updateAlert(selected, "RESOLVED")}>Mark Resolved</Button></div>
          {error && <div role="alert" className="rounded-md border border-amber-500/25 bg-amber-500/5 p-3 text-xs text-amber-200">{error}<Button size="sm" variant="outline" className="ml-2" disabled={busy} onClick={() => void updateAlert(selected, "investigate")}>Retry AI</Button></div>}
          {advice?.id === selected.id && <div aria-live="polite"><h3 className="mb-1 text-xs font-semibold text-sky-300">AI review recommendations</h3><p className="max-h-40 overflow-y-auto whitespace-pre-wrap rounded-md border border-border bg-card p-3 text-xs text-muted-foreground">{advice.analysis}</p></div>}
          {selected.investigation_reason && <div><h3 className="mb-1 text-xs font-semibold text-sky-300">Investigation Notes</h3><p className="max-h-40 overflow-y-auto whitespace-pre-wrap rounded-md border border-border bg-card p-3 text-xs text-muted-foreground">{selected.investigation_reason}</p></div>}
        </> : <p className="rounded-md border border-dashed border-border p-5 text-sm text-muted-foreground">Choose an alert in the table to inspect its evidence and take action.</p>}
      </aside>
    </div>

    <ThreatMonitoring summary={summary} loading={!summary && !monitoring.error} error={Boolean(monitoring.error)} onSelectIp={drillIntoIp} />
  </main>;
}

const ThreatMonitoring = memo(function ThreatMonitoring({ summary, loading, error, onSelectIp }: {
  summary?: Summary; loading: boolean; error: boolean; onSelectIp: (ip: string) => void;
}) {
  const chart = useChartTheme();
  const { timeline, severityData, categoryData, ipData } = useMemo(() => ({
    timeline: (summary?.timeline ?? []).map((point) => ({ day: bucketLabel(point), tooltipLabel: bucketLabel(point, true), Alerts: point.count })),
    severityData: (summary?.severity ?? []).map(({ name, count }) => ({ name: name.toUpperCase(), value: count })),
    categoryData: (summary?.categories ?? []).map(({ name, count }) => ({ name, Alerts: count })),
    ipData: (summary?.sources ?? []).map((source) => ({ ...source, Alerts: source.count, tooltipLabel:
      `${source.ip} · ${Object.entries(source.severities).map(([level, count]) => `${level} ${count}`).join(", ")} · ${Object.keys(source.threats).join(", ")}` })),
  }), [summary]);

  return (
    <section className="space-y-3"><div><h2 className="text-lg font-semibold">Threat Monitoring</h2><p className="text-xs text-muted-foreground">Charts cover all matching alerts. The timeline uses event time when recorded, otherwise detection time.</p></div><div className="grid gap-3 lg:grid-cols-2 2xl:grid-cols-4">
      <div className="rounded-lg border border-border bg-card p-3"><h3 className="mb-2 text-sm font-medium">Threat Activity Timeline</h3><ChartAvailability empty={!timeline.length} error={error} loading={loading} emptyMessage="No activity in this range. Select All Time to check older alerts."><ResponsiveContainer width="100%" height="100%"><AreaPlot data={timeline}>{chartGradients(chart.id + "-timeline", [CHART_COLORS.red])}<CartesianGrid {...CHART_GRID} vertical={false} /><XAxis dataKey="day" tick={{ ...CHART_AXIS, fontSize: 10 }} axisLine={false} tickLine={false} /><YAxis allowDecimals={false} tick={{ ...CHART_AXIS, fontSize: 10 }} axisLine={false} tickLine={false} /><Area dataKey="Alerts" {...chartArea(chart.id + "-timeline", CHART_COLORS.red)} isAnimationActive={false} /></AreaPlot></ResponsiveContainer></ChartAvailability></div>
      <div className="rounded-lg border border-border bg-card p-3"><h3 className="mb-2 text-sm font-medium">Alerts by Severity</h3><ChartAvailability empty={!severityData.length} error={error} loading={loading}><ResponsiveContainer width="100%" height="100%"><PieChart>{chartGradients(chart.id + "-severity", Object.values(CHART_SEVERITY), "radial")}<Pie data={severityData} dataKey="value" nameKey="name" outerRadius={56} label={{ ...CHART_AXIS, fontSize: 10 }} isAnimationActive={false}>{severityData.map((entry) => <Cell key={entry.name} {...chartPaint(chart.id + "-severity", severityColor(entry.name))} />)}</Pie><Tooltip {...CHART_TOOLTIP} isAnimationActive={false} /></PieChart></ResponsiveContainer></ChartAvailability></div>
      <div className="rounded-lg border border-border bg-card p-3"><h3 className="mb-2 text-sm font-medium">Alerts by Threat Category</h3><ChartAvailability empty={!categoryData.length} error={error} loading={loading}><ResponsiveContainer width="100%" height="100%"><BarPlot data={categoryData}>{chartGradients(chart.id + "-category", [CHART_COLORS.orange], "bar")}<CartesianGrid {...CHART_GRID} vertical={false} /><XAxis dataKey="name" tick={{ ...CHART_AXIS, fontSize: 9 }} axisLine={false} tickLine={false} /><YAxis allowDecimals={false} tick={{ ...CHART_AXIS, fontSize: 10 }} axisLine={false} tickLine={false} /><Bar activeBar={CHART_ACTIVE_BAR} dataKey="Alerts" radius={[3, 3, 0, 0]} {...chartPaint(chart.id + "-category", CHART_COLORS.orange)} isAnimationActive={false} /></BarPlot></ResponsiveContainer></ChartAvailability></div>
      <div className="rounded-lg border border-border bg-card p-3"><h3 className="mb-2 text-sm font-medium">Top Source IP Addresses</h3><ChartAvailability empty={!ipData.length} error={error} loading={loading} emptyMessage="No source IPs were recorded for matching alerts."><ResponsiveContainer width="100%" height="100%"><BarPlot data={ipData} layout="vertical" margin={{ left: 5, right: 12 }}>{chartGradients(chart.id + "-sources", [CHART_COLORS.blue], "horizontal")}<CartesianGrid {...CHART_GRID} horizontal={false} /><XAxis type="number" allowDecimals={false} tick={{ ...CHART_AXIS, fontSize: 10 }} axisLine={false} tickLine={false} /><YAxis type="category" dataKey="ip" tickFormatter={(ip: string) => ip.length > 17 ? ip.slice(0, 15) + "…" : ip} width={96} tick={{ ...CHART_AXIS, fontSize: 9 }} axisLine={false} tickLine={false} /><Bar activeBar={CHART_ACTIVE_BAR} dataKey="Alerts" radius={[0, 3, 3, 0]} {...chartPaint(chart.id + "-sources", CHART_COLORS.blue)} isAnimationActive={false} /></BarPlot></ResponsiveContainer></ChartAvailability>
        {ipData.length > 0 && <ul className="mt-2 space-y-1 text-xs">{ipData.map((source) => <li key={source.ip} className="min-w-0">
          <button type="button" className="break-all text-left font-mono text-sky-300 hover:underline"
            aria-label={`View alert history for ${source.ip}`} onClick={() => onSelectIp(source.ip)}>{source.ip}</button>
          <span className="ml-2 text-muted-foreground">{source.count} alerts</span>
          <p className="truncate text-muted-foreground" title={source.tooltipLabel}>{Object.keys(source.severities).join(", ")} · {Object.keys(source.threats).join(", ")}</p>
        </li>)}</ul>}
      </div>
    </div></section>
  );
});
