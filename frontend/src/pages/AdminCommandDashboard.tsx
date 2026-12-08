import { AreaPlot, BarPlot, CHART_ACTIVE_BAR } from "@/components/ui/ChartPlot";
import { CHART_COLORS, chartHeat, CHART_AXIS, CHART_GRID, CHART_PALETTE, CHART_TOOLTIP, CHART_SEVERITY, chartArea, chartGradients, chartPaint, severityColor, useChartTheme } from "@/components/ui/chartTheme";
﻿import { useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { BellRing, ChartNoAxesCombined, CircleCheck, FileStack, RefreshCw, Search, ShieldAlert, TriangleAlert } from "lucide-react";
import { Area, Bar, CartesianGrid, Cell, LabelList, Pie, PieChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { ALERT_STATUSES, statusLabel } from "@/components/StatusBadge";
import { api } from "@/lib/api";
import { useCachedQuery } from "@/lib/queryCache";
import { parseServerDate } from "@/lib/utils";
import "./AdminCommandDashboard.css";

type Count = { name: string; count: number };
type TrendPoint = { date: string; critical: number; high: number; medium: number; low: number; other: number };
type Overview = {
  generated_at: string;
  total_logs: number;
  total_alerts: number;
  pending_alerts: number;
  confirmed_threats: number;
  severity: Count[];
  threat_types: Count[];
  trend: TrendPoint[];
  users: Array<{ name: string; count: number; risk: number }>;
  mitre: Array<{ tactic: string; id: string; name: string; count: number }>;
  recent: Array<{ id: number; created_at: string; severity: string; alert_type: string; ip_address: string | null; status: string }>;
};
type Filters = { threat_types: string[]; countries: string[] };
type Service = { name: string; state: string; tone: "ok" | "warn" };

const SERIES = Object.entries(CHART_SEVERITY) as Array<[keyof typeof CHART_SEVERITY, string]>;
const POLL_MS = 30_000;

function titleCase(value: string) {
  return value.replace(/_/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function Panel({ title, children, action, className = "" }: {
  title: string; children: ReactNode; action?: ReactNode; className?: string;
}) {
  return <section className={`command-panel ${className}`}>
    <div className="command-panel-heading"><h2>{title}</h2>{action}</div>
    {children}
  </section>;
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="command-empty">{children}</p>;
}

function Filter({ label, value, onChange, children }: {
  label: string; value: string; onChange: (value: string) => void; children: ReactNode;
}) {
  return <label className="command-filter"><span>{label}</span><select value={value} onChange={(event) => onChange(event.target.value)}>{children}</select></label>;
}

async function loadServices(): Promise<Service[]> {
  const healthUrl = `${String(api.defaults.baseURL).replace(/\/api\/v1\/?$/, "")}/health`;
  const [backend, graph, ai] = await Promise.allSettled([
    fetch(healthUrl, { signal: AbortSignal.timeout(8000) }),
    api.get<{ available: boolean }>("/graph/health", { timeout: 8000 }),
    api.get<{ status: string; provider: string }>("/ai/health", { timeout: 8000 }),
  ]);
  const apiResponded = backend.status === "fulfilled";
  const postgresReady = apiResponded && backend.value.ok;
  const graphReady = graph.status === "fulfilled" && graph.value.data.available;
  const aiStatus = ai.status === "fulfilled" ? ai.value.data : undefined;
  return [
    { name: "Backend API", state: apiResponded ? "Responding" : "Unavailable", tone: apiResponded ? "ok" : "warn" },
    { name: "PostgreSQL", state: postgresReady ? "Connected" : apiResponded ? "Unavailable" : "Unknown", tone: postgresReady ? "ok" : "warn" },
    { name: "Neo4j", state: graphReady ? "Connected" : graph.status === "fulfilled" ? "Disconnected" : "Unknown", tone: graphReady ? "ok" : "warn" },
    { name: aiStatus?.provider === "ollama" ? "Ollama AI" : "Gemini AI", state: aiStatus?.status === "configured" ? "Configured" : aiStatus?.status === "missing_key" ? "Key missing" : "Unknown", tone: aiStatus?.status === "configured" ? "ok" : "warn" },
  ];
}

export default function AdminCommandDashboard() {
  const chart = useChartTheme();
  const [days, setDays] = useState("1");
  const [type, setType] = useState("");
  const [country, setCountry] = useState("");
  const [status, setStatus] = useState("");
  const [search, setSearch] = useState("");
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const key = JSON.stringify([days, type, country, status]);
  const pollMs = autoRefresh ? POLL_MS : 0;
  const overview = useCachedQuery(`admin-command-${key}`, async () => {
    const response = await api.get<Overview>("/dashboard/command-overview", { params: { days, threat_type: type, country, status } });
    return { key, value: response.data };
  }, { pollMs });
  const filters = useCachedQuery("admin-command-filters", () => api.get<Filters>("/dashboard/command-filters").then((response) => response.data), { pollMs });
  const services = useCachedQuery("admin-command-services", loadServices, { pollMs });
  const data = overview.data?.key === key ? overview.data.value : undefined;
  const emptyText = overview.error ? "Dashboard data unavailable." : data ? "No data for these filters." : "Loading dashboard data…";
  const severity = data?.severity ?? [];
  const severityTotal = severity.reduce((total, item) => total + item.count, 0);
  const trend = data?.trend ?? [];
  const activeSeries = SERIES.filter(([level]) => trend.some((point) => point[level] > 0));
  const mitre = data?.mitre ?? [];
  const tactics = [...new Set(mitre.map((item) => item.tactic))];
  const maxDetections = Math.max(1, ...mitre.map((item) => item.count));
  const searchTerm = search.trim().toLowerCase();
  const recent = data?.recent.filter((alert) => [alert.alert_type, alert.ip_address, alert.severity, statusLabel(alert.status)].some((value) => value?.toLowerCase().includes(searchTerm))) ?? [];
  const metrics = [
    { label: type || status ? "Matching alert logs" : "Total logs", value: data?.total_logs, icon: FileStack, tone: "cyan" },
    { label: "Threats detected", value: data?.total_alerts, icon: ChartNoAxesCombined, tone: "red" },
    { label: "Pending alerts", value: data?.pending_alerts, icon: BellRing, tone: "amber" },
    { label: "Confirmed threats", value: data?.confirmed_threats, icon: ShieldAlert, tone: "red" },
  ];

  async function refresh() {
    setRefreshing(true);
    try {
      await Promise.all([overview.refresh(), filters.refresh(), services.refresh()]);
    } finally {
      setRefreshing(false);
    }
  }

  return <div className="command-dashboard">
    <header className="command-header">
      <h1>Intelligence Operations Center <span>Global Threat Command Dashboard</span></h1>
      <div className="command-header-actions">
        <Link to="/admin/security-alerts" aria-label="Open admin security alerts" title="Admin security alerts"><BellRing size={17} /></Link>
        <button type="button" onClick={() => void refresh()} disabled={refreshing} aria-label="Refresh dashboard" title="Refresh dashboard"><RefreshCw size={17} className={refreshing ? "animate-spin" : undefined} /></button>
      </div>
    </header>

    {Boolean(overview.error || filters.error) && <p role="alert" className="command-error">Some dashboard data could not be refreshed. <button type="button" onClick={() => void refresh()}>Retry</button></p>}

    <div className="command-grid">
      <Panel title="Global dashboard filters" className="command-filters">
        <Filter label="Time range" value={days} onChange={setDays}><option value="1">Last 24 hours</option><option value="7">Last 7 days</option><option value="30">Last 30 days</option><option value="90">Last 90 days</option></Filter>
        <Filter label="Threat type" value={type} onChange={setType}><option value="">All types</option>{filters.data?.threat_types.map((item) => <option key={item} value={item}>{titleCase(item)}</option>)}</Filter>
        <Filter label="Region" value={country} onChange={setCountry}><option value="">Global</option>{filters.data?.countries.map((item) => <option key={item} value={item}>{item}</option>)}</Filter>
        <Filter label="Status" value={status} onChange={setStatus}><option value="">All statuses</option><option value="active">Active</option>{ALERT_STATUSES.map((item) => <option key={item} value={item}>{statusLabel(item)}</option>)}</Filter>
      </Panel>

      <Panel title="Security overview" className="command-kpis">
        <div className="command-metrics">{metrics.map(({ label, value, icon: Icon, tone }) => <div key={label} className={`command-metric command-metric-${tone}`}>
          <div><h3>{label}</h3><strong>{value?.toLocaleString() ?? "—"}</strong></div><Icon aria-hidden="true" />
        </div>)}</div>
      </Panel>

      <Panel title="Threat severity distribution" className="command-severity">
        {severityTotal ? <div className="command-severity-body">
          <ResponsiveContainer width="100%" height={166} minWidth={0}><PieChart>{chartGradients(chart.id + "-severity", Object.values(CHART_SEVERITY), "radial")}<Pie data={severity} dataKey="count" nameKey="name" innerRadius="53%" outerRadius="84%" {...chart.animation}>{severity.map((item) => <Cell key={item.name} {...chartPaint(chart.id + "-severity", severityColor(item.name))} />)}</Pie><Tooltip {...CHART_TOOLTIP} /></PieChart></ResponsiveContainer>
          <ul>{severity.map((item) => <li key={item.name}><span style={{ background: severityColor(item.name) }} />{titleCase(item.name)} <strong>{Math.round(item.count / severityTotal * 100)}%</strong></li>)}</ul>
        </div> : <Empty>{emptyText}</Empty>}
      </Panel>

      <Panel title="Threat trend analysis" className="command-trend" action={<span className="command-trend-unit">{days === "1" ? "Hourly · UTC" : "Daily · UTC"}</span>}>
        {activeSeries.length ? <>
          <div className="command-legend">{activeSeries.map(([level, color]) => <span key={level}><i style={{ background: color }} />{titleCase(level)}</span>)}</div>
          <ResponsiveContainer width="100%" height={145} minWidth={0}><AreaPlot data={trend} margin={{ left: 0, right: 12, top: 4, bottom: 0 }}>{chartGradients(chart.id + "-trend", Object.values(CHART_SEVERITY))}

            <CartesianGrid {...CHART_GRID} vertical={false} /><XAxis dataKey="date" tick={CHART_AXIS} tickFormatter={(date: string) => days === "1" ? date.slice(11) : date.slice(5)} minTickGap={12} /><YAxis width={40} tick={CHART_AXIS} allowDecimals={false} axisLine={false} tickLine={false} />
            {activeSeries.map(([level, color]) => <Area key={level} dataKey={level} name={titleCase(level)} {...chartArea(chart.id + "-trend", color)} {...chart.animation} />)}
          </AreaPlot></ResponsiveContainer>
        </> : <Empty>{emptyText}</Empty>}
      </Panel>

      <Panel title="Top detected threat types" className="command-types">
        {data?.threat_types.length ? <ResponsiveContainer width="100%" height={166} minWidth={0}><BarPlot data={data.threat_types} layout="vertical" margin={{ right: 32, left: 0 }}>{chartGradients(chart.id + "-types", CHART_PALETTE, "horizontal")}
          <CartesianGrid {...CHART_GRID} horizontal={false} /><XAxis type="number" tick={CHART_AXIS} allowDecimals={false} axisLine={false} tickLine={false} /><YAxis type="category" dataKey="name" width={92} tick={CHART_AXIS} tickFormatter={(name: string) => titleCase(name).length > 15 ? `${titleCase(name).slice(0, 14)}…` : titleCase(name)} />
          <Bar activeBar={CHART_ACTIVE_BAR} dataKey="count" name="Alerts" maxBarSize={18} radius={[0, 3, 3, 0]} {...chart.animation}>{data.threat_types.map((item, index) => <Cell key={item.name} {...chartPaint(chart.id + "-types", CHART_PALETTE[index % CHART_PALETTE.length])} />)}<LabelList dataKey="count" position="right" fill={CHART_AXIS.fill} fontSize={10} /></Bar>
        </BarPlot></ResponsiveContainer> : <Empty>{emptyText}</Empty>}
      </Panel>

      <div className="command-left command-stack">
        <Panel title="Recent security alerts" action={<Link to="/alerts">View all</Link>}>
          <label className="command-search"><Search size={13} aria-hidden="true" /><input aria-label="Search recent alerts" placeholder="Search recent alerts" value={search} onChange={(event) => setSearch(event.target.value)} /></label>
          {recent.length ? <div className="command-table-wrap"><table><thead><tr><th>Time</th><th>Severity</th><th>Alert</th><th>Source IP</th></tr></thead><tbody>{recent.map((alert) => <tr key={alert.id}><td className="whitespace-nowrap">{parseServerDate(alert.created_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</td><td style={{ color: severityColor(alert.severity) }}>{titleCase(alert.severity)}</td><td><Link to={`/alerts?alert=${alert.id}`}>{titleCase(alert.alert_type)}</Link></td><td>{alert.ip_address ?? "—"}</td></tr>)}</tbody></table></div> : <Empty>{data?.recent.length ? "No matching recent alerts." : emptyText}</Empty>}
        </Panel>
        <Panel title="System health & service status" action={<Link to="/admin/settings">Details</Link>}>
          {services.data ? <ul className="command-services">{services.data.map(({ name, state, tone }) => <li key={name}><span>{name}</span><span className={`command-service-${tone}`}>{state}{tone === "ok" ? <CircleCheck size={13} /> : <TriangleAlert size={13} />}</span></li>)}</ul> : <Empty>Checking services…</Empty>}
        </Panel>
      </div>

      <Panel title="User-wise security overview" className="command-users">
        {data?.users.length ? <div className="command-table-wrap"><table><thead><tr><th>Log username</th><th>Threats triggered</th><th>Highest risk score</th></tr></thead><tbody>{data.users.map((item) => <tr key={item.name}><td>{item.name}</td><td>{item.count.toLocaleString()}</td><td>{item.risk.toLocaleString(undefined, { maximumFractionDigits: 1 })}</td></tr>)}</tbody></table></div> : <Empty>{emptyText}</Empty>}
      </Panel>

      <div className="command-right command-stack">
        <Panel title="MITRE ATT&CK detection overview" action={<Link to="/mitre">Explore</Link>}>
          {mitre.length ? <div className="command-table-wrap command-heatmap"><table>
            <thead><tr><th>Tactic</th>{mitre.map((item) => <th key={item.id} title={item.name} scope="col">{item.id}</th>)}</tr></thead>
            <tbody>{tactics.map((tactic) => <tr key={tactic}><th scope="row">{tactic}</th>{mitre.map((item) => {
              const matches = item.tactic === tactic;
              return <td key={item.id} style={matches ? chartHeat(CHART_COLORS.orange, 0.2 + 0.7 * item.count / maxDetections) : undefined} title={matches ? `${item.name} · ${item.count} detections` : undefined}>{matches ? item.count : "—"}</td>;
            })}</tr>)}</tbody>
          </table></div> : <Empty>{data ? "No MITRE-tagged alerts for these filters." : emptyText}</Empty>}
        </Panel>
        <Panel title="Quick actions"><div className="command-quick-actions">
          <Link to="/upload-logs">Upload logs</Link><Link to="/alerts">Review alerts</Link>
          <Link to="/admin/approvals">Approvals</Link><Link to="/reports">Reports</Link>
        </div></Panel>
      </div>
    </div>

    <footer className="command-footer">
      <label><input type="checkbox" checked={autoRefresh} onChange={(event) => setAutoRefresh(event.target.checked)} /> Auto-refresh every 30 seconds</label>
      {data && <span>Updated {parseServerDate(data.generated_at).toLocaleTimeString()}</span>}
    </footer>
  </div>;
}
