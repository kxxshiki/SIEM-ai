import { AreaPlot } from "@/components/ui/ChartPlot";
import { CHART_AXIS, CHART_GRID, CHART_COLORS, chartArea, chartGradients, useChartTheme } from "@/components/ui/chartTheme";
import { memo, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity, AlertTriangle, ArrowUpRight, BrainCircuit, CheckCircle2,
  Clock3, FileSearch, Play, RefreshCw, Search, ShieldAlert, Sparkles,
  TriangleAlert, Zap,
} from "lucide-react";
import {
  Area, CartesianGrid, ResponsiveContainer, XAxis, YAxis,
} from "recharts";
import { TimeRangeSelect, type TimeRange } from "@/components/TimeRangeSelect";
import { Button } from "@/components/ui/button";
import { bucketLabel, type EvidenceBucket } from "@/lib/evidenceTimeline";
import { formatDateTime } from "@/lib/utils";
import { invalidateCachedQueries, useCachedQuery } from "@/lib/queryCache";
import { api, getErrorMessage } from "@/lib/api";
import { TimelineFilter, usePortalTimeline } from "@/context/PortalTimeline";
import { useOperationNotifications } from "@/context/OperationNotificationContext";
import type { Alert } from "@/types/alert.types";

type Workspace = { alerts: Alert[]; summary?: { reviewed: number; risky: number; open: number;
  pending: number; timeline: EvidenceBucket[] } };
type SavedRecord = {
  id: number; kind: "ai" | "recorded"; alert_id: number | null; focus: string; recorded_at: string;
  result: AnalysisResult | null; notes: string | null; findings: string | null; recommendation: string | null;
};
type HistoryPage = { records: SavedRecord[]; has_more: boolean };
const questions = [
  ["overview", "Summarize the evidence"],
  ["correlation", "Review alert correlation"],
  ["mitre", "Review recorded MITRE techniques"],
  ["critical", "Which critical threats need review?"],
  ["recurring", "Which attacks recur?"],
  ["suspicious_ips", "Which alerts share a suspicious source IP?"],
  ["brute_force", "What brute-force activity was detected?"],
  ["risk", "Assess the highest recorded risk"],
  ["spam", "Review recorded spam detections"],
  ["historical", "Review historical threat patterns"],
  ["false_positives", "Review recorded false positives"],
  ["remediation", "Summarize recorded remediation"],
  ["incident_summary", "Summarize recent incidents"],
] as const;
type AnalysisResult = {
  success: boolean;
  model: string;
  analysis: string;
  execution_time_seconds: number;
  cached: boolean;
  evidence_count?: number;
  evidence_mode?: "postgres" | "postgres_graph";
  graph_context_status?: string;
};
type HistoryItem = { id: string; label: string; alertId?: number; date: string; status: string; result: AnalysisResult };
const EMPTY_ALERTS: Alert[] = [];

const panel = "rounded-2xl border border-border bg-card";
const severityTone = (severity?: string) => {
  const value = severity?.toUpperCase();
  return value === "CRITICAL" ? "text-rose-300 bg-rose-500/10" : value === "HIGH" ? "text-orange-300 bg-orange-500/10" : value === "MEDIUM" ? "text-amber-300 bg-amber-500/10" : "text-sky-300 bg-sky-500/10";
};

export default function AIAnalysis({ userPortal = false }: { userPortal?: boolean }) {

  const timelineScope = usePortalTimeline("ai");
  const operations = useOperationNotifications();

  const [selectedId, setSelectedId] = useState<number | "">("");
  const [focus, setFocus] = useState("overview");
  const [evidenceMode, setEvidenceMode] = useState<"postgres" | "postgres_graph">("postgres");
  const [mode, setMode] = useState<"auto" | "manual">("auto");
  const [result, setResult] = useState<AnalysisResult | null>(null);
  const [history, setHistory] = useState<HistoryItem[]>([]);
  const [historyRange, setHistoryRange] = useState<TimeRange>("24h");
  const [historyPage, setHistoryPage] = useState(1);
  const [analyzing, setAnalyzing] = useState(false);
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");

  const appliedSearch = useDeferredValue(search.trim());
  const workspace = useCachedQuery(`ai-workspace:${userPortal ? "user" : timelineScope.scopeKey}:${appliedSearch}`, (fresh, signal) => userPortal
    ? api.get<Workspace>("/alerts", { params: { limit: 500 }, signal }).then(({ data }) => data)
    : api.get<Workspace>("/ai/workspace", { params: { ...timelineScope.selection, search: appliedSearch, refresh: fresh || undefined }, signal }).then(({ data }) => data),
    { staleMs: 15_000, enabled: userPortal || timelineScope.ready });
  const saved = useCachedQuery(`ai-history:${userPortal}:${historyRange}:${historyPage}`, (_fresh, signal) => userPortal
    ? Promise.resolve(null)
    : api.get<HistoryPage>("/ai/history", { params: { time_range: historyRange, skip: (historyPage - 1) * 12, limit: 12 }, signal })
      .then(({ data }) => data), { staleMs: 15_000 });
  const alerts = workspace.data?.alerts ?? EMPTY_ALERTS;
  const loadingAlerts = !workspace.data && !workspace.error;
  const rows: HistoryItem[] = userPortal ? history : (saved.data?.records ?? []).map((record) => ({
    id: `${record.kind}:${record.id}`, alertId: record.alert_id ?? undefined, date: formatDateTime(record.recorded_at),
    label: record.kind === "recorded" ? "Recorded alert findings" : questions.find(([value]) => value === record.focus)?.[1] ?? "Evidence review",
    status: record.kind === "recorded" ? "Recorded" : record.result?.evidence_count === 0 ? "No evidence" : "Completed",
    result: record.result ?? { success: true, model: "Recorded investigation", cached: false,
      execution_time_seconds: 0, analysis: [record.findings, record.notes, record.recommendation].filter(Boolean).join("\n\n") },
  }));

  const selected = alerts.find((alert) => alert.id === selectedId) ?? alerts[0] ?? null;
  const analyzedCount = new Set(history.filter((item) => item.status === "Completed" && item.alertId)
    .map((item) => item.alertId)).size;
  const highRisk = alerts.filter((alert) => ["HIGH", "CRITICAL"].includes(alert.severity.toUpperCase()) || alert.risk_score >= 70).length;
  const suspicious = alerts.filter((alert) => alert.status !== "FALSE_POSITIVE" && alert.status !== "RESOLVED").length;
  const pending = Math.max(0, alerts.length - analyzedCount);

  const timeline = useMemo(() => {
    if (!userPortal) return (workspace.data?.summary?.timeline ?? []).map((point) => ({
      day: bucketLabel(point), tooltipLabel: bucketLabel(point, true), alerts: point.count,
    }));
    const days = Array.from({ length: 7 }, (_, index) => {
      const day = new Date();
      day.setHours(0, 0, 0, 0);
      day.setDate(day.getDate() - (6 - index));
      return { date: day, day: day.toLocaleDateString(undefined, { weekday: "short" }), alerts: 0 };
    });
    for (const alert of alerts) {
      const date = new Date(alert.created_at);
      const slot = days.find((item) => item.date.toDateString() === date.toDateString());
      if (slot) slot.alerts += 1;
    }
    return days;
  }, [alerts, userPortal, workspace.data?.summary]);

  const visibleAlerts = alerts.filter((alert) => {
    if (!userPortal) return true;
    const term = search.trim().toLowerCase();
    return !term || [alert.alert_type, alert.rule_name, alert.description, alert.ip_address, alert.mitre_technique_name]
      .filter(Boolean).some((value) => String(value).toLowerCase().includes(term));
  }).slice(0, 5);

  async function analyze() {
    if (mode === "manual" && !selected) { setError("Select a security alert for manual analysis."); return; }
    const operationId = `analysis:${crypto.randomUUID()}`;
    setAnalyzing(true);
    setError("");
    setResult(null);
    operations.notify({ id: operationId, title: "AI analysis", message: "Analyzing the selected security evidence.", status: "processing" });
    try {
      const response = await api.post<AnalysisResult>(userPortal ? "/ai/assistant" : "/ai/analyze", {
        focus,
        evidence_mode: evidenceMode,
        alert_id: mode === "manual" ? selected?.id : undefined,
        ...(!userPortal ? timelineScope.selection : {}),
      });
      setResult(response.data);
      operations.update(operationId, { status: "success", message: "AI analysis completed successfully." });
      if (userPortal) {
        setHistory((items) => [{ id: String(Date.now()), label: "Evidence review", alertId: mode === "manual" ? selected?.id : undefined,
          date: new Date().toLocaleString(), status: "Completed", result: response.data }, ...items].slice(0, 8));
      } else {
        invalidateCachedQueries("ai-history:false:");
        if (historyPage !== 1) setHistoryPage(1);
        else void saved.refresh();
      }
    } catch (err) {
      const message = getErrorMessage(err, "Unable to complete AI analysis.");
      operations.update(operationId, { status: "failure", message });
      setError(message);
      if (userPortal) setHistory((items) => [{ id: String(Date.now()), label: "Evidence review", alertId: mode === "manual" ? selected?.id : undefined, date: new Date().toLocaleString(), status: "Failed" as const, result: { success: false, model: "—", analysis: message, execution_time_seconds: 0, cached: false } }, ...items].slice(0, 8));
    } finally {
      setAnalyzing(false);
    }
  }

  const summary = workspace.data?.summary;
  const stats = [
    { label: userPortal ? "Alerts Reviewed This Session" : "Alerts with Recorded Findings", value: (summary?.reviewed ?? analyzedCount).toLocaleString(), icon: FileSearch, tone: "text-sky-300 bg-sky-500/10" },
    { label: "High-Risk Threats", value: (summary?.risky ?? highRisk).toLocaleString(), icon: ShieldAlert, tone: "text-rose-300 bg-rose-500/10" },
    { label: "Open Patterns", value: (summary?.open ?? suspicious).toLocaleString(), icon: TriangleAlert, tone: "text-amber-300 bg-amber-500/10" },
    { label: "Pending Analysis", value: (summary?.pending ?? pending).toLocaleString(), icon: Clock3, tone: "text-violet-300 bg-violet-500/10" },
  ];

  return (
    <section className="space-y-4 text-foreground">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2"><BrainCircuit className="text-sky-300" size={21} /><h1 className="text-2xl font-semibold tracking-tight">{userPortal ? "AI Assistant" : "AI Security Analysis"}</h1></div>
          <p className="mt-1 text-sm text-muted-foreground">Analyze threats and generate evidence-based security insights</p>
        </div>
        <button type="button" onClick={() => { if (userPortal) void workspace.refresh(); else { void workspace.refetch(); void saved.refetch(); } }} disabled={loadingAlerts} className="inline-flex items-center gap-2 rounded-lg border border-border bg-card px-3 py-2 text-sm text-foreground hover:border-sky-500/60 disabled:opacity-60">
          <RefreshCw size={15} className={loadingAlerts ? "animate-spin" : ""} /> Refresh data
        </button>
        {!userPortal && <TimelineFilter page="ai" />}
      </header>

      <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground"><Activity size={14} className="text-sky-300" /> AI analysis statistics</div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {stats.map(({ label, value, icon: Icon, tone }) => <article key={label} className={`${panel} flex items-center justify-between p-4`}>
          <div><p className="text-xs text-muted-foreground">{label}</p><p className="mt-1 text-2xl font-semibold tracking-tight">{loadingAlerts ? "—" : value}</p></div>
          <div className={`rounded-lg p-2.5 ${tone}`}><Icon size={19} /></div>
        </article>)}
      </div>

      <div className="grid gap-4 xl:grid-cols-2">
        <article className={`${panel} p-4`}>
          <div className="mb-3 flex items-center justify-between gap-2"><div><h2 className="font-semibold">Threat Analysis</h2><p className="text-xs text-muted-foreground">Choose evidence and run an AI investigation</p></div><Sparkles size={18} className="text-amber-300" /></div>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="text-xs font-medium text-muted-foreground">Evidence source
              <select value={evidenceMode} onChange={(event) => setEvidenceMode(event.target.value as "postgres" | "postgres_graph")} className="mt-1.5 w-full rounded-lg border border-border bg-card px-3 py-2.5 text-sm text-foreground outline-none focus:border-sky-500">
                <option value="postgres">PostgreSQL evidence only</option>
                <option value="postgres_graph">PostgreSQL plus verified graph context</option>
              </select>
            </label>
            <label className="text-xs font-medium text-muted-foreground">Analysis mode
              <select value={mode} onChange={(event) => setMode(event.target.value as "auto" | "manual")} className="mt-1.5 w-full rounded-lg border border-border bg-card px-3 py-2.5 text-sm text-foreground outline-none focus:border-sky-500">
                <option value="auto">Automatic · review recent events</option><option value="manual">Manual · analyze selected alert</option>
              </select>
            </label>
            <label className="text-xs font-medium text-muted-foreground">Security alert
              <select value={selected?.id ?? ""} onChange={(event) => setSelectedId(event.target.value ? Number(event.target.value) : "")} disabled={!alerts.length} className="mt-1.5 w-full rounded-lg border border-border bg-card px-3 py-2.5 text-sm text-foreground outline-none focus:border-sky-500 disabled:opacity-60">
                {!alerts.length && <option value="">No alerts available</option>}
                {alerts.map((alert) => <option value={alert.id} key={alert.id}>A-{alert.id} · {alert.rule_name || alert.alert_type} ({alert.severity})</option>)}
              </select>
            </label>
          </div>
          <label htmlFor="ai-question" className="mt-3 block text-xs font-medium text-muted-foreground">Analysis question</label>
          <select id="ai-question" value={focus} onChange={(event) => setFocus(event.target.value)} className="mt-1.5 w-full rounded-lg border border-border bg-card px-3 py-2.5 text-sm text-foreground">
            {(userPortal ? questions.slice(0, 3) : questions).map(([value, label]) =>
              <option key={value} value={value}>{label}</option>)}
          </select>
          <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
            <span className="text-xs text-muted-foreground">{mode === "auto" ? "Uses scoped PostgreSQL evidence" : selected ? `Uses alert A-${selected.id}` : "Select an alert to continue"}</span>
            <button type="button" onClick={() => void analyze()} disabled={analyzing || (mode === "manual" && !selected)} className="inline-flex items-center gap-2 rounded-lg bg-sky-500 px-4 py-2.5 text-sm font-semibold text-slate-950 transition hover:bg-sky-400 disabled:cursor-not-allowed disabled:opacity-50">
              {analyzing ? <RefreshCw size={15} className="animate-spin" /> : <Play size={15} fill="currentColor" />}{analyzing ? "Analyzing evidence…" : "Run AI analysis"}
            </button>
          </div>
          {Boolean(error || workspace.error) && <p role="alert" className="mt-3 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-200">{error || getErrorMessage(workspace.error, "Security evidence could not be loaded.")}</p>}
        </article>

        <article className={`${panel} p-4`}>
          <div className="mb-3 flex items-center justify-between"><div><h2 className="font-semibold">AI-Generated Insights</h2><p className="text-xs text-muted-foreground">Analysis output from your configured model</p></div><Zap size={18} className="text-sky-300" /></div>
          {result ? <div aria-live="polite" className="space-y-3">
            <div className="flex flex-wrap items-center gap-2 text-xs"><span className="rounded-full bg-emerald-500/10 px-2.5 py-1 font-medium text-emerald-300">{result.success ? result.evidence_count === 0 ? "No matching evidence" : "Analysis complete" : "Analysis returned an issue"}</span><span className="text-muted-foreground">{result.model} · {result.execution_time_seconds.toFixed(1)}s{result.cached ? " · cached" : ""}</span>{result.evidence_mode === "postgres_graph" && <span className="text-muted-foreground">Graph context: {result.graph_context_status || "unknown"}</span>}</div>
            <div className="max-h-56 overflow-y-auto whitespace-pre-wrap rounded-lg border border-border bg-card p-3 text-sm leading-6 text-foreground">{result.analysis}</div>
          </div> : <div className="flex min-h-36 flex-col items-center justify-center rounded-lg border border-dashed border-border bg-card px-5 text-center">
            <BrainCircuit size={24} className="mb-2 text-muted-foreground" /><p className="text-sm font-medium text-muted-foreground">Your investigation findings will appear here</p><p className="mt-1 max-w-sm text-xs leading-5 text-muted-foreground">Run an analysis to get a summary of the evidence, and suggested review steps.</p>
          </div>}
        </article>
      </div>

      <div className="grid gap-4 xl:grid-cols-[1.05fr_0.95fr]">
        <article className={`${panel} p-4`}>
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2"><div><h2 className="font-semibold">Log Analysis &amp; Attack Timeline</h2><p className="text-xs text-muted-foreground">Recent security alerts and observed volume</p></div><label className="relative"><Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground" /><input aria-label="Search security alerts" value={search} maxLength={160} onChange={(event) => setSearch(event.target.value)} placeholder="Search alerts" className="w-44 rounded-lg border border-border bg-card py-2 pl-8 pr-2 text-xs outline-none focus:border-sky-500" /></label></div>
          <div className="grid gap-4 lg:grid-cols-[1fr_0.95fr]">
            <div className="min-w-0">
              <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Related security alerts</h3>
              {visibleAlerts.length ? <div className="space-y-1.5">
                {visibleAlerts.map((alert) => <button key={alert.id} type="button" onClick={() => { setSelectedId(alert.id); setMode("manual"); }} className={`grid w-full grid-cols-[1fr_auto] gap-2 rounded-lg border px-2.5 py-2 text-left transition ${selectedId === alert.id ? "border-sky-500/50 bg-sky-500/5" : "border-transparent bg-card hover:border-border"}`}>
                  <span className="min-w-0"><span className="block truncate text-xs font-medium text-foreground">{alert.rule_name || alert.alert_type || `Alert A-${alert.id}`}</span><span className="mt-0.5 block truncate text-[11px] text-muted-foreground">{alert.ip_address || alert.description || `Alert A-${alert.id}`} · {new Date(alert.created_at).toLocaleString()}</span></span>
                  <span className={`self-center rounded px-1.5 py-1 text-[10px] font-semibold ${severityTone(alert.severity)}`}>{alert.severity}</span>
                </button>)}
              </div> : <p className="rounded-lg bg-card p-3 text-xs text-muted-foreground">{loadingAlerts ? "Loading alerts…" : "No matching security alerts."}</p>}
            </div>
            <div className="min-w-0 border-t border-border pt-3 lg:border-l lg:border-t-0 lg:pl-4 lg:pt-0">
              <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Seven-day alert activity</h3>
              <AnalysisActivity timeline={timeline} userPortal={userPortal} loading={loadingAlerts} />
            </div>
          </div>
        </article>

        <article className={`${panel} p-4`}>
          <div className="mb-3 flex items-center justify-between"><div><h2 className="font-semibold">Threat Summary</h2><p className="text-xs text-muted-foreground">Selected evidence for investigation</p></div><AlertTriangle size={18} className="text-amber-300" /></div>
          {selected ? <div className="space-y-3">
            <div className="rounded-lg border border-border bg-card p-3">
              <div className="flex flex-wrap items-center justify-between gap-2"><p className="text-sm font-semibold">{selected.rule_name || selected.alert_type}</p><span className={`rounded px-2 py-1 text-[10px] font-bold ${severityTone(selected.severity)}`}>{selected.severity}</span></div>
              <p className="mt-2 text-sm leading-5 text-muted-foreground">{selected.description || "No description was supplied with this alert."}</p>
              <div className="mt-3 grid grid-cols-2 gap-3 text-xs"><div><p className="text-muted-foreground">Risk score</p><p className="mt-1 font-medium text-foreground">{selected.risk_score ?? "—"}</p></div><div><p className="text-muted-foreground">Model confidence</p><p className="mt-1 font-medium text-foreground">{selected.confidence == null ? "Not calibrated" : `${(selected.confidence * 100).toFixed(1)}%`}</p></div><div><p className="text-muted-foreground">Assessment score (heuristic)</p><p className="mt-1 font-medium text-foreground">{selected.confidence_score == null ? "—" : `${selected.confidence_score}%`}</p></div><div><p className="text-muted-foreground">Source IP</p><p className="mt-1 font-medium text-foreground">{selected.ip_address || "—"}</p></div><div><p className="text-muted-foreground">MITRE technique</p><p className="mt-1 font-medium text-foreground">{selected.mitre_technique_id ? `${selected.mitre_technique_id} · ${selected.mitre_technique_name || "Technique"}` : "Not mapped"}</p></div></div>
            </div>
            <div><h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Recommended next steps</h3><p className="rounded-lg border border-border bg-card p-3 text-sm leading-5 text-muted-foreground">{selected.recommended_action || "Review the source and affected assets, validate this activity with the system owner, and contain the event if it is confirmed malicious."}</p></div>
          </div> : <div className="rounded-lg border border-dashed border-border bg-card p-5 text-center text-sm text-muted-foreground">Select an alert to view its evidence summary.</div>}
        </article>
      </div>

      <div className="grid gap-4 xl:grid-cols-2">
        <article className={`${panel} p-4`}>
          <div className="mb-3 flex items-center gap-2"><CheckCircle2 size={17} className="text-emerald-300" /><div><h2 className="font-semibold">Investigation Guidance</h2><p className="text-xs text-muted-foreground">Actions grounded in the selected alert</p></div></div>
          {selected ? <div className="space-y-2 text-sm text-muted-foreground">
            <p className="flex items-start gap-2"><span className="mt-0.5 text-sky-300">01</span><span>Validate the event with the owner of <strong className="font-medium text-foreground">{selected.source_filename || "the affected log source"}</strong>.</span></p>
            <p className="flex items-start gap-2"><span className="mt-0.5 text-sky-300">02</span><span>Correlate the source IP, timestamp, and related alerts before containment.</span></p>
            <p className="flex items-start gap-2"><span className="mt-0.5 text-sky-300">03</span><span>Use AI analysis to summarize evidence and prioritize evidence review.</span></p>
          </div> : <p className="text-sm text-muted-foreground">Select an alert to see investigation guidance.</p>}
        </article>
        <article className={`${panel} p-4`}>
          <div className="mb-3 flex items-center justify-between"><div><h2 className="font-semibold">AI Analysis History</h2><p className="text-xs text-muted-foreground">{userPortal ? "Runs from this session" : "Saved runs and recorded alert findings"}</p></div><Clock3 size={17} className="text-muted-foreground" /></div>
          {!userPortal && <TimeRangeSelect label="Analysis history time range" includeMonth value={historyRange} onChange={(value) => { setHistoryRange(value); setHistoryPage(1); }} className="mb-2 rounded-md border border-border bg-card p-2 text-xs" />}
          {Boolean(saved.error) && <p role="alert" className="mb-2 text-xs text-rose-300">Analysis history could not be loaded.</p>}
          {rows.length ? <div className="overflow-x-auto"><table className="w-full text-left text-xs"><thead className="text-muted-foreground"><tr><th className="pb-2 font-medium">Analysis</th><th className="pb-2 font-medium">Alert ID</th><th className="pb-2 font-medium">Date</th><th className="pb-2 font-medium">Status</th><th /></tr></thead><tbody>{rows.map((item) => <tr key={item.id} className="border-t border-border"><td className="py-2.5 text-foreground">{item.label}</td><td className="py-2.5 text-muted-foreground">{item.alertId ? `A-${item.alertId}` : "Recent events"}</td><td className="py-2.5 text-muted-foreground">{item.date}</td><td className={`py-2.5 ${item.status === "Completed" ? "text-emerald-300" : "text-rose-300"}`}>{item.status}</td><td className="py-2.5"><button type="button" onClick={() => setResult(item.result)} className="inline-flex items-center gap-1 rounded bg-sky-500/15 px-2 py-1 font-medium text-sky-300 hover:bg-sky-500/25">View <ArrowUpRight size={12} /></button></td></tr>)}</tbody></table></div> : <p className="rounded-lg bg-card p-3 text-sm text-muted-foreground" role="status">{userPortal ? "Analysis runs from this session will appear here." :
            !saved.data && !saved.error ? "Loading saved analysis..." : "No saved analysis matched this time range."}</p>}
          {!userPortal && <div className="mt-2 flex items-center justify-end gap-2 text-xs text-muted-foreground">
            <span>Page {historyPage}</span>
            <Button size="sm" variant="outline" disabled={historyPage === 1} onClick={() => setHistoryPage(historyPage - 1)}>Previous analyses</Button>
            <Button size="sm" variant="outline" disabled={!saved.data?.has_more} onClick={() => setHistoryPage(historyPage + 1)}>Next analyses</Button>
          </div>}
        </article>
      </div>
    </section>
  );
}

const AnalysisActivity = memo(function AnalysisActivity({ timeline, userPortal, loading }: {
  timeline: { day: string; alerts: number }[]; userPortal: boolean; loading: boolean;
}) {
  const chart = useChartTheme();
  const container = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(userPortal || typeof IntersectionObserver === "undefined");
  useEffect(() => {
    if (visible || !container.current) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) {
        setVisible(true);
        observer.disconnect();
      }
    }, { rootMargin: "100px" });
    observer.observe(container.current);
    return () => observer.disconnect();
  }, [visible]);
  return <div ref={container} className="h-44">
    {timeline.length && visible ? <ResponsiveContainer width="100%" height="100%">
      <AreaPlot data={timeline}>
        {chartGradients(chart.id + "-timeline", [CHART_COLORS.cyan])}
        <CartesianGrid {...CHART_GRID} vertical={false} />
        <XAxis dataKey="day" tick={{ ...CHART_AXIS, fontSize: 10 }} axisLine={false} tickLine={false} />
        <YAxis allowDecimals={false} width={26} tick={{ ...CHART_AXIS, fontSize: 10 }} axisLine={false} tickLine={false} />
        <Area dataKey="alerts" name="Alerts" {...chartArea(chart.id + "-timeline", CHART_COLORS.cyan)}
          isAnimationActive={userPortal && chart.animation.isAnimationActive} />
      </AreaPlot>
    </ResponsiveContainer> : <p className="grid h-full place-items-center text-xs text-muted-foreground">
      {loading || timeline.length ? "Loading activity..." : "No recent alert activity."}
    </p>}
  </div>;
});
