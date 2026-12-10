import { useDeferredValue, useRef, useState } from "react";
import { CalendarDays, Search } from "lucide-react";
import type { AdminAuditEvent } from "@/lib/authApi";
import { formatDateTime } from "@/lib/utils";

import { api, getErrorMessage } from "@/lib/api";
import { useCachedQuery } from "@/lib/queryCache";
import { Button } from "@/components/ui/button";
import { TimeRangeSelect, type TimeRange } from "@/components/TimeRangeSelect";

type AuditRow = AdminAuditEvent & { label: string; module: string; status: string };
type AuditPage = { events: AuditRow[]; authentication: AuditRow[]; modules: string[]; has_more: boolean };

const statusStyles: Record<string, string> = {
  Success: "bg-emerald-500/15 text-emerald-300",
  Failed: "bg-red-500/15 text-red-300",
  Recorded: "bg-white/10 text-muted-foreground",
};
const field = "h-10 rounded-lg border border-border bg-card px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary";
const panel = "min-w-0 rounded-2xl border border-border bg-card p-5 shadow-xl";

export default function AdminAuditLogs({ revision }: { revision: number }) {
  const [search, setSearch] = useState("");
  const [module, setModule] = useState("");
  const [status, setStatus] = useState("");
  const [date, setDate] = useState("");
  const [range, setRange] = useState<TimeRange>("24h");
  const [page, setPage] = useState(1);
  const [exportFormat, setExportFormat] = useState<"csv" | "print">("csv");
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState("");
  const appliedSearch = useDeferredValue(search.trim());
  const start = date ? new Date(`${date}T00:00:00`) : undefined;
  const end = start ? new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1) : undefined;
  const filters = { time_range: range, module, status, search: appliedSearch, date_from: start?.toISOString(), date_to: end?.toISOString() };
  const key = `admin-audit:${JSON.stringify([filters, page, revision])}`;
  const { data, error } = useCachedQuery(key, async (_fresh, signal) => ({
    key, ...(await api.get<AuditPage>("/auth/admin/audit-log/page", {
      params: { ...filters, skip: (page - 1) * 50, limit: 50 }, signal,
    })).data,
  }), { pollMs: 30_000, staleMs: 15_000 });
  const modules = useRef<string[]>([]);
  if (data?.modules) modules.current = data.modules;
  const current = data?.key === key ? data : undefined;
  const filtered = current?.events ?? [];
  const authentication = current?.authentication ?? [];
  const empty = error ? "Audit activity could not be loaded." : !current ? "Loading audit activity..." : "No audit logs match these filters.";

  async function exportLogs() {
    setExporting(true);
    setExportError("");
    let preview: Window | null = null;
    try {
      if (exportFormat === "print") {
        preview = window.open("", "_blank");
        if (!preview) {
          setExportError("Allow pop-ups to print or save the audit log as PDF.");
          return;
        }
        preview.opener = null;
        preview.document.body.textContent = "Preparing audit log...";
      }
      const { data: body } = await api.get<string>("/auth/admin/audit-log/export", {
        params: { ...filters, search: search.trim(), format: exportFormat }, responseType: "text",
      });
      if (preview) {
        preview.document.open();
        preview.document.write(body);
        preview.document.close();
        preview.focus();
        preview.print();
      } else {
        const url = URL.createObjectURL(new Blob([body], { type: "text/csv;charset=utf-8" }));
        const link = document.createElement("a");
        link.href = url;
        link.download = "siem-audit-log.csv";
        link.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    } catch (err) {
      preview?.close();
      setExportError(getErrorMessage(err, "Could not export audit logs."));
    } finally {
      setExporting(false);
    }
  }

  return (
    <section aria-labelledby="admin-audit-title" className="space-y-5">
      <header className="grid gap-4 min-[1440px]:grid-cols-[minmax(15rem,1fr)_minmax(36rem,2fr)] min-[1440px]:items-end">
        <h2 id="admin-audit-title" className="text-2xl font-bold tracking-tight">Security &amp; Admin Audit Logs</h2>
        <div className="grid min-w-0 gap-2 sm:grid-cols-2 lg:grid-cols-[minmax(10rem,1.3fr)_repeat(3,minmax(0,1fr))] [&_input]:min-w-0 [&_select]:min-w-0">
          <label className="relative self-end">
            <Search aria-hidden="true" className="pointer-events-none absolute left-3 top-3 size-4 text-muted-foreground" />
            <input aria-label="Search logs" placeholder="Search logs…" className={`${field} w-full pl-9`}
                   value={search} maxLength={200} onChange={(event) => { setSearch(event.target.value); setPage(1); }} />
          </label>
          <label className="grid gap-1 text-xs text-muted-foreground">Filter by Module
            <select className={field} value={module} onChange={(event) => { setModule(event.target.value); setPage(1); }}>
              <option value="">All modules</option>
              {modules.current.map((name) => <option key={name}>{name}</option>)}
            </select>
          </label>
          <label className="grid gap-1 text-xs text-muted-foreground">Filter by Status
            <select className={field} value={status} onChange={(event) => { setStatus(event.target.value); setPage(1); }}>
              <option value="">All statuses</option>
              {Object.keys(statusStyles).map((name) => <option key={name}>{name}</option>)}
            </select>
          </label>
          <label className="grid gap-1 text-xs text-muted-foreground">
            <span className="flex items-center gap-1.5"><CalendarDays aria-hidden="true" className="size-3.5" /> Date</span>
            <input type="date" className={field} value={date} onChange={(event) => { setDate(event.target.value); setPage(1); }} />
          </label>
        </div>
      </header>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <TimeRangeSelect label="Audit time range" includeMonth className={field} value={range} onChange={(value) => { setRange(value); setPage(1); }} />
        <div className="flex gap-2">
          <select aria-label="Audit export format" className={field} value={exportFormat}
            onChange={(event) => setExportFormat(event.target.value as "csv" | "print")}>
            <option value="csv">CSV</option><option value="print">PDF / Print</option>
          </select>
          <Button onClick={() => void exportLogs()} disabled={exporting}>{exporting ? "Preparing..." : "Export"}</Button>
        </div>
      </div>
      {exportError && <p role="alert" className="text-sm text-red-400">{exportError}</p>}

      <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(20rem,0.42fr)]">
        <div className={panel}>
          <h3 id="audit-table-title" className="mb-4 text-lg font-semibold">Audit Log</h3>
          <div className="overflow-x-auto">
            <table aria-labelledby="audit-table-title" className="w-full min-w-[37rem] text-left text-sm">
              <thead className="border-b border-border bg-card text-foreground">
                <tr>{["Timestamp", "Admin/User", "Action", "Module", "Target", "Status"].map((heading) =>
                  <th scope="col" key={heading} className="py-3 pr-4 font-semibold">{heading}</th>,
                )}</tr>
              </thead>
              <tbody>
                {filtered.map((event) => (
                  <tr key={event.id} className="border-b border-border last:border-0 hover:bg-accent">
                    <td className="whitespace-nowrap py-3 pr-4 text-muted-foreground"><time dateTime={event.timestamp ?? undefined}>{formatDateTime(event.timestamp)}</time></td>
                    <td className="max-w-52 py-3 pr-4 font-medium [overflow-wrap:anywhere]">{event.user}</td>
                    <td className="py-3 pr-4">{event.label}</td>
                    <td className="py-3 pr-4 text-muted-foreground">{event.module}</td>
                    <td className="max-w-52 py-3 pr-4 text-muted-foreground [overflow-wrap:anywhere]">{event.target || "—"}</td>
                    <td className="py-3"><span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs ${statusStyles[event.status]}`}>
                      <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />{event.status}
                    </span></td>
                  </tr>
                ))}
                {!filtered.length && <tr><td colSpan={6} className="py-10 text-center text-muted-foreground">{empty}</td></tr>}
              </tbody>
            </table>
          </div>
          <div className="mt-3 flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span role="status">{current ? `Page ${page}` : empty}</span>
            <div className="flex gap-2">
              <Button size="sm" variant="outline" disabled={page === 1} onClick={() => setPage(page - 1)}>Previous audit page</Button>
              <Button size="sm" variant="outline" disabled={!current?.has_more} onClick={() => setPage(page + 1)}>Next audit page</Button>
            </div>
          </div>
        </div>

        <aside aria-labelledby="audit-trail-title" className={panel}>
          <h3 id="audit-trail-title" className="mb-5 text-lg font-semibold">Authentication Audit Trail</h3>
          {authentication.length ? (
            <ol className="relative space-y-4 before:absolute before:bottom-3 before:left-[7px] before:top-3 before:w-px before:bg-border">
              {authentication.map((event) => (
                <li key={event.id} className="relative grid grid-cols-[15px_minmax(0,1fr)] items-start gap-3 text-sm">
                  <span aria-hidden="true" className={`mt-1.5 size-2.5 justify-self-center rounded-full ring-4 ring-card ${event.status === "Failed" ? "bg-red-400" : event.status === "Success" ? "bg-emerald-400" : "bg-zinc-400"}`} />
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-start justify-between gap-x-2 gap-y-1">
                      <time dateTime={event.timestamp ?? undefined} className="text-xs leading-5 text-muted-foreground">{formatDateTime(event.timestamp)}</time>
                      <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs ${statusStyles[event.status]}`}>{event.status}</span>
                    </div>
                    <p className="font-medium leading-snug">{event.label}</p>
                    <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{event.user}</p>
                  </div>
                </li>
              ))}
            </ol>
          ) : <p className="text-sm text-muted-foreground">{filtered.length ? "No authentication activity matches these filters." : empty}</p>}
        </aside>
      </div>
    </section>
  );
}
