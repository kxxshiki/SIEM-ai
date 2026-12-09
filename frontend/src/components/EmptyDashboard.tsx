import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";

const METRICS = ["Logs uploaded", "Active alerts", "Threats today", "Critical open", "Confirmed threats"];
const PANELS = ["Threat trend", "Attack types", "Log volume", "Alert status"];

export type EmptyState = "checking" | "empty" | "failed";

export default function EmptyDashboard({ state, onRetry, controls, timeline }: {
  state: EmptyState; onRetry?: () => void; controls?: ReactNode; timeline?: string;
}) {
  return (
    <div className="w-full min-w-0 space-y-4">
      <div>
        <p className="text-[11px] font-semibold uppercase tracking-widest text-muted-foreground">Overview</p>
        <h1 className="text-2xl font-bold tracking-tight">Security Dashboard</h1>
      </div>

      {controls}

      {state === "empty" && (
        <div role="status" className="rounded-lg border border-primary/30 bg-primary/5 px-4 py-3 text-sm text-foreground">
          {timeline && timeline !== "session" ? "No logs in the selected timeline." : <>
            No logs uploaded yet. Use <span className="font-semibold text-primary">Upload Logs</span> in the navigation to populate this dashboard.
          </>}
        </div>
      )}

      {state === "failed" && (
        <div role="alert" className="flex items-center justify-between gap-3 rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-600 dark:text-red-400">
          <span>Could not load the dashboard. Check that the backend is running.</span>
          <Button type="button" size="sm" variant="outline" onClick={onRetry}>
            Retry
          </Button>
        </div>
      )}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
        {METRICS.map((label) => (
          <div key={label} className="rounded-lg border bg-card p-4">
            <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{label}</p>
            <p className="mt-2 text-3xl font-bold text-muted-foreground">
              {state === "empty" && timeline ? 0 : <>
              <span aria-hidden="true">—</span>
              <span className="sr-only">No data yet</span>
              </>}
            </p>
          </div>
        ))}
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        {PANELS.map((label) => (
          <div key={label} className="rounded-lg border bg-card p-4">
            <p className="text-sm font-semibold">{label}</p>
            <div className="flex h-[200px] items-center justify-center text-sm text-muted-foreground">
              No data yet
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
