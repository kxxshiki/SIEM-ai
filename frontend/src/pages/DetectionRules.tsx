import { AreaPlot } from "@/components/ui/ChartPlot";
import { CHART_AXIS, CHART_GRID, CHART_COLORS, chartArea, chartGradients, useChartTheme } from "@/components/ui/chartTheme";
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import {
  Activity, Check, CheckCircle2, CircleOff, Clock3,
  FileSearch, Filter, RefreshCw, Search, Settings2, ShieldAlert, X,
} from "lucide-react";
import { Area, CartesianGrid, ResponsiveContainer, XAxis, YAxis } from "recharts";
import { api, getErrorMessage } from "@/lib/api";
import { TimeRangeSelect, type TimeRange } from "@/components/TimeRangeSelect";
import { useAuth } from "@/context/AuthContext";
import { invalidateCachedQueries, useCachedQuery } from "@/lib/queryCache";
import { usePageRefresh } from "@/lib/pageRefresh";
import type { Alert } from "@/types/alert.types";

type RuleDraft = { title: string; description: string; category: string; severity: string; field: string; value: string };
type CustomRule = RuleDraft & { id: number; active: boolean; deleted_at: string | null };
type Activity = { rule_name: string; alert_type: string; count: number; last_seen: string };
type TimelineEvent = { id: string; time: string; action: string; detail: string };
type Timeline = { events: TimelineEvent[]; trend: { day: string; alerts: number }[] };
const emptyDraft: RuleDraft = { title: "", description: "", category: "", severity: "medium", field: "event_type", value: "" };
const inputClass = "rounded-md border border-border bg-card px-2 py-2 text-xs text-foreground";
type AlertsPayload = { total: number; alerts: Alert[] };
type Rule = {
  id: string; event: string; title: string; description: string; severity: "Critical" | "High" | "Medium" | "Low";
  category: string; type: "Signature" | "Threshold" | "Custom"; custom?: CustomRule; mitre?: string; tactic?: string; score: number; confidence: number;
  threshold?: number; window?: number;
};

// These definitions mirror SIGNATURE_RULES and THRESHOLD_RULES in the backend rule engine.
const RULES: Rule[] = [
  { id: "signature:spam", event: "spam", title: "Spam Detected", description: "Detects events classified as spam during normalization.", severity: "Medium", category: "Email Security", type: "Signature", score: 55, confidence: 80 },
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
  spam: "Spam Detected", brute_force: "Brute Force Attempt", sql_injection: "SQL Injection Attempt", port_scan: "Port Scan Detected",
  ddos: "DDoS Activity", malware: "Malware Signature", unauthorized_access: "Unauthorized Access",
  powershell_activity: "Suspicious PowerShell Activity", process_creation: "Suspicious Process Creation",
};
const card = "rounded-2xl border border-border bg-card";
const severityTone = (value: string) => value === "Critical" ? "bg-rose-500/15 text-rose-300" : value === "High" ? "bg-orange-500/15 text-orange-300" : value === "Medium" ? "bg-amber-500/15 text-amber-300" : "bg-emerald-500/15 text-emerald-300";

function Metric({ title, value, icon: Icon, color }: { title: string; value: string; icon: typeof FileSearch; color: string }) {
  return <article className={`${card} flex items-center justify-between p-3.5`}><div><p className="text-xs text-muted-foreground">{title}</p><p className="mt-1 text-2xl font-semibold">{value}</p></div><span className={`rounded-lg p-2.5 ${color}`}><Icon size={19} /></span></article>;
}

export default function DetectionRules() {
  const admin = useAuth().user?.role === "admin";
  const chart = useChartTheme(!admin);
  const [range, setRange] = useState<TimeRange>("24h");
  const [category, setCategory] = useState("");
  const [draft, setDraft] = useState<RuleDraft | null>(null);
  const [editing, setEditing] = useState<number>();
  const [saving, setSaving] = useState(false);
  const [mutationError, setMutationError] = useState("");
  const custom = useCachedQuery("detection-rules:list", (_fresh, signal) =>
    api.get<CustomRule[]>("/detection-rules", { signal }).then(({ data }) => data), { enabled: admin });
  const activity = useCachedQuery(`detection-rules:activity:${range}`, (_fresh, signal) =>
    api.get<Activity[]>("/detection-rules/activity", { params: { time_range: range }, signal }).then(({ data }) => data),
    { enabled: admin });
  const rules = useMemo(() => [...RULES, ...(admin ? custom.data ?? [] : []).map((rule): Rule => ({
    id: `custom:${rule.id}`, event: rule.value, title: rule.title, description: rule.description,
    severity: (rule.severity[0].toUpperCase() + rule.severity.slice(1)) as Rule["severity"],
    category: rule.category, type: "Custom", score: { low: 25, medium: 50, high: 75, critical: 90 }[rule.severity] ?? 0,
    confidence: 50, custom: rule,
  }))], [admin, custom.data]);
  const [alerts, setAlerts] = useState<Alert[]>([]);
  const [selectedId, setSelectedId] = useState("signature:brute_force");
  const [tab, setTab] = useState<"all" | "active" | "disabled" | "deleted">("all");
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
      return true;
    } catch (err) {
      setError(getErrorMessage(err, "Rule activity could not be loaded."));
      return false;
    }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { if (!admin) void load(); }, [admin, load]);
  usePageRefresh(load, !admin);
  const selected = rules.find((rule) => rule.id === selectedId) ?? rules[0];
  const ruleName = (rule: Rule) => rule.custom ? rule.id : rule.type === "Threshold" ? "threshold_correlation" : "signature_match";
  const audit = useCachedQuery(`detection-rules:timeline:${selected.id}:${range}`, (_fresh, signal) =>
    api.get<Timeline>("/detection-rules/timeline", { params: {
      rule_name: ruleName(selected), alert_type: selected.custom ? undefined : EVENT_LABEL[selected.event], time_range: range,
    }, signal }).then(({ data }) => data), { enabled: admin });

  function openEditor(rule?: CustomRule) {
    setMutationError("");
    setEditing(rule?.id);
    setDraft(rule ? { title: rule.title, description: rule.description, category: rule.category,
      severity: rule.severity, field: rule.field, value: rule.value } : emptyDraft);
  }

  async function changeRule(action: () => Promise<unknown>) {
    if (saving) return;
    setSaving(true);
    setMutationError("");
    try {
      await action();
      setDraft(null);
      invalidateCachedQueries("detection-rules:");
      await Promise.all([custom.refetch(), activity.refetch(), audit.refetch()]);
    } catch (err) {
      setMutationError(getErrorMessage(err, "The rule change could not be saved."));
    } finally {
      setSaving(false);
    }
  }

  function saveRule(event: FormEvent) {
    event.preventDefault();
    if (!draft) return;
    void changeRule(async () => {
      if (editing !== undefined) await api.put(`/detection-rules/${editing}`, draft);
      else {
        const { data } = await api.post<CustomRule>("/detection-rules", draft);
        setSelectedId(`custom:${data.id}`);
      }
    });
  }

  const filtered = useMemo(() => rules.filter((rule) => {
    const active = rule.custom?.active ?? true;
    if (Boolean(rule.custom?.deleted_at) !== (tab === "deleted")) return false;
    if (tab === "disabled" && active || tab === "active" && !active) return false;
    if (category && rule.category !== category) return false;
    if (severity !== "all" && rule.severity.toLowerCase() !== severity) return false;
    if (type !== "all" && rule.type.toLowerCase() !== type) return false;
    if (mitre !== "all" && rule.mitre !== mitre) return false;
    const term = search.trim().toLowerCase();
    return !term || `${rule.title} ${rule.description} ${rule.category} ${rule.event} ${rule.mitre ?? ""}`.toLowerCase().includes(term);
  }), [rules, tab, severity, type, mitre, search, category]);
  const matching = (rule: Rule) => alerts.filter((alert) => {
    if (alert.alert_type !== EVENT_LABEL[rule.event]) return false;
    return rule.type === "Threshold"
      ? alert.rule_name === "threshold_correlation"
      : alert.rule_name !== "threshold_correlation";
  });
  const related = matching(selected);
  const activeRules = rules.filter((rule) => rule.custom?.active ?? true).length;
  const currentRules = rules.filter((rule) => !rule.custom?.deleted_at).length;
  const activityFor = (rule: Rule) => (activity.data ?? []).filter((item) =>
    item.rule_name === ruleName(rule) && (rule.custom || item.alert_type === EVENT_LABEL[rule.event]));
  const matchCount = (rule: Rule) => admin
    ? activityFor(rule).reduce((sum, item) => sum + item.count, 0)
    : matching(rule).length;
  const triggeredLastDay = alerts.filter((alert) => Date.now() - new Date(alert.created_at).getTime() <= 86400000).length;
  const trend = useMemo(() => Array.from({ length: 7 }, (_, i) => {
    const date = new Date(); date.setHours(0, 0, 0, 0); date.setDate(date.getDate() - (6 - i));
    return { date, day: date.toLocaleDateString(undefined, { weekday: "short" }), alerts: alerts.filter((alert) => new Date(alert.created_at).toDateString() === date.toDateString()).length };
  }), [alerts]);
  const triggeredTime = (rule: Rule) => (admin ? activityFor(rule).map((item) => item.last_seen) : matching(rule).map((alert) => alert.created_at)).map((time) => new Date(time).getTime()).filter(Number.isFinite).sort((a, b) => b - a)[0];

  return <section className="space-y-4 text-foreground">
    <header className="flex flex-wrap items-start justify-between gap-3"><div><h1 className="text-2xl font-semibold tracking-tight">Detection Rules</h1><p className="mt-1 text-sm text-muted-foreground">{admin ? "Manage custom rules and review detection activity" : "Monitor built-in security detection rules and alert activity"}</p></div>{admin && <button type="button" onClick={() => openEditor()} className="inline-flex items-center gap-2 rounded-lg bg-sky-600 px-3.5 py-2 text-sm font-semibold text-white"><Settings2 size={16} /> Create New Rule</button>}</header>
    {error && <p role="alert" className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-200">{error}</p>}
    {mutationError && <p role="alert" className="text-sm text-rose-300">{mutationError}</p>}
    {Boolean(custom.error || activity.error || audit.error) && <p role="alert" className="text-sm text-rose-300">Some detection rule data could not be loaded.</p>}
    {draft && <form onSubmit={saveRule} className={`${card} grid gap-3 p-4 sm:grid-cols-2`}>
      <h2 className="font-semibold sm:col-span-2">{editing === undefined ? "Create detection rule" : "Edit detection rule"}</h2>
      {(["title", "category", "description", "value"] as const).map((field) => <label key={field} className="grid gap-1 text-sm">
        {{ title: "Rule name", category: "Category", description: "Description", value: "Exact match value" }[field]}
        <input required maxLength={{ title: 100, category: 80, description: 2000, value: 200 }[field]} className={inputClass}
          value={draft[field]} onChange={(event) => setDraft({ ...draft, [field]: event.target.value })} />
      </label>)}
      <label className="grid gap-1 text-sm">Event field<select className={inputClass} value={draft.field} onChange={(event) => setDraft({ ...draft, field: event.target.value })}>
        <option value="event_type">Event type</option><option value="source">Source</option><option value="severity">Event severity</option>
      </select></label>
      <label className="grid gap-1 text-sm">Alert severity<select className={inputClass} value={draft.severity} onChange={(event) => setDraft({ ...draft, severity: event.target.value })}>
        {["low", "medium", "high", "critical"].map((value) => <option key={value}>{value}</option>)}
      </select></label>
      <div className="flex gap-2 sm:col-span-2"><button type="submit" disabled={saving} className={inputClass}>Save rule</button><button type="button" disabled={saving} onClick={() => setDraft(null)} className={inputClass}>Cancel</button></div>
    </form>}
    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
      <Metric title="Total Rules" value={String(currentRules)} icon={FileSearch} color="bg-sky-500/10 text-sky-300" />
      <Metric title="Active Rules" value={String(activeRules)} icon={CheckCircle2} color="bg-emerald-500/10 text-emerald-300" />
      <Metric title="Disabled Rules" value={String(currentRules - activeRules)} icon={CircleOff} color="bg-rose-500/10 text-rose-300" />
      <Metric title="Triggered Alerts" value={admin ? activity.data ? String(activity.data.reduce((sum, row) => sum + row.count, 0)) : "Loading" : loading ? "Loading" : String(triggeredLastDay)} icon={Activity} color="bg-amber-500/10 text-amber-300" />
    </div>

    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-2">
      <div className="flex gap-4 text-sm">{(["all", "active", "disabled", ...(admin ? ["deleted" as const] : [])] as const).map((item) => <button key={item} onClick={() => setTab(item)} className={`border-b-2 pb-2 capitalize ${tab === item ? "border-sky-400 text-sky-300" : "border-transparent text-muted-foreground hover:text-foreground"}`}>{item === "all" ? "All Rules" : `${item} Rules`}</button>)}</div>
      {admin && <TimeRangeSelect label="Rule activity time range" includeMonth value={range} onChange={setRange} className={inputClass} />}
      <button type="button" onClick={() => admin ? void Promise.all([custom.refetch(), activity.refetch(), audit.refetch()]) : void load()} disabled={!admin && loading} className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-white"><RefreshCw size={13} className={!admin && loading ? "animate-spin" : ""} />Refresh</button>
    </div>

    <div className="grid gap-4 xl:grid-cols-2">
      <article className={`${card} min-w-0 overflow-hidden`}>
        <div className="flex flex-wrap items-center gap-2 border-b border-border p-3">
          <label className="relative min-w-[190px] flex-1"><Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground" /><input aria-label="Search rules" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search rules" className="w-full rounded-md border border-border bg-card py-2 pl-8 pr-2 text-xs outline-none focus:border-sky-500" /></label>
          <label className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground"><Filter size={12} /><select aria-label="Filter by severity" value={severity} onChange={(event) => setSeverity(event.target.value)} className="rounded-md border border-border bg-card px-2 py-2 text-xs"><option value="all">By Severity</option>{["critical", "high", "medium", "low"].map((value) => <option key={value} value={value}>{value}</option>)}</select></label>
          <select aria-label="Filter by rule type" value={type} onChange={(event) => setType(event.target.value)} className="rounded-md border border-border bg-card px-2 py-2 text-xs text-muted-foreground"><option value="all">By Rule Type</option><option value="signature">Signature</option><option value="threshold">Threshold</option>{admin && <option value="custom">Custom</option>}</select>
          <select aria-label="Filter by category" value={category} onChange={(event) => setCategory(event.target.value)} className={inputClass}><option value="">All categories</option>{[...new Set(rules.map((rule) => rule.category))].sort().map((value) => <option key={value}>{value}</option>)}</select>
          <select aria-label="Filter by MITRE technique" value={mitre} onChange={(event) => setMitre(event.target.value)} className="max-w-40 rounded-md border border-border bg-card px-2 py-2 text-xs text-muted-foreground"><option value="all">By MITRE ATT&amp;CK</option>{[...new Set(RULES.map((rule) => rule.mitre).filter(Boolean))].map((id) => <option key={id} value={id}>{id}</option>)}</select>
        </div>
        <div className="max-h-[420px] overflow-auto"><table className="w-full min-w-[620px] text-left text-xs"><thead className="sticky top-0 z-10 bg-card text-muted-foreground"><tr>{["Status", "Rule Name", "Severity", "Detection Category", "Rule Type", "Last Triggered", "Activity"].map((heading) => <th key={heading} className="px-2.5 py-2 font-medium">{heading}</th>)}</tr></thead><tbody>{filtered.map((rule) => { const last = triggeredTime(rule); const count = matchCount(rule); return <tr key={rule.id} onClick={() => setSelectedId(rule.id)} className={`cursor-pointer border-b border-border ${selectedId === rule.id ? "bg-sky-500/10" : "hover:bg-accent"}`}><td className="px-2.5 py-2.5"><span className="inline-flex items-center gap-1.5 text-emerald-300"><CheckCircle2 size={13} />{rule.custom?.deleted_at ? "Deleted" : rule.custom?.active === false ? "Disabled" : "Active"}</span></td><td className="max-w-52 truncate px-2.5 py-2.5 font-medium text-foreground" title={rule.title}>{rule.title}</td><td className="px-2.5 py-2.5"><span className={`rounded px-1.5 py-1 font-semibold ${severityTone(rule.severity)}`}>{rule.severity}</span></td><td className="px-2.5 py-2.5 text-muted-foreground">{rule.category}</td><td className="px-2.5 py-2.5 text-muted-foreground">{rule.type}</td><td className="whitespace-nowrap px-2.5 py-2.5 text-muted-foreground">{last ? new Date(last).toLocaleString() : "Never"}</td><td className="px-2.5 py-2.5 text-muted-foreground">{count}</td></tr>; })}{!filtered.length && <tr><td colSpan={7} className="px-3 py-12 text-center text-muted-foreground">{"No rules match these filters."}</td></tr>}</tbody></table></div>
      </article>

      <div className="space-y-4">
        <article className={`${card} p-4`}><div className="mb-3 flex items-center justify-between"><div><h2 className="font-semibold">Rule Configuration &amp; Details</h2><p className="mt-1 text-xs text-muted-foreground">{selected.custom ? "Custom rule" : "Built-in rule"}</p></div><ShieldAlert size={18} className="text-sky-300" /></div>
          <dl className="grid gap-x-4 gap-y-3 sm:grid-cols-2"><div className="sm:col-span-2"><dt className="text-[11px] text-muted-foreground">Rule Name</dt><dd className="mt-1 rounded-md border border-border bg-card px-3 py-2 text-sm">{selected.title}</dd></div><div className="sm:col-span-2"><dt className="text-[11px] text-muted-foreground">Description</dt><dd className="mt-1 min-h-12 rounded-md border border-border bg-card px-3 py-2 text-xs leading-5 text-muted-foreground">{selected.description}</dd></div><div><dt className="text-[11px] text-muted-foreground">Detection Category</dt><dd className="mt-1 text-sm">{selected.category}</dd></div><div><dt className="text-[11px] text-muted-foreground">Rule Type</dt><dd className="mt-1 text-sm">{selected.type}</dd></div><div><dt className="text-[11px] text-muted-foreground">Severity</dt><dd className="mt-1"><span className={`rounded px-1.5 py-1 text-xs font-semibold ${severityTone(selected.severity)}`}>{selected.severity}</span></dd></div><div><dt className="text-[11px] text-muted-foreground">Risk Score / Confidence</dt><dd className="mt-1 text-sm">{selected.score} / {selected.confidence}%</dd></div>{selected.threshold && <><div><dt className="text-[11px] text-muted-foreground">Threshold</dt><dd className="mt-1 text-sm">{selected.threshold} events</dd></div><div><dt className="text-[11px] text-muted-foreground">Correlation Window</dt><dd className="mt-1 text-sm">{selected.window}s</dd></div></>}{selected.mitre && <div className="sm:col-span-2"><dt className="text-[11px] text-muted-foreground">MITRE ATT&amp;CK</dt><dd className="mt-1 rounded-md border border-border bg-card px-3 py-2 text-xs"><span className="font-mono text-sky-300">{selected.mitre}</span><span className="ml-2 text-muted-foreground">{selected.tactic}</span></dd></div>}</dl>
          {selected.custom && !selected.custom.deleted_at && <div className="mt-3 flex flex-wrap gap-2">
            <button type="button" disabled={saving} className={inputClass} onClick={() => openEditor(selected.custom)}>Edit rule</button>
            <button type="button" disabled={saving} className={inputClass} onClick={() => void changeRule(() => api.patch(`/detection-rules/${selected.custom!.id}`, { active: !selected.custom!.active }))}>{selected.custom.active ? "Deactivate" : "Activate"}</button>
            <button type="button" disabled={saving} className={inputClass} onClick={() => {
              if (window.confirm(`Delete rule "${selected.title}"?`)) void changeRule(() => api.delete(`/detection-rules/${selected.custom!.id}`));
            }}>Delete rule</button>
          </div>}
        </article>

        <article className={`${card} p-4`}><div className="mb-3 flex items-center justify-between"><div><h2 className="font-semibold">Rule Performance &amp; History</h2><p className="mt-1 text-xs text-muted-foreground">Alert matches attributed to the selected rule</p></div><Clock3 size={17} className="text-muted-foreground" /></div>
          <div className="grid gap-4 md:grid-cols-[1.15fr_0.85fr]"><div><p className="text-xs font-medium text-muted-foreground">Alerts Generated Over Time</p><p className="text-[10px] text-muted-foreground">Last 7 days · all available alerts</p><div className="mt-1 h-32"><ResponsiveContainer width="100%" height="100%"><AreaPlot data={admin ? audit.data?.trend.map((point) => ({ ...point, day: point.day.slice(5, range === "24h" ? 16 : 10).replace("T", " ") })) ?? [] : trend}>{chartGradients(chart.id + "-alerts", [CHART_COLORS.orange])}<CartesianGrid {...CHART_GRID} vertical={false} /><XAxis dataKey="day" tick={{ ...CHART_AXIS, fontSize: 9 }} axisLine={false} tickLine={false} /><YAxis allowDecimals={false} width={25} tick={{ ...CHART_AXIS, fontSize: 9 }} axisLine={false} tickLine={false} /><Area dataKey="alerts" name="Alerts" {...chartArea(chart.id + "-alerts", CHART_COLORS.orange)} {...chart.animation} /></AreaPlot></ResponsiveContainer></div></div><div className="space-y-3"><div><p className="text-[10px] text-muted-foreground">Matching alerts</p><p className="mt-1 text-2xl font-semibold">{admin ? activity.data ? matchCount(selected) : "Loading" : loading ? "Loading" : related.length}</p></div><div><p className="text-[10px] text-muted-foreground">Most recent match</p><p className="mt-1 text-xs text-foreground">{triggeredTime(selected) ? new Date(triggeredTime(selected)!).toLocaleString() : "No recorded match"}</p></div><div className="flex items-center gap-1.5 text-xs text-emerald-300"><Check size={13} /> {selected.custom?.active === false ? "Rule inactive" : "Rule active in detection engine"}</div></div></div>
          <div className="mt-3 border-t border-border pt-3"><p className="mb-2 text-xs font-medium text-muted-foreground">Recent Execution History</p>{admin ? (audit.data?.events.length ? <ul className="max-h-36 space-y-1 overflow-auto text-xs">{audit.data.events.map((event) => <li key={event.id} className="flex gap-2 border-t border-border py-1.5"><time>{new Date(event.time).toLocaleString()}</time><strong className="capitalize">{event.action}</strong><span className="text-muted-foreground">{event.detail}</span></li>)}</ul> : <p className="text-xs text-muted-foreground">{audit.data ? "No activity in this period." : "Loading rule activity..."}</p>) : related.length ? <div className="max-h-28 overflow-auto"><table className="w-full text-left text-[11px]"><thead className="text-muted-foreground"><tr><th className="pb-1 font-medium">Alert</th><th className="pb-1 font-medium">Time</th><th className="pb-1 font-medium">Severity</th><th className="pb-1 font-medium">Status</th></tr></thead><tbody>{related.slice(0, 6).map((alert) => <tr key={alert.id} className="border-t border-border"><td className="py-1.5 text-muted-foreground">A-{alert.id} · {alert.alert_type}</td><td className="py-1.5 text-muted-foreground">{new Date(alert.created_at).toLocaleString()}</td><td className="py-1.5 text-muted-foreground">{alert.severity}</td><td className="py-1.5 text-muted-foreground">{alert.status.replace(/_/g, " ")}</td></tr>)}</tbody></table></div> : <p className="text-xs text-muted-foreground">No alert history is associated with this rule.</p>}</div>
        </article>
      </div>
    </div>
  </section>;
}
