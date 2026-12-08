import { BarPlot, CHART_ACTIVE_BAR } from "@/components/ui/ChartPlot";
import { CHART_HEAT_SCALE, chartHeat, CHART_AXIS, CHART_GRID, CHART_COLORS, CHART_PALETTE, chartGradients, chartPaint, useChartTheme } from "@/components/ui/chartTheme";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Activity, AlertTriangle, BrainCircuit, CheckCircle2, Clock3, Crosshair,
  Database, RefreshCw, Search, Shield, ShieldAlert, Target,
} from "lucide-react";
import {
  Bar, CartesianGrid, Cell, ResponsiveContainer, XAxis, YAxis,
} from "recharts";
import { api, getErrorMessage } from "@/lib/api";
import type { Alert } from "@/types/alert.types";

type Technique = { id: number; technique_id: string; name: string; tactic: string; description?: string | null };
type TechniquePayload = { total: number; techniques: Technique[] };
type AlertsPayload = { total: number; alerts: Alert[] };

const panel = "rounded-2xl border border-border bg-card";
const severityClass = (value: string) => value.toUpperCase() === "CRITICAL" ? "bg-rose-500/15 text-rose-300" : value.toUpperCase() === "HIGH" ? "bg-orange-500/15 text-orange-300" : value.toUpperCase() === "MEDIUM" ? "bg-amber-500/15 text-amber-300" : "bg-sky-500/15 text-sky-300";

function StatCard({ label, value, icon: Icon, tint }: { label: string; value: string; icon: typeof Shield; tint: string }) {
  return <article className={`${panel} flex items-center justify-between gap-3 p-3.5`}><div><p className="text-xs text-muted-foreground">{label}</p><p className="mt-1 text-2xl font-semibold">{value}</p></div><span className={`rounded-lg p-2.5 ${tint}`}><Icon size={19} /></span></article>;
}

export default function MITREAnalysis() {
  const chart = useChartTheme();
  const [techniques, setTechniques] = useState<Technique[]>([]);
  const [alerts, setAlerts] = useState<Alert[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [reviewed, setReviewed] = useState<string[]>([]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [techniqueResponse, alertResponse] = await Promise.all([
        api.get<TechniquePayload>("/mitre/techniques"),
        api.get<AlertsPayload>("/alerts", { params: { limit: 500 } }),
      ]);
      const items = techniqueResponse.data.techniques ?? [];
      setTechniques(items);
      setAlerts(alertResponse.data.alerts ?? []);
      setSelectedId((current) => current || items[0]?.technique_id || "");
      setError("");
    } catch (err) {
      setError(getErrorMessage(err, "MITRE ATT&CK data could not be loaded."));
    } finally { setLoading(false); }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const tactics = useMemo(() => [...new Set(techniques.map((item) => item.tactic).filter(Boolean))].sort(), [techniques]);
  const counts = useMemo(() => {
    const byTechnique = new Map<string, number>();
    const byTactic = new Map<string, number>();
    for (const alert of alerts) {
      if (alert.mitre_technique_id) byTechnique.set(alert.mitre_technique_id, (byTechnique.get(alert.mitre_technique_id) ?? 0) + 1);
      const tactic = alert.mitre_tactic || "Unmapped";
      byTactic.set(tactic, (byTactic.get(tactic) ?? 0) + 1);
    }
    return { byTechnique, byTactic };
  }, [alerts]);
  const detected = techniques.filter((item) => counts.byTechnique.has(item.technique_id));
  const gaps = techniques.filter((item) => !counts.byTechnique.has(item.technique_id));
  const selected = techniques.find((item) => item.technique_id === selectedId) ?? null;
  const relatedAlerts = selected ? alerts.filter((alert) => alert.mitre_technique_id === selected.technique_id) : [];
  const filteredTechniques = techniques.filter((item) => `${item.technique_id} ${item.name} ${item.tactic}`.toLowerCase().includes(search.toLowerCase())).slice(0, 8);
  const tacticCounts = tactics.map((tactic) => ({ tactic: tactic.replace(/\s+/g, " "), detections: counts.byTactic.get(tactic) ?? 0 })).sort((a, b) => b.detections - a.detections).slice(0, 7);
  const heatColumns = [...tactics].slice(0, 8);
  const matrixTechniques = [...techniques].sort((a, b) => a.tactic.localeCompare(b.tactic) || a.technique_id.localeCompare(b.technique_id)).slice(0, 28);
  const recentTrend = useMemo(() => Array.from({ length: 6 }, (_, index) => {
    const date = new Date(); date.setHours(0, 0, 0, 0); date.setDate(date.getDate() - (5 - index));
    const count = alerts.filter((alert) => new Date(alert.created_at).toDateString() === date.toDateString()).length;
    return { date, day: date.toLocaleDateString(undefined, { weekday: "short" }), detections: count };
  }), [alerts]);

  function selectTechnique(id: string) {
    setSelectedId(id);
    setReviewed((items) => [id, ...items.filter((item) => item !== id)].slice(0, 5));
  }

  return <section className="space-y-4 text-foreground">
    <header className="flex flex-wrap items-start justify-between gap-3">
      <div><div className="flex items-center gap-2"><Shield className="text-sky-300" size={21} /><h1 className="text-2xl font-semibold tracking-tight">MITRE ATT&amp;CK Analysis</h1></div><p className="mt-1 text-sm text-muted-foreground">Threat detection and mapping based on the ATT&amp;CK framework</p></div>
      <button onClick={() => void load()} disabled={loading} className="inline-flex items-center gap-2 rounded-lg border border-border bg-card px-3 py-2 text-sm text-foreground hover:border-sky-500/60 disabled:opacity-60"><RefreshCw size={15} className={loading ? "animate-spin" : ""} /> Refresh data</button>
    </header>

    {error && <p role="alert" className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-200">{error}</p>}
    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
      <StatCard label="ATT&CK Tactics" value={loading ? "—" : tactics.length.toString()} icon={Target} tint="bg-sky-500/10 text-sky-300" />
      <StatCard label="Techniques Catalogued" value={loading ? "—" : techniques.length.toLocaleString()} icon={Crosshair} tint="bg-violet-500/10 text-violet-300" />
      <StatCard label="Detected Techniques" value={loading ? "—" : detected.length.toLocaleString()} icon={ShieldAlert} tint="bg-orange-500/10 text-orange-300" />
      <StatCard label="Detection Gaps" value={loading ? "—" : gaps.length.toLocaleString()} icon={AlertTriangle} tint="bg-amber-500/10 text-amber-300" />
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
          <div className="space-y-2"><div><p className="text-2xl font-bold text-sky-300">{detected.length}</p><p className="text-[11px] text-muted-foreground">techniques detected</p></div><div><p className="text-xl font-semibold">{alerts.length}</p><p className="text-[11px] text-muted-foreground">related alerts</p></div></div>
        </div>
      </article>

      <article className={`${panel} p-3.5 xl:col-span-3`}><h2 className="mb-2 text-sm font-semibold">2. Attack Tactics</h2><div className="h-36"><ResponsiveContainer width="100%" height="100%"><BarPlot data={tacticCounts} margin={{ top: 4, right: 2, bottom: 20, left: -18 }}>{chartGradients(chart.id + "-tactics", CHART_PALETTE, "bar")}<CartesianGrid {...CHART_GRID} vertical={false} /><XAxis dataKey="tactic" angle={-28} textAnchor="end" interval={0} height={48} tick={{ ...CHART_AXIS, fontSize: 9 }} axisLine={false} tickLine={false} /><YAxis allowDecimals={false} tick={{ ...CHART_AXIS, fontSize: 9 }} axisLine={false} tickLine={false} /><Bar activeBar={CHART_ACTIVE_BAR} dataKey="detections" name="Detections" radius={[3, 3, 0, 0]} {...chart.animation}>{tacticCounts.map((entry, i) => <Cell key={entry.tactic} {...chartPaint(chart.id + "-tactics", CHART_PALETTE[i % CHART_PALETTE.length])} />)}</Bar></BarPlot></ResponsiveContainer></div></article>

      <article className={`${panel} p-3.5 xl:col-span-3`}><h2 className="mb-2 text-sm font-semibold">3. Detected Techniques</h2><div className="max-h-36 space-y-1 overflow-y-auto pr-1">{detected.length ? detected.slice(0, 8).map((item) => <button key={item.technique_id} onClick={() => selectTechnique(item.technique_id)} className="flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-accent"><span className="min-w-0 truncate"><span className="mr-1.5 font-mono text-sky-300">{item.technique_id}</span>{item.name}</span><span className="shrink-0 text-muted-foreground">{counts.byTechnique.get(item.technique_id)}×</span></button>) : <p className="py-8 text-center text-xs text-muted-foreground">No mapped techniques detected in the available alerts.</p>}</div></article>

      <article className={`${panel} p-3.5 xl:col-span-3`}><h2 className="mb-2 text-sm font-semibold">4. Threat Activity by Tactic</h2><div className="grid grid-cols-2 gap-1.5">{heatColumns.length ? heatColumns.map((tactic, row) => <div key={tactic} className="flex items-center gap-2"><span className="w-[75px] truncate text-[10px] text-muted-foreground" title={tactic}>{tactic}</span><div className="flex min-w-0 flex-1 gap-1">{[0, 1, 2, 3].map((bucket) => { const level = Math.min(4, Math.ceil((counts.byTactic.get(tactic) ?? 0) / (bucket + 1) / 2)); return <div key={bucket} title={`${tactic}: ${counts.byTactic.get(tactic) ?? 0} alert(s)`} className="h-5 flex-1 rounded-sm" style={chartHeat(CHART_HEAT_SCALE[level])} />; })}</div></div>) : <p className="col-span-2 py-8 text-center text-xs text-muted-foreground">Tactic data is not available.</p>}</div><div className="mt-2 flex justify-end gap-1 text-[9px] text-muted-foreground"><span>Low</span>{CHART_HEAT_SCALE.map((color) => <i key={color} className="h-2.5 w-3 rounded-sm" style={chartHeat(color)} />)}<span>High</span></div></article>
    </div>

    <div className="grid gap-3 xl:grid-cols-12">
      <article className={`${panel} min-w-0 p-3.5 xl:col-span-8`}><div className="mb-3 flex flex-wrap items-center justify-between gap-2"><div><h2 className="text-sm font-semibold">MITRE ATT&amp;CK Coverage</h2><p className="mt-1 text-[11px] text-muted-foreground">Technique catalog and detections grouped by tactic</p></div><div className="flex items-center gap-2 text-[10px] text-muted-foreground"><span className="h-2.5 w-2.5 rounded-sm bg-emerald-500" />Detected <span className="h-2.5 w-2.5 rounded-sm bg-card" />No alert mapping</div></div>
        <div className="max-h-[310px] overflow-auto rounded-lg border border-border"><table className="min-w-full border-separate border-spacing-0 text-[10px]"><thead className="sticky top-0 z-10 bg-card text-muted-foreground"><tr><th className="sticky left-0 z-20 min-w-[210px] border-b border-border bg-card px-2.5 py-2 text-left">Technique</th>{heatColumns.map((tactic) => <th key={tactic} className="min-w-[76px] border-b border-border px-1.5 py-2 text-center"><span className="block max-w-[74px] truncate" title={tactic}>{tactic}</span></th>)}</tr></thead><tbody>{matrixTechniques.map((item) => { const count = counts.byTechnique.get(item.technique_id) ?? 0; return <tr key={item.technique_id} onClick={() => selectTechnique(item.technique_id)} className={`cursor-pointer ${selectedId === item.technique_id ? "bg-sky-500/10" : "hover:bg-accent"}`}><td className="sticky left-0 z-[1] border-b border-border bg-card px-2.5 py-2"><span className="font-mono text-sky-300">{item.technique_id}</span><span className="ml-2 text-foreground">{item.name}</span></td>{heatColumns.map((tactic) => <td key={tactic} className="border-b border-border px-1.5 py-1.5 text-center">{tactic === item.tactic ? <span title={`${count} matching alert(s)`} className={`inline-flex h-5 min-w-8 items-center justify-center rounded-sm px-1 font-semibold ${count ? "text-foreground" : "bg-muted text-muted-foreground"}`} style={count ? chartHeat(CHART_COLORS.green) : undefined}>{count || "·"}</span> : <span className="inline-block h-5 w-8 rounded-sm bg-card" />}</td>)}</tr>; })}{!matrixTechniques.length && <tr><td colSpan={heatColumns.length + 1} className="px-3 py-10 text-center text-muted-foreground">{loading ? "Loading ATT&CK catalog…" : "No ATT&CK techniques are available."}</td></tr>}</tbody></table></div>
        {techniques.length > matrixTechniques.length && <p className="mt-2 text-right text-[10px] text-muted-foreground">Showing {matrixTechniques.length} of {techniques.length} techniques; use the technique search below to find a specific entry.</p>}
      </article>
      <article className={`${panel} p-3.5 xl:col-span-4`}><div className="mb-3 flex items-center justify-between"><div><h2 className="text-sm font-semibold">Related Security Alerts</h2><p className="mt-1 text-[11px] text-muted-foreground">{selected ? `${selected.technique_id} · ${selected.name}` : "Select a technique to filter alerts"}</p></div><Activity size={17} className="text-sky-300" /></div>
        {relatedAlerts.length ? <div className="max-h-[300px] space-y-2 overflow-y-auto pr-1">{relatedAlerts.map((alert) => <div key={alert.id} className="rounded-lg border border-border bg-card p-2.5"><div className="flex items-center justify-between gap-2"><span className="font-mono text-xs text-foreground">Alert A-{alert.id}</span><span className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${severityClass(alert.severity)}`}>{alert.severity}</span></div><p className="mt-1 text-xs text-muted-foreground">{alert.rule_name || alert.alert_type}</p><p className="mt-1 line-clamp-2 text-[11px] text-muted-foreground">{alert.description || "No additional alert description."}</p><p className="mt-2 text-[10px] text-muted-foreground">{new Date(alert.created_at).toLocaleString()} · {alert.ip_address || "Source IP unavailable"}</p></div>)}</div> : <div className="rounded-lg border border-dashed border-border p-8 text-center text-xs text-muted-foreground">{selected ? "No alerts currently map to this technique." : "Choose a technique to see its related alerts."}</div>}
      </article>
    </div>

    <div className="grid gap-3 xl:grid-cols-12">
      <article className={`${panel} p-3.5 xl:col-span-3`}><h2 className="mb-2 text-sm font-semibold">Detection Gaps</h2><div className="max-h-40 space-y-1 overflow-y-auto">{gaps.slice(0, 8).map((item) => <button key={item.technique_id} onClick={() => selectTechnique(item.technique_id)} className="flex w-full items-center gap-2 rounded px-1.5 py-1.5 text-left text-xs text-muted-foreground hover:bg-accent"><AlertTriangle size={13} className="shrink-0 text-amber-400" /><span className="truncate"><span className="font-mono text-muted-foreground">{item.technique_id}</span> · {item.name}</span></button>)}{!gaps.length && <p className="py-5 text-center text-xs text-muted-foreground">No technique gaps in the catalog.</p>}</div></article>
      <article className={`${panel} p-3.5 xl:col-span-3`}><h2 className="mb-2 text-sm font-semibold">Attack Technique Details</h2><label className="relative block"><Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground" /><input aria-label="Search ATT&CK techniques" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search technique or tactic" className="w-full rounded-md border border-border bg-card py-2 pl-8 pr-2 text-xs outline-none focus:border-sky-500" /></label><div className="mt-2 max-h-28 space-y-1 overflow-y-auto">{filteredTechniques.map((item) => <button key={item.technique_id} onClick={() => selectTechnique(item.technique_id)} className={`w-full rounded px-2 py-1.5 text-left text-xs ${selectedId === item.technique_id ? "bg-sky-500/10 text-sky-200" : "text-muted-foreground hover:bg-accent"}`}><span className="font-mono">{item.technique_id}</span> · {item.name}</button>)}</div>{selected && <div className="mt-2 border-t border-border pt-2"><p className="text-[10px] font-semibold uppercase text-muted-foreground">{selected.tactic}</p><p className="mt-1 max-h-14 overflow-y-auto text-[11px] leading-4 text-muted-foreground">{selected.description || "No description is available for this technique."}</p></div>}</article>
      <article className={`${panel} p-3.5 xl:col-span-3`}><h2 className="mb-1 text-sm font-semibold">Attack Timeline</h2><p className="mb-2 text-[11px] text-muted-foreground">Alert activity · last 6 days</p><div className="h-36"><ResponsiveContainer width="100%" height="100%"><BarPlot data={recentTrend} margin={{ top: 4, right: 4, left: -22, bottom: 0 }}>{chartGradients(chart.id + "-timeline", [CHART_COLORS.purple], "bar")}<CartesianGrid {...CHART_GRID} vertical={false} /><XAxis dataKey="day" tick={{ ...CHART_AXIS, fontSize: 10 }} axisLine={false} tickLine={false} /><YAxis allowDecimals={false} tick={{ ...CHART_AXIS, fontSize: 9 }} axisLine={false} tickLine={false} /><Bar activeBar={CHART_ACTIVE_BAR} dataKey="detections" name="Alert detections" radius={[3, 3, 0, 0]} {...chartPaint(chart.id + "-timeline", CHART_COLORS.purple)} {...chart.animation} /></BarPlot></ResponsiveContainer></div></article>
      <article className={`${panel} p-3.5 xl:col-span-3`}><h2 className="mb-1 text-sm font-semibold">MITRE Analysis History</h2><p className="mb-2 text-[11px] text-muted-foreground">Techniques reviewed this session</p>{reviewed.length ? <div className="space-y-1.5">{reviewed.map((id, index) => { const item = techniques.find((technique) => technique.technique_id === id); return <div key={id} className="grid grid-cols-[1fr_auto] gap-2 rounded-md bg-card px-2 py-1.5 text-xs"><span className="truncate text-foreground">{id} · {item?.name}</span><span className="text-emerald-300">Viewed</span><span className="col-span-2 text-[10px] text-muted-foreground">Review {reviewed.length - index} · this session</span></div>; })}</div> : <div className="rounded-lg border border-dashed border-border p-5 text-center text-xs text-muted-foreground"><Database size={16} className="mx-auto mb-2" />Select a technique to begin reviewing coverage.</div>}</article>
    </div>
  </section>;
}
