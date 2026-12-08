import { AreaPlot, BarPlot, CHART_ACTIVE_BAR } from "@/components/ui/ChartPlot";
import { CHART_AXIS, CHART_GRID, CHART_COLORS, CHART_TOOLTIP, CHART_SEVERITY, chartArea, chartGradients, chartPaint, severityColor, useChartTheme } from "@/components/ui/chartTheme";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Activity, AlertTriangle, CheckCircle2, Clock3, Search, ShieldAlert, X } from "lucide-react";
import {
  Area, Bar, CartesianGrid, Cell, Pie, PieChart,
  ResponsiveContainer, Tooltip, XAxis, YAxis,
} from "recharts";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import { alertsApi } from "@/api/alertsApi";
import type { Alert, AlertStatus } from "@/types/alert.types";

type AlertsPayload = { total: number; alerts: Alert[] };
type WindowFilter = "24h" | "7d" | "all";
const severityClass = (severity: string) => {
  const level = severity.toUpperCase();
  return level === "CRITICAL" ? "bg-rose-500/15 text-rose-300" : level === "HIGH" ? "bg-orange-500/15 text-orange-300" : level === "MEDIUM" ? "bg-amber-400/15 text-amber-300" : "bg-sky-500/15 text-sky-300";
};
const statusLabel = (status: AlertStatus) => status.replace(/_/g, " ").toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
const fmtDate = (value?: string | null) => value ? new Date(value).toLocaleString() : "—";

function ChartAvailability({ empty, error, children }: { empty: boolean; error: boolean; children: React.ReactNode }) {
  if (error) return <div className="grid h-36 place-items-center text-xs text-amber-300">Alert data unavailable.</div>;
  if (empty) return <div className="grid h-36 place-items-center text-xs text-muted-foreground">No alert data available.</div>;
  return <div className="h-36">{children}</div>;
}

export default function AdminSecurityAlerts() {
  const chart = useChartTheme();
  const [alerts, setAlerts] = useState<Alert[]>([]);
  const [total, setTotal] = useState(0);
  const [advice, setAdvice] = useState<{ id: number; analysis: string } | null>(null);
  const [selected, setSelected] = useState<Alert | null>(null);
  const [search, setSearch] = useState("");
  const [severity, setSeverity] = useState("all");
  const [status, setStatus] = useState("all");
  const [dateWindow, setDateWindow] = useState<WindowFilter>("24h");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    try {
      const response = await api.get<AlertsPayload>("/alerts/admin", { params: { limit: 500 } });
      setAlerts(response.data.alerts);
      setTotal(response.data.total);
      setSelected((current) => current ? response.data.alerts.find((a) => a.id === current.id) ?? null : null);
      setError("");
    } catch (err) {
      setAlerts([]);
      setTotal(0);
      setSelected(null);
      const detail = (err as { response?: { data?: { detail?: string } } }).response?.data?.detail;
      setError(typeof detail === "string" ? detail : "Security alerts could not be loaded. Check your connection and try again.");
    } finally { setLoading(false); }
  }, []);

  useEffect(() => { void load(); const timer = window.setInterval(() => void load(), 30000); return () => window.clearInterval(timer); }, [load]);
  useEffect(() => {
    if (selected?.status !== "UNDER_INVESTIGATION" || selected.investigation_reason) return;
    const timer = window.setInterval(() => void load(), 3000);
    return () => window.clearInterval(timer);
  }, [selected?.id, selected?.status, selected?.investigation_reason, load]);

  const visible = useMemo(() => {
    const cutoff = dateWindow === "24h" ? Date.now() - 86400000 : dateWindow === "7d" ? Date.now() - 7 * 86400000 : 0;
    const term = search.trim().toLowerCase();
    return alerts.filter((alert) => {
      const date = new Date(alert.created_at).getTime();
      if (dateWindow !== "all" && (!Number.isFinite(date) || date < cutoff)) return false;
      if (severity !== "all" && alert.severity.toUpperCase() !== severity) return false;
      if (status !== "all" && alert.status !== status) return false;
      if (!term) return true;
      return [alert.id, alert.alert_type, alert.rule_name, alert.severity, alert.status, alert.ip_address, alert.description, alert.mitre_technique_name]
        .filter(Boolean).some((value) => String(value).toLowerCase().includes(term));
    });
  }, [alerts, dateWindow, search, severity, status]);

  const critical = alerts.filter((a) => a.severity.toUpperCase() === "CRITICAL").length;
  const high = alerts.filter((a) => a.severity.toUpperCase() === "HIGH").length;
  const unresolved = alerts.filter((a) => a.status !== "RESOLVED").length;
  const resolved = alerts.filter((a) => a.status === "RESOLVED").length;

  const timeline = useMemo(() => {
    const days = Array.from({ length: 7 }, (_, i) => {
      const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - (6 - i));
      return { date: d, key: d.toLocaleDateString(), day: d.toLocaleDateString(undefined, { weekday: "short" }), Alerts: 0 };
    });
    for (const alert of alerts) {
      const day = new Date(alert.created_at).toLocaleDateString();
      const point = days.find((item) => item.key === day);
      if (point) point.Alerts += 1;
    }
    return days;
  }, [alerts]);
  const severityData = useMemo(() => ["CRITICAL", "HIGH", "MEDIUM", "LOW"].map((name) => ({ name, value: alerts.filter((a) => a.severity.toUpperCase() === name).length })).filter((x) => x.value), [alerts]);
  const categoryData = useMemo(() => {
    const counts = new Map<string, number>();
    alerts.forEach((a) => { const name = a.mitre_tactic || a.alert_type || "Other"; counts.set(name, (counts.get(name) ?? 0) + 1); });
    return [...counts].map(([name, Alerts]) => ({ name: name.length > 18 ? `${name.slice(0, 17)}…` : name, Alerts })).sort((a, b) => b.Alerts - a.Alerts).slice(0, 6);
  }, [alerts]);
  const ipData = useMemo(() => {
    const counts = new Map<string, number>();
    alerts.forEach((a) => { if (a.ip_address) counts.set(a.ip_address, (counts.get(a.ip_address) ?? 0) + 1); });
    return [...counts].map(([ip, Alerts]) => ({ ip, Alerts })).sort((a, b) => b.Alerts - a.Alerts).slice(0, 5);
  }, [alerts]);

  async function updateAlert(alert: Alert, action: "investigate" | AlertStatus) {
    setBusy(true); setError("");
    try {
      if (action === "investigate") {
        const result = await alertsApi.investigateAlert(String(alert.id));
        setAdvice({ id: alert.id, analysis: result.analysis });
        return;
      }
      const updated = await alertsApi.updateAlertStatus(String(alert.id), action);
      setAlerts((current) => current.map((item) => item.id === updated.id ? updated : item)); setSelected(updated);
    } catch (err) {
      const detail = (err as { response?: { data?: { detail?: string } } }).response?.data?.detail;
      setError(typeof detail === "string" ? detail : "The alert action could not be completed.");
    } finally { setBusy(false); }
  }

  const cards = [
    { label: "Total Alerts", value: loading ? "—" : total, icon: Activity, color: "text-sky-300" },
    { label: "Critical Alerts", value: critical, icon: AlertTriangle, color: "text-rose-300" },
    { label: "High-Severity Alerts", value: high, icon: ShieldAlert, color: "text-orange-300" },
    { label: "Unresolved Alerts", value: unresolved, icon: Clock3, color: "text-blue-300" },
    { label: "Resolved Alerts", value: resolved, icon: CheckCircle2, color: "text-emerald-300" },
  ];

  return <main className="w-full min-w-0 space-y-4 border border-transparent p-3 text-foreground sm:p-5">
    <header className="flex flex-wrap items-end justify-between gap-3"><div><p className="text-xs font-semibold uppercase tracking-[.2em] text-sky-300">Admin Portal</p><h1 className="mt-1 text-2xl font-bold">Security Alerts</h1><p className="text-sm text-muted-foreground">Monitor detections, review evidence, and manage investigations.</p></div><Button variant="outline" onClick={() => { setLoading(true); void load(); }} className="border-border bg-card text-foreground">Refresh</Button></header>
    {error && <div role="alert" className="flex items-center justify-between rounded-lg border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm text-rose-200">{error}<button aria-label="Dismiss error" onClick={() => setError("")}><X size={16} /></button></div>}
    <section className="grid gap-2 sm:grid-cols-2 xl:grid-cols-5">{cards.map(({ label, value, icon: Icon, color }) => <div key={label} className="flex min-h-[82px] items-center justify-between rounded-lg border border-border bg-card px-4 py-3"><div><p className="text-xs text-muted-foreground">{label}</p><p className={`mt-1 text-2xl font-bold ${color}`}>{value}</p></div><Icon className={color} size={23} /></div>)}</section>

    <section className="rounded-lg border border-border bg-card p-3">
      <h2 className="mb-2 text-sm font-semibold">Alert Filters</h2><div className="grid gap-2 lg:grid-cols-[minmax(220px,1fr)_140px_170px_145px]">
        <label className="relative"><Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" /><input aria-label="Global search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search alerts, IPs, or rules" className="w-full rounded-md border border-border bg-card py-2 pl-9 pr-3 text-sm outline-none focus:border-sky-500" /></label>
        <select aria-label="Severity" value={severity} onChange={(e) => setSeverity(e.target.value)} className="rounded-md border border-border bg-card px-3 py-2 text-sm"><option value="all">All severity</option><option>CRITICAL</option><option>HIGH</option><option>MEDIUM</option><option>LOW</option></select>
        <select aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value)} className="rounded-md border border-border bg-card px-3 py-2 text-sm"><option value="all">All statuses</option><option value="NEW">New</option><option value="UNDER_INVESTIGATION">Investigating</option><option value="CONFIRMED_THREAT">Confirmed threat</option><option value="FALSE_POSITIVE">False positive</option><option value="RESOLVED">Resolved</option></select>
        <select aria-label="Date range" value={dateWindow} onChange={(e) => setDateWindow(e.target.value as WindowFilter)} className="rounded-md border border-border bg-card px-3 py-2 text-sm"><option value="24h">Last 24 hours</option><option value="7d">Last 7 days</option><option value="all">All time</option></select>
      </div>
    </section>

    <div className="grid gap-4 2xl:grid-cols-[minmax(0,1fr)_330px]">
      <section className="min-w-0 overflow-hidden rounded-lg border border-border bg-card">
        <div className="flex items-center justify-between border-b border-border px-4 py-3"><div><h2 className="font-semibold">Security Alert Table</h2><p className="text-xs text-muted-foreground">Showing {visible.length} of {total} alerts loaded from the service</p></div></div>
        <div className="max-h-[430px] overflow-auto"><table className="w-full min-w-[900px] text-left text-xs"><thead className="sticky top-0 z-10 bg-card text-muted-foreground"><tr>{["Alert ID", "Alert Title", "Severity", "Threat Category", "Detection Time", "Source IP", "Detection Rule", "Status"].map((col) => <th key={col} className="whitespace-nowrap px-3 py-2.5 font-semibold">{col}</th>)}</tr></thead><tbody>
          {visible.map((alert) => <tr key={alert.id} onClick={() => setSelected(alert)} className={`cursor-pointer border-b border-border hover:bg-sky-500/5 ${selected?.id === alert.id ? "bg-sky-500/10" : ""}`}><td className="px-3 py-2.5 font-mono text-sky-300">A-{alert.id}</td><td className="px-3 py-2.5 font-medium">{alert.alert_type}</td><td className="px-3 py-2.5"><span className={`rounded-full px-2 py-1 ${severityClass(alert.severity)}`}>{alert.severity}</span></td><td className="px-3 py-2.5">{alert.mitre_tactic || alert.mitre_technique_name || "—"}</td><td className="whitespace-nowrap px-3 py-2.5 text-muted-foreground">{fmtDate(alert.created_at)}</td><td className="px-3 py-2.5 font-mono">{alert.ip_address || "—"}</td><td className="max-w-[200px] truncate px-3 py-2.5" title={alert.rule_name}>{alert.rule_name}</td><td className="px-3 py-2.5">{statusLabel(alert.status)}</td></tr>)}
          {!loading && visible.length === 0 && <tr><td colSpan={8} className="px-4 py-12 text-center text-muted-foreground">No alerts match these filters.</td></tr>}
          {loading && <tr><td colSpan={8} className="px-4 py-12 text-center text-muted-foreground">Loading security alerts…</td></tr>}
        </tbody></table></div>
      </section>

      <aside className="space-y-3 rounded-lg border border-border bg-card p-4 2xl:sticky 2xl:top-20 2xl:max-h-[560px] 2xl:overflow-y-auto">
        <div className="flex items-center justify-between"><div><p className="text-xs font-semibold uppercase tracking-wider text-sky-300">Alert Investigation Panel</p><h2 className="mt-1 font-semibold">{selected ? `Alert A-${selected.id}` : "Select an alert"}</h2></div>{selected && <button aria-label="Close selected alert" onClick={() => setSelected(null)} className="text-muted-foreground hover:text-white"><X size={17} /></button>}</div>
        {selected ? <>
          <div className="rounded-md border border-border bg-card p-3"><p className="font-semibold">{selected.alert_type}</p><p className="mt-1 text-xs text-muted-foreground">{selected.rule_name}</p><div className="mt-3 grid grid-cols-2 gap-2 text-xs"><div><p className="text-muted-foreground">Severity</p><span className={`mt-1 inline-block rounded-full px-2 py-1 ${severityClass(selected.severity)}`}>{selected.severity}</span></div><div><p className="text-muted-foreground">Status</p><p className="mt-1">{statusLabel(selected.status)}</p></div><div><p className="text-muted-foreground">Detection time</p><p className="mt-1">{fmtDate(selected.created_at)}</p></div><div><p className="text-muted-foreground">Source IP</p><p className="mt-1 font-mono">{selected.ip_address || "—"}</p></div></div></div>
          {selected.description && <div><h3 className="mb-1 text-xs font-semibold text-muted-foreground">Alert Details</h3><p className="rounded-md border border-border bg-card p-3 text-xs leading-relaxed text-muted-foreground">{selected.description}</p></div>}
          <div><h3 className="mb-1 text-xs font-semibold text-muted-foreground">Related Log</h3><p className="rounded-md border border-border bg-card p-3 text-xs text-muted-foreground">Log record #{selected.log_id}{selected.source_filename ? ` · ${selected.source_filename}` : ""}</p></div>
          {(selected.mitre_technique_id || selected.mitre_tactic) && <div><h3 className="mb-1 text-xs font-semibold text-muted-foreground">Detection Evidence</h3><p className="rounded-md border border-border bg-card p-3 text-xs text-muted-foreground">{selected.mitre_technique_id ? `${selected.mitre_technique_id} · ${selected.mitre_technique_name || "MITRE ATT&CK"}` : selected.mitre_tactic}</p></div>}
          <div className="grid grid-cols-2 gap-2"><Button size="sm" disabled={busy || selected.status === "RESOLVED" || selected.status === "UNDER_INVESTIGATION"} onClick={() => void updateAlert(selected, "investigate")}>Investigate Alert</Button><Button size="sm" variant="outline" disabled={busy || selected.status === "RESOLVED"} onClick={() => void updateAlert(selected, "CONFIRMED_THREAT")}>Confirm Threat</Button><Button size="sm" variant="outline" disabled={busy || selected.status === "RESOLVED"} onClick={() => void updateAlert(selected, "FALSE_POSITIVE")}>False Positive</Button><Button size="sm" variant="outline" disabled={busy || selected.status === "RESOLVED"} onClick={() => void updateAlert(selected, "RESOLVED")}>Mark Resolved</Button></div>
          {advice?.id === selected.id && <div aria-live="polite"><h3 className="mb-1 text-xs font-semibold text-sky-300">AI review recommendations</h3><p className="max-h-40 overflow-y-auto whitespace-pre-wrap rounded-md border border-border bg-card p-3 text-xs text-muted-foreground">{advice.analysis}</p></div>}
          {selected.investigation_reason && <div><h3 className="mb-1 text-xs font-semibold text-sky-300">Investigation Notes</h3><p className="max-h-40 overflow-y-auto whitespace-pre-wrap rounded-md border border-border bg-card p-3 text-xs text-muted-foreground">{selected.investigation_reason}</p></div>}
        </> : <p className="rounded-md border border-dashed border-border p-5 text-sm text-muted-foreground">Choose an alert in the table to inspect its evidence and take action.</p>}
      </aside>
    </div>

    <section className="space-y-3"><div><h2 className="text-lg font-semibold">Threat Monitoring</h2><p className="text-xs text-muted-foreground">Charts are calculated from the loaded alert records.</p></div><div className="grid gap-3 lg:grid-cols-2 2xl:grid-cols-4">
      <div className="rounded-lg border border-border bg-card p-3"><h3 className="mb-2 text-sm font-medium">Threat Activity Timeline</h3>{error ? <div className="grid h-36 place-items-center text-xs text-amber-300">Alert data unavailable.</div> : !alerts.length ? <div className="grid h-36 place-items-center text-xs text-muted-foreground">No alert trend data available.</div> : <div className="h-36"><ResponsiveContainer width="100%" height="100%"><AreaPlot data={timeline}>{chartGradients(chart.id + "-timeline", [CHART_COLORS.red])}<CartesianGrid {...CHART_GRID} vertical={false} /><XAxis dataKey="day" tick={{ ...CHART_AXIS, fontSize: 10 }} axisLine={false} tickLine={false} /><YAxis allowDecimals={false} tick={{ ...CHART_AXIS, fontSize: 10 }} axisLine={false} tickLine={false} /><Area dataKey="Alerts" {...chartArea(chart.id + "-timeline", CHART_COLORS.red)} {...chart.animation} /></AreaPlot></ResponsiveContainer></div>}</div>
      <div className="rounded-lg border border-border bg-card p-3"><h3 className="mb-2 text-sm font-medium">Alerts by Severity</h3><ChartAvailability empty={!severityData.length} error={!!error}><ResponsiveContainer width="100%" height="100%"><PieChart>{chartGradients(chart.id + "-severity", Object.values(CHART_SEVERITY), "radial")}<Pie data={severityData} dataKey="value" nameKey="name" outerRadius={56} label={{ ...CHART_AXIS, fontSize: 10 }} {...chart.animation}>{severityData.map((entry) => <Cell key={entry.name} {...chartPaint(chart.id + "-severity", severityColor(entry.name))} />)}</Pie><Tooltip {...CHART_TOOLTIP} /></PieChart></ResponsiveContainer></ChartAvailability></div>
      <div className="rounded-lg border border-border bg-card p-3"><h3 className="mb-2 text-sm font-medium">Alerts by Threat Category</h3><ChartAvailability empty={!categoryData.length} error={!!error}><ResponsiveContainer width="100%" height="100%"><BarPlot data={categoryData}>{chartGradients(chart.id + "-category", [CHART_COLORS.orange], "bar")}<CartesianGrid {...CHART_GRID} vertical={false} /><XAxis dataKey="name" tick={{ ...CHART_AXIS, fontSize: 9 }} axisLine={false} tickLine={false} /><YAxis allowDecimals={false} tick={{ ...CHART_AXIS, fontSize: 10 }} axisLine={false} tickLine={false} /><Bar activeBar={CHART_ACTIVE_BAR} dataKey="Alerts" radius={[3, 3, 0, 0]} {...chartPaint(chart.id + "-category", CHART_COLORS.orange)} {...chart.animation} /></BarPlot></ResponsiveContainer></ChartAvailability></div>
      <div className="rounded-lg border border-border bg-card p-3"><h3 className="mb-2 text-sm font-medium">Top Source IP Addresses</h3><ChartAvailability empty={!ipData.length} error={!!error}><ResponsiveContainer width="100%" height="100%"><BarPlot data={ipData} layout="vertical" margin={{ left: 5, right: 12 }}>{chartGradients(chart.id + "-sources", [CHART_COLORS.blue], "horizontal")}<CartesianGrid {...CHART_GRID} horizontal={false} /><XAxis type="number" allowDecimals={false} tick={{ ...CHART_AXIS, fontSize: 10 }} axisLine={false} tickLine={false} /><YAxis type="category" dataKey="ip" width={96} tick={{ ...CHART_AXIS, fontSize: 9 }} axisLine={false} tickLine={false} /><Bar activeBar={CHART_ACTIVE_BAR} dataKey="Alerts" radius={[0, 3, 3, 0]} {...chartPaint(chart.id + "-sources", CHART_COLORS.blue)} {...chart.animation} /></BarPlot></ResponsiveContainer></ChartAvailability></div>
    </div></section>
  </main>;
}
