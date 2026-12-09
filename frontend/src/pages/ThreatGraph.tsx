import { TimelineFilter, usePortalTimeline } from "@/context/PortalTimeline";
import { useAuth } from "@/context/AuthContext";
import { CHART_COLORS, chartPaint, radialChartGradient, severityColor } from "@/components/ui/chartTheme";
import { useEffect, useId, useMemo, useState } from "react";
import {
  Activity, AlertTriangle, Boxes, CircleHelp, Clock3,
  Filter, GitBranch, LayoutGrid, Loader2, Minus, Network, Plus, RefreshCw,
  Search, ShieldAlert, SlidersHorizontal, Waypoints,
} from "lucide-react";
import { api, getErrorMessage } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import { useCachedQuery } from "@/lib/queryCache";
import { usePageRefresh } from "@/lib/pageRefresh";

interface GraphNode {
  id: string;
  labels: string[];
  properties: Record<string, unknown>;
}
interface GraphEdge {
  id: string;
  source: string;
  target: string;
  type: string;
  properties: Record<string, unknown>;
}
interface GraphHealth {
  available: boolean;
  message: string;
  uri?: string;
  database?: string;
  synchronized?: boolean;
  pending_syncs?: number;
  retrying?: number;
  sync_error?: string | null;
}
interface GraphPayload { nodes: GraphNode[]; edges: GraphEdge[]; next_before?: number | null }
type LayoutMode = "force" | "hierarchical";

const NODE_COLORS: Record<string, string> = {
  Alert: CHART_COLORS.red, Event: CHART_COLORS.blue, IP: CHART_COLORS.cyan, User: CHART_COLORS.purple,
  Device: CHART_COLORS.green, Host: CHART_COLORS.green, MitreTechnique: CHART_COLORS.amber, MitreTactic: CHART_COLORS.orange,
};
const SEVERITIES = ["all", "critical", "high", "medium", "low"];

function displayValue(value: unknown): string {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}
function primaryLabel(node: GraphNode): string { return node.labels[0] ?? "Node"; }
function nodeName(node: GraphNode): string {
  const props = node.properties;
  return displayValue(props.address ?? props.username ?? props.name ?? props.alert_type ?? props.event_type ?? props.technique_id ?? node.id);
}
function severityOf(node: GraphNode): string { return String(node.properties.severity ?? "").toLowerCase(); }
function colorOf(node: GraphNode): string {
  const label = primaryLabel(node);
  return label === "Alert" && severityOf(node)
    ? severityColor(severityOf(node))
    : NODE_COLORS[label] ?? CHART_COLORS.muted;
}
function dateOf(record: GraphNode | GraphEdge): string {
  const props = record.properties;
  const value = props.timestamp ?? props.created_at ?? props.updated_at;
  if (typeof value !== "string") return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}
function timestampOf(record: GraphNode | GraphEdge): number {
  const value = record.properties.timestamp ?? record.properties.created_at ?? record.properties.updated_at;
  if (typeof value !== "string") return 0;
  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp) ? 0 : timestamp;
}

function Panel({ title, subtitle, action, children, className }: {
  title: string; subtitle?: string; action?: React.ReactNode; children: React.ReactNode; className?: string;
}) {
  return <Card className={cn("min-w-0 overflow-hidden", className)}>
    <CardHeader className="flex flex-row items-start justify-between gap-3 space-y-0 pb-3">
      <div><CardTitle className="text-sm">{title}</CardTitle>{subtitle && <CardDescription className="mt-1">{subtitle}</CardDescription>}</div>{action}
    </CardHeader>
    <CardContent>{children}</CardContent>
  </Card>;
}

function Stat({ icon: Icon, label, value, note, tone = "blue" }: {
  icon: typeof Network; label: string; value: string; note: string; tone?: "blue" | "red" | "purple" | "green";
}) {
  const toneClass = { blue: "text-sky-500 bg-sky-500/10", red: "text-rose-500 bg-rose-500/10", purple: "text-violet-500 bg-violet-500/10", green: "text-emerald-500 bg-emerald-500/10" }[tone];
  return <Card className="shadow-none"><CardContent className="flex items-center justify-between gap-2 p-3">
    <div className="min-w-0"><p className="truncate text-[10px] font-medium text-muted-foreground">{label}</p><p className="mt-1 truncate text-lg font-bold">{value}</p><p className="truncate text-[10px] text-muted-foreground">{note}</p></div>
    <div className={cn("rounded-lg p-2", toneClass)}><Icon size={15} /></div>
  </CardContent></Card>;
}

function coordinatesFor(nodes: GraphNode[], layout: LayoutMode): Map<string, { x: number; y: number }> {
  const positions = new Map<string, { x: number; y: number }>();
  if (layout === "hierarchical") {
    const columns = ["IP", "User", "Device", "Event", "Alert", "MitreTechnique", "MitreTactic", "other"];
    const groups = new Map<string, GraphNode[]>();
    for (const node of nodes) {
      const label = node.labels.find((name) => columns.includes(name)) ?? "other";
      const group = groups.get(label) ?? [];
      group.push(node);
      groups.set(label, group);
    }
    const activeColumns = columns.filter((name) => groups.has(name));
    activeColumns.forEach((name, colIndex) => {
      const group = groups.get(name) ?? [];
      group.forEach((node, rowIndex) => positions.set(node.id, {
        x: 70 + ((colIndex + 1) * 860) / (activeColumns.length + 1),
        y: 45 + ((rowIndex + 1) * 470) / (group.length + 1),
      }));
    });
    return positions;
  }
  const centerX = 500;
  const centerY = 280;
  const radius = Math.min(420, 200 + nodes.length * 1.8);
  nodes.forEach((node, index) => {
    const angle = (index / Math.max(nodes.length, 1)) * Math.PI * 2 - Math.PI / 2;
    positions.set(node.id, {
      x: centerX + Math.cos(angle) * radius,
      y: centerY + Math.sin(angle) * radius * 0.58,
    });
  });
  return positions;
}

function GraphCanvas({ nodes, edges, selectedId, onSelect, layout, zoom }: {
  nodes: GraphNode[]; edges: GraphEdge[]; selectedId: string | null; onSelect: (node: GraphNode) => void; layout: LayoutMode; zoom: number;
}) {
  const id = useId().replace(/:/g, "");
  const positions = useMemo(() => coordinatesFor(nodes, layout), [nodes, layout]);
  const degree = useMemo(() => {
    const counts = new Map<string, number>();
    edges.forEach((edge) => {
      counts.set(edge.source, (counts.get(edge.source) ?? 0) + 1);
      counts.set(edge.target, (counts.get(edge.target) ?? 0) + 1);
    });
    return counts;
  }, [edges]);
  if (nodes.length === 0) return <div className="grid h-full min-h-80 place-items-center text-sm text-muted-foreground">No graph nodes match these filters.</div>;
  const visibleEdges = edges.filter((edge) => positions.has(edge.source) && positions.has(edge.target));
  return <svg viewBox="0 0 1000 560" className="h-full min-h-[510px] w-full" role="img" aria-label="Interactive graph of security entities and relationships">
    <defs>{[...new Set(nodes.map(colorOf))].map((color) => radialChartGradient(id, color))}<marker id={id + "-arrow"} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="5" markerHeight="5" orient="auto"><path d="M 0 0 L 8 4 L 0 8 z" fill="currentColor" /></marker></defs>
    <g transform={`translate(${500 - 500 * zoom} ${280 - 280 * zoom}) scale(${zoom})`}>
      {visibleEdges.map((edge) => {
        const source = positions.get(edge.source)!;
        const target = positions.get(edge.target)!;
        const alert = [edge.source, edge.target].map((id) => {
          const node = nodes.find((item) => item.id === id);
          return node && primaryLabel(node) === "Alert" ? node : undefined;
        }).find((node) => node && ["critical", "high"].includes(severityOf(node)));
        const control = {
          x: (source.x + target.x) / 2 - (target.y - source.y) * 0.12,
          y: (source.y + target.y) / 2 + (target.x - source.x) * 0.12,
        };
        return <g key={edge.id} style={{ color: alert ? severityColor(severityOf(alert)) : CHART_COLORS.muted }}>
          <path d={`M ${source.x} ${source.y} Q ${control.x} ${control.y} ${target.x} ${target.y}`} fill="none" stroke="currentColor" strokeWidth={alert ? 1.8 : 0.8} opacity={alert ? 0.9 : 0.45} markerEnd={`url(#${id}-arrow)`} />
          <title>{edge.type}</title>
        </g>;
      })}
      {nodes.map((node) => {
        const pos = positions.get(node.id)!;
        const color = colorOf(node);
        const radiusSize = Math.min(22, 10 + Math.sqrt(degree.get(node.id) ?? 0) * 2.1);
        return <g key={node.id} role="button" tabIndex={0} aria-label={`${primaryLabel(node)}: ${nodeName(node)}`} onClick={() => onSelect(node)} onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") onSelect(node); }} className="cursor-pointer outline-none">
          <circle cx={pos.x} cy={pos.y} r={selectedId === node.id ? radiusSize + 5 : radiusSize + 3} fill={color} opacity="0.15" />
          <circle cx={pos.x} cy={pos.y} r={radiusSize} {...chartPaint(id, color)} stroke={selectedId === node.id ? "hsl(var(--foreground))" : color} className="motion-safe:transition-[stroke,stroke-width]" strokeWidth={selectedId === node.id ? 2 : 1} />
          <text x={pos.x} y={pos.y + radiusSize + 16} fill="currentColor" className="fill-foreground" textAnchor="middle" fontSize="12">{nodeName(node).slice(0, 22)}</text>
          <title>{`${primaryLabel(node)} · ${nodeName(node)}`}</title>
        </g>;
      })}
    </g>
  </svg>;
}

const EMPTY_GRAPH: GraphPayload = { nodes: [], edges: [] };

export default function ThreatGraph() {
  const { user } = useAuth();
  const { scopeKey, selection, ready } = usePortalTimeline();
  const portal = user?.role === "user";
  const graphKey = portal ? scopeKey : "graph";
  const params = portal ? selection : {};
  const [search, setSearch] = useState("");
  const [term, setTerm] = useState("");
  const [page, setPage] = useState<{ filter: string; before: number }>();
  useEffect(() => {
    const timer = window.setTimeout(() => setTerm(search.trim()), 220);
    return () => window.clearTimeout(timer);
  }, [search]);
  const [severityFilter, setSeverityFilter] = useState("all");
  const [relationshipFilter, setRelationshipFilter] = useState("all");
  const [selected, setSelected] = useState<GraphNode | null>(null);
  const [layout, setLayout] = useState<LayoutMode>("force");
  const [zoom, setZoom] = useState(1);
  const filterKey = JSON.stringify([graphKey, term, severityFilter, relationshipFilter]);
  const before = page?.filter === filterKey ? page.before : undefined;
  const viewKey = portal ? filterKey + ":" + (before ?? "") : graphKey;

  const connectionQuery = useCachedQuery("graph-connection", () =>
    api.get<{ available: boolean; checked: boolean; message: string; relationship_types?: string[] }>("/graph/connection", { timeout: 5000 })
      .then(({ data }) => data), { pollMs: 2500, registerRefresh: false });
  const connection = connectionQuery.data;
  useEffect(() => setSelected(null), [viewKey]);
  const connectionError = Boolean(connectionQuery.error);
  const connected = connection?.available === true && !connectionError;

  const graphOptions = { enabled: connected && (!portal || ready), pollMs: portal ? 3000 : 12000, registerRefresh: false };
  const healthQuery = useCachedQuery(`${graphKey}-health`, () =>
    api.get<GraphHealth>("/graph/health", { timeout: 15000, params }).then(({ data }) => data), graphOptions);
  const graphQuery = useCachedQuery(`${graphKey}-visualization:${viewKey}`, (refresh) =>
    api.get<GraphPayload>("/graph/visualization", {
      timeout: portal ? 60000 : 15000, params: { ...params, limit: portal ? 30 : 300, edge_limit: portal ? 300 : 1200, refresh,
        ...(portal ? { before, search: term, severity: severityFilter === "all" ? "" : severityFilter,
          relationship: relationshipFilter === "all" ? "" : relationshipFilter } : {}) },
    }).then(({ data }) => data), graphOptions);

  const health = connected ? healthQuery.data : undefined;
  const pending = health?.pending_syncs;
  const refreshProjection = graphQuery.refresh;
  useEffect(() => {
    if (portal && connected && pending !== undefined && ready) void refreshProjection();
  }, [connected, pending, portal, ready, refreshProjection]);
  const graph = connected && graphQuery.data ? graphQuery.data : EMPTY_GRAPH;
  const loading = (!portal || ready) && connected && !graphQuery.data && !graphQuery.error;
  const error = graphQuery.error ? getErrorMessage(graphQuery.error, "Could not load the graph.") : "";

  async function refreshGraph() {
    if (portal && !ready) return false;
    const results = await Promise.all([connectionQuery.refetch(), healthQuery.refetch(), graphQuery.refetch()]);
    return results.every(Boolean);
  }

  usePageRefresh(refreshGraph);

  const relationshipTypes = useMemo(() => [...new Set(graph.edges.map((edge) => edge.type))].sort(), [graph.edges]);
  const filteredNodes = useMemo(() => graph.nodes.filter((node) => {
    if (portal) return true;
    const searchable = `${node.labels.join(" ")} ${node.id} ${Object.values(node.properties).map(displayValue).join(" ")}`.toLowerCase();
    return searchable.includes(search.toLowerCase()) && (severityFilter === "all" || severityOf(node) === severityFilter);
  }).slice(0, portal ? 300 : 120), [graph.nodes, portal, search, severityFilter]);
  const filteredIds = useMemo(() => new Set(filteredNodes.map((node) => node.id)), [filteredNodes]);
  const filteredEdges = useMemo(() => graph.edges.filter((edge) => filteredIds.has(edge.source) && filteredIds.has(edge.target) && (relationshipFilter === "all" || edge.type === relationshipFilter)), [graph.edges, filteredIds, relationshipFilter]);
  const labels = useMemo(() => [...new Set(graph.nodes.flatMap((node) => node.labels))].sort(), [graph.nodes]);
  const criticalNodes = graph.nodes.filter((node) => primaryLabel(node) === "Alert" && ["critical", "high"].includes(severityOf(node)));
  const events = graph.nodes.filter((node) => primaryLabel(node) === "Event");
  const relationshipsByEntity = new Map<string, Set<string>>();
  const nodesById = new Map(graph.nodes.map((node) => [node.id, node]));
  graph.edges.forEach((edge) => {
    const source = nodesById.get(edge.source);
    const target = nodesById.get(edge.target);
    for (const [entity, connected] of [[source, target], [target, source]] as const) {
      if (!entity || !connected || ["Event", "Alert"].includes(primaryLabel(entity))) continue;
      const values = relationshipsByEntity.get(entity.id) ?? new Set<string>();
      values.add(connected.id);
      relationshipsByEntity.set(entity.id, values);
    }
  });
  const correlationNodes = [...relationshipsByEntity.entries()].filter(([, related]) => related.size > 1).slice(0, 8);
  const recentNodes = [...events].sort((a, b) => timestampOf(b) - timestampOf(a)).slice(0, 8);
  const edgeNames = new Map(graph.nodes.map((node) => [node.id, nodeName(node)]));
  const connectionLabel = connectionError ? "Status unavailable" : !connection?.checked ? "Checking connection…" : !connected ? "Disconnected" : health?.pending_syncs ? `Connected · syncing ${health.pending_syncs}` : "Connected";

  return <div className="space-y-4">
    <div className="flex flex-wrap items-end justify-between gap-3">
      <div><p className="text-[11px] font-semibold uppercase tracking-widest text-muted-foreground">Investigation</p><h1 className="text-2xl font-bold tracking-tight">Graph Visualization</h1></div>
      <div className="flex flex-wrap items-center gap-2">
        {portal && <TimelineFilter />}
        <span className={cn("inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs", connected ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-600 dark:text-emerald-300" : "border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-300")}><span className={cn("h-1.5 w-1.5 rounded-full", connected ? "bg-emerald-500" : "bg-amber-500")} />{connectionLabel}</span>
        <Button variant="outline" size="sm" onClick={() => void refreshGraph()}><RefreshCw size={13} className={loading ? "animate-spin" : ""} />Refresh</Button>
      </div>
    </div>

    {connected && error && <div role="alert" className="rounded-lg border border-red-500/25 bg-red-500/10 p-3 text-sm text-red-600 dark:text-red-300">{error}</div>}
    {connection?.checked && !connection.available && !connectionError && <p role="status" className="text-sm text-muted-foreground">{connection.message} Checking again automatically.</p>}
    {!error && health && (!health.available || health.pending_syncs) && <div role="status" className="rounded-lg border border-amber-500/25 bg-amber-500/10 p-3 text-sm text-amber-700 dark:text-amber-200">{health.message}{health.sync_error ? ` Last sync error: ${health.sync_error}` : ""}</div>}

    <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-6">
      <Stat icon={Network} label="Graph overview" value={loading ? "…" : graph.nodes.length.toLocaleString()} note={`${graph.edges.length.toLocaleString()} relationships`} />
      <Stat icon={Waypoints} label="Network relationships" value={loading ? "…" : String(relationshipTypes.length)} note={`${labels.length} node types`} tone="purple" />
      <Stat icon={ShieldAlert} label="Attack path analysis" value={loading ? "…" : String(criticalNodes.length)} note="Critical / high alerts" tone="red" />
      <Stat icon={Boxes} label="Threat correlation" value={loading ? "…" : String(correlationNodes.length)} note="Shared entity clusters" tone="green" />
      <Stat icon={SlidersHorizontal} label="Node explorer" value={loading ? "…" : String(filteredNodes.length)} note="Visible entities" tone="purple" />
      <Stat icon={Activity} label="Graph activity" value={loading ? "…" : String(events.length)} note="Event nodes" />
    </div>

    <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_270px]">
      <Panel title="Main Neo4j interactive graph" subtitle={`${filteredNodes.length} nodes · ${filteredEdges.length} relationships`} action={<div className="flex items-center gap-1"><Button variant="outline" size="icon" aria-label="Zoom out" onClick={() => setZoom((value) => Math.max(0.55, value - 0.15))}><Minus size={13} /></Button><Button variant="outline" size="icon" aria-label="Zoom in" onClick={() => setZoom((value) => Math.min(1.8, value + 0.15))}><Plus size={13} /></Button></div>}>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1 rounded-lg border bg-card p-1">
            <button type="button" onClick={() => setLayout("force")} className={cn("rounded px-2 py-1 text-[10px]", layout === "force" ? "bg-primary/10 text-primary" : "text-muted-foreground")}>Radial</button>
            <button type="button" onClick={() => setLayout("hierarchical")} className={cn("rounded px-2 py-1 text-[10px]", layout === "hierarchical" ? "bg-primary/10 text-primary" : "text-muted-foreground")}>Hierarchical</button>
          </div>
          <span className="flex flex-wrap gap-2">{Object.entries(NODE_COLORS).filter(([label]) => labels.includes(label)).map(([label, color]) => <span key={label} className="flex items-center gap-1 text-[10px] text-muted-foreground"><span className="h-2 w-2 rounded-full" style={{ backgroundColor: color }} />{label}</span>)}</span>
        </div>
        <div className="overflow-hidden rounded-lg border bg-card">
          {loading ? <div className="grid h-[520px] place-items-center text-sm text-muted-foreground"><span className="flex items-center gap-2"><Loader2 size={16} className="animate-spin" />Loading graph…</span></div> : <GraphCanvas nodes={filteredNodes} edges={filteredEdges} selectedId={selected?.id ?? null} onSelect={setSelected} layout={layout} zoom={zoom} />}
        </div>
      </Panel>

      <div className="space-y-4">
        {portal && (before || graph.next_before) && <div className="flex flex-wrap gap-2">
          {before && <Button variant="outline" size="sm" onClick={() => setPage(undefined)}>Latest events</Button>}
          {graph.next_before && <Button variant="outline" size="sm"
            onClick={() => setPage({ filter: filterKey, before: graph.next_before! })}>Load older events</Button>}
        </div>}
        <Panel title="Graph filters and search" subtitle="Filter live nodes and relationships">
          <label className="relative block"><Search size={13} className="absolute left-2.5 top-2.5 text-muted-foreground" /><input value={search} onChange={(event) => setSearch(event.target.value)} aria-label="Search graph" placeholder="Search IP, user, host, event, alert, or MITRE" maxLength={150} className="h-9 w-full rounded-md border bg-card pl-8 pr-2 text-xs outline-none focus:ring-2 focus:ring-ring" /></label>
          <label className="mt-3 block text-[10px] font-medium text-muted-foreground">Severity</label>
          <select value={severityFilter} onChange={(event) => setSeverityFilter(event.target.value)} className="mt-1 h-8 w-full rounded-md border bg-card px-2 text-xs capitalize"><option value="all">All severities</option>{SEVERITIES.slice(1).map((value) => <option key={value} value={value}>{value}</option>)}</select>
          <label className="mt-3 block text-[10px] font-medium text-muted-foreground">Relationship</label>
          <select aria-label="Relationship type" value={relationshipFilter} onChange={(event) => setRelationshipFilter(event.target.value)} className="mt-1 h-8 w-full rounded-md border bg-card px-2 text-xs"><option value="all">All relationships</option>{(portal ? connection?.relationship_types ?? relationshipTypes : relationshipTypes).map((type) => <option key={type} value={type}>{type}</option>)}</select>
          <div className="mt-3 flex items-center gap-2 text-[10px] text-muted-foreground"><Filter size={12} />Displaying up to {portal ? 300 : 120} matching nodes</div>
        </Panel>

        <Panel title="Selected node details" subtitle={selected ? `${primaryLabel(selected)} · ${selected.id}` : "Select a node in the graph"}>
          {selected ? <div className="max-h-64 space-y-2 overflow-y-auto">
            <p className="break-all text-sm font-semibold">{nodeName(selected)}</p>
            {Object.entries(selected.properties).length ? Object.entries(selected.properties).map(([key, value]) => <div key={key} className="grid grid-cols-[90px_minmax(0,1fr)] gap-2 border-t pt-2 text-[10px]"><span className="text-muted-foreground">{key}</span><span className="break-all">{displayValue(value)}</span></div>) : <p className="text-xs text-muted-foreground">No properties on this node.</p>}
          </div> : <div className="flex min-h-24 items-center justify-center gap-2 text-xs text-muted-foreground"><CircleHelp size={14} />Click a graph node to inspect it.</div>}
        </Panel>
      </div>
    </div>

    <div className="grid gap-4 xl:grid-cols-3">
      <Panel title="Attack path analysis" subtitle="Critical and high severity alert nodes" action={<AlertTriangle size={14} className="text-rose-500" />}>
        {criticalNodes.length ? <div className="space-y-2">{criticalNodes.slice(0, 6).map((node) => {
          const related = graph.edges.filter((edge) => edge.source === node.id || edge.target === node.id).slice(0, 2);
          return <div key={node.id} className="rounded-md border bg-card p-2.5"><div className="flex items-center justify-between gap-2"><span className="truncate text-xs font-medium">{nodeName(node)}</span><span className="text-[10px] uppercase text-rose-500">{severityOf(node)}</span></div><p className="mt-1 truncate text-[10px] text-muted-foreground">{related.map((edge) => `${edgeNames.get(edge.source) ?? edge.source} → ${edgeNames.get(edge.target) ?? edge.target}`).join(" · ") || "No linked path"}</p></div>;
        })}</div> : <p className="py-5 text-center text-xs text-muted-foreground">No critical or high severity alert paths in this graph.</p>}
      </Panel>
      <Panel title="Threat correlation" subtitle="Entities connected to multiple graph records" action={<GitBranch size={14} className="text-violet-500" />}>
        {correlationNodes.length ? <div className="space-y-2">{correlationNodes.map(([id, related]) => {
          const node = graph.nodes.find((item) => item.id === id)!;
          return <div key={id} className="flex items-center justify-between gap-3 rounded-md border bg-card px-3 py-2"><div className="min-w-0"><button type="button" title="Search for this correlated entity" className="max-w-full truncate text-left text-xs font-medium hover:underline"
            onClick={() => { setSearch(nodeName(node)); setRelationshipFilter("all"); }}>{nodeName(node)}</button><p className="text-[10px] text-muted-foreground">{primaryLabel(node)}</p></div><span className="shrink-0 rounded-full bg-primary/10 px-2 py-1 text-[10px] text-primary">{related.size} links</span></div>;
        })}</div> : <p className="py-5 text-center text-xs text-muted-foreground">No shared entity clusters found.</p>}
      </Panel>
      <Panel title="Recent graph activity" subtitle="Latest event nodes from Neo4j" action={<Clock3 size={14} className="text-sky-500" />}>
        {recentNodes.length ? <div className="overflow-x-auto"><table className="w-full min-w-[320px] text-left text-[10px]"><thead><tr className="border-b text-muted-foreground"><th className="py-2 pr-2">Entity</th><th className="py-2 pr-2">Date</th><th className="py-2">Type</th></tr></thead><tbody>{recentNodes.map((node) => <tr key={node.id} className="border-b last:border-0"><td className="max-w-28 truncate py-2 pr-2">{nodeName(node)}</td><td className="py-2 pr-2 text-muted-foreground">{dateOf(node)}</td><td className="py-2">{primaryLabel(node)}</td></tr>)}</tbody></table></div> : <p className="py-5 text-center text-xs text-muted-foreground">No graph activity is available.</p>}
      </Panel>
    </div>
  </div>;
}
