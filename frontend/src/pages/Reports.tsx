import { AreaPlot, BarPlot, LinePlot, CHART_ACTIVE_BAR } from "@/components/ui/ChartPlot";
import { CHART_AXIS, CHART_GRID, CHART_COLORS, CHART_PALETTE, CHART_LEGEND, CHART_TOOLTIP, CHART_SEVERITY, CHART_STATUS, chartArea, chartGradients, chartPaint, severityColor, useChartTheme } from "@/components/ui/chartTheme";
import { useState, type ReactNode } from "react";
import {
  Area, Bar, CartesianGrid, Cell, Legend, Line,
  Pie, PieChart, ResponsiveContainer, Tooltip, XAxis, YAxis,
  Treemap,
} from "recharts";
import { Activity, AlertTriangle, Download, FileText, RefreshCw, ShieldCheck } from "lucide-react";
import { api, getErrorMessage } from "@/lib/api";
import { useCachedQuery } from "@/lib/queryCache";
import { statusLabel } from "@/components/StatusBadge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Select } from "@/components/ui/select";
import type { DashboardSummary, UploadHistoryItem } from "@/types";
import type { Alert } from "@/types/alert.types";
import { TimelineFilter, usePortalTimeline } from "@/context/PortalTimeline";

interface AlertResponse { total: number; alerts: Alert[] }
interface ReportLog {
  id: number;
  ingested_at?: string;
  event_at?: string | null;
  timestamp?: string;
  source?: string | null;
  event_type?: string | null;
  ip_address?: string | null;
  severity?: string | null;
  source_file?: string | null;
}
interface LogResponse { total: number; logs: ReportLog[] }
interface ControlEvidence {
  framework: string; control: string; title: string; status: string; evidence: string; gap: string;
}
interface ReportData {
  compliance?: ControlEvidence[];
  bucket?: DashboardSummary["bucket"];
  total_uploads?: number;
  summary: DashboardSummary & { reviewed_alerts?: number; remediation_activity?: ({ date: string } & Record<"critical" | "high" | "medium" | "low" | "other", number>)[] };
  alerts: Alert[];
  logs: ReportLog[];
  uploads: UploadHistoryItem[];
  generatedAt: string;
  time_basis?: "upload" | "event";
}

const REPORT_RANGES = {
  session: "Current Session", previous_session: "Previous Session", "24h": "Last 24 Hours", "7d": "Last 7 Days", "30d": "Last 30 Days",
  all: "All Time", custom: "Custom Date Range",
} as const;
type ReportRange = keyof typeof REPORT_RANGES;
const USER_TIMELINE_LABELS = {
  session: "Current Session", previous_session: "Previous Session", "24h": "Last 24 Hours",
  "7d": "Last 7 Days", "30d": "Last 30 Days", all: "All Time", custom: "Custom Date Range",
} as const;

function dateText(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function csvCell(value: unknown): string {
  let text = value == null ? "" : String(value);
  if (/^[=+@\-\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

const SEVERITY_SERIES = [
  ["critical", "Critical"], ["high", "High"], ["medium", "Medium"], ["low", "Low"], ["other", "Other"],
] as const;

function formatBucket(value: string, bucket?: string) {
  const date = new Date(/[zZ]|[+-]\d\d:\d\d$/.test(value) ? value : `${value}Z`);
  if (Number.isNaN(date.getTime())) return value;
  if (bucket === "second") return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", timeZone: "UTC" });
  if (bucket === "minute" || bucket === "hour") return date.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "UTC" });
  if (bucket === "year") return date.toLocaleDateString([], { year: "numeric", timeZone: "UTC" });
  if (bucket === "month") return date.toLocaleDateString([], { month: "short", year: "numeric", timeZone: "UTC" });
  return date.toLocaleDateString([], { month: "short", day: "numeric", timeZone: "UTC" });
}

function AttackTypeTreemapCell({
  x = 0, y = 0, width = 0, height = 0, index = 0, name = "", value = 0,
}: { x?: number; y?: number; width?: number; height?: number; index?: number; name?: string; value?: number }) {
  const color = CHART_PALETTE[index % CHART_PALETTE.length];
  const label = String(name);
  const count = Number(value).toLocaleString();
  return <g>
    <rect x={x} y={y} width={width} height={height} rx={5} fill={color} fillOpacity={0.68} stroke="hsl(var(--card))" strokeWidth={2} />
    {width > 56 && height > 25 && <text x={x + 8} y={y + 17} fill="hsl(var(--foreground))" fontSize={Math.min(12, Math.max(9, width / 13))} fontWeight={600}>
      {label.length > Math.floor(width / 7) ? `${label.slice(0, Math.max(4, Math.floor(width / 7) - 1))}…` : label}
    </text>}
    {width > 62 && height > 43 && <text x={x + 8} y={y + 34} fill="hsl(var(--foreground))" fillOpacity={0.8} fontSize={10}>{count} alerts</text>}
  </g>;
}

function downloadReportCsv(report: ReportData, rangeLabel: string) {
  const shownAlerts = report.alerts.slice(0, 10);
  const shownLogs = report.logs.slice(0, 10);
  const shownUploads = report.uploads.slice(0, 5);
  const rows: unknown[][] = [
    ["SIEM AI Security Report"],
    ["Generated at", dateText(report.generatedAt)],
    ["Chart range", rangeLabel],
    ["Executive summary"],
    ["Metric", "Value"],
    ["Logs uploaded", report.summary.total_logs],
    ["Total alerts", report.summary.total_alerts],
    ["Active alerts", report.summary.active_alerts],
    [report.compliance ? "Investigated in period" : "Threats today", report.summary.reviewed_alerts ?? report.summary.threats_today],
    ["Critical open", report.summary.critical_open_alerts],
    ["Confirmed threats", report.summary.confirmed_threats],
    [], ["Threat trend"], report.summary.severity_trend?.length
      ? ["Bucket", "Critical", "High", "Medium", "Low", "Other"]
      : ["Date", "Alerts"],
    ...(report.summary.severity_trend?.length
      ? report.summary.severity_trend.map((item) => [item.date, item.critical, item.high, item.medium, item.low, item.other])
      : report.summary.threat_trend.map((item) => [item.date, item.count])),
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
    [], ["Compliance readiness"], ["Framework", "Control", "Status", "Evidence", "Evidence gap"],
    ...(report.compliance ?? []).map((item) => [item.framework, item.control, item.status, item.evidence, item.gap]),
    [], ["Data note", "Recent incidents and system logs show up to 10 rows each. Alert and log totals are exact backend totals. Charts reflect the selected period."],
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
    <Card className="border-border bg-card">
      <CardHeader className="pb-2">
        <CardTitle className="text-sm">{title}</CardTitle>
        <CardDescription>{subtitle}</CardDescription>
      </CardHeader>
      <CardContent>{empty ? <div className="grid h-[230px] place-items-center text-sm text-muted-foreground">No data available for this chart.</div> : <div className="h-[230px]">{children}</div>}</CardContent>
    </Card>
  );
}

export default function Reports({ admin = false }: { admin?: boolean }) {
  const chart = useChartTheme(!admin);
  const reportTimeline = usePortalTimeline("reports");
  const [refreshing, setRefreshing] = useState(false);
  const [period, setPeriod] = useState<ReportRange>("session");
  const [timeBasis, setTimeBasis] = useState<"upload" | "event">("upload");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const custom = period === "custom";
  const valid = !custom || Boolean(dateFrom && dateTo && dateFrom <= dateTo);
  const activeReport = useCachedQuery(`admin-report:${period}:${timeBasis}:${custom ? dateFrom : ""}:${custom ? dateTo : ""}`, (_fresh, signal) =>
    api.get<ReportData>("/reports/admin", { params: {
      timeline: period, time_range: period, time_basis: timeBasis, date_from: custom ? dateFrom : undefined, date_to: custom ? dateTo : undefined,
    }, signal }).then(({ data }) => data), { enabled: admin && valid, pollMs: 30000 });
  const selection = reportTimeline.selection;
  const rangeLabel = admin ? REPORT_RANGES[period] : selection.timeline === "custom"
    ? `${selection.date_from ?? "Start"} – ${selection.date_to ?? "End"}` : USER_TIMELINE_LABELS[selection.timeline];
  const activityOptions = { pollMs: 10000, enabled: !admin && reportTimeline.ready };

  const overview = useCachedQuery<DashboardSummary>(`${reportTimeline.scopeKey}:summary`, async (fresh, signal) => {
    const response = await api.get<DashboardSummary>("/dashboard/summary", {
      params: { ...selection, refresh: fresh || undefined }, signal,
    });
    return response.data;
  }, activityOptions);
  const incidents = useCachedQuery<AlertResponse>(`${reportTimeline.scopeKey}:incidents`, (fresh, signal) => api.get<AlertResponse>("/alerts", { params: { ...selection, limit: 10, refresh: fresh || undefined }, signal }).then((r) => r.data), activityOptions);
  const logs = useCachedQuery<LogResponse>(`${reportTimeline.scopeKey}:logs`, (_fresh, signal) => api.get<LogResponse>("/logs", { params: { ...selection, limit: 10 }, signal }).then((r) => r.data), activityOptions);
  const uploads = useCachedQuery<UploadHistoryItem[]>(`${reportTimeline.scopeKey}:uploads`, (_fresh, signal) => api.get<UploadHistoryItem[]>("/logs/uploads", { params: selection, signal }).then((r) => r.data), activityOptions);

  async function refreshReport() {
    setRefreshing(true);
    try {
      if (admin) {
        if (valid) await activeReport.refetch();
      } else await Promise.all([overview.refetch(), incidents.refetch(), logs.refetch(), uploads.refetch()]);
    } finally {
      setRefreshing(false);
    }
  }

  const current = admin && valid ? activeReport.data : undefined;
  const summary = admin ? current?.summary : overview.data;
  const chartSummary = summary;
  const reportError = admin ? activeReport.error : overview.error;
  const error = reportError ? getErrorMessage(reportError, "Could not load report data from the backend.") : "";
  const incidentData = admin ? current && { alerts: current.alerts, total: current.summary.total_alerts } : incidents.data;
  const logData = admin ? current && { logs: current.logs, total: current.summary.total_logs } : logs.data;
  const uploadData = admin ? current?.uploads : uploads.data;
  const recentAlerts = incidentData?.alerts ?? [];
  const recentLogs = logData?.logs ?? [];
  const recentUploads = uploadData?.slice(0, 5) ?? [];
  const report: ReportData | undefined = admin ? current : chartSummary && incidentData && logData && uploadData ? {
    summary: chartSummary, alerts: recentAlerts, logs: recentLogs, uploads: uploadData, generatedAt: chartSummary.generated_at,
  } : undefined;
  const bucket = current?.bucket ?? chartSummary?.bucket;
  const scopedSeverityTrend = (chartSummary?.severity_trend ?? []).map((point) => ({
    ...point, tooltipLabel: formatBucket(point.date, bucket),
  }));
  const scopedLogVolume = (chartSummary?.log_volume ?? []).map((point) => ({
    ...point, tooltipLabel: formatBucket(point.date, bucket),
  }));
  const severityData = chartSummary?.severity_breakdown.map((item) => ({
    ...item, color: severityColor(item.name.toLowerCase()),
  })) ?? [];
  const severityTotal = severityData.reduce((sum, item) => sum + item.count, 0);
  const alertTotal = chartSummary?.total_alerts ?? 0;
  const statusData = chartSummary?.status_breakdown.map((item) => ({
    ...item, label: statusLabel(item.name),
  })) ?? [];
  const metrics = [
    { label: "Logs uploaded", value: summary?.total_logs, icon: FileText, color: "text-cyan-300" },
    { label: "Total alerts", value: summary?.total_alerts, icon: AlertTriangle, color: "text-amber-300" },
    { label: "Active alerts", value: summary?.active_alerts, icon: Activity, color: "text-purple-300" },
    { label: admin ? "Investigated in period" : "Threats today", value: admin ? current?.summary.reviewed_alerts : summary?.threats_today, icon: AlertTriangle, color: "text-orange-300" },
    { label: "Critical open", value: summary?.critical_open_alerts, icon: ShieldCheck, color: "text-rose-300" },
    { label: "Confirmed threats", value: summary?.confirmed_threats, icon: ShieldCheck, color: "text-emerald-300" },
  ];

  return (
    <div className="w-full min-w-0 space-y-5">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="text-[11px] font-semibold uppercase tracking-[0.2em] text-muted-foreground">Security intelligence</p>
          <h1 className="mt-1 text-2xl font-bold tracking-tight">Security Reports</h1>
          <p className="mt-1 text-sm text-muted-foreground">{summary ? `Live report generated ${dateText(summary.generated_at)}` : "Live security summary and activity"}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {admin ? <><label className="flex items-center gap-2 text-xs font-medium text-foreground">Timeline
            <Select aria-label="Report chart range" value={period} className="w-auto" onChange={(event) => setPeriod(event.target.value as ReportRange)}>
              {Object.entries(REPORT_RANGES).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </Select>
          </label>{period !== "session" && period !== "previous_session" && <label className="flex items-center gap-2 text-xs font-medium">Time basis
            <Select aria-label="Report time basis" value={timeBasis} className="w-auto" onChange={(event) => setTimeBasis(event.target.value as "upload" | "event")}>
              <option value="upload">Upload Time</option><option value="event">Event Time</option>
            </Select>
          </label>}</> : <TimelineFilter page="reports" />}
          {admin && custom && <div className="flex flex-wrap gap-2 text-xs">
            <label>From (UTC)<input className="ml-1 rounded border border-border bg-card p-1" type="date" value={dateFrom} max={dateTo || undefined} onChange={(event) => setDateFrom(event.target.value)} /></label>
            <label>Through (UTC)<input className="ml-1 rounded border border-border bg-card p-1" type="date" value={dateTo} min={dateFrom || undefined} onChange={(event) => setDateTo(event.target.value)} /></label>
          </div>}
          <Button variant="outline" size="sm" onClick={() => void refreshReport()} disabled={refreshing || (admin ? !valid : !reportTimeline.ready)}><RefreshCw size={14} className={refreshing ? "animate-spin" : ""} />Refresh</Button>
          <Button variant="gradient" size="sm" disabled={!report} onClick={() => report && downloadReportCsv(report, rangeLabel)}><Download size={14} />Export CSV</Button>
        </div>
      </header>

      {admin && !valid && <p role="status" className="text-sm text-muted-foreground">Select a valid start and end date.</p>}
      {!admin && !reportTimeline.ready && <p role="status" className="text-sm text-muted-foreground">Select a valid start and end date.</p>}
      {error && <div role="alert" className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-2 text-sm text-amber-200">Could not load the selected report data. {error}</div>}

      <Card className="border-primary/25 bg-card">
        <CardHeader className="pb-2"><CardTitle className="text-sm">Executive summary</CardTitle></CardHeader>
        <CardContent>
          {summary ? <p className="text-sm leading-relaxed text-muted-foreground">
            The backend has processed <strong className="text-foreground">{summary.total_logs.toLocaleString()} logs</strong> and recorded <strong className="text-foreground">{summary.total_alerts.toLocaleString()} alerts</strong>. <strong className="text-foreground">{summary.active_alerts.toLocaleString()}</strong> alerts are active, including <strong className="text-foreground">{summary.critical_open_alerts.toLocaleString()} critical open</strong>. <strong className="text-foreground">{summary.confirmed_threats.toLocaleString()}</strong> threats are confirmed.
          </p> : <p role="status" className="text-sm text-muted-foreground">{error ? "Summary unavailable." : "Loading executive summary…"}</p>}
        </CardContent>
      </Card>

      <section aria-label="Key security metrics" className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-6">
        {metrics.map(({ label, value, icon: Icon, color }) => (
          <Card key={label} className="border-border bg-card p-4">
            <div className="flex items-center justify-between"><span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{label}</span><Icon size={17} className={color} /></div>
            <p className="mt-3 text-3xl font-bold tabular-nums">{value?.toLocaleString() ?? "—"}</p>
          </Card>
        ))}
      </section>

      {chartSummary ? admin ? <section aria-label="Report charts" className="grid gap-4 xl:grid-cols-2">
        <ChartPanel title="Threat Trends" subtitle={`Alerts by severity · ${current?.time_basis === "event" ? "Event Time" : "Upload Time"} · ${current?.bucket ?? "day"} buckets · ${rangeLabel}`} empty={!scopedSeverityTrend.some((point) => point.count > 0)}>
          <ResponsiveContainer width="100%" height="100%"><LinePlot data={scopedSeverityTrend} margin={{ top: 8, right: 8, bottom: 2, left: 0 }}><CartesianGrid {...CHART_GRID} vertical={false} /><XAxis dataKey="date" tick={CHART_AXIS} interval="preserveStartEnd" tickFormatter={(value: string) => formatBucket(value, current?.bucket)} axisLine={false} tickLine={false} /><YAxis tick={CHART_AXIS} allowDecimals={false} axisLine={false} tickLine={false} />{SEVERITY_SERIES.map(([key, label]) => <Line key={key} dataKey={key} name={label} type="monotone" stroke={CHART_SEVERITY[key]} strokeWidth={2} dot={{ r: 3 }} activeDot={{ r: 5 }} {...chart.animation} />)}<Tooltip {...CHART_TOOLTIP} /><Legend {...CHART_LEGEND} /></LinePlot></ResponsiveContainer>
        </ChartPanel>
        <ChartPanel title="Alert Severity" subtitle={`${severityTotal.toLocaleString()} alerts · labels show counts and percentages`} empty={!severityData.length}>
          <ResponsiveContainer width="100%" height="100%"><PieChart>{chartGradients(chart.id + "-severity", Object.values(CHART_SEVERITY), "radial")}<Pie data={severityData} dataKey="count" nameKey="name" innerRadius={58} outerRadius={86} paddingAngle={2} {...chart.animation}>{severityData.map((item) => <Cell key={item.name} {...chartPaint(chart.id + "-severity", item.color)} />)}</Pie><Tooltip {...CHART_TOOLTIP} formatter={(value: number, name: string) => [`${value.toLocaleString()} (${severityTotal ? ((value / severityTotal) * 100).toFixed(1) : "0.0"}%)`, name]} /><Legend {...CHART_LEGEND} formatter={(name) => { const item = severityData.find((entry) => entry.name === name); return `${name}: ${item?.count ?? 0} (${severityTotal ? (((item?.count ?? 0) / severityTotal) * 100).toFixed(1) : "0.0"}%)`; }} /></PieChart></ResponsiveContainer>
        </ChartPanel>
        <ChartPanel title="Log Volume" subtitle={`Retained security logs by ${current?.time_basis === "event" ? "event" : "ingestion"} time · ${rangeLabel}`} empty={!chartSummary.log_volume.some((point) => point.count > 0)}>
          <ResponsiveContainer width="100%" height="100%"><BarPlot data={scopedLogVolume}><CartesianGrid {...CHART_GRID} vertical={false} /><XAxis dataKey="date" tick={CHART_AXIS} interval="preserveStartEnd" tickFormatter={(value: string) => formatBucket(value, current?.bucket)} axisLine={false} tickLine={false} /><YAxis tick={CHART_AXIS} allowDecimals={false} axisLine={false} tickLine={false} /><Tooltip {...CHART_TOOLTIP} formatter={(value: number) => [value.toLocaleString(), "Logs"]} /><Bar activeBar={CHART_ACTIVE_BAR} dataKey="count" name="Logs" fill={CHART_COLORS.cyan} radius={[4, 4, 0, 0]} {...chart.animation} /></BarPlot></ResponsiveContainer>
        </ChartPanel>
        <ChartPanel title="Alert Status" subtitle="Current persisted lifecycle status" empty={!statusData.length}>
          <ResponsiveContainer width="100%" height="100%"><BarPlot data={statusData} layout="vertical" margin={{ left: 18 }}><CartesianGrid {...CHART_GRID} horizontal={false} /><XAxis type="number" tick={CHART_AXIS} allowDecimals={false} axisLine={false} tickLine={false} /><YAxis type="category" dataKey="label" width={125} tick={CHART_AXIS} axisLine={false} tickLine={false} /><Tooltip {...CHART_TOOLTIP} formatter={(value: number, _name, item) => [`${value.toLocaleString()} (${alertTotal ? ((value / alertTotal) * 100).toFixed(1) : "0.0"}%)`, item?.payload?.label ?? "Status"]} /><Bar activeBar={CHART_ACTIVE_BAR} dataKey="count" name="Alerts" radius={[0, 4, 4, 0]} {...chart.animation}>{statusData.map((item) => <Cell key={item.name} fill={CHART_STATUS[item.name] ?? CHART_COLORS.blue} />)}</Bar></BarPlot></ResponsiveContainer>
        </ChartPanel>
        <ChartPanel title="Attack Type" subtitle="Detected alert classifications, ranked by count" empty={!chartSummary.attack_types.length}>
          <ResponsiveContainer width="100%" height="100%"><BarPlot data={chartSummary.attack_types.slice(0, 12)} layout="vertical" margin={{ left: 18 }}><CartesianGrid {...CHART_GRID} horizontal={false} /><XAxis type="number" tick={CHART_AXIS} allowDecimals={false} axisLine={false} tickLine={false} /><YAxis type="category" dataKey="name" width={145} tick={CHART_AXIS} axisLine={false} tickLine={false} /><Tooltip {...CHART_TOOLTIP} formatter={(value: number) => [value.toLocaleString(), "Alerts"]} /><Bar activeBar={CHART_ACTIVE_BAR} dataKey="count" name="Alerts" radius={[0, 4, 4, 0]} fill={CHART_COLORS.purple} {...chart.animation} /></BarPlot></ResponsiveContainer>
        </ChartPanel>
        <ChartPanel title="Recorded Alert Resolutions" subtitle={`Resolved alerts by severity · resolution time · ${rangeLabel}`} empty={!(chartSummary.remediation_activity ?? []).some((item) => [item.critical, item.high, item.medium, item.low, item.other].some((count) => count > 0))}>
          <ResponsiveContainer width="100%" height="100%"><BarPlot data={chartSummary.remediation_activity ?? []}><CartesianGrid {...CHART_GRID} vertical={false} /><XAxis dataKey="date" tick={CHART_AXIS} interval="preserveStartEnd" tickFormatter={(value: string) => formatBucket(value, current?.bucket)} axisLine={false} tickLine={false} /><YAxis tick={CHART_AXIS} allowDecimals={false} axisLine={false} tickLine={false} /><Tooltip {...CHART_TOOLTIP} /><Legend {...CHART_LEGEND} />{SEVERITY_SERIES.map(([key, label]) => <Bar key={key} dataKey={key} name={label} fill={CHART_SEVERITY[key]} radius={[3, 3, 0, 0]} {...chart.animation} />)}</BarPlot></ResponsiveContainer>
        </ChartPanel>
      </section> : <section aria-label="Report charts" className="grid gap-4 xl:grid-cols-2">
        <ChartPanel title="Threat trend" subtitle={`Alerts by severity · ${bucket ?? "day"} buckets (UTC) · ${rangeLabel}`} empty={!scopedSeverityTrend.some((point) => point.count > 0)}>
          <ResponsiveContainer width="100%" height="100%"><AreaPlot data={scopedSeverityTrend} margin={{ top: 8, right: 8, bottom: 2, left: 0 }}>
            {chartGradients(chart.id + "-user-trend", SEVERITY_SERIES.map(([key]) => CHART_SEVERITY[key]))}
            <CartesianGrid {...CHART_GRID} vertical={false} />
            <XAxis dataKey="date" tick={CHART_AXIS} minTickGap={28} interval="preserveStartEnd" tickFormatter={(value: string) => formatBucket(value, bucket)} axisLine={false} tickLine={false} />
            <YAxis tick={CHART_AXIS} allowDecimals={false} axisLine={false} tickLine={false} />
            {SEVERITY_SERIES.map(([key, label]) => <Area key={key} dataKey={key} name={label} stackId="severity" {...chartArea(chart.id + "-user-trend", CHART_SEVERITY[key])} {...chart.animation} />)}
            <Legend {...CHART_LEGEND} />
          </AreaPlot></ResponsiveContainer>
        </ChartPanel>
        <ChartPanel title="Alert severity" subtitle="Severity breakdown across visible alerts" empty={!severityData.length}>
          <ResponsiveContainer width="100%" height="100%"><BarPlot data={severityData}>{chartGradients(chart.id + "-user-severity", Object.values(CHART_SEVERITY), "bar")}<CartesianGrid {...CHART_GRID} vertical={false} /><XAxis dataKey="name" tick={CHART_AXIS} tickFormatter={(name: string) => name.charAt(0).toUpperCase() + name.slice(1)} axisLine={false} tickLine={false} /><YAxis tick={CHART_AXIS} allowDecimals={false} axisLine={false} tickLine={false} /><Bar activeBar={CHART_ACTIVE_BAR} dataKey="count" name="Alerts" radius={[4, 4, 0, 0]} {...chart.animation}>{severityData.map((item) => <Cell key={item.name} {...chartPaint(chart.id + "-user-severity", item.color)} />)}</Bar></BarPlot></ResponsiveContainer>
        </ChartPanel>
        <ChartPanel title="Log volume" subtitle={`Logs ingested per ${bucket ?? "day"} · ${rangeLabel}`} empty={!scopedLogVolume.some((point) => point.count > 0)}>
          <ResponsiveContainer width="100%" height="100%"><LinePlot data={scopedLogVolume} margin={{ top: 8, right: 8, bottom: 2, left: 0 }}><CartesianGrid {...CHART_GRID} vertical={false} /><XAxis dataKey="date" tick={CHART_AXIS} minTickGap={28} interval="preserveStartEnd" tickFormatter={(value: string) => formatBucket(value, bucket)} axisLine={false} tickLine={false} /><YAxis tick={CHART_AXIS} allowDecimals={false} axisLine={false} tickLine={false} /><Line dataKey="count" name="Logs ingested" type="stepAfter" stroke={CHART_COLORS.cyan} strokeWidth={2.5} dot={false} activeDot={{ r: 5, stroke: "hsl(var(--card))", strokeWidth: 2 }} {...chart.animation} /><Legend {...CHART_LEGEND} /></LinePlot></ResponsiveContainer>
        </ChartPanel>
        <ChartPanel title="Alert status" subtitle="Current lifecycle status from the backend" empty={!statusData.length}>
          <ResponsiveContainer width="100%" height="100%"><PieChart>{chartGradients(chart.id + "-user-statuses", Object.values(CHART_STATUS), "radial")}<Pie data={statusData} dataKey="count" nameKey="label" innerRadius={52} outerRadius={82} paddingAngle={2} {...chart.animation}>{statusData.map((item) => <Cell key={item.name} {...chartPaint(chart.id + "-user-statuses", CHART_STATUS[item.name] ?? CHART_COLORS.blue)} />)}</Pie><Tooltip {...CHART_TOOLTIP} /><Legend {...CHART_LEGEND} payload={statusData.map((item) => ({ value: item.label, type: "circle", color: CHART_STATUS[item.name] ?? CHART_COLORS.blue }))} /></PieChart></ResponsiveContainer>
        </ChartPanel>
        <ChartPanel title="Attack types" subtitle="Alert distribution by detection category" empty={!chartSummary.attack_types.length}>
          <ResponsiveContainer width="100%" height="100%"><Treemap data={chartSummary.attack_types} dataKey="count" nameKey="name" aspectRatio={4 / 3} stroke="hsl(var(--card))" content={<AttackTypeTreemapCell />} isAnimationActive={chart.animation.isAnimationActive} animationDuration={chart.animation.animationDuration}>
            <Tooltip {...CHART_TOOLTIP} formatter={(value: number) => [`${value.toLocaleString()} alerts`, "Attack type"]} />
          </Treemap></ResponsiveContainer>
          <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-[10px] text-muted-foreground">{chartSummary.attack_types.slice(0, 8).map((item, index) => <span key={item.name} className="inline-flex items-center gap-1"><i className="h-2 w-2 rounded-sm" style={{ background: CHART_PALETTE[index % CHART_PALETTE.length] }} />{item.name}</span>)}</div>
        </ChartPanel>
        <ChartPanel title="Remediation activity" subtitle="Alerts by current resolution status" empty={!statusData.length}>
          <ResponsiveContainer width="100%" height="100%"><BarPlot data={statusData} layout="vertical" margin={{ left: 18 }}>{chartGradients(chart.id + "-user-workflow", Object.values(CHART_STATUS), "horizontal")}<CartesianGrid {...CHART_GRID} horizontal={false} /><XAxis type="number" tick={CHART_AXIS} allowDecimals={false} axisLine={false} tickLine={false} /><YAxis type="category" dataKey="label" width={125} tick={CHART_AXIS} axisLine={false} tickLine={false} /><Bar activeBar={CHART_ACTIVE_BAR} dataKey="count" name="Alerts" radius={[0, 4, 4, 0]} {...chart.animation}>{statusData.map((item) => <Cell key={item.name} {...chartPaint(chart.id + "-user-workflow", CHART_STATUS[item.name] ?? CHART_COLORS.blue)} />)}</Bar></BarPlot></ResponsiveContainer>
        </ChartPanel>
      </section> : <section aria-label="Report charts" aria-busy={!error} className="grid gap-4 xl:grid-cols-2">
        <p role="status" className="sr-only">{error ? "Charts are unavailable for the selected period." : "Loading charts for the selected period…"}</p>
        {["Threat trend", "Alert severity", "Log volume", "Alert status", "Attack types", "Remediation activity"].map((title) => (
          <Card key={title} className="min-w-0 border-border bg-card">
            <CardHeader className="min-h-16 pb-2"><CardTitle className="text-sm">{title}</CardTitle></CardHeader>
            <CardContent>
              <div className="grid h-[230px] place-items-center text-sm text-muted-foreground">
                {error ? "Chart unavailable." : <div aria-hidden="true" className="h-full w-full rounded-lg bg-muted/30" />}
              </div>
            </CardContent>
          </Card>
        ))}
      </section>}

      <section className="grid gap-4 xl:grid-cols-2">
        <Card className="border-border bg-card">
          <CardHeader className="pb-2"><CardTitle className="text-sm">Threat intelligence summary</CardTitle><CardDescription>Observed alert types from uploaded logs</CardDescription></CardHeader>
          <CardContent>
            {chartSummary?.attack_types.length ? <ul className="divide-y divide-border/70">{chartSummary.attack_types.slice(0, 6).map((item, index) => <li key={item.name} className="flex items-center gap-3 py-2.5"><span className="flex h-7 w-7 items-center justify-center rounded-lg bg-primary/10 text-xs font-bold text-primary">{index + 1}</span><span className="min-w-0 flex-1 truncate text-sm">{item.name}</span><span className="text-sm font-semibold tabular-nums">{item.count.toLocaleString()}</span></li>)}</ul> : <p className="py-8 text-center text-sm text-muted-foreground">No alert types available for the selected period.</p>}
            <p className="mt-3 border-t border-border pt-3 text-xs text-muted-foreground">Counts come from detections in your uploaded logs. No external threat feed is configured.</p>
          </CardContent>
        </Card>
        <Card className="border-border bg-card">
          <CardHeader className="pb-2"><CardTitle className="text-sm">Compliance status</CardTitle><CardDescription>Policy and framework checks</CardDescription></CardHeader>
          <CardContent>
            {admin ? current ? <div className="divide-y divide-border">
              {current.compliance?.map((item) => <article key={`${item.framework}:${item.control}`} className="space-y-1 py-2 text-xs">
                <h3 className="font-semibold">{item.framework} {item.control} - {item.title}</h3>
                <p className={item.status === "Not Assessed" ? "text-amber-200" : "text-emerald-300"}>{item.status}</p>
                <p>{item.evidence}</p><p className="text-muted-foreground">{item.gap}</p>
              </article>)}
            </div> : <p className="text-sm text-muted-foreground">{error ? "Evidence unavailable." : valid ? "Loading evidence..." : "Choose a date range."}</p> : (<div className="flex min-h-28 items-center gap-4 rounded-xl border border-amber-500/20 bg-amber-500/5 p-4">
              <ShieldCheck className="shrink-0 text-amber-300" size={25} />
              <div><p className="font-semibold text-amber-200">Not configured</p><p className="mt-1 text-sm text-muted-foreground">No compliance framework or policy checks are connected, so this report cannot provide a compliance score.</p></div>
            </div>)}

          </CardContent>
        </Card>
      </section>

      <Card className="overflow-hidden border-border bg-card">
        <CardHeader className="border-b border-border pb-3"><CardTitle className="text-sm">Recent incidents</CardTitle><CardDescription>{incidentData ? `Latest ${recentAlerts.length} of ${incidentData.total.toLocaleString()} alerts visible to your account.` : "Latest alerts visible to your account."}</CardDescription></CardHeader>
        <CardContent className="overflow-x-auto p-0"><table className="w-full min-w-[850px] text-left text-xs"><thead className="bg-card text-[10px] uppercase tracking-wider text-muted-foreground"><tr>{["ID", "Created", "Uploaded file", "Incident", "Severity", "Risk", "Status"].map((label) => <th key={label} className="px-4 py-3 font-semibold">{label}</th>)}</tr></thead><tbody className="divide-y divide-border/70">{recentAlerts.length ? recentAlerts.map((alert) => <tr key={alert.id} className="hover:bg-accent"><td className="px-4 py-3 font-mono">{alert.id}</td><td className="whitespace-nowrap px-4 py-3 text-muted-foreground">{dateText(alert.created_at)}</td><td className="max-w-40 truncate px-4 py-3" title={alert.source_filename || ""}>{alert.source_filename || "—"}</td><td className="max-w-56 truncate px-4 py-3">{alert.rule_name || alert.alert_type}</td><td className="px-4 py-3 capitalize">{alert.severity}</td><td className="px-4 py-3 tabular-nums">{Number(alert.risk_score).toFixed(1)}</td><td className="px-4 py-3">{statusLabel(alert.status)}</td></tr>) : <tr><td colSpan={7} className="px-4 py-10 text-center text-muted-foreground">{(admin ? activeReport.error : incidents.error) ? "Incidents unavailable." : incidentData ? "No incidents in this report." : "Loading incidents…"}</td></tr>}</tbody></table></CardContent>
      </Card>

      <div className="grid gap-4 xl:grid-cols-2">
        <Card className="overflow-hidden border-border bg-card">
          <CardHeader className="border-b border-border pb-3"><CardTitle className="text-sm">System logs</CardTitle><CardDescription>{logData ? `Latest ${recentLogs.length} of ${logData.total.toLocaleString()} logs visible to your account.` : "Latest logs visible to your account."}</CardDescription></CardHeader>
          <CardContent className="overflow-x-auto p-0"><table className="w-full min-w-[650px] text-left text-xs"><thead className="bg-card text-[10px] uppercase tracking-wider text-muted-foreground"><tr>{["Timestamp", "File", "Source", "Event", "Severity", "IP"].map((label) => <th key={label} className="px-3 py-3 font-semibold">{label}</th>)}</tr></thead><tbody className="divide-y divide-border/70">{recentLogs.length ? recentLogs.map((log) => <tr key={log.id} className="hover:bg-accent"><td className="whitespace-nowrap px-3 py-2.5 text-muted-foreground">{dateText(log.timestamp ?? log.event_at ?? log.ingested_at ?? "")}</td><td className="max-w-28 truncate px-3 py-2.5" title={log.source_file || ""}>{log.source_file || "—"}</td><td className="px-3 py-2.5">{log.source || "—"}</td><td className="px-3 py-2.5">{log.event_type || "—"}</td><td className="px-3 py-2.5">{log.severity || "—"}</td><td className="px-3 py-2.5 font-mono">{log.ip_address || "—"}</td></tr>) : <tr><td colSpan={6} className="px-3 py-10 text-center text-muted-foreground">{(admin ? activeReport.error : logs.error) ? "System logs unavailable." : logData ? "No logs found." : "Loading system logs…"}</td></tr>}</tbody></table></CardContent>
        </Card>
        <Card className="overflow-hidden border-border bg-card">
          <CardHeader className="border-b border-border pb-3"><CardTitle className="text-sm">Recent uploads</CardTitle><CardDescription>{uploadData ? `Latest ${recentUploads.length} of ${current?.total_uploads ?? uploadData.length} upload records.` : "Latest upload records."}</CardDescription></CardHeader>
          <CardContent className="p-0">{recentUploads.length ? <ul className="divide-y divide-border/70">{recentUploads.map((upload) => <li key={upload.id} className="flex items-center gap-3 px-4 py-3"><FileText size={16} className="shrink-0 text-primary" /><span className="min-w-0 flex-1"><span className="block truncate text-sm">{upload.filename || "uploaded-log"}</span><span className="text-xs text-muted-foreground">{dateText(upload.created_at)}</span></span><span className="text-xs text-muted-foreground">{upload.logs_parsed.toLocaleString()} logs</span><span className="text-xs text-primary">{upload.alerts_created.toLocaleString()} alerts · {upload.status}</span></li>)}</ul> : <p className="p-8 text-center text-sm text-muted-foreground">{(admin ? activeReport.error : uploads.error) ? "Uploads unavailable." : uploadData ? "No uploaded files found." : "Loading uploads…"}</p>}</CardContent>
        </Card>
      </div>

      <p className="text-xs text-muted-foreground">Report data comes from your authenticated backend scope. Alert and log totals are backend totals; tables show the latest 10 rows. {admin ? "Readiness evidence covers recorded portal activity and selected controls." : "Threat feeds, compliance mappings, and scheduled delivery are not configured in this project."}</p>
    </div>
  );
}
