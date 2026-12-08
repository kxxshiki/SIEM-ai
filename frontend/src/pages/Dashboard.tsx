import { AreaPlot, BarPlot, CHART_ACTIVE_BAR } from "@/components/ui/ChartPlot";
import { CHART_AXIS, CHART_GRID, CHART_COLORS, CHART_PALETTE, CHART_LEGEND, CHART_TOOLTIP, CHART_STATUS, chartArea, chartGradients, chartPaint, useChartTheme } from "@/components/ui/chartTheme";
import { useState, type ReactNode } from "react";
import {
  Area, Bar, CartesianGrid, Cell, Pie, PieChart,
  Legend, ResponsiveContainer, Tooltip, XAxis, YAxis,
} from "recharts";
import { Activity, AlertTriangle, Bell, RefreshCw, ShieldAlert, ShieldCheck } from "lucide-react";
import { api } from "@/lib/api";
import { useCachedQuery } from "@/lib/queryCache";
import { parseServerDate } from "@/lib/utils";
import type { DashboardSummary } from "@/types";
import EmptyDashboard from "@/components/EmptyDashboard";
import StatCard from "@/components/StatCard";
import { statusLabel } from "@/components/StatusBadge";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useAuth } from "@/context/AuthContext";
import AdminDashboard from "@/pages/AdminDashboard";
import AdminCommandDashboard from "@/pages/AdminCommandDashboard";


function ChartCard({
  title, subtitle, empty, className, children,
}: {
  title: string;
  subtitle?: string;
  empty: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Card className={className}>
      <CardHeader className="pb-2">
        <CardTitle className="text-sm">{title}</CardTitle>
        {subtitle && <CardDescription>{subtitle}</CardDescription>}
      </CardHeader>
      <CardContent>
        {empty ? (
          <div className="flex h-[220px] items-center justify-center text-sm text-muted-foreground">
            No data yet
          </div>
        ) : (
          <div className="h-[220px]">{children}</div>
        )}
      </CardContent>
    </Card>
  );
}

export default function Dashboard() {
  const { user } = useAuth();
  if (user?.role === "admin") return <AdminCommandDashboard />;
  if (user?.role === "analyst") return <AdminDashboard role="analyst" />;
  return <UserDashboard />;
}

function UserDashboard() {
  const chart = useChartTheme();
  const [rangeDays, setRangeDays] = useState(7);
  const { data, error, refresh, mutate } = useCachedQuery<DashboardSummary>(
    `dashboard-summary-${rangeDays}`,
    () => api.get<DashboardSummary>("/dashboard/summary", { params: { days: rangeDays } }).then((r) => r.data),
    { pollMs: 10000 }
  );
  const [refreshing, setRefreshing] = useState(false);

  // The Refresh button asks the server to skip its cache
  const forceRefresh = async () => {
    setRefreshing(true);
    try {
      const res = await api.get<DashboardSummary>("/dashboard/summary", { params: { refresh: true, days: rangeDays } });
      mutate(() => res.data);
    } catch {
      /* the next automatic refresh will show the problem */
    } finally {
      setRefreshing(false);
    }
  };

  // Before the first answer: dashes only, never numbers. After it: empty state or real data.
  if (!data) return <EmptyDashboard state={error ? "failed" : "checking"} onRetry={() => void refresh()} />;
  if (!data.has_data) return <EmptyDashboard state="empty" />;

  const statusData = data.status_breakdown.map((s) => ({
    key: s.name,
    name: statusLabel(s.name),
    count: s.count,
  }));

  return (
    <div className="w-full min-w-0 space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="text-[11px] font-semibold uppercase tracking-widest text-muted-foreground">Overview</p>
          <h1 className="text-2xl font-bold tracking-tight">Security Dashboard</h1>
        </div>
        <div className="flex items-center gap-3">
          <label className="flex items-center gap-2 text-xs font-medium text-foreground">
            Chart range
            <Select aria-label="Chart range" value={String(rangeDays)} onChange={(event) => setRangeDays(Number(event.target.value))} className="w-auto">
              <option value="7">7 days</option>
              <option value="30">30 days</option>
              <option value="90">90 days</option>
            </Select>
          </label>
          <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Activity size={12} /> Updated {parseServerDate(data.generated_at).toLocaleTimeString()}
          </span>
          <Button variant="outline" size="sm" onClick={() => void forceRefresh()} disabled={refreshing}>
            <RefreshCw size={13} /> Refresh
          </Button>
        </div>
      </div>

      {error ? (
        <div role="alert" className="rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2.5 text-sm text-red-600 dark:text-red-400">
          Could not refresh the dashboard. Showing the last data.
        </div>
      ) : null}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
        <StatCard title="Logs uploaded" value={data.total_logs} icon={Activity} />
        <StatCard title="Active alerts" value={data.active_alerts} icon={Bell} />
        <StatCard title="Threats today" value={data.threats_today} icon={AlertTriangle} hint="UTC day" />
        <StatCard
          title="Critical open"
          value={data.critical_open_alerts}
          icon={ShieldAlert}
          hint="Not yet resolved"
          danger={data.critical_open_alerts > 0}
        />
        <StatCard title="Confirmed threats" value={data.confirmed_threats} icon={ShieldCheck} hint="By AI investigation" />
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <ChartCard
          className="lg:col-span-2"
          title="Threat trend"
          subtitle={`Alerts created per day, last ${rangeDays} days`}
          empty={data.threat_trend.every((d) => d.count === 0)}
        >
          <ResponsiveContainer width="100%" height="100%">
            <AreaPlot data={data.threat_trend}>{chartGradients(chart.id + "-threat", [CHART_COLORS.blue])}
              <CartesianGrid {...CHART_GRID} vertical={false} />
              <XAxis dataKey="date" tick={CHART_AXIS} interval="preserveStartEnd" tickFormatter={(d: string) => d.slice(5)} axisLine={false} tickLine={false} />
              <YAxis tick={CHART_AXIS} allowDecimals={false} axisLine={false} tickLine={false} />
              <Area dataKey="count" name="Alerts" {...chartArea(chart.id + "-threat", CHART_COLORS.blue)} {...chart.animation} />
            </AreaPlot>
          </ResponsiveContainer>
        </ChartCard>

        <ChartCard title="Attack types" subtitle="Share of all alerts" empty={data.attack_types.length === 0}>
          <ResponsiveContainer width="100%" height="100%">
            <PieChart>{chartGradients(chart.id + "-types", CHART_PALETTE, "radial")}
              <Pie data={data.attack_types} dataKey="count" nameKey="name" innerRadius={45} outerRadius={80} paddingAngle={2} {...chart.animation}>
                {data.attack_types.map((_, i) => (
                  <Cell key={i} {...chartPaint(chart.id + "-types", CHART_PALETTE[i % CHART_PALETTE.length])} />
                ))}
              </Pie>
              <Tooltip {...CHART_TOOLTIP} />
              <Legend {...CHART_LEGEND} payload={data.attack_types.map((item, index) => ({
                value: item.name, type: "circle", color: CHART_PALETTE[index % CHART_PALETTE.length],
              }))} />
            </PieChart>
          </ResponsiveContainer>
        </ChartCard>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <ChartCard
          title="Log volume"
          subtitle={`Logs ingested per day, last ${rangeDays} days`}
          empty={data.log_volume.every((d) => d.count === 0)}
        >
          <ResponsiveContainer width="100%" height="100%">
            <AreaPlot data={data.log_volume}>{chartGradients(chart.id + "-logs", [CHART_COLORS.cyan])}

              <CartesianGrid {...CHART_GRID} vertical={false} />
              <XAxis dataKey="date" tick={CHART_AXIS} interval="preserveStartEnd" tickFormatter={(d: string) => d.slice(5)} axisLine={false} tickLine={false} />
              <YAxis tick={CHART_AXIS} allowDecimals={false} axisLine={false} tickLine={false} />
              <Area dataKey="count" name="Logs" {...chartArea(chart.id + "-logs", CHART_COLORS.cyan)} {...chart.animation} />
            </AreaPlot>
          </ResponsiveContainer>
        </ChartCard>

        <ChartCard title="Alert status" subtitle="Where alerts are in their lifecycle" empty={statusData.length === 0}>
          <ResponsiveContainer width="100%" height="100%">
            <BarPlot data={statusData}>{chartGradients(chart.id + "-status", Object.values(CHART_STATUS), "bar")}
              <CartesianGrid {...CHART_GRID} vertical={false} />
              <XAxis dataKey="name" tick={CHART_AXIS} interval={0} axisLine={false} tickLine={false} />
              <YAxis tick={CHART_AXIS} allowDecimals={false} axisLine={false} tickLine={false} />
              <Bar activeBar={CHART_ACTIVE_BAR} dataKey="count" name="Alerts" radius={[4, 4, 0, 0]} {...chart.animation}>
                {statusData.map((s) => (
                  <Cell key={s.key} {...chartPaint(chart.id + "-status", CHART_STATUS[s.key] ?? CHART_COLORS.blue)} />
                ))}
              </Bar>
            </BarPlot>
          </ResponsiveContainer>
        </ChartCard>
      </div>

    </div>
  );
}
