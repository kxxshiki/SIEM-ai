import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { Activity, Bell, BrainCircuit, FileText, RefreshCw, ShieldAlert, ShieldCheck, Upload } from "lucide-react";
import { Area, AreaChart, CartesianGrid, Cell, Pie, PieChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { api } from "@/lib/api";
import { useCachedQuery } from "@/lib/queryCache";
import { parseServerDate } from "@/lib/utils";
import type { Alert, DashboardSummary } from "@/types";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";

const COLORS: Record<string, string> = { critical: "#ef4444", high: "#f97316", medium: "#eab308", low: "#22c55e" };
const tooltipStyle = { background: "hsl(var(--card))", border: "1px solid hsl(var(--border))", borderRadius: 8 };

function Panel({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return <Card className="border-slate-700/70 bg-slate-950/70 text-slate-100"><CardHeader className="flex flex-row items-center justify-between space-y-0 pb-3"><CardTitle className="text-sm font-semibold">{title}</CardTitle>{action}</CardHeader><CardContent>{children}</CardContent></Card>;
}

function Metric({ title, value, icon: Icon, tone }: { title: string; value: number | string; icon: typeof Activity; tone: string }) {
  const tones: Record<string, string> = { sky: "border-sky-500/40 bg-sky-500/15 text-sky-400", rose: "border-rose-500/40 bg-rose-500/15 text-rose-400", amber: "border-amber-500/40 bg-amber-500/15 text-amber-400", emerald: "border-emerald-500/40 bg-emerald-500/15 text-emerald-400" };
  const classes = tones[tone] ?? "border-slate-700 bg-slate-800 text-slate-300";
  return <Card className={`bg-slate-950/75 text-slate-100 ${classes.split(" ")[0]}`}><CardContent className="flex items-center gap-4 p-4"><span className={`grid h-11 w-11 place-items-center rounded-xl ${classes.split(" ").slice(1).join(" ")}`}><Icon size={22} /></span><div><p className="text-xs text-slate-400">{title}</p><p className="mt-1 text-2xl font-bold">{typeof value === "number" ? value.toLocaleString() : value}</p></div></CardContent></Card>;
}

export default function AdminDashboard({ role }: { role: "admin" | "analyst" }) {
  const { data, error, mutate } = useCachedQuery<DashboardSummary>("admin-dashboard-summary", () => api.get<DashboardSummary>("/dashboard/summary", { params: { days: 7 } }).then((r) => r.data), { pollMs: 15000 });
  const [alerts, setAlerts] = useState<Alert[]>([]);
  const [alertsError, setAlertsError] = useState(false);
  const [busy, setBusy] = useState(false);
  const loadAlerts = () => api.get<{ alerts: Alert[] }>("/alerts", { params: { limit: 100 } }).then((r) => { setAlerts(r.data.alerts); setAlertsError(false); }).catch(() => setAlertsError(true));
  useEffect(() => { void loadAlerts(); }, []);
  const refreshAll = async () => {
    setBusy(true);
    try {
      const result = await api.get<DashboardSummary>("/dashboard/summary", { params: { refresh: true, days: 7 } });
      mutate(() => result.data);
      await loadAlerts();
    } finally { setBusy(false); }
  };
  const severity = useMemo(() => data?.severity_breakdown ?? [], [data]);
  const mitre = useMemo(() => {
    const counts = new Map<string, { tactic: string; technique: string; count: number }>();
    alerts.forEach((a) => {
      if (!a.mitre_technique_id) return;
      const key = `${a.mitre_technique_id}:${a.mitre_technique_name ?? ""}`;
      const item = counts.get(key) ?? { tactic: a.mitre_tactic || "Unspecified", technique: `${a.mitre_technique_id} · ${a.mitre_technique_name || "Technique"}`, count: 0 };
      item.count += 1;
      counts.set(key, item);
    });
    return Array.from(counts.values()).slice(0, 5);
  }, [alerts]);
  const pendingCount = data?.active_alerts ?? 0;
  const panelName = role === "admin" ? "Admin" : "Analyst";

  return <div className="min-h-[calc(100vh-3.5rem)] space-y-5 rounded-2xl bg-[#080b16] p-4 text-slate-100 sm:p-6">
    <header className="flex flex-wrap items-center justify-between gap-3"><div><p className="text-xs font-bold uppercase tracking-[.22em] text-violet-300">AI-SIEM · {panelName} Panel</p><h1 className="mt-1 text-2xl font-bold">{panelName} Dashboard</h1><p className="text-sm text-slate-400">Monitor security events across your infrastructure.</p></div><div className="flex items-center gap-3 text-xs text-slate-400"><span>{data ? `Updated ${parseServerDate(data.generated_at).toLocaleTimeString()}` : "Connecting…"}</span><Button variant="outline" size="sm" onClick={() => void refreshAll()} disabled={busy}><RefreshCw size={14} className={busy ? "animate-spin" : ""} /> Refresh</Button></div></header>
    {(error || alertsError) && <div role="alert" className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-sm text-amber-200">{error ? "Dashboard statistics could not be loaded. Values are unavailable until the backend responds." : "Alert data could not be loaded. Check the backend connection and retry."}</div>}
    <section className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4"><Metric title="Total Logs" value={error ? "—" : data?.total_logs ?? 0} icon={FileText} tone="sky" /><Metric title="Threats Detected" value={error ? "—" : data?.total_alerts ?? 0} icon={ShieldAlert} tone="rose" /><Metric title="Pending Alerts" value={error ? "—" : pendingCount} icon={Bell} tone="amber" /><Metric title="Confirmed Threats" value={error ? "—" : data?.confirmed_threats ?? 0} icon={ShieldCheck} tone="emerald" /></section>
    <section className="grid gap-4 xl:grid-cols-2">
      <Panel title="Threat Severity Distribution">{error || alertsError ? <div className="grid min-h-[230px] place-items-center text-sm text-amber-300">Severity data unavailable while the backend is unreachable.</div> : severity.length ? <div className="grid min-h-[230px] grid-cols-1 items-center sm:grid-cols-2"><div className="h-[220px]"><ResponsiveContainer width="100%" height="100%"><PieChart><Pie data={severity} dataKey="count" nameKey="name" innerRadius={55} outerRadius={85} paddingAngle={3}>{severity.map((s) => <Cell key={s.name} fill={COLORS[s.name.toLowerCase()] ?? "#8b5cf6"} />)}</Pie><Tooltip contentStyle={tooltipStyle} /></PieChart></ResponsiveContainer></div><ul className="space-y-3 text-sm">{severity.map((s) => <li key={s.name} className="flex justify-between gap-3"><span className="flex items-center gap-2"><i className="h-2.5 w-2.5 rounded-sm" style={{ background: COLORS[s.name.toLowerCase()] ?? "#8b5cf6" }} />{s.name}</span><b>{s.count}</b></li>)}</ul></div> : <div className="grid min-h-[230px] place-items-center text-sm text-slate-400">No alert data available.</div>}</Panel>
      <Panel title="Threat Trend · Last 7 Days">{error ? <div className="grid h-[230px] place-items-center text-sm text-amber-300">Trend data unavailable while the backend is unreachable.</div> : data?.threat_trend.some((point) => point.count > 0) ? <div className="h-[230px]"><ResponsiveContainer width="100%" height="100%"><AreaChart data={data.threat_trend}><defs><linearGradient id="adminTrend" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor="#a855f7" stopOpacity={0.55} /><stop offset="100%" stopColor="#a855f7" stopOpacity={0.02} /></linearGradient></defs><CartesianGrid stroke="rgba(148,163,184,.15)" vertical={false} /><XAxis dataKey="date" tick={{ fill: "#94a3b8", fontSize: 11 }} tickFormatter={(d: string) => d.slice(5)} /><YAxis allowDecimals={false} tick={{ fill: "#94a3b8", fontSize: 11 }} /><Tooltip contentStyle={tooltipStyle} /><Area type="monotone" dataKey="count" name="Alerts" stroke="#a855f7" fill="url(#adminTrend)" strokeWidth={2} /></AreaChart></ResponsiveContainer></div> : <div className="grid h-[230px] place-items-center text-sm text-slate-400">No alert trend data available.</div>}</Panel>
    </section>
    <section className="grid gap-4 xl:grid-cols-5"><Panel title="Recent Severity Alerts" action={<Link to="/alerts" className="text-xs text-violet-300">View all →</Link>}><div className="overflow-x-auto"><table className="w-full min-w-[540px] text-left text-xs"><thead className="text-slate-400"><tr><th className="pb-2">Time</th><th className="pb-2">Alert / Event</th><th className="pb-2">Severity</th><th className="pb-2">Status</th></tr></thead><tbody>{alerts.slice(0, 5).map((a) => <tr key={a.id} className="border-t border-slate-800"><td className="py-2 pr-3 text-slate-400">{parseServerDate(a.created_at).toLocaleString()}</td><td className="py-2 pr-3">{a.alert_type}</td><td className="py-2 pr-3 capitalize"><span className="rounded-full px-2 py-1" style={{ color: COLORS[a.severity.toLowerCase()] ?? "#cbd5e1", background: `${COLORS[a.severity.toLowerCase()] ?? "#64748b"}20` }}>{a.severity}</span></td><td className="py-2">{a.status.replace(/_/g, " ")}</td></tr>)}</tbody></table>{!alerts.length && <p className="py-6 text-center text-sm text-slate-400">No alerts available</p>}</div></Panel>
      <div className="xl:col-span-2"><Panel title="MITRE ATT&CK · Recent Detections"><div className="overflow-x-auto"><table className="w-full min-w-[420px] text-left text-xs"><thead className="text-slate-400"><tr><th className="pb-2">Tactic</th><th className="pb-2">Technique</th><th className="pb-2">Count</th></tr></thead><tbody>{mitre.map((m) => <tr key={m.technique} className="border-t border-slate-800"><td className="py-2 pr-2">{m.tactic}</td><td className="py-2 pr-2">{m.technique}</td><td className="py-2">{m.count}</td></tr>)}</tbody></table>{!mitre.length && <p className="py-6 text-center text-sm text-slate-400">No MITRE-tagged alerts yet</p>}</div></Panel></div>
    </section>
    <section className="grid gap-4 lg:grid-cols-3"><Panel title="System Status"><ul className="space-y-3 text-sm">{[["Backend API", data ? "Online" : "Unknown"], ["Database", data ? "Responding" : "Unknown"], ["AI Service", "Not reported"]].map(([name, status]) => <li key={name} className="flex items-center justify-between border-b border-slate-800 pb-2 last:border-0"><span>{name}</span><span className="flex items-center gap-2 text-slate-300"><i className={`h-2 w-2 rounded-full ${status === "Online" || status === "Responding" ? "bg-emerald-400" : "bg-slate-500"}`} />{status}</span></li>)}</ul><p className="mt-2 text-[11px] text-slate-500">Database status reflects successful dashboard queries. AI health is not exposed by the current API.</p></Panel><div className="lg:col-span-2"><Panel title="Quick Actions"><div className="grid grid-cols-2 gap-2 sm:grid-cols-4"><Link to="/upload-logs" className="rounded-lg border border-violet-500/30 bg-violet-500/10 p-3 text-center text-sm hover:bg-violet-500/20"><Upload className="mx-auto mb-2 text-violet-300" size={20} />Upload Logs</Link><Link to="/alerts" className="rounded-lg border border-sky-500/30 bg-sky-500/10 p-3 text-center text-sm hover:bg-sky-500/20"><BrainCircuit className="mx-auto mb-2 text-sky-300" size={20} />Review Alerts</Link><Link to="/admin/approvals" className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-3 text-center text-sm hover:bg-emerald-500/20"><ShieldCheck className="mx-auto mb-2 text-emerald-300" size={20} />Approvals</Link><Link to="/reports" className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-center text-sm hover:bg-amber-500/20"><Activity className="mx-auto mb-2 text-amber-300" size={20} />Reports</Link></div></Panel></div></section>
  </div>;
}
