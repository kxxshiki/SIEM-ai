import { useCallback, useEffect, useState, type ReactNode } from "react";
import {
  Area, AreaChart, Bar, BarChart, CartesianGrid, Cell, Legend, Line, LineChart,
  Pie, PieChart, ResponsiveContainer, Tooltip, XAxis, YAxis,
} from "recharts";
import { Activity, AlertTriangle, Download, FileText, RefreshCw, ShieldCheck } from "lucide-react";
import { api, getErrorMessage } from "@/lib/api";
import { statusLabel } from "@/components/StatusBadge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Select } from "@/components/ui/select";
import type { DashboardSummary, UploadHistoryItem } from "@/types";
import type { Alert } from "@/types/alert.types";

interface AlertResponse { total: number; alerts: Alert[] }
interface ReportLog {
  id: number;
  timestamp: string;
  source?: string | null;
  event_type?: string | null;
  ip_address?: string | null;
  severity?: string | null;
  source_file?: string | null;
}
interface LogResponse { total: number; logs: ReportLog[] }
interface ReportData {
  summary: DashboardSummary;
  alerts: Alert[];
  alertTotal: number;
  logs: ReportLog[];
  logTotal: number;
  uploads: UploadHistoryItem[];
  generatedAt: string;
  rangeDays: number;
}

const PALETTE = ["#8b5cf6", "#22d3ee", "#34d399", "#fbbf24", "#fb7185", "#60a5fa", "#f97316", "#a3e635"];
const SEVERITY_COLORS: Record<string, string> = {
  critical: "#fb7185", high: "#f97316", medium: "#fbbf24", low: "#34d399",
};
const STATUS_COLORS: Record<string, string> = {
  NEW: "#60a5fa", UNDER_INVESTIGATION: "#fbbf24", CONFIRMED_THREAT: "#fb7185",
  FALSE_POSITIVE: "#94a3b8", RESOLVED: "#34d399",
};
const AXIS = { fill: "#a1a1b5", fontSize: 11 };
const GRID = "rgba(148,163,184,0.16)";
const TOOLTIP = {
  background: "hsl(var(--card))", border: "1px solid hsl(var(--border))",
  borderRadius: 8, color: "hsl(var(--foreground))", fontSize: 12,
};

function dateText(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function csvCell(value: unknown): string {
  let text = value == null ? "" : String(value);
  if (/^[=+@\-\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

function downloadReportCsv(report: ReportData, rangeDays: number) {
  const shownAlerts = report.alerts.slice(0, 10);
  const shownLogs = report.logs.slice(0, 10);
  const shownUploads = report.uploads.slice(0, 5);
  const rows: unknown[][] = [
    ["SIEM AI Security Report"],
    ["Generated at", dateText(report.generatedAt)],
    ["Chart range", `${report.rangeDays} days`],
    ["Executive summary"],
    ["Metric", "Value"],
    ["Logs uploaded", report.summary.total_logs],
    ["Total alerts", report.summary.total_alerts],
    ["Active alerts", report.summary.active_alerts],
    ["Threats today", report.summary.threats_today],
    ["Critical open", report.summary.critical_open_alerts],
    ["Confirmed threats", report.summary.confirmed_threats],
    [], ["Threat trend"], ["Date", "Alerts"],
    ...report.summary.threat_trend.map((item) => [item.date, item.count]),
    [], ["Log volume"], ["Date", "Logs"],
    ...report.summary.log_volume.map((item) => [item.date, item.count]),
    [], ["Attack types"], ["Attack type", "Alerts"],
    ...report.summary.attack_types.map((item) => [item.name, item.count]),
    [], ["Threat intelligence summary"], ["Observed alert type", "Count", "Data source"],
    ...report.summary.attack_types.map((item) => [item.name, item.count, "Alerts generated from uploaded logs; external feeds not configured"]),
    [], ["Severity breakdown"], ["Severity", "Alerts"],
    ...report.summary.severity_breakdown.map((item) => [item.name, item.count]),
    [], ["Alert status"], ["Status", "Alerts"],
    ...report.summary.status_breakdown.map((item) => [statusLabel(item.name), item.count]),
    [], ["Recent incidents (latest 10)"],
    ["Alert ID", "Created", "Uploaded file", "Alert", "Severity", "Risk score", "Status", "Source IP"],
    ...shownAlerts.map((alert) => [alert.id, alert.created_at, alert.source_filename, alert.rule_name || alert.alert_type, alert.severity, alert.risk_score, statusLabel(alert.status), alert.ip_address]),
    [], ["System logs (latest 10)"],
    ["Timestamp", "File", "Source", "Event type", "Severity", "Source IP"],
    ...shownLogs.map((log) => [log.timestamp, log.source_file, log.source, log.event_type, log.severity, log.ip_address]),
    [], ["Recently uploaded files (latest 5)"],
    ["Filename", "Uploaded at", "Logs parsed", "Alerts created"],
    ...shownUploads.map((upload) => [upload.filename, upload.created_at, upload.logs_parsed, upload.alerts_created]),
    [], ["Compliance status"], ["Status", "Details"], ["Not configured", "No compliance framework or checks are connected to this project."],
    [], ["Data note", `Recent incidents and system logs show up to 10 rows each. Alert and log totals are exact backend totals; trend charts reflect the selected ${report.rangeDays}-day range.`],
  ];
  const csv = `\uFEFF${rows.map((row) => row.map(csvCell).join(",")).join("\r\n")}`;
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `siem-security-report-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

function ChartPanel({ title, subtitle, children, empty }: { title: string; subtitle: string; children: ReactNode; empty: boolean }) {
  return (
    <Card className="border-border/80 bg-card/95">
      <CardHeader className="pb-2">
        <CardTitle className="text-sm">{title}</CardTitle>
        <CardDescription>{subtitle}</CardDescription>
      </CardHeader>
      <CardContent>{empty ? <div className="grid h-[230px] place-items-center text-sm text-muted-foreground">No data available for this chart.</div> : <div className="h-[230px]">{children}</div>}</CardContent>
    </Card>
  );
}

export default function Reports() {
  const [rangeDays, setRangeDays] = useState(7);
  const [report, setReport] = useState<ReportData | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");

  const loadReport = useCallback(async (force = false) => {
    setRefreshing(force);
    setLoading(true);
    try {
      const [summaryRes, alertsRes, logsRes, uploadsRes] = await Promise.all([
        api.get<DashboardSummary>("/dashboard/summary", { params: { days: rangeDays, refresh: force || undefined } }),
        api.get<AlertResponse>("/alerts", { params: { limit: 500 } }),
        api.get<LogResponse>("/logs", { params: { limit: 500 } }),
        api.get<UploadHistoryItem[]>("/logs/uploads"),
      ]);
      setReport({
        summary: summaryRes.data,
        alerts: alertsRes.data.alerts,
        alertTotal: alertsRes.data.total,
        logs: logsRes.data.logs,
        logTotal: logsRes.data.total,
        uploads: uploadsRes.data,
        generatedAt: summaryRes.data.generated_at,
        rangeDays,
      });
      setError("");
    } catch (err) {
      setError(getErrorMessage(err, "Could not load report data from the backend."));
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [rangeDays]);

  useEffect(() => {
    void loadReport();
    const timer = window.setInterval(() => {
      if (!document.hidden) void loadReport();
    }, 30000);
    return () => window.clearInterval(timer);
  }, [loadReport]);

  const severityData = report?.summary.severity_breakdown.map((item) => ({
    ...item, color: SEVERITY_COLORS[item.name.toLowerCase()] ?? "#8b5cf6",
  })) ?? [];
  const statusData = report?.summary.status_breakdown.map((item) => ({
    ...item, label: statusLabel(item.name),
  })) ?? [];
  const activeAlerts = report?.summary.active_alerts ?? 0;

  if (loading && !report) {
    return <main className="mx-auto max-w-[1400px] space-y-5"><div><p className="text-[11px] font-semibold uppercase tracking-widest text-muted-foreground">Security intelligence</p><h1 className="text-2xl font-bold">Reports</h1></div><Card className="p-10 text-center text-muted-foreground"><Activity className="mx-auto mb-3 animate-pulse text-primary" />Loading live report data…</Card></main>;
  }

  if (!report) {
    return <main className="mx-auto max-w-[1400px] space-y-5"><div><p className="text-[11px] font-semibold uppercase tracking-widest text-muted-foreground">Security intelligence</p><h1 className="text-2xl font-bold">Reports</h1></div><div role="alert" className="rounded-lg border border-red-500/30 bg-red-500/10 p-4 text-sm text-red-400">{error || "No report data is available."}<Button className="ml-3" size="sm" variant="outline" onClick={() => void loadReport(true)}>Retry</Button></div></main>;
  }

  const metrics = [
    { label: "Logs uploaded", value: report.summary.total_logs, icon: FileText, color: "text-cyan-300" },
    { label: "Total alerts", value: report.summary.total_alerts, icon: AlertTriangle, color: "text-amber-300" },
    { label: "Active alerts", value: activeAlerts, icon: Activity, color: "text-purple-300" },
    { label: "Threats today", value: report.summary.threats_today, icon: AlertTriangle, color: "text-orange-300" },
    { label: "Critical open", value: report.summary.critical_open_alerts, icon: ShieldCheck, color: "text-rose-300" },
    { label: "Confirmed threats", value: report.summary.confirmed_threats, icon: ShieldCheck, color: "text-emerald-300" },
  ];
  const recentAlerts = report.alerts.slice(0, 10);
  const recentLogs = report.logs.slice(0, 10);
  const recentUploads = report.uploads.slice(0, 5);

  return (
    <main className="mx-auto max-w-[1400px] space-y-5">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="text-[11px] font-semibold uppercase tracking-[0.2em] text-muted-foreground">Security intelligence</p>
          <h1 className="mt-1 text-2xl font-bold tracking-tight">Security Reports</h1>
          <p className="mt-1 text-sm text-muted-foreground">Live report generated {dateText(report.generatedAt)}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-2 text-xs font-medium text-foreground">Chart range
            <Select aria-label="Report chart range" value={String(rangeDays)} className="w-auto" onChange={(event) => setRangeDays(Number(event.target.value))}>
              <option value="7">7 days</option><option value="30">30 days</option><option value="90">90 days</option>
            </Select>
          </label>
          <Button variant="outline" size="sm" onClick={() => void loadReport(true)} disabled={refreshing}><RefreshCw size={14} className={refreshing ? "animate-spin" : ""} />Refresh</Button>
          <Button variant="gradient" size="sm" onClick={() => downloadReportCsv(report, report.rangeDays)}><Download size={14} />Export CSV</Button>
        </div>
      </header>

      {error && <div role="alert" className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-2 text-sm text-amber-200">Could not refresh report data. Showing the last successful report. {error}</div>}

      <Card className="border-primary/25 bg-card/95">
        <CardHeader className="pb-2"><CardTitle className="text-sm">Executive summary</CardTitle></CardHeader>
        <CardContent><p className="text-sm leading-relaxed text-muted-foreground">
          The backend has processed <strong className="text-foreground">{report.summary.total_logs.toLocaleString()} logs</strong> and recorded <strong className="text-foreground">{report.summary.total_alerts.toLocaleString()} alerts</strong>. <strong className="text-foreground">{activeAlerts.toLocaleString()}</strong> alerts are active, including <strong className="text-foreground">{report.summary.critical_open_alerts.toLocaleString()} critical open</strong>; <strong className="text-foreground">{report.summary.confirmed_threats.toLocaleString()}</strong> are confirmed threats. Trend charts cover {report.rangeDays} days.
        </p></CardContent>
      </Card>

      <section aria-label="Key security metrics" className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-6">
        {metrics.map(({ label, value, icon: Icon, color }) => (
          <Card key={label} className="border-border/80 bg-card/95 p-4">
            <div className="flex items-center justify-between"><span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{label}</span><Icon size={17} className={color} /></div>
            <p className="mt-3 text-3xl font-bold tabular-nums">{value.toLocaleString()}</p>
          </Card>
        ))}
      </section>

      <section aria-label="Report charts" className="grid gap-4 xl:grid-cols-2">
        <ChartPanel title="Threat trend" subtitle={`Alerts created per day · ${report.rangeDays} days`} empty={!report.summary.threat_trend.some((point) => point.count > 0)}>
          <ResponsiveContainer width="100%" height="100%"><LineChart data={report.summary.threat_trend}><CartesianGrid stroke={GRID} vertical={false} /><XAxis dataKey="date" tick={AXIS} interval="preserveStartEnd" tickFormatter={(date: string) => date.slice(5)} /><YAxis tick={AXIS} allowDecimals={false} /><Tooltip contentStyle={TOOLTIP} /><Line dataKey="count" name="Alerts" stroke="#8b5cf6" strokeWidth={2.5} dot={{ r: 3 }} /></LineChart></ResponsiveContainer>
        </ChartPanel>
        <ChartPanel title="Alert severity" subtitle="Severity breakdown across visible alerts" empty={!severityData.length}>
          <ResponsiveContainer width="100%" height="100%"><BarChart data={severityData}><CartesianGrid stroke={GRID} vertical={false} /><XAxis dataKey="name" tick={AXIS} tickFormatter={(name: string) => name.charAt(0).toUpperCase() + name.slice(1)} /><YAxis tick={AXIS} allowDecimals={false} /><Tooltip contentStyle={TOOLTIP} /><Bar dataKey="count" name="Alerts" radius={[4, 4, 0, 0]}>{severityData.map((item) => <Cell key={item.name} fill={item.color} />)}</Bar></BarChart></ResponsiveContainer>
        </ChartPanel>
        <ChartPanel title="Log volume" subtitle={`Logs ingested per day · ${report.rangeDays} days`} empty={!report.summary.log_volume.some((point) => point.count > 0)}>
          <ResponsiveContainer width="100%" height="100%"><AreaChart data={report.summary.log_volume}><defs><linearGradient id="reportLogGradient" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor="#06b6d4" stopOpacity={0.45} /><stop offset="100%" stopColor="#06b6d4" stopOpacity={0} /></linearGradient></defs><CartesianGrid stroke={GRID} vertical={false} /><XAxis dataKey="date" tick={AXIS} interval="preserveStartEnd" tickFormatter={(date: string) => date.slice(5)} /><YAxis tick={AXIS} allowDecimals={false} /><Tooltip contentStyle={TOOLTIP} /><Area dataKey="count" name="Logs" stroke="#06b6d4" strokeWidth={2} fill="url(#reportLogGradient)" /></AreaChart></ResponsiveContainer>
        </ChartPanel>
        <ChartPanel title="Alert status" subtitle="Current lifecycle status from the backend" empty={!statusData.length}>
          <ResponsiveContainer width="100%" height="100%"><PieChart><Pie data={statusData} dataKey="count" nameKey="label" innerRadius={52} outerRadius={82} paddingAngle={2}>{statusData.map((item) => <Cell key={item.name} fill={STATUS_COLORS[item.name] ?? "#8b5cf6"} />)}</Pie><Tooltip contentStyle={TOOLTIP} /><Legend wrapperStyle={{ color: "#cbd5e1", fontSize: 11 }} /></PieChart></ResponsiveContainer>
        </ChartPanel>
        <ChartPanel title="Attack types" subtitle="Most common alert categories" empty={!report.summary.attack_types.length}>
          <ResponsiveContainer width="100%" height="100%"><BarChart data={report.summary.attack_types}><CartesianGrid stroke={GRID} vertical={false} /><XAxis dataKey="name" tick={AXIS} interval={0} angle={-15} textAnchor="end" height={55} /><YAxis tick={AXIS} allowDecimals={false} /><Tooltip contentStyle={TOOLTIP} /><Bar dataKey="count" name="Alerts" radius={[4, 4, 0, 0]}>{report.summary.attack_types.map((item, index) => <Cell key={item.name} fill={PALETTE[index % PALETTE.length]} />)}</Bar></BarChart></ResponsiveContainer>
        </ChartPanel>
        <ChartPanel title="Remediation activity" subtitle="Alerts by current resolution status" empty={!statusData.length}>
          <ResponsiveContainer width="100%" height="100%"><BarChart data={statusData} layout="vertical" margin={{ left: 18 }}><CartesianGrid stroke={GRID} horizontal={false} /><XAxis type="number" tick={AXIS} allowDecimals={false} /><YAxis type="category" dataKey="label" width={125} tick={AXIS} /><Tooltip contentStyle={TOOLTIP} /><Bar dataKey="count" name="Alerts" radius={[0, 4, 4, 0]}>{statusData.map((item) => <Cell key={item.name} fill={STATUS_COLORS[item.name] ?? "#8b5cf6"} />)}</Bar></BarChart></ResponsiveContainer>
        </ChartPanel>
      </section>

      <section className="grid gap-4 xl:grid-cols-2">
        <Card className="border-border/80 bg-card/95">
          <CardHeader className="pb-2"><CardTitle className="text-sm">Threat intelligence summary</CardTitle><CardDescription>Observed alert types from uploaded logs</CardDescription></CardHeader>
          <CardContent>
            {report.summary.attack_types.length ? <ul className="divide-y divide-border/70">{report.summary.attack_types.slice(0, 6).map((item, index) => <li key={item.name} className="flex items-center gap-3 py-2.5"><span className="flex h-7 w-7 items-center justify-center rounded-lg bg-primary/10 text-xs font-bold text-primary">{index + 1}</span><span className="min-w-0 flex-1 truncate text-sm">{item.name}</span><span className="text-sm font-semibold tabular-nums">{item.count.toLocaleString()}</span></li>)}</ul> : <p className="py-8 text-center text-sm text-muted-foreground">No alert types observed yet.</p>}
            <p className="mt-3 border-t border-border/70 pt-3 text-xs text-muted-foreground">Counts come from detections in your uploaded logs. No external threat feed is configured.</p>
          </CardContent>
        </Card>
        <Card className="border-border/80 bg-card/95">
          <CardHeader className="pb-2"><CardTitle className="text-sm">Compliance status</CardTitle><CardDescription>Policy and framework checks</CardDescription></CardHeader>
          <CardContent>
            <div className="flex min-h-28 items-center gap-4 rounded-xl border border-amber-500/20 bg-amber-500/5 p-4">
              <ShieldCheck className="shrink-0 text-amber-300" size={25} />
              <div><p className="font-semibold text-amber-200">Not configured</p><p className="mt-1 text-sm text-muted-foreground">No compliance framework or policy checks are connected, so this report cannot provide a compliance score.</p></div>
            </div>
          </CardContent>
        </Card>
      </section>

      <Card className="overflow-hidden border-border/80 bg-card/95">
        <CardHeader className="border-b border-border/70 pb-3"><CardTitle className="text-sm">Recent incidents</CardTitle><CardDescription>Latest {recentAlerts.length} of {report.alertTotal.toLocaleString()} alerts visible to your account.</CardDescription></CardHeader>
        <CardContent className="overflow-x-auto p-0"><table className="w-full min-w-[850px] text-left text-xs"><thead className="bg-muted/40 text-[10px] uppercase tracking-wider text-muted-foreground"><tr>{["ID", "Created", "Uploaded file", "Incident", "Severity", "Risk", "Status"].map((label) => <th key={label} className="px-4 py-3 font-semibold">{label}</th>)}</tr></thead><tbody className="divide-y divide-border/70">{recentAlerts.length ? recentAlerts.map((alert) => <tr key={alert.id} className="hover:bg-accent/30"><td className="px-4 py-3 font-mono">{alert.id}</td><td className="whitespace-nowrap px-4 py-3 text-muted-foreground">{dateText(alert.created_at)}</td><td className="max-w-40 truncate px-4 py-3" title={alert.source_filename || ""}>{alert.source_filename || "—"}</td><td className="max-w-56 truncate px-4 py-3">{alert.rule_name || alert.alert_type}</td><td className="px-4 py-3 capitalize">{alert.severity}</td><td className="px-4 py-3 tabular-nums">{Number(alert.risk_score).toFixed(1)}</td><td className="px-4 py-3">{statusLabel(alert.status)}</td></tr>) : <tr><td colSpan={7} className="px-4 py-10 text-center text-muted-foreground">No incidents in this report.</td></tr>}</tbody></table></CardContent>
      </Card>

      <div className="grid gap-4 xl:grid-cols-2">
        <Card className="overflow-hidden border-border/80 bg-card/95">
          <CardHeader className="border-b border-border/70 pb-3"><CardTitle className="text-sm">System logs</CardTitle><CardDescription>Latest {recentLogs.length} of {report.logTotal.toLocaleString()} logs visible to your account.</CardDescription></CardHeader>
          <CardContent className="overflow-x-auto p-0"><table className="w-full min-w-[650px] text-left text-xs"><thead className="bg-muted/40 text-[10px] uppercase tracking-wider text-muted-foreground"><tr>{["Timestamp", "File", "Source", "Event", "Severity", "IP"].map((label) => <th key={label} className="px-3 py-3 font-semibold">{label}</th>)}</tr></thead><tbody className="divide-y divide-border/70">{recentLogs.length ? recentLogs.map((log) => <tr key={log.id} className="hover:bg-accent/30"><td className="whitespace-nowrap px-3 py-2.5 text-muted-foreground">{dateText(log.timestamp)}</td><td className="max-w-28 truncate px-3 py-2.5" title={log.source_file || ""}>{log.source_file || "—"}</td><td className="px-3 py-2.5">{log.source || "—"}</td><td className="px-3 py-2.5">{log.event_type || "—"}</td><td className="px-3 py-2.5">{log.severity || "—"}</td><td className="px-3 py-2.5 font-mono">{log.ip_address || "—"}</td></tr>) : <tr><td colSpan={6} className="px-3 py-10 text-center text-muted-foreground">No logs found.</td></tr>}</tbody></table></CardContent>
        </Card>
        <Card className="overflow-hidden border-border/80 bg-card/95">
          <CardHeader className="border-b border-border/70 pb-3"><CardTitle className="text-sm">Recent uploads</CardTitle><CardDescription>Latest {recentUploads.length} of {report.uploads.length} upload records.</CardDescription></CardHeader>
          <CardContent className="p-0">{recentUploads.length ? <ul className="divide-y divide-border/70">{recentUploads.map((upload) => <li key={upload.id} className="flex items-center gap-3 px-4 py-3"><FileText size={16} className="shrink-0 text-primary" /><span className="min-w-0 flex-1"><span className="block truncate text-sm">{upload.filename || "uploaded-log"}</span><span className="text-xs text-muted-foreground">{dateText(upload.created_at)}</span></span><span className="text-xs text-muted-foreground">{upload.logs_parsed.toLocaleString()} logs</span><span className="text-xs text-primary">{upload.alerts_created.toLocaleString()} alerts · {upload.status}</span></li>)}</ul> : <p className="p-8 text-center text-sm text-muted-foreground">No uploaded files found.</p>}</CardContent>
        </Card>
      </div>

      <p className="text-xs text-muted-foreground">Report data comes from your authenticated backend scope. Alert and log totals are backend totals; tables show the latest 10 rows. Threat feeds, compliance mappings, and scheduled delivery are not configured in this project.</p>
    </main>
  );
}
