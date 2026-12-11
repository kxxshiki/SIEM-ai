import { TimelineFilter, usePortalTimeline } from "@/context/PortalTimeline";
import { useAuth } from "@/context/AuthContext";
import { CHART_COLORS, severityColor } from "@/components/ui/chartTheme";
import { useEffect, useMemo, useState } from "react";
import {
  Activity, AlertTriangle, Boxes, CircleHelp, Clock3, FileCode2, Filter,
  GitBranch, Globe2, Laptop, Loader2, Network,
  RefreshCw, Search, Server, ShieldAlert, SlidersHorizontal,
  UserRound, Waypoints, type LucideIcon,
} from "lucide-react";
import { api, getErrorMessage } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import { useCachedQuery } from "@/lib/queryCache";
import { usePageRefresh } from "@/lib/pageRefresh";
import { GraphCanvas, type GraphNode, type GraphEdge, type LayoutMode } from "./GraphCanvas";

interface GraphHealth { available: boolean; message: string; uri?: string; database?: string; synchronized?: boolean; pending_syncs?: number; retrying?: number; sync_error?: string | null }
interface GraphPayload { nodes: GraphNode[]; edges: GraphEdge[]; next_before?: number | null }
const NODE_COLORS: Record<string, string> = {
  Alert: "#d9857d", Event: "#7898b6", IP: "#76a9a8", User: "#9b8db5",
  Device: "#8da68f", Host: "#8da68f", MitreTechnique: "#b89c6c", MitreTactic: "#b88970",
  File: "#ab899d", Domain: "#75a395",
};
const NODE_ICONS: Record<string, LucideIcon> = {
  Alert: ShieldAlert, Event: Activity, IP: Network, User: UserRound, Device: Laptop,
  Host: Server, MitreTechnique: Waypoints, MitreTactic: GitBranch, File: FileCode2, Domain: Globe2,
};
const SEVERITIES = ["all", "critical", "high", "medium", "low"];

function displayValue(value: unknown): string {
  if (value === null || value === undefined || value === "") return "—";
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}
function primaryLabel(node: GraphNode): string { return node.labels.find((label) => NODE_COLORS[label]) ?? node.labels[0] ?? "Node"; }
function nodeName(node: GraphNode): string {
  const p = node.properties;
  return displayValue(p.address ?? p.username ?? p.name ?? p.hostname ?? p.domain ?? p.path ?? p.alert_type ?? p.event_type ?? p.technique_id ?? node.id);
}
function severityOf(node: GraphNode): string { return String(node.properties.severity ?? "").toLowerCase(); }
function colorOf(node: GraphNode): string { return primaryLabel(node) === "Alert" && severityOf(node) ? severityColor(severityOf(node)) : NODE_COLORS[primaryLabel(node)] ?? CHART_COLORS.muted; }
function dateOf(node: GraphNode): string {
  const value = node.properties.timestamp ?? node.properties.created_at ?? node.properties.updated_at;
  if (typeof value !== "string") return "—";
  const date = new Date(value); return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}
function timestampOf(node: GraphNode): number {
  const value = node.properties.timestamp ?? node.properties.created_at ?? node.properties.updated_at;
  if (typeof value !== "string") return 0;
  const timestamp = Date.parse(value); return Number.isNaN(timestamp) ? 0 : timestamp;
}
function edgeDescription(edge: GraphEdge, nodes: GraphNode[]): string {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  return `${byId.has(edge.source) ? nodeName(byId.get(edge.source)!) : edge.source} → ${edge.type.replace(/_/g, " ")} → ${byId.has(edge.target) ? nodeName(byId.get(edge.target)!) : edge.target}`;
}

function Panel({ title, subtitle, action, children, className }: { title: string; subtitle?: string; action?: React.ReactNode; children: React.ReactNode; className?: string }) {
  return <Card className={cn("min-w-0 overflow-hidden", className)}>
    <CardHeader className="flex flex-row items-start justify-between gap-3 space-y-0 pb-3"><div><CardTitle className="text-sm">{title}</CardTitle>{subtitle && <CardDescription className="mt-1">{subtitle}</CardDescription>}</div>{action}</CardHeader>
    <CardContent>{children}</CardContent>
  </Card>;
}
function Stat({ icon: Icon, label, value, note, tone = "blue" }: { icon: typeof Network; label: string; value: string; note: string; tone?: "blue" | "red" | "purple" | "green" }) {
  const toneClass = { blue: "text-sky-500 bg-sky-500/10", red: "text-rose-500 bg-rose-500/10", purple: "text-violet-500 bg-violet-500/10", green: "text-emerald-500 bg-emerald-500/10" }[tone];
  return <Card className="shadow-none"><CardContent className="flex items-center justify-between gap-2 p-3"><div className="min-w-0"><p className="truncate text-[10px] font-medium text-muted-foreground">{label}</p><p className="mt-1 truncate text-lg font-bold">{value}</p><p className="truncate text-[10px] text-muted-foreground">{note}</p></div><div className={cn("rounded-lg p-2", toneClass)}><Icon size={15} /></div></CardContent></Card>;
}

function findAttackPaths(nodes: GraphNode[], edges: GraphEdge[]): { nodes: GraphNode[][]; edges: GraphEdge[][] } {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const incoming = new Map<string, GraphEdge[]>();
  edges.forEach((edge) => { const list = incoming.get(edge.target) ?? []; list.push(edge); incoming.set(edge.target, list); });
  const paths: GraphNode[][] = [], pathEdges: GraphEdge[][] = [];
  for (const alert of nodes.filter((node) => primaryLabel(node) === "Alert" && ["critical", "high"].includes(severityOf(node)))) {
    const queue: { node: GraphNode; backwards: GraphNode[]; links: GraphEdge[] }[] = [{ node: alert, backwards: [alert], links: [] }];
    const seen = new Set([alert.id]);
    while (queue.length && paths.length < 8) {
      const current = queue.shift()!;
      if (current.backwards.length > 1 && ["IP", "User", "Device", "Host", "File", "Domain"].includes(primaryLabel(current.node))) {
        paths.push([...current.backwards].reverse()); pathEdges.push([...current.links].reverse()); break;
      }
      if (current.backwards.length >= 4) continue;
      for (const edge of incoming.get(current.node.id) ?? []) {
        if (!["TRIGGERED", "GENERATED", "PERFORMED", "INVOLVED_IN", "SENT_TO"].includes(edge.type) || seen.has(edge.source)) continue;
        const source = byId.get(edge.source); if (!source) continue;
        seen.add(source.id); queue.push({ node: source, backwards: [...current.backwards, source], links: [...current.links, edge] });
      }
    }
  }
  return { nodes: paths, edges: pathEdges };
}

const EMPTY_GRAPH: GraphPayload = { nodes: [], edges: [] };

export default function ThreatGraph() {
  const { user } = useAuth(); const { scopeKey, selection, ready } = usePortalTimeline("graph");
  const portal = user?.role === "user", graphKey = portal ? scopeKey : "graph", params = portal ? selection : {};
  const [search, setSearch] = useState(""); const [term, setTerm] = useState(""); const [page, setPage] = useState<{ filter: string; before: number }>();
  useEffect(() => { const timer = window.setTimeout(() => setTerm(search.trim()), 220); return () => window.clearTimeout(timer); }, [search]);
  const [severityFilter, setSeverityFilter] = useState("all"); const [relationshipFilter, setRelationshipFilter] = useState("all"); const [entityFilter, setEntityFilter] = useState("all");
  const [selected, setSelected] = useState<GraphNode | null>(null); const [selectedEdge, setSelectedEdge] = useState<GraphEdge | null>(null);
  const [layout, setLayout] = useState<LayoutMode>("workflow"); const [zoom, setZoom] = useState(1); const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());
  const filterKey = JSON.stringify([graphKey, term, severityFilter, relationshipFilter, entityFilter]);
  const before = page?.filter === filterKey ? page.before : undefined; const viewKey = portal ? `${filterKey}:${before ?? ""}` : graphKey;
  const connectionQuery = useCachedQuery("graph-connection", (_fresh, signal) => api.get<{ available: boolean; checked: boolean; message: string; relationship_types?: string[] }>("/graph/connection", { timeout: 5000, signal }).then(({ data }) => data), { pollMs: 2500, registerRefresh: false });
  const connection = connectionQuery.data; const connectionError = Boolean(connectionQuery.error); const connected = connection?.available === true && !connectionError;
  useEffect(() => { setSelected(null); setSelectedEdge(null); }, [viewKey]);
  const options = { enabled: connected && (!portal || ready), pollMs: portal ? 5000 : 12000, registerRefresh: false };
  const healthQuery = useCachedQuery(`${graphKey}-health`, (_fresh, signal) => api.get<GraphHealth>("/graph/health", { timeout: 15000, params, signal }).then(({ data }) => data), options);
  const graphQuery = useCachedQuery(`${graphKey}-visualization:${viewKey}`, (refresh, signal) => api.get<GraphPayload>("/graph/visualization", {
    timeout: portal ? 60000 : 15000, params: { ...params, limit: portal ? 30 : 300, edge_limit: portal ? 300 : 1200, refresh,
      ...(portal ? { before, search: term, severity: severityFilter === "all" ? "" : severityFilter, relationship: relationshipFilter === "all" ? "" : relationshipFilter } : {}) },
    signal,
  }).then(({ data }) => data), options);
  const health = connected ? healthQuery.data : undefined; const pending = health?.pending_syncs;
  useEffect(() => { if (portal && connected && pending !== undefined && ready) void graphQuery.refresh(); }, [connected, pending, portal, ready, graphQuery.refresh]);
  const graph = connected && graphQuery.data ? graphQuery.data : EMPTY_GRAPH;
  const loading = (!portal || ready) && connected && !graphQuery.data && !graphQuery.error;
  const error = graphQuery.error ? getErrorMessage(graphQuery.error, "Could not load the graph.") : "";
  async function refreshGraph() { if (portal && !ready) return false; const results = await Promise.all([connectionQuery.refetch(), healthQuery.refetch(), graphQuery.refetch()]); return results.every(Boolean); }
  usePageRefresh(refreshGraph);

  const relationshipTypes = useMemo(() => [...new Set([...(connection?.relationship_types ?? []), ...graph.edges.map((edge) => edge.type)])].sort(), [connection?.relationship_types, graph.edges]);
  const filteredNodes = useMemo(() => graph.nodes.filter((node) => {
    const text = `${node.labels.join(" ")} ${node.id} ${Object.values(node.properties).map(displayValue).join(" ")}`.toLowerCase();
    return (entityFilter === "all" || node.labels.includes(entityFilter)) && (!term || text.includes(term.toLowerCase())) && (severityFilter === "all" || severityOf(node) === severityFilter);
  }).slice(0, portal ? 300 : 120), [graph.nodes, entityFilter, term, severityFilter, portal]);
  const filteredIds = useMemo(() => new Set(filteredNodes.map((node) => node.id)), [filteredNodes]);
  const filteredEdges = useMemo(() => graph.edges.filter((edge) => filteredIds.has(edge.source) && filteredIds.has(edge.target) && (relationshipFilter === "all" || edge.type === relationshipFilter)), [graph.edges, filteredIds, relationshipFilter]);
  const labels = useMemo(() => [...new Set(graph.nodes.flatMap((node) => node.labels))].sort(), [graph.nodes]);
  const criticalNodes = graph.nodes.filter((node) => primaryLabel(node) === "Alert" && ["critical", "high"].includes(severityOf(node)));
  const events = graph.nodes.filter((node) => primaryLabel(node) === "Event");
  const paths = useMemo(() => findAttackPaths(filteredNodes, filteredEdges), [filteredNodes, filteredEdges]);
  const pathNodeIds = useMemo(() => new Set(paths.nodes.flat().map((node) => node.id)), [paths.nodes]);
  const pathEdgeIds = useMemo(() => new Set(paths.edges.flat().map((edge) => edge.id)), [paths.edges]);
  const clusterCounts = useMemo(() => {
    const result = new Map<string, Set<string>>(), nodes = new Map(graph.nodes.map((node) => [node.id, node]));
    graph.edges.forEach((edge) => { const a = nodes.get(edge.source), b = nodes.get(edge.target); if (!a || !b) return;
      for (const [entity, other] of [[a, b], [b, a]] as const) if (!["Event", "Alert"].includes(primaryLabel(entity))) { const set = result.get(entity.id) ?? new Set<string>(); set.add(other.id); result.set(entity.id, set); }
    });
    return [...result.entries()].filter(([, related]) => related.size > 1).slice(0, 8);
  }, [graph.nodes, graph.edges]);
  const recentNodes = [...events].sort((a, b) => timestampOf(b) - timestampOf(a)).slice(0, 8);
  const connectionLabel = connectionError ? "Status unavailable" : !connection?.checked ? "Checking connection…" : !connected ? "Disconnected" : health?.pending_syncs ? `Connected · syncing ${health.pending_syncs}` : "Connected";

  return <div className="space-y-4">
    <div className="flex flex-wrap items-end justify-between gap-3"><div><p className="text-[11px] font-semibold uppercase tracking-widest text-muted-foreground">Investigation</p><h1 className="text-2xl font-bold tracking-tight">Graph Visualization</h1></div><div className="flex flex-wrap items-center gap-2">
      {portal && <TimelineFilter page="graph" />}
      <span className={cn("inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs", connected ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-600 dark:text-emerald-300" : "border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-300")}><span className={cn("h-1.5 w-1.5 rounded-full", connected ? "bg-emerald-500" : "bg-amber-500")} />{connectionLabel}</span>
      <Button variant="outline" size="sm" onClick={() => void refreshGraph()}><RefreshCw size={13} className={loading ? "animate-spin" : ""} />Refresh</Button>
    </div></div>
    {connected && error && <div role="alert" className="rounded-lg border border-red-500/25 bg-red-500/10 p-3 text-sm text-red-600 dark:text-red-300">{error}</div>}
    {connection?.checked && !connection.available && !connectionError && <p role="status" className="text-sm text-muted-foreground">{connection.message} Checking again automatically.</p>}
    {!error && health && (!health.available || health.pending_syncs) && <div role="status" className="rounded-lg border border-amber-500/25 bg-amber-500/10 p-3 text-sm text-amber-700 dark:text-amber-200">{health.message}{health.sync_error ? ` Last sync error: ${health.sync_error}` : ""}</div>}

    <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-6">
      <Stat icon={Network} label="Graph overview" value={loading ? "…" : graph.nodes.length.toLocaleString()} note={`${graph.edges.length.toLocaleString()} relationships`} />
      <Stat icon={Waypoints} label="Network relationships" value={loading ? "…" : String(relationshipTypes.length)} note={`${labels.length} node types`} tone="purple" />
      <Stat icon={ShieldAlert} label="Attack path analysis" value={loading ? "…" : String(paths.nodes.length)} note="Evidence-linked paths" tone="red" />
      <Stat icon={Boxes} label="Threat correlation" value={loading ? "…" : String(clusterCounts.length)} note="Shared entity clusters" tone="green" />
      <Stat icon={SlidersHorizontal} label="Node explorer" value={loading ? "…" : String(filteredNodes.length)} note="Visible entities" tone="purple" />
      <Stat icon={Activity} label="Graph activity" value={loading ? "…" : String(events.length)} note="Event nodes" />
    </div>

    <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_270px]">
      <Panel title="Main Neo4j interactive graph" subtitle={`${filteredNodes.length} nodes · ${filteredEdges.length} relationships`}>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1 rounded-lg border border-white/10 bg-[#24272b] p-1" role="group" aria-label="Graph visualization style">
            {([ ["workflow", "Workflow View"], ["network", "Network View"], ["grouped", "Entity Group View"] ] as const).map(([key, name]) => <button key={key} type="button" aria-pressed={layout === key} onClick={() => { setLayout(key); setZoom(1); setSelected(null); setSelectedEdge(null); if (key === "grouped") setCollapsedGroups(new Set(labels)); }} className={cn("rounded-md px-3 py-2 text-[11px] font-medium transition-colors", layout === key ? "bg-[#3a3e44] text-slate-100 shadow-sm" : "text-slate-400 hover:bg-white/5 hover:text-slate-200")}>{name}</button>)}
          </div>
          <div className="flex flex-wrap gap-2" aria-label="Entity legend">{Object.entries(NODE_COLORS).filter(([label]) => labels.includes(label)).map(([label, color]) => { const Icon = NODE_ICONS[label] ?? CircleHelp; return <span key={label} className="flex items-center gap-1 text-[10px] text-muted-foreground"><Icon size={12} style={{ color }} />{label}</span>; })}</div>
        </div>
        <div className="overflow-hidden rounded-lg border border-white/10">{loading ? <div className="grid h-[520px] place-items-center text-sm text-muted-foreground"><span className="flex items-center gap-2"><Loader2 size={16} className="animate-spin" />Loading graph…</span></div> : <GraphCanvas nodes={filteredNodes} edges={filteredEdges} selectedId={selected?.id ?? null} onSelect={(node) => { setSelected(node); setSelectedEdge(null); }} onSelectEdge={(edge) => { setSelectedEdge(edge); setSelected(null); }} layout={layout} zoom={zoom} onZoom={setZoom} highlightedNodes={pathNodeIds} highlightedEdges={pathEdgeIds} collapsedGroups={collapsedGroups} onToggleGroup={(label) => setCollapsedGroups((current) => { const next = new Set(current); if (next.has(label)) next.delete(label); else next.add(label); return next; })} />}</div>
        <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[10px] text-muted-foreground"><span className="inline-flex items-center gap-1"><span className="h-2 w-2 rounded-sm bg-[#ba7773]" />Evidence-linked high severity path</span><span>Drag nodes · drag background to pan · scroll to zoom</span></div>
      </Panel>

      <div className="space-y-4">
        {portal && (before || graph.next_before) && <div className="flex flex-wrap gap-2">{before && <Button variant="outline" size="sm" onClick={() => setPage(undefined)}>Latest events</Button>}{graph.next_before && <Button variant="outline" size="sm" onClick={() => setPage({ filter: filterKey, before: graph.next_before! })}>Load older events</Button>}</div>}
        <Panel title="Graph filters and search" subtitle="Timeline, entity, severity and relationship filters">
          <label className="relative block"><Search size={13} className="absolute left-2.5 top-2.5 text-muted-foreground" /><input value={search} onChange={(event) => { setSearch(event.target.value); setPage(undefined); }} aria-label="Search graph" placeholder="Search IP, user, host, event, alert, or MITRE" maxLength={150} className="h-9 w-full rounded-md border bg-card pl-8 pr-2 text-xs outline-none focus:ring-2 focus:ring-ring" /></label>
          <label className="mt-3 block text-[10px] font-medium text-muted-foreground">Entity type</label><select aria-label="Entity type" value={entityFilter} onChange={(event) => setEntityFilter(event.target.value)} className="mt-1 h-8 w-full rounded-md border bg-card px-2 text-xs"><option value="all">All entities</option>{labels.map((label) => <option key={label} value={label}>{label}</option>)}</select>
          <label className="mt-3 block text-[10px] font-medium text-muted-foreground">Severity</label><select aria-label="Severity" value={severityFilter} onChange={(event) => { setSeverityFilter(event.target.value); setPage(undefined); }} className="mt-1 h-8 w-full rounded-md border bg-card px-2 text-xs capitalize"><option value="all">All severities</option>{SEVERITIES.slice(1).map((value) => <option key={value} value={value}>{value}</option>)}</select>
          <label className="mt-3 block text-[10px] font-medium text-muted-foreground">Relationship</label><select aria-label="Relationship type" value={relationshipFilter} onChange={(event) => { setRelationshipFilter(event.target.value); setPage(undefined); }} className="mt-1 h-8 w-full rounded-md border bg-card px-2 text-xs"><option value="all">All relationships</option>{relationshipTypes.map((type) => <option key={type} value={type}>{type.replace(/_/g, " ")}</option>)}</select>
          <div className="mt-3 flex items-center gap-2 text-[10px] text-muted-foreground"><Filter size={12} />Displaying up to {portal ? 300 : 120} matching nodes</div>
        </Panel>
        <Panel title={selectedEdge ? "Selected relationship" : "Selected node details"} subtitle={selectedEdge ? selectedEdge.type.replace(/_/g, " ") : selected ? `${primaryLabel(selected)} · ${selected.id}` : "Select a node or relationship in the graph"}>
          {selectedEdge ? <div className="max-h-64 space-y-2 overflow-y-auto"><p className="break-all text-sm font-semibold">{edgeDescription(selectedEdge, graph.nodes)}</p>{Object.entries(selectedEdge.properties).map(([key, value]) => <div key={key} className="grid grid-cols-[90px_minmax(0,1fr)] gap-2 border-t pt-2 text-[10px]"><span className="text-muted-foreground">{key}</span><span className="break-all">{displayValue(value)}</span></div>)}</div> : selected ? <div className="max-h-64 space-y-2 overflow-y-auto"><p className="break-all text-sm font-semibold">{nodeName(selected)}</p>{Object.entries(selected.properties).map(([key, value]) => <div key={key} className="grid grid-cols-[90px_minmax(0,1fr)] gap-2 border-t pt-2 text-[10px]"><span className="text-muted-foreground">{key}</span><span className="break-all">{displayValue(value)}</span></div>)}</div> : <div className="flex min-h-24 items-center justify-center gap-2 text-xs text-muted-foreground"><CircleHelp size={14} />Click a node or edge to inspect its evidence.</div>}
        </Panel>
      </div>
    </div>

    <Panel title="Attack Path Analysis" subtitle="Directed paths derived from synchronized, high-severity alert evidence" action={<AlertTriangle size={14} className="text-rose-500" />}>
      {paths.nodes.length ? <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_270px]"><div className="overflow-hidden rounded-lg border border-white/10"><GraphCanvas nodes={[...new Map(paths.nodes.flat().map((node) => [node.id, node])).values()]} edges={[...new Map(paths.edges.flat().map((edge) => [edge.id, edge])).values()]} selectedId={null} onSelect={(node) => { setSelected(node); setSelectedEdge(null); }} onSelectEdge={(edge) => { setSelectedEdge(edge); setSelected(null); }} layout="workflow" zoom={1} onZoom={() => undefined} highlightedNodes={pathNodeIds} highlightedEdges={pathEdgeIds} /></div><div className="space-y-2">{paths.nodes.map((path, index) => <div key={`${path[0]?.id}-${path.at(-1)?.id}`} className="rounded-md border border-rose-500/20 bg-rose-500/5 p-3"><p className="text-[10px] font-semibold uppercase tracking-wide text-rose-400">Evidence path {index + 1}</p><p className="mt-1 break-words text-xs leading-5">{path.map((node) => `${primaryLabel(node)}: ${nodeName(node)}`).join(" → ")}</p><p className="mt-1 text-[10px] text-muted-foreground">{path.at(-1) ? `${severityOf(path.at(-1)!)} alert · ${dateOf(path.at(-1)!)}` : ""}</p></div>)}</div></div> : <p className="py-8 text-center text-sm text-muted-foreground">No correlated attack path detected.</p>}
    </Panel>

    <div className="grid gap-4 xl:grid-cols-2">
      <Panel title="Threat correlation" subtitle="Entities linked to multiple graph records" action={<GitBranch size={14} className="text-violet-500" />}>
        {clusterCounts.length ? <div className="grid gap-2 sm:grid-cols-2">{clusterCounts.map(([id, related]) => { const node = graph.nodes.find((item) => item.id === id)!; return <div key={id} className="flex items-center justify-between gap-3 rounded-md border bg-card px-3 py-2"><div className="min-w-0"><button type="button" title="Search for this correlated entity" className="max-w-full truncate text-left text-xs font-medium hover:underline" onClick={() => { setSearch(nodeName(node)); setRelationshipFilter("all"); setEntityFilter("all"); }}>{nodeName(node)}</button><p className="text-[10px] text-muted-foreground">{primaryLabel(node)}</p></div><span className="shrink-0 rounded-full bg-primary/10 px-2 py-1 text-[10px] text-primary">{related.size} links</span></div>; })}</div> : <p className="py-5 text-center text-xs text-muted-foreground">No shared entity clusters found.</p>}
      </Panel>
      <Panel title="Recent graph activity" subtitle="Latest event nodes returned from Neo4j" action={<Clock3 size={14} className="text-sky-500" />}>
        {recentNodes.length ? <div className="overflow-x-auto"><table className="w-full min-w-[320px] text-left text-[10px]"><thead><tr className="border-b text-muted-foreground"><th className="py-2 pr-2">Entity</th><th className="py-2 pr-2">Date</th><th className="py-2">Type</th></tr></thead><tbody>{recentNodes.map((node) => <tr key={node.id} className="border-b last:border-0"><td className="max-w-28 truncate py-2 pr-2">{nodeName(node)}</td><td className="py-2 pr-2 text-muted-foreground">{dateOf(node)}</td><td className="py-2">{primaryLabel(node)}</td></tr>)}</tbody></table></div> : <p className="py-5 text-center text-xs text-muted-foreground">No graph activity is available.</p>}
      </Panel>
    </div>
  </div>;
}
