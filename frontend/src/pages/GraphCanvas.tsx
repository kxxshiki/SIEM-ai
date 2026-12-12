import { useEffect, useId, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type WheelEvent as ReactWheelEvent } from "react";
import { Activity, Boxes, CircleHelp, FileCode2, Globe2, Laptop, Maximize2, Minus, Network, Plus, RotateCcw, Server, ShieldAlert, UserRound, Waypoints, GitBranch, type LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";

export interface GraphNode { id: string; labels: string[]; properties: Record<string, unknown> }
export interface GraphEdge { id: string; source: string; target: string; type: string; properties: Record<string, unknown> }
export type LayoutMode = "network" | "semantic";
interface Point { x: number; y: number; vx: number; vy: number }
interface LayoutResult { positions: Map<string, { x: number; y: number }>; width: number; height: number; components: number }
interface CanvasProps {
  nodes: GraphNode[]; edges: GraphEdge[]; selectedId: string | null;
  onSelect: (node: GraphNode) => void; onSelectEdge: (edge: GraphEdge) => void;
  layout: LayoutMode; zoom: number; onZoom: (zoom: number) => void;
  highlightedNodes?: Set<string>; highlightedEdges?: Set<string>;
}

export const ENTITY_COLORS: Record<string, string> = {
  Alert: "#d96565", Event: "#43b6a8", IP: "#4c9ddd", User: "#a984d5", Device: "#5d9fe2", Host: "#5288cd",
  MitreTechnique: "#e1ab46", MitreTactic: "#d18b45", File: "#c67fa9", Domain: "#62b18e", Asset: "#70b684",
};
const COLORS = ENTITY_COLORS;
const ICONS: Record<string, LucideIcon> = {
  Alert: ShieldAlert, Event: Activity, IP: Network, User: UserRound, Device: Laptop, Host: Server,
  MitreTechnique: Waypoints, MitreTactic: GitBranch, File: FileCode2, Domain: Globe2,
};
const RELATION_COLORS: Record<string, string> = {
  GENERATED: "#66b8db", SENT_TO: "#5baee2", PERFORMED: "#b396dc", INVOLVED_IN: "#6ea3db",
  TRIGGERED: "#de7774", MAPPED_TO: "#d8a951", BELONGS_TO: "#c88c58",
};
const W = 1400, H = 860, NODE_R = 15, PAGE_SIZE = 120;
export const typeOf = (node: GraphNode) => node.labels.find((label) => COLORS[label]) ?? node.labels[0] ?? "Entity";
const nameOf = (node: GraphNode) => {
  const value = node.properties.address ?? node.properties.username ?? node.properties.name ?? node.properties.hostname ?? node.properties.domain ?? node.properties.path ?? node.properties.alert_type ?? node.properties.event_type ?? node.properties.technique_id ?? node.id;
  return value == null ? "Unknown" : String(value);
};

export function getLayout(nodes: GraphNode[], edges: GraphEdge[], semantic: boolean): LayoutResult {
  if (!nodes.length) return { positions: new Map(), width: W, height: H, components: 0 };
  const index = new Map(nodes.map((node, i) => [node.id, i]));
  const adjacency = nodes.map(() => new Set<number>());
  const links = edges.flatMap((edge) => {
    const source = index.get(edge.source), target = index.get(edge.target);
    if (source === undefined || target === undefined || source === target) return [];
    adjacency[source].add(target); adjacency[target].add(source);
    return [{ source, target }];
  });
  const components: number[][] = [], componentOf = new Array<number>(nodes.length).fill(-1);
  for (let start = 0; start < nodes.length; start += 1) {
    if (componentOf[start] !== -1) continue;
    const component = components.length, members: number[] = [], queue = [start]; componentOf[start] = component;
    for (let cursor = 0; cursor < queue.length; cursor += 1) {
      const current = queue[cursor]; members.push(current);
      for (const next of adjacency[current]) if (componentOf[next] === -1) { componentOf[next] = component; queue.push(next); }
    }
    components.push(members);
  }
  const width = Math.max(W, Math.ceil(Math.sqrt(components.length)) * 245 + 220);
  const height = Math.max(H, Math.ceil(components.length / Math.max(1, Math.floor(width / 245))) * 220 + 180);
  const cx = width / 2, cy = height / 2, points: Point[] = nodes.map(() => ({ x: cx, y: cy, vx: 0, vy: 0 }));
  const golden = Math.PI * (3 - Math.sqrt(5));
  const componentOrder = components.map((members, component) => ({ members, component }))
    .sort((a, b) => b.members.length - a.members.length || nodes[a.members[0]].id.localeCompare(nodes[b.members[0]].id));
  const componentCenters = new Map<number, { x: number; y: number }>();
  componentOrder.forEach(({ component }, rank) => {
    const angle = rank * golden, radius = rank === 0 ? 0 : Math.min(Math.min(width, height) * .43, 34 * Math.sqrt(rank));
    componentCenters.set(component, { x: cx + Math.cos(angle) * radius, y: cy + Math.sin(angle) * radius * .72 });
  });
  components.forEach((members, component) => {
    const center = componentCenters.get(component)!;
    const gx = center.x, gy = center.y;
    const radius = members.length <= 1 ? 0 : 14 + Math.sqrt(members.length) * (semantic ? 30 : 24);
    members.forEach((nodeIndex, order) => {
      const node = nodes[nodeIndex]; let hash = 0;
      for (const char of node.id) hash = (hash * 31 + char.charCodeAt(0)) | 0;
      const angle = order * golden + (Math.abs(hash) % 997) / 997 * .22;
      const offset = Math.sqrt(order) * (radius / Math.max(1, Math.sqrt(members.length)));
      const typeNudge = semantic ? (["Alert", "MitreTechnique", "MitreTactic"].includes(typeOf(node)) ? .7 : 1.05) : 1;
      const distance = Math.min(radius, offset * typeNudge);
      points[nodeIndex] = { x: gx + Math.cos(angle) * distance, y: gy + Math.sin(angle) * distance, vx: 0, vy: 0 };
    });
  });
  const ideal = semantic ? 104 : 118, repulsion = nodes.length > 180 ? 2800 : 4200;
  // Soft bounds repel points from the view edges without pinning them to a rectangle.
  const margin = 100, iterations = nodes.length > 240 ? 32 : 56;
  for (let step = 0; step < iterations; step += 1) {
    const cooling = 1 - step / (iterations + 8);
    for (let i = 0; i < points.length; i += 1) for (let j = i + 1; j < points.length; j += 1) {
      const a = points[i], b = points[j], dx = a.x - b.x, dy = a.y - b.y, raw = Math.hypot(dx, dy);
      const angle = ((i * 73856093 ^ j * 19349663) >>> 0) / 4294967295 * Math.PI * 2;
      const distance = Math.max(1, raw), ux = raw < .01 ? Math.cos(angle) : dx / distance, uy = raw < .01 ? Math.sin(angle) : dy / distance;
      const sameComponent = componentOf[i] === componentOf[j], minDistance = sameComponent ? 44 : 190;
      const force = repulsion / (distance * distance + 900);
      a.vx += ux * force * cooling; a.vy += uy * force * cooling;
      b.vx -= ux * force * cooling; b.vy -= uy * force * cooling;
      if (distance < minDistance) {
        const separate = (minDistance - distance) * .012 * cooling;
        a.vx += ux * separate; a.vy += uy * separate; b.vx -= ux * separate; b.vy -= uy * separate;
      }
    }
    for (const { source, target } of links) {
      const a = points[source], b = points[target], dx = b.x - a.x, dy = b.y - a.y, length = Math.max(1, Math.hypot(dx, dy));
      const force = (length - ideal) * .005 * cooling;
      a.vx += dx / length * force; a.vy += dy / length * force; b.vx -= dx / length * force; b.vy -= dy / length * force;
    }
    for (let i = 0; i < points.length; i += 1) {
      const point = points[i], dx = point.x - cx, dy = point.y - cy, distance = Math.hypot(dx, dy);
      const targetRadius = Math.min(Math.min(width, height) * .43, 32 + Math.sqrt(nodes.length) * 18);
      if (distance > targetRadius) { const force = (distance - targetRadius) * .0025 * cooling; point.vx -= dx / distance * force; point.vy -= dy / distance * force; }
      if (point.x < margin) point.vx += (margin - point.x) * .008 * cooling;
      if (point.x > width - margin) point.vx -= (point.x - width + margin) * .008 * cooling;
      if (point.y < margin) point.vy += (margin - point.y) * .008 * cooling;
      if (point.y > height - margin) point.vy -= (point.y - height + margin) * .008 * cooling;
      point.x += Math.max(-9, Math.min(9, point.vx)); point.y += Math.max(-9, Math.min(9, point.vy));
      point.vx *= .68; point.vy *= .68;
    }
  }
  const positions = new Map<string, { x: number; y: number }>();
  nodes.forEach((node, i) => positions.set(node.id, points[i]));
  return { positions, width, height, components: components.length };
}

export function GraphCanvas({ nodes, edges, selectedId, onSelect, onSelectEdge, layout, zoom, onZoom, highlightedNodes = new Set(), highlightedEdges = new Set() }: CanvasProps) {
  const svgRef = useRef<SVGSVGElement>(null), panStart = useRef<{ x: number; y: number; origin: { x: number; y: number } } | null>(null);
  const id = useId().replace(/:/g, "");
  const [pan, setPan] = useState({ x: 0, y: 0 }), [dragging, setDragging] = useState<string | null>(null);
  const [manual, setManual] = useState<Map<string, { x: number; y: number }>>(new Map()), [hoveredEdge, setHoveredEdge] = useState<string | null>(null), [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const { positions: initial, width, height } = useMemo(() => getLayout(nodes, edges, layout === "semantic"), [nodes, edges, layout]);
  const nodeSignature = useMemo(() => nodes.map((node) => node.id).join("\u001f"), [nodes]);
  useEffect(() => { setVisibleCount(PAGE_SIZE); setManual(new Map()); }, [nodeSignature]);
  const positions = useMemo(() => new Map([...initial, ...manual]), [initial, manual]);
  const adjacencyCount = useMemo(() => {
    const counts = new Map<string, number>();
    edges.forEach((edge) => { counts.set(edge.source, (counts.get(edge.source) ?? 0) + 1); counts.set(edge.target, (counts.get(edge.target) ?? 0) + 1); });
    return counts;
  }, [edges]);
  const orderedNodes = useMemo(() => {
    if (!selectedId) return [...nodes].sort((a, b) => Number(adjacencyCount.get(b.id) ?? 0) - Number(adjacencyCount.get(a.id) ?? 0) || a.id.localeCompare(b.id));
    const neighborhood = new Set([selectedId]); edges.forEach((edge) => { if (edge.source === selectedId) neighborhood.add(edge.target); if (edge.target === selectedId) neighborhood.add(edge.source); });
    return [...nodes].sort((a, b) => Number(neighborhood.has(b.id)) - Number(neighborhood.has(a.id)) || Number(adjacencyCount.get(b.id) ?? 0) - Number(adjacencyCount.get(a.id) ?? 0));
  }, [nodes, edges, selectedId]);
  const visibleNodes = useMemo(() => orderedNodes.slice(0, visibleCount), [orderedNodes, visibleCount]);
  const visibleIds = useMemo(() => new Set(visibleNodes.map((node) => node.id)), [visibleNodes]);
  const visibleEdges = useMemo(() => edges.filter((edge) => visibleIds.has(edge.source) && visibleIds.has(edge.target)), [edges, visibleIds]);
  const labelIds = useMemo(() => {
    const result = new Set<string>();
    if (selectedId) result.add(selectedId);
    if (zoom >= .92) {
      const occupied: Array<{ x: number; y: number }> = [];
      for (const node of visibleNodes) {
        if (result.has(node.id)) continue;
        const point = positions.get(node.id); if (!point) continue;
        if (occupied.every((other) => Math.hypot(point.x - other.x, point.y - other.y) > 68)) {
          result.add(node.id); occupied.push(point);
        }
      }
    }
    return result;
  }, [visibleNodes, positions, selectedId, zoom]);
  const connected = useMemo(() => { const result = new Set<string>(); if (selectedId) { result.add(selectedId); visibleEdges.forEach((edge) => { if (edge.source === selectedId || edge.target === selectedId) { result.add(edge.source); result.add(edge.target); } }); } return result; }, [visibleEdges, selectedId]);
  const pointAt = (event: ReactPointerEvent<SVGSVGElement> | ReactWheelEvent<SVGSVGElement>) => {
    const svg = svgRef.current; if (!svg) return { x: width / 2, y: height / 2 };
    const point = svg.createSVGPoint(); point.x = event.clientX; point.y = event.clientY;
    const matrix = svg.getScreenCTM()?.inverse(); const local = matrix ? point.matrixTransform(matrix) : { x: width / 2, y: height / 2 };
    return { x: local.x, y: local.y };
  };
  const move = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (dragging) { const point = pointAt(event); setManual((current) => new Map(current).set(dragging, { x: (point.x - pan.x) / zoom, y: (point.y - pan.y) / zoom })); }
    else if (panStart.current) { const point = pointAt(event); setPan({ x: panStart.current.origin.x + point.x - panStart.current.x, y: panStart.current.origin.y + point.y - panStart.current.y }); }
  };
  const wheel = (event: ReactWheelEvent<SVGSVGElement>) => { event.preventDefault(); const point = pointAt(event), next = Math.max(0.3, Math.min(3, zoom * (event.deltaY < 0 ? 1.1 : 0.91))); setPan((current) => ({ x: point.x - (point.x - current.x) / zoom * next, y: point.y - (point.y - current.y) / zoom * next })); onZoom(next); };
  const fit = () => {
    setManual(new Map()); if (!initial.size) { setPan({ x: 0, y: 0 }); onZoom(1); return; }
    const points = visibleNodes.flatMap((node) => { const point = positions.get(node.id); return point ? [point] : []; });
    const minX = Math.min(...points.map((p) => p.x)) - 70, maxX = Math.max(...points.map((p) => p.x)) + 70;
    const minY = Math.min(...points.map((p) => p.y)) - 70, maxY = Math.max(...points.map((p) => p.y)) + 70;
    const next = Math.max(0.3, Math.min(1.25, (width - 80) / Math.max(1, maxX - minX), (height - 80) / Math.max(1, maxY - minY)));
    onZoom(next); setPan({ x: (width - (minX + maxX) * next) / 2, y: (height - (minY + maxY) * next) / 2 });
  };
  if (!nodes.length) return <div className="grid h-full min-h-80 place-items-center text-sm text-slate-400">No graph nodes match these filters.</div>;
  return <div className="relative overflow-hidden bg-[#171b22]">
    <div className="absolute right-3 top-3 z-10 flex gap-1 rounded-md border border-white/10 bg-[#222832]/95 p-1 shadow-xl">
      <Button variant="outline" size="icon" aria-label="Zoom out" onClick={() => onZoom(Math.max(0.3, zoom - 0.15))}><Minus size={13} /></Button>
      <Button variant="outline" size="icon" aria-label="Zoom in" onClick={() => onZoom(Math.min(3, zoom + 0.15))}><Plus size={13} /></Button>
      <Button variant="outline" size="icon" aria-label="Fit graph to screen" title="Fit to view" onClick={fit}><RotateCcw size={13} /></Button>
      <Button variant="outline" size="icon" aria-label="Fullscreen graph" title="Fullscreen" onClick={() => { const target = svgRef.current?.parentElement; if (target && !document.fullscreenElement) void target.requestFullscreen?.(); else if (document.fullscreenElement) void document.exitFullscreen?.(); }}><Maximize2 size={13} /></Button>
    </div>
    <svg ref={svgRef} viewBox={`0 0 ${width} ${height}`} className="h-[600px] min-h-[520px] w-full touch-none select-none xl:h-[680px]" role="img" aria-label={layout === "network" ? "Force-directed network graph" : "Semantic attack graph"} onWheel={wheel} onPointerMove={move} onPointerUp={() => { setDragging(null); panStart.current = null; }} onPointerCancel={() => { setDragging(null); panStart.current = null; }}>
      <defs><pattern id={`${id}-dots`} width="28" height="28" patternUnits="userSpaceOnUse"><circle cx="1" cy="1" r=".8" fill="#35404d" /></pattern><marker id={`${id}-arrow`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto"><path d="M0 0L10 5L0 10Z" fill="#738093" /></marker><marker id={`${id}-arrow-active`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto"><path d="M0 0L10 5L0 10Z" fill="#d2d8e0" /></marker></defs>
      <rect width={width} height={height} fill="#171b22" onPointerDown={(event) => { event.currentTarget.ownerSVGElement?.setPointerCapture(event.pointerId); const p = pointAt(event as unknown as ReactPointerEvent<SVGSVGElement>); panStart.current = { x: p.x, y: p.y, origin: pan }; }} /><rect width={width} height={height} fill={`url(#${id}-dots)`} pointerEvents="none" />
      <g transform={`translate(${pan.x} ${pan.y}) scale(${zoom})`}>
        {visibleEdges.map((edge) => {
          const a = positions.get(edge.source)!, b = positions.get(edge.target)!, dx = b.x - a.x, dy = b.y - a.y, len = Math.max(1, Math.hypot(dx, dy));
          const sx = a.x + dx / len * NODE_R, sy = a.y + dy / len * NODE_R, tx = b.x - dx / len * NODE_R, ty = b.y - dy / len * NODE_R;
          const bend = Math.min(72, len * .22), path = `M${sx} ${sy} C${sx + dx / len * bend - dy / len * 12} ${sy + dy / len * bend + dx / len * 12},${tx - dx / len * bend - dy / len * 12} ${ty - dy / len * bend + dx / len * 12},${tx} ${ty}`;
          const active = Boolean(selectedId && (edge.source === selectedId || edge.target === selectedId)), evidence = highlightedEdges.has(edge.id), showLabel = hoveredEdge === edge.id || active || evidence || (layout === "semantic" && visibleEdges.length <= 24);
          const stroke = evidence ? "#e77d76" : active ? "#e0e6ee" : RELATION_COLORS[edge.type] ?? "#8291a4";
          return <g key={edge.id} {...({ title: `${edge.source} \u2192 ${edge.type} \u2192 ${edge.target}` } as Record<string, string>)} opacity={selectedId && !active ? .28 : .95} className="cursor-pointer" onMouseEnter={() => setHoveredEdge(edge.id)} onMouseLeave={() => setHoveredEdge(null)} onClick={(event) => { event.stopPropagation(); onSelectEdge(edge); }}>
            <path d={path} fill="none" stroke={stroke} strokeOpacity={active || evidence ? 1 : .76} strokeWidth={active || evidence ? 2.2 : 1.45} markerEnd={`url(#${id}-arrow${active || evidence ? "-active" : ""})`} /><path d={path} fill="none" stroke="transparent" strokeWidth="14" />
            {showLabel && <text x={(a.x + b.x) / 2} y={(a.y + b.y) / 2 - 6} textAnchor="middle" fill={evidence ? "#e4a39b" : "#aeb9c8"} fontSize="8" paintOrder="stroke" stroke="#171b22" strokeWidth="4" strokeLinejoin="round">{edge.type.replace(/_/g, " ")}</text>}
          </g>;
        })}
        {visibleNodes.map((node) => {
          const point = positions.get(node.id); if (!point) return null;
          const type = typeOf(node), color = COLORS[type] ?? "#91a0b2", Icon = ICONS[type] ?? CircleHelp;
          const focused = selectedId === node.id || highlightedNodes.has(node.id), isConnected = connected.has(node.id);
          const labelVisible = labelIds.has(node.id) || focused;
          return <g key={node.id} role="button" tabIndex={0} aria-label={`${type}: ${nameOf(node)}`} className="cursor-grab outline-none active:cursor-grabbing" opacity={selectedId && !isConnected && !focused ? .3 : 1} onClick={() => onSelect(node)} onPointerDown={(event) => { event.stopPropagation(); event.currentTarget.ownerSVGElement?.setPointerCapture(event.pointerId); setDragging(node.id); }} onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") onSelect(node); }}>
            <circle cx={point.x} cy={point.y} r={NODE_R + (focused ? 2 : 0)} fill={color} fillOpacity={focused ? ".16" : ".08"} stroke={focused ? color : "none"} strokeWidth="1" />
            <circle cx={point.x} cy={point.y} r={NODE_R} fill="#222933" stroke={focused ? color : `${color}e0`} strokeWidth={focused ? 2 : 1.6} />
            <foreignObject x={point.x - 9} y={point.y - 9} width="18" height="18"><Icon size={18} color={color} strokeWidth={1.8} /></foreignObject>
            {labelVisible && <><text x={point.x} y={point.y + 29} textAnchor="middle" fill="#e1e6ed" fontSize="9" fontWeight="600" paintOrder="stroke" stroke="#171b22" strokeWidth="4" strokeLinejoin="round">{nameOf(node).slice(0, 22)}{nameOf(node).length > 22 ? "…" : ""}</text><text x={point.x} y={point.y + 40} textAnchor="middle" fill={color} fontSize="7" paintOrder="stroke" stroke="#171b22" strokeWidth="3" strokeLinejoin="round">{type}</text></>}
            <title>{`${type} · ${nameOf(node)}`}</title>
          </g>;
        })}
      </g>
      <g transform={`translate(${width - 174} ${height - 116})`}><rect width="158" height="98" rx="8" fill="#222832" fillOpacity=".96" stroke="#465363" /><text x="10" y="15" fill="#aeb9c8" fontSize="9" fontWeight="600">MINIMAP</text>{visibleNodes.map((node) => { const p = positions.get(node.id)!; return <circle key={node.id} cx={8 + p.x / width * 142} cy={22 + p.y / height * 68} r="1.5" fill={COLORS[typeOf(node)] ?? "#91a0b2"} />; })}<rect x="8" y="22" width="142" height="68" fill="none" stroke="#d1d6dd" strokeOpacity=".55" /></g>
    </svg>
    <div className="absolute bottom-3 left-3 flex flex-wrap items-center gap-3 rounded border border-white/10 bg-[#222832]/95 px-2 py-1 text-[10px] text-slate-400"><span>{visibleNodes.length} of {nodes.length} entities · {visibleEdges.length} relationships</span>{visibleCount < nodes.length && <button type="button" className="text-sky-300 hover:text-white" onClick={() => setVisibleCount((count) => Math.min(nodes.length, count + PAGE_SIZE))}>Expand +{Math.min(PAGE_SIZE, nodes.length - visibleCount)}</button>}</div>
  </div>;
}
