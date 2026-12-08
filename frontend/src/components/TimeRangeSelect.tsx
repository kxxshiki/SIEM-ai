export type TimeRange = "24h" | "7d" | "30d" | "all";

export const timeRangeLabels: Record<TimeRange, string> = {
  "24h": "Last 24 Hours",
  "7d": "Last 7 Days",
  "30d": "Last 30 Days",
  all: "All Time",
};

export function TimeRangeSelect({ label, value, onChange, className, includeMonth = false }: {
  label: string; value: TimeRange; onChange: (value: TimeRange) => void; className: string; includeMonth?: boolean;
}) {
  return <select aria-label={label} className={className} value={value}
    onChange={(event) => onChange(event.target.value as TimeRange)}>
    {Object.entries(timeRangeLabels).filter(([value]) => includeMonth || value !== "30d")
      .map(([value, label]) => <option key={value} value={value}>{label}</option>)}
  </select>;
}
