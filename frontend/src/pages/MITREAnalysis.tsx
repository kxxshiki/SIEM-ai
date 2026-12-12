import { BarPlot, CHART_ACTIVE_BAR } from "@/components/ui/ChartPlot";
import { CHART_HEAT_SCALE, chartHeat, CHART_AXIS, CHART_GRID, CHART_COLORS, CHART_PALETTE, chartGradients, chartPaint, useChartTheme } from "@/components/ui/chartTheme";
import { useDeferredValue, useMemo, useState } from "react";
import {
  Activity, AlertTriangle, BrainCircuit, CheckCircle2, Clock3, Crosshair,
  Database, RefreshCw, Search, Shield, ShieldAlert, Target,
} from "lucide-react";
import {
  Bar, CartesianGrid, Cell, ResponsiveContainer, XAxis, YAxis,
} from "recharts";
import { Link } from "react-router-dom";
import { useAuth } from "@/context/AuthContext";
import { TimeRangeSelect, type TimeRange } from "@/components/TimeRangeSelect";
import { Button } from "@/components/ui/button";
import { useCachedQuery } from "@/lib/queryCache";
import { formatDateTime } from "@/lib/utils";
import { bucketLabel, type EvidenceBucket } from "@/lib/evidenceTimeline";
import { api, getErrorMessage } from "@/lib/api";
import type { Alert } from "@/types/alert.types";
import { TimelineFilter, usePortalTimeline } from "@/context/PortalTimeline";

type Technique = { id: number; technique_id: string; name: string; tactic: string; description?: string | null };
type TechniquePayload = { total: number; techniques: Technique[] };
type Detection = { technique: string; tactic: string; count: number; last_seen: string };
type Detections = { total: number; tactics: Record<string, number>; history: Detection[];
  timeline: EvidenceBucket[]; tactic_severity: Record<string, Record<string, number>> };
type AlertPage = { alerts: Alert[]; has_more: boolean };
const FILTER = "rounded-md border border-border bg-card px-3 py-2 text-xs";
const NO_TECHNIQUES: Technique[] = [];

const panel = "rounded-2xl border border-border bg-card";
const severityClass = (value: string) => value.toUpperCase() === "CRITICAL" ? "bg-rose-500/15 text-rose-300" : value.toUpperCase() === "HIGH" ? "bg-orange-500/15 text-orange-300" : value.toUpperCase() === "MEDIUM" ? "bg-amber-500/15 text-amber-300" : "bg-sky-500/15 text-sky-300";

function StatCard({ label, value, icon: Icon, tint }: { label: string; value: string; icon: typeof Shield; tint: string }) {
  return <article className={`${panel} flex items-center justify-between gap-3 p-3.5`}><div><p className="text-xs text-muted-foreground">{label}</p><p className="mt-1 text-2xl font-semibold">{value}</p></div><span className={`rounded-lg p-2.5 ${tint}`}><Icon size={19} /></span></article>;
}

export default function MITREAnalysis() {
  const chart = useChartTheme();
  const { user } = useAuth();
  const portalTimeline = usePortalTimeline("mitre");
  const [selectedId, setSelectedId] = useState("");
  const [search, setSearch] = useState("");
  const [tactic, setTactic] = useState("");
  const [technique, setTechnique] = useState("");
  const [severity, setSeverity] = useState("");
  const [range, setRange] = useState<TimeRange>("24h");
  const [page, setPage] = useState(1);
  const term = useDeferredValue(search.trim());
  const filters = { time_range: range, tactic, technique, severity, search: term };
  const signature = JSON.stringify(filters);
  const catalog = useCachedQuery("mitre-catalog", (_fresh, signal) =>
    api.get<TechniquePayload>("/mitre/techniques", { signal }).then(({ data }) => data), { staleMs: 300_000 });
  const detections = useCachedQuery(`mitre-detections:${portalTimeline.scopeKey}:${signature}`, (fresh, signal) =>
    api.get<Detections>("/mitre/detections", { params: { ...filters, ...portalTimeline.selection, refresh: fresh || undefined }, signal }).then(({ data }) => data), { staleMs: 15_000 });
  const selectedTechnique = selectedId && (!technique || selectedId === technique) ? selectedId : "";
  const evidence = useCachedQuery(`mitre-evidence:${signature}:${selectedTechnique}:${page}`, (_fresh, signal) =>
    selectedTechnique ? api.get<AlertPage>("/mitre/detections/evidence", {
      params: { ...filters, ...portalTimeline.selection, technique: selectedTechnique, skip: (page - 1) * 10, limit: 10 }, signal,
    }).then(({ data }) => data) : Promise.resolve(null), { staleMs: 15_000 });
  const techniques = catalog.data?.techniques ?? NO_TECHNIQUES;
  const loading = !detections.data && !detections.error;
  const error = catalog.error || detections.error || evidence.error;
  const history = detections.data?.history ?? [];
  const relatedAlerts = evidence.data?.alerts ?? [];
  const tactics = useMemo(() => [...new Set(techniques.map((item) => item.tactic).filter(Boolean))].sort(), [techniques]);
  const counts = useMemo(() => ({
    byTechnique: new Map((detections.data?.history ?? []).map((item) => [item.technique, item.count])),
    byTactic: new Map(Object.entries(detections.data?.tactics ?? {})),
  }), [detections.data]);
  const matchingCatalog = useMemo(() => techniques.filter((item) =>
    (!tactic || item.tactic === tactic) && (!technique || item.technique_id === technique) &&
    [item.technique_id, item.name, item.tactic].join(" ").toLowerCase().includes(search.trim().toLowerCase()),
  ), [techniques, tactic, technique, search]);
  const detected = matchingCatalog.filter((item) => counts.byTechnique.has(item.technique_id));
  const gaps = matchingCatalog.filter((item) => !counts.byTechnique.has(item.technique_id));
  const selected = techniques.find((item) => item.technique_id === selectedTechnique);
  const filteredTechniques = matchingCatalog.slice(0, 8);
  const tacticCounts = [...counts.byTactic].map(([tactic, detections]) => ({ tactic, detections }))
    .sort((a, b) => b.detections - a.detections).slice(0, 7);
  const heatColumns = tactic ? [tactic] : tactics.slice(0, 8);
  const matrixTechniques = [...matchingCatalog].sort((a, b) => a.tactic.localeCompare(b.tactic) || a.technique_id.localeCompare(b.technique_id)).slice(0, 28);
  const recentTrend = useMemo(() => (detections.data?.timeline ?? []).map((point) => ({
    day: bucketLabel(point), tooltipLabel: bucketLabel(point, true), detections: point.count,
  })), [detections.data]);

  function selectTechnique(id: string, reveal = false) {
    setSelectedId(id);
    setPage(1);
    if (reveal) document.getElementById("mitre-evidence")?.scrollIntoView({ block: "nearest" });
  }

  const severityBands = ["low", "medium", "high", "critical"];
  const linkPrefix = user?.role === "admin" ? "/admin/security-alerts" : "/alerts";

  return <section className="space-y-4 text-foreground">
    <header className="flex flex-wrap items-start justify-between gap-3">
      <div><div className="flex items-center gap-2"><Shield className="text-sky-300" size={21} /><h1 className="text-2xl font-semibold tracking-tight">MITRE ATT&amp;CK Analysis</h1></div><p className="mt-1 text-sm text-muted-foreground">Threat detection and mapping based on the ATT&amp;CK framework</p></div>
      <div className="flex flex-wrap items-center gap-2"><TimelineFilter page="mitre" /><button onClick={() => { void catalog.refetch(); void detections.refetch(); void evidence.refetch(); }} disabled={loading} className="inline-flex items-center gap-2 rounded-lg border border-border bg-card px-3 py-2 text-sm text-foreground hover:border-sky-500/60 disabled:opacity-60"><RefreshCw size={15} className={loading ? "animate-spin" : ""} /> Refresh data</button></div>
    </header>

    {Boolean(error) && <p role="alert" className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-200">{getErrorMessage(error, "MITRE evidence could not be loaded.")}</p>}
    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
      <StatCard label="ATT&CK Tactics" value={loading ? "—" : tactics.length.toString()} icon={Target} tint="bg-sky-500/10 text-sky-300" />
      <StatCard label="Techniques Catalogued" value={loading ? "—" : techniques.length.toLocaleString()} icon={Crosshair} tint="bg-violet-500/10 text-violet-300" />
      <StatCard label="Detected Techniques" value={loading ? "—" : detected.length.toLocaleString()} icon={ShieldAlert} tint="bg-orange-500/10 text-orange-300" />
      <StatCard label="Detection Gaps" value={loading ? "—" : gaps.length.toLocaleString()} icon={AlertTriangle} tint="bg-amber-500/10 text-amber-300" />
    </div>

    <div className="flex flex-wrap items-center gap-2">
      <select aria-label="MITRE tactic" className={FILTER} value={tactic} onChange={(event) => { setTactic(event.target.value); setTechnique(""); setPage(1); }}>
        <option value="">All tactics</option>{tactics.map((value) => <option key={value}>{value}</option>)}
      </select>
      <select aria-label="MITRE technique" className={FILTER} value={technique} onChange={(event) => { setTechnique(event.target.value); selectTechnique(event.target.value); }}>
        <option value="">All techniques</option>{techniques.filter((item) => !tactic || item.tactic === tactic).map((item) =>
          <option key={item.technique_id} value={item.technique_id}>{item.technique_id} - {item.name}</option>)}
      </select>
      <select aria-label="MITRE severity" className={FILTER} value={severity} onChange={(event) => { setSeverity(event.target.value); setPage(1); }}>
        <option value="">All severities</option>{severityBands.map((value) => <option key={value} value={value}>{value}</option>)}
      </select>
      <span role="status" className="text-xs text-muted-foreground">{loading || term !== search.trim() ? "Loading detections..." : `${detections.data?.total ?? 0} matching detections`}</span>
    </div>

    <div className="grid gap-3 xl:grid-cols-12">
      <article className={`${panel} p-3.5 xl:col-span-3`}>
        <h2 className="mb-3 text-sm font-semibold">1. ATT&amp;CK Overview</h2>
        <div className="flex items-center gap-3">
          <div className="relative grid h-32 w-36 shrink-0 place-items-center">
            <svg viewBox="0 0 120 120" className="h-full w-full" role="img" aria-label="Technique coverage overview">
              {[0.35, 0.58, 0.8, 1].map((scale) => <polygon key={scale} points={tactics.slice(0, 6).map((_, i) => { const angle = -Math.PI / 2 + i * 2 * Math.PI / Math.max(3, Math.min(6, tactics.length)); return `${60 + Math.cos(angle) * 48 * scale},${60 + Math.sin(angle) * 48 * scale}`; }).join(" ")} fill="none" stroke="#334155" strokeWidth="1" />)}
              {tactics.length >= 3 && <polygon points={tactics.slice(0, 6).map((tactic, i) => { const angle = -Math.PI / 2 + i * 2 * Math.PI / Math.max(3, Math.min(6, tactics.length)); const max = Math.max(1, ...[...counts.byTactic.values()]); const ratio = 0.18 + ((counts.byTactic.get(tactic) ?? 0) / max) * 0.72; return `${60 + Math.cos(angle) * 48 * ratio},${60 + Math.sin(angle) * 48 * ratio}`; }).join(" ")} fill="rgba(56,189,248,.32)" stroke="#38bdf8" strokeWidth="2" />}
            </svg>
          </div>
          <div className="space-y-2"><div><p className="text-2xl font-bold text-sky-300">{detected.length}</p><p className="text-[11px] text-muted-foreground">techniques detected</p></div><div><p className="text-xl font-semibold">{detections.data?.total ?? "?"}</p><p className="text-[11px] text-muted-foreground">related alerts</p></div></div>
        </div>
      </article>

      <article className={`${panel} p-3.5 xl:col-span-3`}><h2 className="mb-2 text-sm font-semibold">2. Attack Tactics</h2><div className="h-36"><ResponsiveContainer width="100%" height="100%"><BarPlot data={tacticCounts} margin={{ top: 4, right: 2, bottom: 20, left: -18 }}>{chartGradients(chart.id + "-tactics", CHART_PALETTE, "bar")}<CartesianGrid {...CHART_GRID} vertical={false} /><XAxis dataKey="tactic" angle={-28} textAnchor="end" interval={0} height={48} tick={{ ...CHART_AXIS, fontSize: 9 }} axisLine={false} tickLine={false} /><YAxis allowDecimals={false} tick={{ ...CHART_AXIS, fontSize: 9 }} axisLine={false} tickLine={false} /><Bar activeBar={CHART_ACTIVE_BAR} dataKey="detections" name="Detections" radius={[3, 3, 0, 0]} isAnimationActive={false}>{tacticCounts.map((entry, i) => <Cell key={entry.tactic} {...chartPaint(chart.id + "-tactics", CHART_PALETTE[i % CHART_PALETTE.length])} />)}</Bar></BarPlot></ResponsiveContainer></div></article>

      <article className={`${panel} p-3.5 xl:col-span-3`}><h2 className="mb-2 text-sm font-semibold">3. Detected Techniques</h2><div className="max-h-36 space-y-1 overflow-y-auto pr-1">{detected.length ? detected.slice(0, 8).map((item) => <button key={item.technique_id} onClick={() => selectTechnique(item.technique_id)} className="flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-accent"><span className="min-w-0 truncate"><span className="mr-1.5 font-mono text-sky-300">{item.technique_id}</span>{item.name}</span><span className="shrink-0 text-muted-foreground">{counts.byTechnique.get(item.technique_id)}×</span></button>) : <p className="py-8 text-center text-xs text-muted-foreground">No mapped techniques detected in the available alerts.</p>}</div></article>

      <article className={`${panel} p-3.5 xl:col-span-3`}><h2 className="mb-2 text-sm font-semibold">4. Threat Activity by Tactic</h2><div className="grid grid-cols-2 gap-1.5">{heatColumns.length ? heatColumns.map((tactic) => <div key={tactic} className="flex items-center gap-2"><span className="w-[75px] truncate text-[10px] text-muted-foreground" title={tactic}>{tactic}</span><div className="flex min-w-0 flex-1 gap-1">{severityBands.map((band) => { const count = detections.data?.tactic_severity[tactic]?.[band] ?? 0; return <div key={band} title={`${tactic}, ${band}: ${count} alerts`} className="h-5 flex-1 rounded-sm" style={chartHeat(CHART_HEAT_SCALE[Math.min(4, count)])} />; })}</div></div>) : <p className="col-span-2 py-8 text-center text-xs text-muted-foreground">Tactic data is not available.</p>}</div><div className="mt-2 flex justify-end gap-1 text-[9px] text-muted-foreground"><span>Low</span>{CHART_HEAT_SCALE.map((color) => <i key={color} className="h-2.5 w-3 rounded-sm" style={chartHeat(color)} />)}<span>High</span></div></article>
    </div>

    <div className="grid gap-3 xl:grid-cols-12">
      <article className={`${panel} min-w-0 p-3.5 xl:col-span-8`}><div className="mb-3 flex flex-wrap items-center justify-between gap-2"><div><h2 className="text-sm font-semibold">MITRE ATT&amp;CK Coverage</h2><p className="mt-1 text-[11px] text-muted-foreground">Technique catalog and detections grouped by tactic</p></div><div className="flex items-center gap-2 text-[10px] text-muted-foreground"><span className="h-2.5 w-2.5 rounded-sm bg-emerald-500" />Detected <span className="h-2.5 w-2.5 rounded-sm bg-card" />No alert mapping</div></div>
        <div className="max-h-[310px] overflow-auto rounded-lg border border-border"><table className="min-w-full border-separate border-spacing-0 text-[10px]"><thead className="sticky top-0 z-10 bg-card text-muted-foreground"><tr><th className="sticky left-0 z-20 min-w-[210px] border-b border-border bg-card px-2.5 py-2 text-left">Technique</th>{heatColumns.map((tactic) => <th key={tactic} className="min-w-[76px] border-b border-border px-1.5 py-2 text-center"><span className="block max-w-[74px] truncate" title={tactic}>{tactic}</span></th>)}</tr></thead><tbody>{matrixTechniques.map((item) => { const count = counts.byTechnique.get(item.technique_id) ?? 0; return <tr key={item.technique_id} onClick={() => selectTechnique(item.technique_id)} className={`cursor-pointer ${selectedId === item.technique_id ? "bg-sky-500/10" : "hover:bg-accent"}`}><td className="sticky left-0 z-[1] border-b border-border bg-card px-2.5 py-2"><span className="font-mono text-sky-300">{item.technique_id}</span><span className="ml-2 text-foreground">{item.name}</span></td>{heatColumns.map((tactic) => <td key={tactic} className="border-b border-border px-1.5 py-1.5 text-center">{tactic === item.tactic ? <span title={`${count} matching alert(s)`} className={`inline-flex h-5 min-w-8 items-center justify-center rounded-sm px-1 font-semibold ${count ? "text-foreground" : "bg-muted text-muted-foreground"}`} style={count ? chartHeat(CHART_COLORS.green) : undefined}>{count || "·"}</span> : <span className="inline-block h-5 w-8 rounded-sm bg-card" />}</td>)}</tr>; })}{!matrixTechniques.length && <tr><td colSpan={heatColumns.length + 1} className="px-3 py-10 text-center text-muted-foreground">{loading ? "Loading ATT&CK catalog…" : "No ATT&CK techniques are available."}</td></tr>}</tbody></table></div>
        {matchingCatalog.length > matrixTechniques.length && <p className="mt-2 text-right text-[10px] text-muted-foreground">Showing {matrixTechniques.length} of {matchingCatalog.length} techniques; use the technique search below to find a specific entry.</p>}
      </article>
      <article id="mitre-evidence" aria-busy={Boolean(selected && !evidence.data && !evidence.error)} className={`${panel} p-3.5 xl:col-span-4`}><div className="mb-3 flex items-center justify-between"><div><h2 className="text-sm font-semibold">Related Security Alerts</h2><p className="mt-1 text-[11px] text-muted-foreground">{selected ? `${selected.technique_id} · ${selected.tactic} · ${selected.name}` : "Select a technique to filter alerts"}</p></div><Activity size={17} className="text-sky-300" /></div>
        {relatedAlerts.length ? <div className="max-h-[300px] space-y-2 overflow-y-auto pr-1">{relatedAlerts.map((alert) => <div key={alert.id} className="rounded-lg border border-border bg-card p-2.5"><div className="flex items-center justify-between gap-2"><Link className="font-mono text-xs text-sky-300 hover:underline" to={`${linkPrefix}?alert=${alert.id}`}>Alert A-{alert.id}</Link><span className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${severityClass(alert.severity)}`}>{alert.severity}</span></div><p className="mt-1 text-xs text-muted-foreground">{alert.rule_name || alert.alert_type}</p><p className="mt-1 line-clamp-2 text-[11px] text-muted-foreground">{alert.description || "No additional alert description."}</p><p className="mt-2 text-[10px] text-muted-foreground">{formatDateTime(alert.event_time ?? alert.created_at)} - {alert.ip_address || "Source IP unavailable"}</p>
          <p className="mt-1 text-[10px] text-muted-foreground">Supporting log #{alert.log_id}{alert.source_filename ? ` - ${alert.source_filename}` : ""}</p>
          {(alert.investigation_result || alert.investigation_reason) && <p className="mt-2 text-xs"><strong>Findings</strong><br />{[alert.investigation_result, alert.investigation_reason].filter(Boolean).join(" ")}</p>}
          {alert.recommended_action && <p className="mt-2 text-xs"><strong>Recorded mitigation</strong><br />{alert.recommended_action}</p>}</div>)}</div> : <div className="rounded-lg border border-dashed border-border p-8 text-center text-xs text-muted-foreground">{selected ? evidence.error ? "Supporting evidence could not be loaded." : !evidence.data ? "Loading supporting evidence..." : "No supporting alerts match these filters." : "Choose a technique to see its related alerts."}</div>}
        {selected && <div className="mt-2 flex justify-end gap-2">
          <Button size="sm" variant="outline" disabled={page === 1} onClick={() => setPage(page - 1)}>Previous evidence</Button>
          <Button size="sm" variant="outline" disabled={!evidence.data?.has_more} onClick={() => setPage(page + 1)}>Next evidence</Button>
        </div>}
      </article>
    </div>

    <div className="grid gap-3 xl:grid-cols-12">
      <article className={`${panel} p-3.5 xl:col-span-3`}><h2 className="mb-2 text-sm font-semibold">Detection Gaps</h2><div className="max-h-40 space-y-1 overflow-y-auto">{gaps.slice(0, 8).map((item) => <button key={item.technique_id} onClick={() => selectTechnique(item.technique_id)} className="flex w-full items-center gap-2 rounded px-1.5 py-1.5 text-left text-xs text-muted-foreground hover:bg-accent"><AlertTriangle size={13} className="shrink-0 text-amber-400" /><span className="truncate"><span className="font-mono text-muted-foreground">{item.technique_id}</span> · {item.name}</span></button>)}{!gaps.length && <p className="py-5 text-center text-xs text-muted-foreground">No technique gaps in the catalog.</p>}</div></article>
      <article className={`${panel} p-3.5 xl:col-span-3`}><h2 className="mb-2 text-sm font-semibold">Attack Technique Details</h2><label className="relative block"><Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground" /><input aria-label="Search ATT&CK techniques" value={search} maxLength={160} onChange={(event) => { setSearch(event.target.value); setPage(1); }} placeholder="Search technique or tactic" className="w-full rounded-md border border-border bg-card py-2 pl-8 pr-2 text-xs outline-none focus:border-sky-500" /></label><div className="mt-2 max-h-28 space-y-1 overflow-y-auto">{filteredTechniques.map((item) => <button key={item.technique_id} onClick={() => selectTechnique(item.technique_id)} className={`w-full rounded px-2 py-1.5 text-left text-xs ${selectedId === item.technique_id ? "bg-sky-500/10 text-sky-200" : "text-muted-foreground hover:bg-accent"}`}><span className="font-mono">{item.technique_id}</span> · {item.name}</button>)}</div>{selected && <div className="mt-2 border-t border-border pt-2"><p className="text-[10px] font-semibold uppercase text-muted-foreground">{selected.tactic}</p><p className="mt-1 max-h-14 overflow-y-auto text-[11px] leading-4 text-muted-foreground">{selected.description || "No description is available for this technique."}</p></div>}</article>
      <article className={`${panel} p-3.5 xl:col-span-3`}><h2 className="mb-1 text-sm font-semibold">Attack Timeline</h2><p className="mb-2 text-[11px] text-muted-foreground">Detection activity by event time (UTC)</p>{recentTrend.length ? <div className="h-36"><ResponsiveContainer width="100%" height="100%"><BarPlot data={recentTrend} margin={{ top: 4, right: 4, left: -22, bottom: 0 }}>{chartGradients(chart.id + "-timeline", [CHART_COLORS.purple], "bar")}<CartesianGrid {...CHART_GRID} vertical={false} /><XAxis dataKey="day" tick={{ ...CHART_AXIS, fontSize: 10 }} axisLine={false} tickLine={false} /><YAxis allowDecimals={false} tick={{ ...CHART_AXIS, fontSize: 9 }} axisLine={false} tickLine={false} /><Bar activeBar={CHART_ACTIVE_BAR} dataKey="detections" name="Alert detections" radius={[3, 3, 0, 0]} {...chartPaint(chart.id + "-timeline", CHART_COLORS.purple)} isAnimationActive={false} /></BarPlot></ResponsiveContainer></div> : <p className="grid h-36 place-items-center text-xs text-muted-foreground">{loading ? "Loading timeline..." : "No mapped detections in this time range."}</p>}</article>
      <article className={`${panel} p-3.5 xl:col-span-3`}><h2 className="mb-1 text-sm font-semibold">MITRE Analysis History</h2><p className="mb-2 text-[11px] text-muted-foreground">Techniques with supporting detections</p>
        {history.length ? <div className="max-h-44 space-y-1.5 overflow-y-auto">{history.map((entry) =>
          <div key={entry.technique} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 rounded-md bg-card px-2 py-1.5 text-xs">
            <div className="min-w-0"><p className="font-mono text-sky-300">{entry.technique}</p><p className="truncate text-muted-foreground">{entry.tactic} · {entry.count} alerts</p>
              <time className="text-[10px] text-muted-foreground" dateTime={entry.last_seen}>{formatDateTime(entry.last_seen)}</time></div>
            <Button size="sm" variant="outline" aria-label={`View Details for ${entry.technique}`} onClick={() => selectTechnique(entry.technique, true)}>View Details</Button>
          </div>)}</div> : <div className="rounded-lg border border-dashed border-border p-5 text-center text-xs text-muted-foreground"><Database size={16} className="mx-auto mb-2" />{loading ? "Loading detection history..." : "No mapped detections match the selected filters."}</div>}</article>
    </div>
  </section>;
}
