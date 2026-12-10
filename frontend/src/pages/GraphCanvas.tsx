import { useId, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type WheelEvent as ReactWheelEvent } from "react";
import { Activity, AlertTriangle, Boxes, ChevronDown, ChevronRight, CircleHelp, FileCode2, Globe2, Laptop, Maximize2, Minus, Network, Plus, RotateCcw, Server, ShieldAlert, UserRound, Waypoints, GitBranch, type LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";

export interface GraphNode { id: string; labels: string[]; properties: Record<string, unknown> }
export interface GraphEdge { id: string; source: string; target: string; type: string; properties: Record<string, unknown> }
export type LayoutMode = "workflow" | "network" | "grouped";
interface Point { x: number; y: number }
interface Bounds { label: string; x: number; y: number; width: number; height: number; count: number; collapsed: boolean }
interface CanvasProps {
  nodes: GraphNode[]; edges: GraphEdge[]; selectedId: string | null;
  onSelect: (node: GraphNode) => void; onSelectEdge: (edge: GraphEdge) => void;
  layout: LayoutMode; zoom: number; onZoom: (zoom: number) => void;
  highlightedNodes?: Set<string>; highlightedEdges?: Set<string>;
  collapsedGroups?: Set<string>; onToggleGroup?: (label: string) => void;
}

const COLORS: Record<string, string> = {
  Alert: "#d9857d", Event: "#7898b6", IP: "#76a9a8", User: "#9b8db5", Device: "#8da68f", Host: "#8da68f",
  MitreTechnique: "#b89c6c", MitreTactic: "#b88970", File: "#ab899d", Domain: "#75a395",
};
const ICONS: Record<string, LucideIcon> = {
  Alert: ShieldAlert, Event: Activity, IP: Network, User: UserRound, Device: Laptop, Host: Server,
  MitreTechnique: Waypoints, MitreTactic: GitBranch, File: FileCode2, Domain: Globe2,
};
const CARD_W = 188, CARD_H = 76, W = 1400, H = 860;

const typeOf = (node: GraphNode) => node.labels.find((label) => COLORS[label]) ?? node.labels[0] ?? "Node";
const valueOf = (value: unknown) => value == null || value === "" ? "—" : typeof value === "object" ? JSON.stringify(value) : String(value);
const nameOf = (node: GraphNode) => valueOf(node.properties.address ?? node.properties.username ?? node.properties.name ?? node.properties.hostname ?? node.properties.domain ?? node.properties.path ?? node.properties.alert_type ?? node.properties.event_type ?? node.properties.technique_id ?? node.id);
const rankOf = (type: string) => ["IP", "User", "Device", "Host", "File", "Domain"].includes(type) ? 0 : type === "Event" ? 1 : type === "Alert" ? 2 : type === "MitreTechnique" ? 3 : type === "MitreTactic" ? 4 : 1;

function getLayout(nodes: GraphNode[], edges: GraphEdge[], layout: LayoutMode, collapsed: Set<string>) {
  const positions = new Map<string, Point>(), groups: Bounds[] = [];
  if (!nodes.length) return { positions, groups, width: W, height: H };
  if (layout === "workflow") {
    const columns = new Map<number, GraphNode[]>();
    nodes.forEach((node) => { const rank = rankOf(typeOf(node)), items = columns.get(rank) ?? []; items.push(node); columns.set(rank, items); });
    const maxRows = Math.max(...[...columns.values()].map((items) => items.length));
    columns.forEach((items, rank) => {
      items.sort((a, b) => nameOf(a).localeCompare(nameOf(b)) || a.id.localeCompare(b.id));
      items.forEach((node, row) => positions.set(node.id, { x: 150 + rank * 270, y: 110 + row * 104 }));
    });
    return { positions, groups, width: 150 + 4 * 270 + CARD_W + 100, height: Math.max(H, 150 + maxRows * 104) };
  }
  if (layout === "grouped") {
    const byType = new Map<string, GraphNode[]>();
    nodes.forEach((node) => { const type = typeOf(node), items = byType.get(type) ?? []; items.push(node); byType.set(type, items); });
    let top = 64;
    [...byType.entries()].sort(([a], [b]) => rankOf(a) - rankOf(b) || a.localeCompare(b)).forEach(([label, items]) => {
      items.sort((a, b) => nameOf(a).localeCompare(nameOf(b)) || a.id.localeCompare(b.id));
      const isCollapsed = collapsed.has(label), cols = isCollapsed ? 1 : Math.min(3, Math.max(1, Math.ceil(Math.sqrt(items.length))));
      const rows = isCollapsed ? 1 : Math.ceil(items.length / cols), width = isCollapsed ? CARD_W + 36 : cols * (CARD_W + 16) + 28;
      const height = isCollapsed ? CARD_H + 42 : rows * (CARD_H + 20) + 70, left = 70 + rankOf(label) * 260;
      groups.push({ label, x: left, y: top, width, height, count: items.length, collapsed: isCollapsed });
      if (isCollapsed) positions.set(`group:${label}`, { x: left + width / 2, y: top + height / 2 + 7 });
      else items.forEach((node, i) => positions.set(node.id, { x: left + 14 + (i % cols) * (CARD_W + 16) + CARD_W / 2, y: top + 56 + Math.floor(i / cols) * (CARD_H + 20) + CARD_H / 2 }));
      top += height + 22;
    });
    return { positions, groups, width: 70 + 4 * 260 + CARD_W * 3 + 180, height: Math.max(H, top + 30) };
  }
  // Compact deterministic force placement for the interconnected network style.
  const count = nodes.length, width = Math.max(W, Math.ceil(Math.sqrt(count)) * 235 + 140);
  const height = Math.max(H, Math.ceil(count / Math.max(1, Math.floor(width / 235))) * 150 + 120), cx = width / 2, cy = height / 2;
  const points = nodes.map((node, i) => {
    let hash = 0; for (const char of node.id) hash = (hash * 31 + char.charCodeAt(0)) | 0;
    const angle = i * 2.399963 + (Math.abs(hash) % 997) / 997, radius = 45 + Math.sqrt(i + 1) * 18;
    return { x: cx + Math.cos(angle) * radius, y: cy + Math.sin(angle) * radius, vx: 0, vy: 0 };
  });
  const index = new Map(nodes.map((node, i) => [node.id, i]));
  const links = edges.flatMap((edge) => { const a = index.get(edge.source), b = index.get(edge.target); return a === undefined || b === undefined ? [] : [[a, b] as const]; });
  for (let step = 0; step < 20; step += 1) {
    const cooling = 1 - step / 24;
    for (let i = 0; i < count; i += 1) for (let j = i + 1; j < count; j += 1) {
      const a = points[i], b = points[j], dx = a.x - b.x || 0.01, dy = a.y - b.y || 0.01, force = Math.min(1.4, 780 / Math.max(2200, dx * dx + dy * dy));
      a.vx += dx * force * cooling; a.vy += dy * force * cooling; b.vx -= dx * force * cooling; b.vy -= dy * force * cooling;
    }
    links.forEach(([ai, bi]) => { const a = points[ai], b = points[bi], dx = b.x - a.x, dy = b.y - a.y, len = Math.max(1, Math.hypot(dx, dy)), force = (len - 210) * 0.0023 * cooling; a.vx += dx / len * force; a.vy += dy / len * force; b.vx -= dx / len * force; b.vy -= dy / len * force; });
    points.forEach((p) => { p.vx += (cx - p.x) * 0.0008; p.vy += (cy - p.y) * 0.0008; p.x = Math.max(CARD_W, Math.min(width - CARD_W, p.x + p.vx)); p.y = Math.max(CARD_H, Math.min(height - CARD_H, p.y + p.vy)); p.vx *= 0.76; p.vy *= 0.76; });
  }
  nodes.forEach((node, i) => positions.set(node.id, points[i]));
  return { positions, groups, width, height };
}

export function GraphCanvas({ nodes, edges, selectedId, onSelect, onSelectEdge, layout, zoom, onZoom, highlightedNodes = new Set(), highlightedEdges = new Set(), collapsedGroups = new Set(), onToggleGroup }: CanvasProps) {
  const svgRef = useRef<SVGSVGElement>(null), panStart = useRef<{ x: number; y: number; origin: Point } | null>(null);
  const id = useId().replace(/:/g, "");
  const [pan, setPan] = useState<Point>({ x: 0, y: 0 }), [dragging, setDragging] = useState<string | null>(null);
  const [manual, setManual] = useState<Map<string, Point>>(new Map()), [hoveredEdge, setHoveredEdge] = useState<string | null>(null);
  const { positions: initial, groups, width, height } = useMemo(() => getLayout(nodes, edges, layout, collapsedGroups), [nodes, edges, layout, collapsedGroups]);
  const positions = useMemo(() => new Map([...initial, ...manual]), [initial, manual]);
  const byId = useMemo(() => new Map(nodes.map((node) => [node.id, node])), [nodes]);
  const connected = useMemo(() => { const result = new Set<string>(); if (selectedId) { result.add(selectedId); edges.forEach((edge) => { if (edge.source === selectedId || edge.target === selectedId) { result.add(edge.source); result.add(edge.target); } }); } return result; }, [edges, selectedId]);
  const collapsedFor = useMemo(() => { const map = new Map<string, string>(); if (layout === "grouped") nodes.forEach((node) => { if (collapsedGroups.has(typeOf(node))) map.set(node.id, `group:${typeOf(node)}`); }); return map; }, [nodes, layout, collapsedGroups]);
  const displayEdges = useMemo(() => {
    if (layout !== "grouped") return edges.filter((edge) => positions.has(edge.source) && positions.has(edge.target));
    const aggregated = new Map<string, { edge: GraphEdge; count: number; source: string; target: string }>();
    edges.forEach((edge) => { const source = collapsedFor.get(edge.source) ?? edge.source, target = collapsedFor.get(edge.target) ?? edge.target; if (source === target || !positions.has(source) || !positions.has(target)) return; const key = `${source}|${target}|${edge.type}`, item = aggregated.get(key); if (item) item.count += 1; else aggregated.set(key, { edge, count: 1, source, target }); });
    return [...aggregated.values()].map(({ edge, count, source, target }) => ({ ...edge, source, target, properties: { ...edge.properties, visual_edge_count: count } }));
  }, [edges, collapsedFor, layout, positions]);
  const pointAt = (event: ReactPointerEvent<SVGSVGElement> | ReactWheelEvent<SVGSVGElement>): Point => {
    const svg = svgRef.current; if (!svg) return { x: width / 2, y: height / 2 };
    const point = svg.createSVGPoint(); point.x = event.clientX; point.y = event.clientY;
    const matrix = svg.getScreenCTM()?.inverse(); const local = matrix ? point.matrixTransform(matrix) : { x: width / 2, y: height / 2 };
    return { x: local.x, y: local.y };
  };
  const move = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (dragging) { const point = pointAt(event); setManual((current) => new Map(current).set(dragging, { x: (point.x - pan.x) / zoom, y: (point.y - pan.y) / zoom })); }
    else if (panStart.current) { const point = pointAt(event); setPan({ x: panStart.current.origin.x + point.x - panStart.current.x, y: panStart.current.origin.y + point.y - panStart.current.y }); }
  };
  const wheel = (event: ReactWheelEvent<SVGSVGElement>) => { event.preventDefault(); const point = pointAt(event), next = Math.max(0.35, Math.min(2.8, zoom * (event.deltaY < 0 ? 1.1 : 0.91))); setPan((current) => ({ x: point.x - (point.x - current.x) / zoom * next, y: point.y - (point.y - current.y) / zoom * next })); onZoom(next); };
  const fit = () => {
    setManual(new Map()); const points = [...initial.values()]; if (!points.length) { setPan({ x: 0, y: 0 }); onZoom(1); return; }
    const minX = Math.min(...points.map((p) => p.x)) - CARD_W, maxX = Math.max(...points.map((p) => p.x)) + CARD_W;
    const minY = Math.min(...points.map((p) => p.y)) - CARD_H, maxY = Math.max(...points.map((p) => p.y)) + CARD_H;
    const next = Math.max(0.35, Math.min(1, (width - 80) / Math.max(1, maxX - minX), (height - 80) / Math.max(1, maxY - minY)));
    onZoom(next); setPan({ x: (width - (minX + maxX) * next) / 2, y: (height - (minY + maxY) * next) / 2 });
  };
  const showEdgeLabel = (edge: GraphEdge) => hoveredEdge === edge.id || Boolean(selectedId && (edge.source === selectedId || edge.target === selectedId)) || displayEdges.length <= 30;
  if (!nodes.length) return <div className="grid h-full min-h-80 place-items-center text-sm text-slate-400">No graph nodes match these filters.</div>;
  return <div className="relative overflow-hidden bg-[#1b1d20]">
    <div className="absolute right-3 top-3 z-10 flex gap-1 rounded-md border border-white/10 bg-[#25282d]/95 p-1 shadow-xl backdrop-blur">
      <Button variant="outline" size="icon" aria-label="Zoom out" onClick={() => onZoom(Math.max(0.35, zoom - 0.15))}><Minus size={13} /></Button>
      <Button variant="outline" size="icon" aria-label="Zoom in" onClick={() => onZoom(Math.min(2.8, zoom + 0.15))}><Plus size={13} /></Button>
      <Button variant="outline" size="icon" aria-label="Fit graph to screen" title="Fit to view" onClick={fit}><RotateCcw size={13} /></Button>
      <Button variant="outline" size="icon" aria-label="Fullscreen graph" title="Fullscreen" onClick={() => { const target = svgRef.current?.parentElement; if (target && !document.fullscreenElement) void target.requestFullscreen?.(); else if (document.fullscreenElement) void document.exitFullscreen?.(); }}><Maximize2 size={13} /></Button>
    </div>
    <svg ref={svgRef} viewBox={`0 0 ${width} ${height}`} className="h-[600px] min-h-[520px] w-full touch-none select-none xl:h-[680px]" role="img" aria-label="Interactive graph of security entities and relationships" onWheel={wheel} onPointerMove={move} onPointerUp={() => { setDragging(null); panStart.current = null; }} onPointerCancel={() => { setDragging(null); panStart.current = null; }}>
      <defs><pattern id={`${id}-dots`} width="24" height="24" patternUnits="userSpaceOnUse"><circle cx="1" cy="1" r="1" fill="#41454b" /></pattern><marker id={`${id}-arrow`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0L10 5L0 10Z" fill="#747b84" /></marker><marker id={`${id}-arrow-active`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0L10 5L0 10Z" fill="#aab2bc" /></marker></defs>
      <rect width={width} height={height} fill="#1b1d20" onPointerDown={(event) => { event.currentTarget.ownerSVGElement?.setPointerCapture(event.pointerId); const p = pointAt(event as unknown as ReactPointerEvent<SVGSVGElement>); panStart.current = { x: p.x, y: p.y, origin: pan }; }} /><rect width={width} height={height} fill={`url(#${id}-dots)`} pointerEvents="none" />
      <g transform={`translate(${pan.x} ${pan.y}) scale(${zoom})`}>
        {groups.map((group) => <g key={`group-${group.label}`}>
          {!group.collapsed && <rect x={group.x} y={group.y} width={group.width} height={group.height} rx="12" fill="#22252a" fillOpacity=".66" stroke="#454a51" strokeDasharray="5 5" />}
          {!group.collapsed && <g role="button" tabIndex={0} aria-label={`Collapse ${group.label} group`} className="cursor-pointer" onClick={() => onToggleGroup?.(group.label)} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") onToggleGroup?.(group.label); }}><rect x={group.x + 12} y={group.y + 10} width="210" height="28" rx="6" fill="#2b2f35" stroke="#454a51" /><foreignObject x={group.x + 18} y={group.y + 16} width="16" height="16"><ChevronDown size={13} color="#b9c0c9" /></foreignObject><text x={group.x + 40} y={group.y + 29} fill="#cbd0d7" fontSize="11" fontWeight="600">{group.label}</text><text x={group.x + 207} y={group.y + 29} fill="#8d949d" fontSize="10" textAnchor="end">{group.count}</text></g>}
        </g>)}
        {displayEdges.map((edge) => {
          const a = positions.get(edge.source)!, b = positions.get(edge.target)!, sx = a.x + Math.sign(b.x - a.x) * (CARD_W / 2 - 4), tx = b.x - Math.sign(b.x - a.x) * (CARD_W / 2 - 4), bend = Math.max(42, Math.abs(tx - sx) * .36), path = `M${sx} ${a.y} C${sx + bend} ${a.y},${tx - bend} ${b.y},${tx} ${b.y}`;
          const labelX = (sx + tx) / 2, labelY = (a.y + b.y) / 2 - 8, active = Boolean(selectedId && (edge.source === selectedId || edge.target === selectedId)), evidence = highlightedEdges.has(edge.id), count = Number(edge.properties.visual_edge_count ?? 1);
          return <g key={edge.id} opacity={selectedId && !active ? .14 : .95} className="cursor-pointer" onMouseEnter={() => setHoveredEdge(edge.id)} onMouseLeave={() => setHoveredEdge(null)} onClick={(event) => { event.stopPropagation(); onSelectEdge(edge); }}><path d={path} fill="none" stroke={evidence ? "#ba7773" : active ? "#aab2bc" : "#59616b"} strokeWidth={active || evidence ? 1.8 : 1.15} strokeDasharray={evidence ? undefined : "4 5"} markerEnd={`url(#soc-arrow${active || evidence ? "-active" : ""})`} /><path d={path} fill="none" stroke="transparent" strokeWidth="14" />{showEdgeLabel(edge) && <g><rect x={labelX - 56} y={labelY - 14} width="112" height="18" rx="5" fill="#24272b" stroke="#444a51" /><text x={labelX} y={labelY - 1} textAnchor="middle" fill={evidence ? "#d2a09a" : "#aab0b8"} fontSize="9">{edge.type.replace(/_/g, " ")}{count > 1 ? ` · ${count}` : ""}</text></g>}<title>{`${edge.source} → ${edge.type} → ${edge.target}`}</title></g>;
        })}
        {nodes.map((node) => {
          const key = collapsedFor.get(node.id) ?? node.id; if (key !== node.id) return null;
          const point = positions.get(node.id); if (!point) return null;
          const type = typeOf(node), color = COLORS[type] ?? "#89919a", Icon = ICONS[type] ?? CircleHelp, pathNode = highlightedNodes.has(node.id), focused = selectedId === node.id || pathNode;
          return <g key={node.id} role="button" tabIndex={0} aria-label={`${type}: ${nameOf(node)}`} className="cursor-grab outline-none active:cursor-grabbing" opacity={selectedId && !connected.has(node.id) && !pathNode ? .24 : 1} onClick={() => onSelect(node)} onPointerDown={(event) => { event.stopPropagation(); event.currentTarget.ownerSVGElement?.setPointerCapture(event.pointerId); setDragging(node.id); }} onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") onSelect(node); }}>
            <rect x={point.x - CARD_W / 2} y={point.y - CARD_H / 2} width={CARD_W} height={CARD_H} rx="10" fill="#292c31" stroke={pathNode ? "#bb7771" : focused ? "#c1c7cf" : "#4b5159"} strokeWidth={focused ? 1.6 : 1} /><rect x={point.x - CARD_W / 2} y={point.y - CARD_H / 2 + 9} width="3" height={CARD_H - 18} rx="2" fill={color} /><rect x={point.x - CARD_W / 2 + 13} y={point.y - 17} width="34" height="34" rx="8" fill={color} fillOpacity=".14" /><foreignObject x={point.x - CARD_W / 2 + 22} y={point.y - 8} width="18" height="18"><Icon size={16} color={color} strokeWidth={1.8} /></foreignObject>
            <text x={point.x - CARD_W / 2 + 58} y={point.y - 4} fill="#d4d8de" fontSize="11" fontWeight="600">{nameOf(node).slice(0, 20)}{nameOf(node).length > 20 ? "…" : ""}</text><text x={point.x - CARD_W / 2 + 58} y={point.y + 15} fill="#8e959e" fontSize="9">{type}{node.properties.severity ? ` · ${String(node.properties.severity)}` : ""}</text><title>{`${type} · ${nameOf(node)}`}</title>
          </g>;
        })}
        {groups.filter((group) => group.collapsed).map((group) => {
          const point = positions.get(`group:${group.label}`); if (!point) return null;
          const color = COLORS[group.label] ?? "#89919a", Icon = ICONS[group.label] ?? Boxes;
          return <g key={`collapsed-${group.label}`} role="button" tabIndex={0} aria-label={`Expand ${group.label} group, ${group.count} entities`} className="cursor-pointer" onClick={() => onToggleGroup?.(group.label)} onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") onToggleGroup?.(group.label); }}><rect x={point.x - CARD_W / 2} y={point.y - CARD_H / 2} width={CARD_W} height={CARD_H} rx="10" fill="#292c31" stroke="#4b5159" /><rect x={point.x - CARD_W / 2 + 13} y={point.y - 17} width="34" height="34" rx="8" fill={color} fillOpacity=".14" /><foreignObject x={point.x - CARD_W / 2 + 22} y={point.y - 8} width="18" height="18"><Icon size={16} color={color} strokeWidth={1.8} /></foreignObject><text x={point.x - CARD_W / 2 + 58} y={point.y - 4} fill="#d4d8de" fontSize="11" fontWeight="600">{group.label} group</text><text x={point.x - CARD_W / 2 + 58} y={point.y + 15} fill="#8e959e" fontSize="9">{group.count} entities · expand</text><foreignObject x={point.x + CARD_W / 2 - 29} y={point.y - 8} width="18" height="18"><ChevronRight size={15} color="#aab0b8" /></foreignObject></g>;
        })}
      </g>
      <g transform={`translate(${width - 176} ${height - 118})`}><rect width="160" height="100" rx="8" fill="#24272b" fillOpacity=".96" stroke="#50565e" /><text x="10" y="16" fill="#aeb4bd" fontSize="9" fontWeight="600">MINIMAP</text>{[...positions.entries()].slice(0, 180).map(([key, point]) => <circle key={key} cx={8 + point.x / width * 144} cy={24 + point.y / height * 68} r="1.5" fill={key.startsWith("group:") ? "#9aa2ac" : COLORS[typeOf(byId.get(key) ?? { id: key, labels: [], properties: {} })] ?? "#89919a"} />)}<rect x="8" y="24" width="144" height="68" fill="none" stroke="#d1d6dd" strokeOpacity=".5" /></g>
    </svg>
    <div className="absolute bottom-3 left-3 rounded border border-white/10 bg-[#25282d]/90 px-2 py-1 text-[10px] text-slate-400">{layout === "grouped" ? positions.size : nodes.length} visible entities · {displayEdges.length} visible connections</div>
  </div>;
}
