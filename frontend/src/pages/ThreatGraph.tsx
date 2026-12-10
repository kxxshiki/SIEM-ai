import { TimelineFilter, usePortalTimeline } from "@/context/PortalTimeline";
import { useAuth } from "@/context/AuthContext";
import { CHART_COLORS, chartPaint, radialChartGradient, severityColor } from "@/components/ui/chartTheme";
import { useEffect, useId, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type WheelEvent as ReactWheelEvent } from "react";
import {
  Activity, AlertTriangle, Boxes, CircleHelp, Clock3, FileCode2, Filter,
  GitBranch, Globe2, Laptop, Loader2, Maximize2, Minus, Network, Plus,
  RefreshCw, RotateCcw, Search, Server, ShieldAlert, SlidersHorizontal,
  UserRound, Waypoints, type LucideIcon,
} from "lucide-react";
import { api, getErrorMessage } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import { useCachedQuery } from "@/lib/queryCache";
import { usePageRefresh } from "@/lib/pageRefresh";

interface GraphNode { id: string; labels: string[]; properties: Record<string, unknown> }
interface GraphEdge { id: string; source: string; target: string; type: string; properties: Record<string, unknown> }
interface GraphHealth { available: boolean; message: string; uri?: string; database?: string; synchronized?: boolean; pending_syncs?: number; retrying?: number; sync_error?: string | null }
interface GraphPayload { nodes: GraphNode[]; edges: GraphEdge[]; next_before?: number | null }
type LayoutMode = "force" | "radial" | "hierarchical";
interface Point { x: number; y: number }

const NODE_COLORS: Record<string, string> = {
  Alert: CHART_COLORS.red, Event: CHART_COLORS.blue, IP: CHART_COLORS.cyan, User: CHART_COLORS.purple,
  Device: CHART_COLORS.green, Host: CHART_COLORS.green, MitreTechnique: CHART_COLORS.amber, MitreTactic: CHART_COLORS.orange,
  File: "#f472b6", Domain: "#34d399",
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

function coordinatesFor(nodes: GraphNode[], edges: GraphEdge[], layout: LayoutMode): Map<string, Point> {
  const result = new Map<string, Point>();
  if (!nodes.length) return result;
  if (layout === "radial") {
    const ringFor: Record<string, number> = { Event: 0, Alert: 1, IP: 2, User: 2, Device: 2, Host: 2, File: 2, Domain: 2, MitreTechnique: 3, MitreTactic: 4 };
    const groups = new Map<number, GraphNode[]>();
    nodes.forEach((node) => { const ring = ringFor[primaryLabel(node)] ?? 3; const list = groups.get(ring) ?? []; list.push(node); groups.set(ring, list); });
    groups.forEach((group, ring) => group.forEach((node, i) => {
      const angle = 2 * Math.PI * i / group.length - Math.PI / 2;
      const radius = ring === 0 ? 0 : 72 + ring * 72;
      result.set(node.id, { x: 500 + Math.cos(angle) * radius, y: 280 + Math.sin(angle) * radius * 0.62 });
    }));
    return result;
  }
  if (layout === "hierarchical") {
    const base: Record<string, number> = { IP: 0, User: 0, Device: 0, Host: 0, File: 0, Domain: 0, Event: 1, Alert: 2, MitreTechnique: 3, MitreTactic: 4 };
    const rank = new Map(nodes.map((node) => [node.id, base[primaryLabel(node)] ?? 0]));
    const ids = new Set(nodes.map((node) => node.id));
    for (let pass = 0; pass < Math.min(nodes.length, 8); pass += 1) {
      let changed = false;
      edges.forEach((edge) => { if (!ids.has(edge.source) || !ids.has(edge.target)) return; const next = Math.min(5, (rank.get(edge.source) ?? 0) + 1); if (next > (rank.get(edge.target) ?? 0)) { rank.set(edge.target, next); changed = true; } });
      if (!changed) break;
    }
    const groups = new Map<number, GraphNode[]>();
    nodes.forEach((node) => { const key = rank.get(node.id) ?? 0; const list = groups.get(key) ?? []; list.push(node); groups.set(key, list); });
    const columns = [...groups.keys()].sort((a, b) => a - b);
    columns.forEach((column, col) => groups.get(column)!.forEach((node, row) => result.set(node.id, {
      x: 60 + (col + 1) * 880 / (columns.length + 1), y: 30 + (row + 1) * 500 / (groups.get(column)!.length + 1),
    })));
    return result;
  }

  // Bounded deterministic force simulation: local layout changes never call the API.
  const points = nodes.map((node, i) => {
    let hash = 0; for (const char of node.id) hash = (hash * 31 + char.charCodeAt(0)) | 0;
    const angle = i * 2.399963 + (Math.abs(hash) % 997) / 997;
    const radius = 42 + Math.sqrt(i + 1) * 20;
    return { x: 500 + Math.cos(angle) * radius, y: 280 + Math.sin(angle) * radius * 0.62, vx: 0, vy: 0 };
  });
  const index = new Map(nodes.map((node, i) => [node.id, i]));
  const links = edges.flatMap((edge) => { const source = index.get(edge.source), target = index.get(edge.target); return source === undefined || target === undefined ? [] : [[source, target] as const]; });
  for (let step = 0; step < 64; step += 1) {
    const cool = 1 - step / 74;
    for (let i = 0; i < points.length; i += 1) for (let j = i + 1; j < points.length; j += 1) {
      const a = points[i], b = points[j], dx = (a.x - b.x) || 0.01, dy = (a.y - b.y) || 0.01;
      const force = Math.min(2.4, 780 / Math.max(100, dx * dx + dy * dy));
      a.vx += dx * force * cool; a.vy += dy * force * cool; b.vx -= dx * force * cool; b.vy -= dy * force * cool;
    }
    links.forEach(([si, ti]) => { const a = points[si], b = points[ti], dx = b.x - a.x, dy = b.y - a.y, length = Math.max(0.1, Math.hypot(dx, dy)), force = (length - 108) * 0.006 * cool; a.vx += dx / length * force; a.vy += dy / length * force; b.vx -= dx / length * force; b.vy -= dy / length * force; });
    points.forEach((point) => { point.vx += (500 - point.x) * 0.0015; point.vy += (280 - point.y) * 0.0015; point.x = Math.max(28, Math.min(972, point.x + point.vx)); point.y = Math.max(26, Math.min(534, point.y + point.vy)); point.vx *= 0.75; point.vy *= 0.75; });
  }
  nodes.forEach((node, i) => result.set(node.id, { x: points[i].x, y: points[i].y }));
  return result;
}

function GraphCanvas({ nodes, edges, selectedId, onSelect, onSelectEdge, layout, zoom, onZoom, highlightedNodes = new Set(), highlightedEdges = new Set() }: {
  nodes: GraphNode[]; edges: GraphEdge[]; selectedId: string | null; onSelect: (node: GraphNode) => void; onSelectEdge: (edge: GraphEdge) => void;
  layout: LayoutMode; zoom: number; onZoom: (zoom: number) => void; highlightedNodes?: Set<string>; highlightedEdges?: Set<string>;
}) {
  const id = useId().replace(/:/g, "");
  const svgRef = useRef<SVGSVGElement>(null);
  const panStart = useRef<{ x: number; y: number; origin: Point } | null>(null);
  const [pan, setPan] = useState<Point>({ x: 0, y: 0 });
  const [dragging, setDragging] = useState<string | null>(null);
  const [manualPositions, setManualPositions] = useState<Map<string, Point>>(new Map());
  const [hoveredEdge, setHoveredEdge] = useState<string | null>(null);
  const initial = useMemo(() => coordinatesFor(nodes, edges, layout), [nodes, edges, layout]);
  const positions = useMemo(() => new Map([...initial, ...manualPositions]), [initial, manualPositions]);
  const byId = useMemo(() => new Map(nodes.map((node) => [node.id, node])), [nodes]);
  const degree = useMemo(() => { const map = new Map<string, number>(); edges.forEach((edge) => { map.set(edge.source, (map.get(edge.source) ?? 0) + 1); map.set(edge.target, (map.get(edge.target) ?? 0) + 1); }); return map; }, [edges]);
  const connected = useMemo(() => { const ids = new Set<string>(); if (selectedId) { ids.add(selectedId); edges.forEach((edge) => { if (edge.source === selectedId || edge.target === selectedId) { ids.add(edge.source); ids.add(edge.target); } }); } return ids; }, [edges, selectedId]);
  const pointAt = (event: ReactPointerEvent<SVGSVGElement> | ReactWheelEvent<SVGSVGElement>): Point => {
    const svg = svgRef.current; if (!svg) return { x: 500, y: 280 };
    const point = svg.createSVGPoint(); point.x = event.clientX; point.y = event.clientY;
    const matrix = svg.getScreenCTM()?.inverse(); const local = matrix ? point.matrixTransform(matrix) : { x: 500, y: 280 };
    return { x: local.x, y: local.y };
  };
  const move = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (dragging) { const p = pointAt(event); setManualPositions((old) => new Map(old).set(dragging, { x: (p.x - pan.x) / zoom, y: (p.y - pan.y) / zoom })); }
    else if (panStart.current) { const p = pointAt(event); setPan({ x: panStart.current.origin.x + p.x - panStart.current.x, y: panStart.current.origin.y + p.y - panStart.current.y }); }
  };
  const wheel = (event: ReactWheelEvent<SVGSVGElement>) => {
    event.preventDefault(); const p = pointAt(event), next = Math.max(0.5, Math.min(2.8, zoom * (event.deltaY < 0 ? 1.1 : 0.91)));
    setPan((old) => ({ x: p.x - (p.x - old.x) / zoom * next, y: p.y - (p.y - old.y) / zoom * next })); onZoom(next);
  };
  const reset = () => { setPan({ x: 0, y: 0 }); setManualPositions(new Map()); onZoom(1); };
  const nodeIcon = (node: GraphNode) => NODE_ICONS[primaryLabel(node)] ?? CircleHelp;
  const visibleEdges = edges.filter((edge) => positions.has(edge.source) && positions.has(edge.target));
  if (!nodes.length) return <div className="grid h-full min-h-80 place-items-center text-sm text-muted-foreground">No graph nodes match these filters.</div>;
  return <div className="relative">
    <div className="absolute right-2 top-2 z-10 flex gap-1">
      <Button variant="outline" size="icon" aria-label="Zoom out" onClick={() => onZoom(Math.max(0.5, zoom - 0.15))}><Minus size={13} /></Button>
      <Button variant="outline" size="icon" aria-label="Zoom in" onClick={() => onZoom(Math.min(2.8, zoom + 0.15))}><Plus size={13} /></Button>
      <Button variant="outline" size="icon" aria-label="Fit graph to screen" title="Fit graph" onClick={reset}><RotateCcw size={13} /></Button>
      <Button variant="outline" size="icon" aria-label="Fullscreen graph" title="Fullscreen" onClick={() => { const target = svgRef.current?.parentElement; if (target && !document.fullscreenElement) void target.requestFullscreen?.(); else if (document.fullscreenElement) void document.exitFullscreen?.(); }}><Maximize2 size={13} /></Button>
    </div>
    <svg ref={svgRef} viewBox="0 0 1000 560" className="h-full min-h-[510px] w-full touch-none select-none" role="img" aria-label="Interactive graph of security entities and relationships"
      onWheel={wheel} onPointerMove={move} onPointerUp={() => { setDragging(null); panStart.current = null; }} onPointerCancel={() => { setDragging(null); panStart.current = null; }}>
      <defs>
        {[...new Set(nodes.map(colorOf))].map((color) => radialChartGradient(id, color))}
        <filter id={`${id}-glow`} x="-80%" y="-80%" width="260%" height="260%"><feGaussianBlur stdDeviation="5" result="blur" /><feMerge><feMergeNode in="blur" /><feMergeNode in="SourceGraphic" /></feMerge></filter>
        <marker id={`${id}-arrow`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M 0 0 L 10 5 L 0 10 z" fill="context-stroke" /></marker>
      </defs>
      <rect width="1000" height="560" fill="hsl(var(--background))" onPointerDown={(event) => { event.currentTarget.ownerSVGElement?.setPointerCapture(event.pointerId); const p = pointAt(event as unknown as ReactPointerEvent<SVGSVGElement>); panStart.current = { x: p.x, y: p.y, origin: pan }; }} />
      <g transform={`translate(${pan.x} ${pan.y}) scale(${zoom})`}>
        {visibleEdges.map((edge) => {
          const source = positions.get(edge.source)!, target = positions.get(edge.target)!;
          const control = { x: (source.x + target.x) / 2 - (target.y - source.y) * 0.1, y: (source.y + target.y) / 2 + (target.x - source.x) * 0.1 };
          const path = `M ${source.x} ${source.y} Q ${control.x} ${control.y} ${target.x} ${target.y}`;
          const evidence = highlightedEdges.has(edge.id), active = selectedId && (edge.source === selectedId || edge.target === selectedId);
          const dim = Boolean(selectedId && !active);
          const showLabel = hoveredEdge === edge.id || Boolean(selectedId && active) || visibleEdges.length <= 36;
          return <g key={edge.id} opacity={dim ? 0.12 : 1} onMouseEnter={() => setHoveredEdge(edge.id)} onMouseLeave={() => setHoveredEdge(null)} onClick={(event) => { event.stopPropagation(); onSelectEdge(edge); }} className="cursor-pointer">
            {evidence && <path d={path} fill="none" stroke={CHART_COLORS.red} strokeWidth="6" opacity="0.24" filter={`url(#${id}-glow)`} />}
            <path d={path} fill="none" stroke={evidence ? CHART_COLORS.red : active ? CHART_COLORS.cyan : CHART_COLORS.muted} strokeWidth={evidence ? 2.5 : active ? 1.8 : 0.85} opacity={evidence || active ? 0.96 : 0.4} markerEnd={`url(#${id}-arrow)`} />
            <path d={path} fill="none" stroke="transparent" strokeWidth="12" />
            {showLabel && <text x={control.x} y={control.y - 5} textAnchor="middle" className={evidence ? "fill-rose-500" : "fill-muted-foreground"} fontSize="9" paintOrder="stroke" stroke="hsl(var(--background))" strokeWidth="3">{edge.type.replace(/_/g, " ")}</text>}
            <title>{edgeDescription(edge, nodes)}</title>
          </g>;
        })}
        {nodes.map((node) => {
          const point = positions.get(node.id)!; const color = colorOf(node); const radius = Math.min(21, 10 + Math.sqrt(degree.get(node.id) ?? 0) * 1.8);
          const pathNode = highlightedNodes.has(node.id), focused = selectedId === node.id || pathNode;
          const dim = Boolean(selectedId && !connected.has(node.id) && !pathNode); const Icon = nodeIcon(node);
          return <g key={node.id} role="button" tabIndex={0} aria-label={`${primaryLabel(node)}: ${nodeName(node)}`} opacity={dim ? 0.18 : 1} className="cursor-grab outline-none active:cursor-grabbing"
            onClick={() => onSelect(node)} onPointerDown={(event) => { event.stopPropagation(); event.currentTarget.ownerSVGElement?.setPointerCapture(event.pointerId); setDragging(node.id); }}
            onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") onSelect(node); }}>
            {focused && <circle cx={point.x} cy={point.y} r={radius + 9} fill={pathNode ? CHART_COLORS.red : color} opacity="0.24" filter={`url(#${id}-glow)`} />}
            <circle cx={point.x} cy={point.y} r={radius + 3} fill={color} opacity="0.15" />
            <circle cx={point.x} cy={point.y} r={radius} {...chartPaint(id, color)} stroke={pathNode ? CHART_COLORS.red : focused ? "hsl(var(--foreground))" : color} strokeWidth={focused ? 2 : 1} />
            <foreignObject x={point.x - 8} y={point.y - 8} width="16" height="16" className="pointer-events-none"><Icon size={15} color="#050505" strokeWidth={2.5} /></foreignObject>
            <text x={point.x} y={point.y + radius + 15} className="fill-foreground" textAnchor="middle" fontSize="10" paintOrder="stroke" stroke="hsl(var(--background))" strokeWidth="3">{nodeName(node).slice(0, 20)}</text>
            <title>{`${primaryLabel(node)} · ${nodeName(node)}${severityOf(node) ? ` · ${severityOf(node)}` : ""}`}</title>
          </g>;
        })}
      </g>
    </svg>
  </div>;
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
  const { user } = useAuth(); const { scopeKey, selection, ready } = usePortalTimeline();
  const portal = user?.role === "user", graphKey = portal ? scopeKey : "graph", params = portal ? selection : {};
  const [search, setSearch] = useState(""); const [term, setTerm] = useState(""); const [page, setPage] = useState<{ filter: string; before: number }>();
  useEffect(() => { const timer = window.setTimeout(() => setTerm(search.trim()), 220); return () => window.clearTimeout(timer); }, [search]);
  const [severityFilter, setSeverityFilter] = useState("all"); const [relationshipFilter, setRelationshipFilter] = useState("all"); const [entityFilter, setEntityFilter] = useState("all");
  const [selected, setSelected] = useState<GraphNode | null>(null); const [selectedEdge, setSelectedEdge] = useState<GraphEdge | null>(null);
  const [layout, setLayout] = useState<LayoutMode>("force"); const [zoom, setZoom] = useState(1);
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
      {portal && <TimelineFilter />}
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
          <div className="flex items-center gap-1 rounded-lg border bg-card p-1" role="group" aria-label="Graph layout">
            {([ ["force", "Force-Directed"], ["radial", "Radial"], ["hierarchical", "Hierarchical"] ] as const).map(([key, name]) => <button key={key} type="button" aria-pressed={layout === key} onClick={() => { setLayout(key); setZoom(1); setSelected(null); setSelectedEdge(null); }} className={cn("rounded px-2 py-1.5 text-[10px] transition-colors", layout === key ? "bg-primary/10 text-primary" : "text-muted-foreground hover:text-foreground")}>{name}</button>)}
          </div>
          <div className="flex flex-wrap gap-2" aria-label="Entity legend">{Object.entries(NODE_COLORS).filter(([label]) => labels.includes(label)).map(([label, color]) => { const Icon = NODE_ICONS[label] ?? CircleHelp; return <span key={label} className="flex items-center gap-1 text-[10px] text-muted-foreground"><Icon size={12} style={{ color }} />{label}</span>; })}</div>
        </div>
        <div className="overflow-hidden rounded-lg border bg-black">{loading ? <div className="grid h-[520px] place-items-center text-sm text-muted-foreground"><span className="flex items-center gap-2"><Loader2 size={16} className="animate-spin" />Loading graph…</span></div> : <GraphCanvas nodes={filteredNodes} edges={filteredEdges} selectedId={selected?.id ?? null} onSelect={(node) => { setSelected(node); setSelectedEdge(null); }} onSelectEdge={(edge) => { setSelectedEdge(edge); setSelected(null); }} layout={layout} zoom={zoom} onZoom={setZoom} highlightedNodes={pathNodeIds} highlightedEdges={pathEdgeIds} />}</div>
        <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[10px] text-muted-foreground"><span className="inline-flex items-center gap-1"><span className="h-2 w-2 rounded-full bg-rose-500 shadow-[0_0_8px_#f43f5e]" />Evidence-linked high severity path</span><span>Drag nodes · drag background to pan · scroll to zoom</span></div>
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
      {paths.nodes.length ? <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_270px]"><div className="overflow-hidden rounded-lg border bg-black"><GraphCanvas nodes={[...new Map(paths.nodes.flat().map((node) => [node.id, node])).values()]} edges={[...new Map(paths.edges.flat().map((edge) => [edge.id, edge])).values()]} selectedId={null} onSelect={(node) => { setSelected(node); setSelectedEdge(null); }} onSelectEdge={(edge) => { setSelectedEdge(edge); setSelected(null); }} layout="hierarchical" zoom={1} onZoom={() => undefined} highlightedNodes={pathNodeIds} highlightedEdges={pathEdgeIds} /></div><div className="space-y-2">{paths.nodes.map((path, index) => <div key={`${path[0]?.id}-${path.at(-1)?.id}`} className="rounded-md border border-rose-500/20 bg-rose-500/5 p-3"><p className="text-[10px] font-semibold uppercase tracking-wide text-rose-400">Evidence path {index + 1}</p><p className="mt-1 break-words text-xs leading-5">{path.map((node) => `${primaryLabel(node)}: ${nodeName(node)}`).join(" → ")}</p><p className="mt-1 text-[10px] text-muted-foreground">{path.at(-1) ? `${severityOf(path.at(-1)!)} alert · ${dateOf(path.at(-1)!)}` : ""}</p></div>)}</div></div> : <p className="py-8 text-center text-sm text-muted-foreground">No correlated attack path detected.</p>}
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
