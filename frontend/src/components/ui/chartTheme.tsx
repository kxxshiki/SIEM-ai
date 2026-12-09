import { useId } from "react";
import { useMotionPreference } from "@/lib/useMotionPreference";

export const CHART_COLORS = {
  red: "#fb5352",
  orange: "#f78d49",
  amber: "#ffcf56",
  purple: "#a78bfa",
  blue: "#60a5fa",
  cyan: "#22d3ee",
  green: "#61d5a1",
  muted: "#94a3b8",
};

export const CHART_PALETTE = [
  CHART_COLORS.blue, CHART_COLORS.purple, CHART_COLORS.cyan, CHART_COLORS.green,
  CHART_COLORS.orange, CHART_COLORS.red, CHART_COLORS.amber,
];

export const CHART_SEVERITY = {
  critical: CHART_COLORS.red,
  high: CHART_COLORS.orange,
  medium: CHART_COLORS.amber,
  low: CHART_COLORS.green,
  other: CHART_COLORS.blue,
};

export function severityColor(value: string) {
  const level = value.toLowerCase();
  return Object.prototype.hasOwnProperty.call(CHART_SEVERITY, level)
    ? CHART_SEVERITY[level as keyof typeof CHART_SEVERITY]
    : CHART_SEVERITY.other;
}

export const CHART_STATUS: Record<string, string> = {
  NEW: CHART_COLORS.blue,
  UNDER_INVESTIGATION: CHART_COLORS.amber,
  CONFIRMED_THREAT: CHART_COLORS.red,
  FALSE_POSITIVE: CHART_COLORS.muted,
  RESOLVED: CHART_COLORS.green,
};

export const CHART_AXIS = { fill: "hsl(var(--muted-foreground))", fontSize: 11 };
export const CHART_GRID = { stroke: "hsl(var(--border))", strokeDasharray: "3 4" };
export const CHART_LEGEND = { wrapperStyle: { color: "hsl(var(--foreground))", fontSize: 11 } };
export const CHART_TOOLTIP = {
  contentStyle: {
    background: "hsl(var(--card))",
    border: "1px solid hsl(var(--border))",
    borderRadius: 8,
    color: "hsl(var(--foreground))",
    fontSize: 12,
  },
  cursor: { fill: "hsl(var(--accent) / 0.45)", stroke: "hsl(var(--border))" },
};

export function useChartTheme(allowAnimation = true) {
  const id = useId();
  const { animate } = useMotionPreference();
  return {
    id: id.replace(/:/g, ""),
    animation: { isAnimationActive: allowAnimation && animate, animationDuration: 600, animationEasing: "ease-out" as const },
  };
}

type Gradient = "area" | "bar" | "horizontal" | "radial";

function gradientId(scope: string, color: string) {
  return `chart-${scope}-${color.slice(1)}`;
}

// Keep defs inside each chart SVG so independent charts can share colors safely.
export function radialChartGradient(scope: string, color: string) {
  const id = gradientId(scope, color);
  return <radialGradient key={id} id={id} cx="50%" cy="50%" r="70%">
    <stop offset="10%" stopColor={color} stopOpacity={0.8} />
    <stop offset="100%" stopColor={color} stopOpacity={0.22} />
  </radialGradient>;
}

export function chartGradients(scope: string, colors: readonly string[], kind: Gradient = "area") {
  return (
    <defs>
      {[...new Set(colors)].map((color) => {
        const id = gradientId(scope, color);
        if (kind === "radial") return radialChartGradient(scope, color);
        const horizontal = kind === "horizontal";
        return <linearGradient key={id} id={id} x1={horizontal ? "100%" : "0%"} y1="0%" x2="0%" y2={horizontal ? "0%" : "100%"}>
          <stop offset="0%" stopColor={color} stopOpacity={kind === "area" ? 0.48 : 0.82} />
          <stop offset="100%" stopColor={color} stopOpacity={kind === "area" ? 0 : 0.14} />
        </linearGradient>;
      })}
    </defs>
  );
}

export function chartPaint(scope: string, color: string) {
  return { fill: `url(#${gradientId(scope, color)})`, stroke: color };
}

export function chartArea(scope: string, color: string) {
  return {
    ...chartPaint(scope, color),
    type: "monotone" as const,
    fillOpacity: 1,
    strokeWidth: 2.5,
    dot: { r: 2, fill: color, strokeWidth: 0 },
    activeDot: { r: 5, fill: color, stroke: "hsl(var(--card))", strokeWidth: 2 },
  };
}

export const CHART_HEAT_SCALE = [
  "hsl(var(--muted))", CHART_COLORS.purple, CHART_COLORS.blue, CHART_COLORS.orange, CHART_COLORS.red,
];

export function chartHeat(color: string, intensity = 0.7) {
  return {
    backgroundImage: `linear-gradient(135deg, color-mix(in srgb, ${color} ${intensity * 100}%, transparent), hsl(var(--card)))`,
    boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${color} 55%, transparent)`,
  };
}
