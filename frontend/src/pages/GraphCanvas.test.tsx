import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { getLayout, GraphCanvas, type GraphEdge, type GraphNode } from "./GraphCanvas";

const node = (id: string, label: string): GraphNode => ({ id, labels: [label], properties: { name: id } });
const edge = (id: string, source: string, target: string, type: string): GraphEdge => ({ id, source, target, type, properties: {} });

describe("GraphCanvas force placement", () => {
  it("distributes disconnected entities through the canvas instead of pinning them to its rectangular bounds", () => {
    const nodes = Array.from({ length: 96 }, (_, index) => node(`event-${index}`, "Event"));
    const result = getLayout(nodes, [], false);
    const points = [...result.positions.values()];
    expect(result.components).toBe(96);
    expect(Math.min(...points.map((point) => point.x))).toBeGreaterThan(100);
    expect(Math.max(...points.map((point) => point.x))).toBeLessThan(result.width - 100);
    expect(Math.min(...points.map((point) => point.y))).toBeGreaterThan(80);
    expect(Math.max(...points.map((point) => point.y))).toBeLessThan(result.height - 80);
    expect(points.filter((point) => point.x < 50 || point.x > result.width - 50 || point.y < 50 || point.y > result.height - 50)).toHaveLength(0);
    expect(new Set(points.map((point) => `${Math.round(point.x)}:${Math.round(point.y)}`)).size).toBeGreaterThan(80);
  });

  it("keeps real relationship endpoints and types in both visualization modes", () => {
    const nodes = [node("ip", "IP"), node("event", "Event"), node("alert", "Alert"), node("technique", "MitreTechnique")];
    const edges = [edge("r1", "ip", "event", "GENERATED"), edge("r2", "event", "alert", "TRIGGERED"), edge("r3", "alert", "technique", "MAPPED_TO")];
    for (const layout of ["network", "semantic"] as const) {
      const onSelect = vi.fn(), onSelectEdge = vi.fn();
      const { unmount } = render(<GraphCanvas nodes={nodes} edges={edges} selectedId={null} onSelect={onSelect}
        onSelectEdge={onSelectEdge} layout={layout} zoom={1} onZoom={() => undefined} />);
      for (const relation of edges) expect(screen.getByTitle(`${relation.source} → ${relation.type} → ${relation.target}`)).toBeInTheDocument();
      unmount();
    }
  });
});
