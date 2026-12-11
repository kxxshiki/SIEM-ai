import { useMemo, useSyncExternalStore, type ComponentProps } from "react";
import { AreaChart, BarChart, LineChart, Tooltip } from "recharts";
import { CHART_TOOLTIP } from "@/components/ui/chartTheme";

type Point = { x: number; y: number };
type ChartProps = ComponentProps<typeof AreaChart>;
type Pointer = ReturnType<typeof createPointer>;

type CrosshairProps = {
  pointer: Pointer;
  layout: "horizontal" | "vertical";
  chartWidth: number;
  chartHeight: number;
  band?: boolean;
  left?: number;
  top?: number;
  right?: number;
  bottom?: number;
  width?: number;
  height?: number;
  x?: number;
  y?: number;
  points?: Point[];
};

function PlotCrosshair({
  pointer, layout, chartWidth, chartHeight, band, left = 0, top = 0,
  right = 0, bottom = 0, width = 0, height = 0, x = 0, y = 0, points,
}: CrosshairProps) {
  const horizontal = layout === "horizontal";
  const plotRight = chartWidth - right;
  const plotBottom = chartHeight - bottom;
  const mouse = useSyncExternalStore(pointer.subscribe, pointer.get);
  const cursorX = mouse ? Math.max(left, Math.min(mouse.x, plotRight)) : horizontal ? points?.[0]?.x ?? x + width / 2 : undefined;
  const cursorY = mouse ? Math.max(top, Math.min(mouse.y, plotBottom)) : horizontal ? undefined : y + height / 2;

  return (
    <g className="chart-crosshair" aria-hidden="true" pointerEvents="none">
      {band && <rect x={x} y={y} width={width} height={height} fill="hsl(var(--accent) / 0.4)" />}
      <g stroke="hsl(var(--muted-foreground) / 0.75)" strokeDasharray="4 3" strokeWidth={1}>
        {cursorX !== undefined && <line x1={cursorX} x2={cursorX} y1={top} y2={plotBottom} />}
        {cursorY !== undefined && <line x1={left} x2={plotRight} y1={cursorY} y2={cursorY} />}
      </g>
    </g>
  );
}

function createPointer() {
  let point: Point | null = null;
  const listeners = new Set<() => void>();
  return {
    get: () => point,
    set(next: Point | null) {
      point = next;
      listeners.forEach((listener) => listener());
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

function usePlotPointer() {
  const pointer = useMemo(createPointer, []);
  const track: NonNullable<ChartProps["onMouseMove"]> = ({ chartX, chartY, isTooltipActive }) => {
    pointer.set(isTooltipActive && typeof chartX === "number" && typeof chartY === "number"
      ? { x: chartX, y: chartY }
      : null);
  };

  return {
    pointer,
    events: {
      onMouseEnter: track,
      onMouseMove: track,
      onMouseLeave: () => pointer.set(null),
    },
  };
}

function plotTooltip(cursor: CrosshairProps) {
  // Keep Recharts' axis lookup and keyboard handling. Only the pointer guides
  // follow free movement; tooltip values and series highlights use the active bucket.
  return (
    <Tooltip
      {...CHART_TOOLTIP}
      shared
      isAnimationActive={false}
      wrapperStyle={{ pointerEvents: "none" }}
      labelFormatter={(label, payload) => {
        const point = payload[0]?.payload;
        if (point?.tooltipLabel) return point.tooltipLabel;
        const date = point?.date;
        return date instanceof Date ? date.toLocaleDateString() : typeof date === "string" ? date : label;
      }}
      cursor={<PlotCrosshair {...cursor} />}
    />
  );
}

export function AreaPlot({ children, width = 0, height = 0, ...props }: ChartProps) {
  const { pointer, events } = usePlotPointer();
  return (
    <AreaChart {...props} {...events} width={width} height={height} accessibilityLayer>
      {children}
      {plotTooltip({ pointer, layout: "horizontal", chartWidth: width, chartHeight: height })}
    </AreaChart>
  );
}

export function LinePlot({ children, width = 0, height = 0, ...props }: ComponentProps<typeof LineChart>) {
  const { pointer, events } = usePlotPointer();
  return (
    <LineChart {...props} {...events} width={width} height={height} accessibilityLayer>
      {children}
      {plotTooltip({ pointer, layout: "horizontal", chartWidth: width, chartHeight: height })}
    </LineChart>
  );
}

export function BarPlot({ children, layout = "horizontal", width = 0, height = 0, ...props }: ComponentProps<typeof BarChart>) {
  const { pointer, events } = usePlotPointer();
  return (
    <BarChart {...props} {...events} layout={layout} width={width} height={height} accessibilityLayer>
      {children}
      {plotTooltip({ pointer, layout: layout === "vertical" ? "vertical" : "horizontal", chartWidth: width, chartHeight: height, band: true })}
    </BarChart>
  );
}

// ResponsiveContainer uses these names to apply its chart sizing styles.
AreaPlot.displayName = "InteractiveAreaChart";
BarPlot.displayName = "InteractiveBarChart";

export const CHART_ACTIVE_BAR = { strokeWidth: 2 };
