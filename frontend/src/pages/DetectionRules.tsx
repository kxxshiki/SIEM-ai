import { AreaPlot } from "@/components/ui/ChartPlot";
import { CHART_AXIS, CHART_GRID, CHART_COLORS, chartArea, chartGradients, useChartTheme } from "@/components/ui/chartTheme";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Activity, AlertTriangle, Check, CheckCircle2, CircleOff, Clock3,
  FileSearch, Filter, RefreshCw, Search, Settings2, ShieldAlert, X,
} from "lucide-react";
import { Area, CartesianGrid, ResponsiveContainer, XAxis, YAxis } from "recharts";
import { api, getErrorMessage } from "@/lib/api";
import type { Alert } from "@/types/alert.types";

type AlertsPayload = { total: number; alerts: Alert[] };
type Rule = {
  id: string; event: string; title: string; description: string; severity: "Critical" | "High" | "Medium" | "Low";
  category: string; type: "Signature" | "Threshold"; mitre?: string; tactic?: string; score: number; confidence: number;
  threshold?: number; window?: number;
};

// These definitions mirror SIGNATURE_RULES and THRESHOLD_RULES in the backend rule engine.
const RULES: Rule[] = [
  { id: "signature:brute_force", event: "brute_force", title: "Brute Force Attempt", description: "Repeated login attempts that may indicate credential guessing.", severity: "High", category: "Credential Access", type: "Signature", mitre: "T1110", tactic: "Credential Access", score: 70, confidence: 75 },
  { id: "threshold:brute_force", event: "brute_force", title: "Brute Force Threshold Correlation", description: "Escalates repeated brute force events from one IP within a short window.", severity: "Critical", category: "Credential Access", type: "Threshold", mitre: "T1110", tactic: "Credential Access", score: 95, confidence: 90, threshold: 5, window: 300 },
  { id: "signature:sql_injection", event: "sql_injection", title: "SQL Injection Attempt", description: "Detects SQL injection patterns in normalized application events.", severity: "High", category: "Initial Access", type: "Signature", mitre: "T1190", tactic: "Initial Access", score: 80, confidence: 85 },
  { id: "signature:port_scan", event: "port_scan", title: "Port Scan Detected", description: "Detects activity consistent with network service discovery.", severity: "Medium", category: "Discovery", type: "Signature", mitre: "T1046", tactic: "Discovery", score: 55, confidence: 70 },
  { id: "threshold:port_scan", event: "port_scan", title: "Port Scan Threshold Correlation", description: "Escalates repeated port scan events from one IP within a short window.", severity: "Critical", category: "Discovery", type: "Threshold", mitre: "T1046", tactic: "Discovery", score: 85, confidence: 85, threshold: 10, window: 120 },
  { id: "signature:ddos", event: "ddos", title: "DDoS Activity", description: "Detects event patterns associated with denial of service activity.", severity: "Critical", category: "Impact", type: "Signature", mitre: "T1498", tactic: "Impact", score: 90, confidence: 80 },
  { id: "signature:malware", event: "malware", title: "Malware Signature", description: "Detects normalized events identified as malware activity.", severity: "Critical", category: "Execution", type: "Signature", mitre: "T1204", tactic: "Execution", score: 95, confidence: 90 },
  { id: "signature:unauthorized_access", event: "unauthorized_access", title: "Unauthorized Access", description: "Detects access using credentials or permissions outside expected use.", severity: "High", category: "Initial Access", type: "Signature", mitre: "T1078", tactic: "Initial Access", score: 75, confidence: 75 },
  { id: "signature:powershell_activity", event: "powershell_activity", title: "Suspicious PowerShell Activity", description: "Detects PowerShell command or script execution activity.", severity: "High", category: "Execution", type: "Signature", mitre: "T1059.001", tactic: "Execution", score: 65, confidence: 70 },
  { id: "signature:process_creation", event: "process_creation", title: "Suspicious Process Creation", description: "Detects process creation patterns requiring investigation.", severity: "Medium", category: "Execution", type: "Signature", score: 60, confidence: 60 },
];
const EVENT_LABEL: Record<string, string> = {
  brute_force: "Brute Force Attempt", sql_injection: "SQL Injection Attempt", port_scan: "Port Scan Detected",
  ddos: "DDoS Activity", malware: "Malware Signature", unauthorized_access: "Unauthorized Access",
  powershell_activity: "Suspicious PowerShell Activity", process_creation: "Suspicious Process Creation",
};
const card = "rounded-2xl border border-border bg-card";
const severityTone = (value: string) => value === "Critical" ? "bg-rose-500/15 text-rose-300" : value === "High" ? "bg-orange-500/15 text-orange-300" : value === "Medium" ? "bg-amber-500/15 text-amber-300" : "bg-emerald-500/15 text-emerald-300";

function Metric({ title, value, icon: Icon, color }: { title: string; value: string; icon: typeof FileSearch; color: string }) {
  return <article className={`${card} flex items-center justify-between p-3.5`}><div><p className="text-xs text-muted-foreground">{title}</p><p className="mt-1 text-2xl font-semibold">{value}</p></div><span className={`rounded-lg p-2.5 ${color}`}><Icon size={19} /></span></article>;
}

export default function DetectionRules() {
  const chart = useChartTheme();
  const [alerts, setAlerts] = useState<Alert[]>([]);
  const [selectedId, setSelectedId] = useState(RULES[0].id);
  const [tab, setTab] = useState<"all" | "active" | "disabled">("all");
  const [search, setSearch] = useState("");
  const [severity, setSeverity] = useState("all");
  const [type, setType] = useState("all");
  const [mitre, setMitre] = useState("all");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const response = await api.get<AlertsPayload>("/alerts", { params: { limit: 500 } });
      setAlerts(response.data.alerts ?? []);
      setError("");
    } catch (err) { setError(getErrorMessage(err, "Rule activity could not be loaded.")); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const filtered = useMemo(() => RULES.filter((rule) => {
    if (tab === "disabled") return false; // The backend currently ships all built-in rules enabled.
    if (severity !== "all" && rule.severity.toLowerCase() !== severity) return false;
    if (type !== "all" && rule.type.toLowerCase() !== type) return false;
    if (mitre !== "all" && rule.mitre !== mitre) return false;
    const term = search.trim().toLowerCase();
    return !term || `${rule.title} ${rule.description} ${rule.category} ${rule.event} ${rule.mitre ?? ""}`.toLowerCase().includes(term);
  }), [tab, severity, type, mitre, search]);
  const selected = RULES.find((rule) => rule.id === selectedId) ?? RULES[0];
  const matching = (rule: Rule) => alerts.filter((alert) => {
    if (alert.alert_type !== EVENT_LABEL[rule.event]) return false;
    return rule.type === "Threshold"
      ? alert.rule_name === "threshold_correlation"
      : alert.rule_name !== "threshold_correlation";
  });
  const related = matching(selected);
  const activeRules = RULES.length;
  const triggeredLastDay = alerts.filter((alert) => Date.now() - new Date(alert.created_at).getTime() <= 86400000).length;
  const trend = useMemo(() => Array.from({ length: 7 }, (_, i) => {
    const date = new Date(); date.setHours(0, 0, 0, 0); date.setDate(date.getDate() - (6 - i));
    return { date, day: date.toLocaleDateString(undefined, { weekday: "short" }), alerts: alerts.filter((alert) => new Date(alert.created_at).toDateString() === date.toDateString()).length };
  }), [alerts]);
  const triggeredTime = (rule: Rule) => matching(rule).map((alert) => new Date(alert.created_at).getTime()).filter(Number.isFinite).sort((a, b) => b - a)[0];

  return <section className="space-y-4 text-foreground">
    <header className="flex flex-wrap items-start justify-between gap-3"><div><h1 className="text-2xl font-semibold tracking-tight">Detection Rules</h1><p className="mt-1 text-sm text-muted-foreground">Monitor the built-in security detection rules and their alert activity</p></div><button type="button" disabled title="Rule creation is not available in the current backend" className="inline-flex cursor-not-allowed items-center gap-2 rounded-lg bg-sky-600 px-3.5 py-2 text-sm font-semibold text-white opacity-60"><Settings2 size={16} /> Create New Rule</button></header>
    {error && <p role="alert" className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-200">{error}</p>}
    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
      <Metric title="Total Rules" value={loading ? "—" : String(RULES.length)} icon={FileSearch} color="bg-sky-500/10 text-sky-300" />
      <Metric title="Active Rules" value={loading ? "—" : String(activeRules)} icon={CheckCircle2} color="bg-emerald-500/10 text-emerald-300" />
      <Metric title="Disabled Rules" value="0" icon={CircleOff} color="bg-rose-500/10 text-rose-300" />
      <Metric title="Triggered Alerts" value={loading ? "—" : String(triggeredLastDay)} icon={Activity} color="bg-amber-500/10 text-amber-300" />
    </div>

    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-2">
      <div className="flex gap-4 text-sm">{(["all", "active", "disabled"] as const).map((item) => <button key={item} onClick={() => setTab(item)} className={`border-b-2 pb-2 capitalize ${tab === item ? "border-sky-400 text-sky-300" : "border-transparent text-muted-foreground hover:text-foreground"}`}>{item === "all" ? "All Rules" : `${item} Rules`}</button>)}</div>
      <button type="button" onClick={() => void load()} disabled={loading} className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-white"><RefreshCw size={13} className={loading ? "animate-spin" : ""} />Refresh</button>
    </div>

    <div className="grid gap-4 xl:grid-cols-2">
      <article className={`${card} min-w-0 overflow-hidden`}>
        <div className="flex flex-wrap items-center gap-2 border-b border-border p-3">
          <label className="relative min-w-[190px] flex-1"><Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground" /><input aria-label="Search rules" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search rules" className="w-full rounded-md border border-border bg-card py-2 pl-8 pr-2 text-xs outline-none focus:border-sky-500" /></label>
          <label className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground"><Filter size={12} /><select aria-label="Filter by severity" value={severity} onChange={(event) => setSeverity(event.target.value)} className="rounded-md border border-border bg-card px-2 py-2 text-xs"><option value="all">By Severity</option>{["critical", "high", "medium", "low"].map((value) => <option key={value} value={value}>{value}</option>)}</select></label>
          <select aria-label="Filter by rule type" value={type} onChange={(event) => setType(event.target.value)} className="rounded-md border border-border bg-card px-2 py-2 text-xs text-muted-foreground"><option value="all">By Rule Type</option><option value="signature">Signature</option><option value="threshold">Threshold</option></select>
          <select aria-label="Filter by MITRE technique" value={mitre} onChange={(event) => setMitre(event.target.value)} className="max-w-40 rounded-md border border-border bg-card px-2 py-2 text-xs text-muted-foreground"><option value="all">By MITRE ATT&amp;CK</option>{[...new Set(RULES.map((rule) => rule.mitre).filter(Boolean))].map((id) => <option key={id} value={id}>{id}</option>)}</select>
        </div>
        <div className="max-h-[420px] overflow-auto"><table className="w-full min-w-[620px] text-left text-xs"><thead className="sticky top-0 z-10 bg-card text-muted-foreground"><tr>{["Status", "Rule Name", "Severity", "Detection Category", "Rule Type", "Last Triggered", "Activity"].map((heading) => <th key={heading} className="px-2.5 py-2 font-medium">{heading}</th>)}</tr></thead><tbody>{filtered.map((rule) => { const last = triggeredTime(rule); const count = matching(rule).length; return <tr key={rule.id} onClick={() => setSelectedId(rule.id)} className={`cursor-pointer border-b border-border ${selectedId === rule.id ? "bg-sky-500/10" : "hover:bg-accent"}`}><td className="px-2.5 py-2.5"><span className="inline-flex items-center gap-1.5 text-emerald-300"><CheckCircle2 size={13} />Active</span></td><td className="max-w-52 truncate px-2.5 py-2.5 font-medium text-foreground" title={rule.title}>{rule.title}</td><td className="px-2.5 py-2.5"><span className={`rounded px-1.5 py-1 font-semibold ${severityTone(rule.severity)}`}>{rule.severity}</span></td><td className="px-2.5 py-2.5 text-muted-foreground">{rule.category}</td><td className="px-2.5 py-2.5 text-muted-foreground">{rule.type}</td><td className="whitespace-nowrap px-2.5 py-2.5 text-muted-foreground">{last ? new Date(last).toLocaleString() : "Never"}</td><td className="px-2.5 py-2.5 text-muted-foreground">{count}</td></tr>; })}{!filtered.length && <tr><td colSpan={7} className="px-3 py-12 text-center text-muted-foreground">{tab === "disabled" ? "The backend currently has no disabled rules." : "No rules match these filters."}</td></tr>}</tbody></table></div>
      </article>

      <div className="space-y-4">
        <article className={`${card} p-4`}><div className="mb-3 flex items-center justify-between"><div><h2 className="font-semibold">Rule Configuration &amp; Details</h2><p className="mt-1 text-xs text-muted-foreground">Backend built-in rule · read-only</p></div><ShieldAlert size={18} className="text-sky-300" /></div>
          <dl className="grid gap-x-4 gap-y-3 sm:grid-cols-2"><div className="sm:col-span-2"><dt className="text-[11px] text-muted-foreground">Rule Name</dt><dd className="mt-1 rounded-md border border-border bg-card px-3 py-2 text-sm">{selected.title}</dd></div><div className="sm:col-span-2"><dt className="text-[11px] text-muted-foreground">Description</dt><dd className="mt-1 min-h-12 rounded-md border border-border bg-card px-3 py-2 text-xs leading-5 text-muted-foreground">{selected.description}</dd></div><div><dt className="text-[11px] text-muted-foreground">Detection Category</dt><dd className="mt-1 text-sm">{selected.category}</dd></div><div><dt className="text-[11px] text-muted-foreground">Rule Type</dt><dd className="mt-1 text-sm">{selected.type}</dd></div><div><dt className="text-[11px] text-muted-foreground">Severity</dt><dd className="mt-1"><span className={`rounded px-1.5 py-1 text-xs font-semibold ${severityTone(selected.severity)}`}>{selected.severity}</span></dd></div><div><dt className="text-[11px] text-muted-foreground">Risk Score / Confidence</dt><dd className="mt-1 text-sm">{selected.score} / {selected.confidence}%</dd></div>{selected.threshold && <><div><dt className="text-[11px] text-muted-foreground">Threshold</dt><dd className="mt-1 text-sm">{selected.threshold} events</dd></div><div><dt className="text-[11px] text-muted-foreground">Correlation Window</dt><dd className="mt-1 text-sm">{selected.window}s</dd></div></>}{selected.mitre && <div className="sm:col-span-2"><dt className="text-[11px] text-muted-foreground">MITRE ATT&amp;CK</dt><dd className="mt-1 rounded-md border border-border bg-card px-3 py-2 text-xs"><span className="font-mono text-sky-300">{selected.mitre}</span><span className="ml-2 text-muted-foreground">{selected.tactic}</span></dd></div>}</dl>
          <p className="mt-3 flex items-start gap-2 rounded-lg border border-amber-500/20 bg-amber-500/5 p-2.5 text-[11px] leading-4 text-amber-100/80"><AlertTriangle size={14} className="mt-0.5 shrink-0 text-amber-300" />Editing, disabling, and creating rules are not exposed by the current backend rule engine.</p>
        </article>

        <article className={`${card} p-4`}><div className="mb-3 flex items-center justify-between"><div><h2 className="font-semibold">Rule Performance &amp; History</h2><p className="mt-1 text-xs text-muted-foreground">Alert matches attributed to the selected rule</p></div><Clock3 size={17} className="text-muted-foreground" /></div>
          <div className="grid gap-4 md:grid-cols-[1.15fr_0.85fr]"><div><p className="text-xs font-medium text-muted-foreground">Alerts Generated Over Time</p><p className="text-[10px] text-muted-foreground">Last 7 days · all available alerts</p><div className="mt-1 h-32"><ResponsiveContainer width="100%" height="100%"><AreaPlot data={trend}>{chartGradients(chart.id + "-alerts", [CHART_COLORS.orange])}<CartesianGrid {...CHART_GRID} vertical={false} /><XAxis dataKey="day" tick={{ ...CHART_AXIS, fontSize: 9 }} axisLine={false} tickLine={false} /><YAxis allowDecimals={false} width={25} tick={{ ...CHART_AXIS, fontSize: 9 }} axisLine={false} tickLine={false} /><Area dataKey="alerts" name="Alerts" {...chartArea(chart.id + "-alerts", CHART_COLORS.orange)} {...chart.animation} /></AreaPlot></ResponsiveContainer></div></div><div className="space-y-3"><div><p className="text-[10px] text-muted-foreground">Matching alerts</p><p className="mt-1 text-2xl font-semibold">{loading ? "—" : matching(selected).length}</p></div><div><p className="text-[10px] text-muted-foreground">Most recent match</p><p className="mt-1 text-xs text-foreground">{triggeredTime(selected) ? new Date(triggeredTime(selected)!).toLocaleString() : "No recorded match"}</p></div><div className="flex items-center gap-1.5 text-xs text-emerald-300"><Check size={13} /> Rule active in detection engine</div></div></div>
          <div className="mt-3 border-t border-border pt-3"><p className="mb-2 text-xs font-medium text-muted-foreground">Recent Execution History</p>{related.length ? <div className="max-h-28 overflow-auto"><table className="w-full text-left text-[11px]"><thead className="text-muted-foreground"><tr><th className="pb-1 font-medium">Alert</th><th className="pb-1 font-medium">Time</th><th className="pb-1 font-medium">Severity</th><th className="pb-1 font-medium">Status</th></tr></thead><tbody>{related.slice(0, 6).map((alert) => <tr key={alert.id} className="border-t border-border"><td className="py-1.5 text-muted-foreground">A-{alert.id} · {alert.alert_type}</td><td className="py-1.5 text-muted-foreground">{new Date(alert.created_at).toLocaleString()}</td><td className="py-1.5 text-muted-foreground">{alert.severity}</td><td className="py-1.5 text-muted-foreground">{alert.status.replace(/_/g, " ")}</td></tr>)}</tbody></table></div> : <p className="text-xs text-muted-foreground">No alert history is associated with this rule.</p>}</div>
        </article>
      </div>
    </div>
  </section>;
}
