import { startTransition, useEffect, useRef, useState, type DragEvent } from "react";
import {
  Activity, AlertCircle, CheckCircle2, Clock3, Copy, Download, Eye, FileDown, FileText,
  Loader2, RefreshCw, Search, Trash2, UploadCloud, X,
} from "lucide-react";
import { api, getErrorMessage } from "@/lib/api";
import type { AdminLogSummary, LogEntry, LogListResponse, UploadHistoryItem } from "@/types";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { invalidateCachedQueries, useCachedQuery } from "@/lib/queryCache";
import { enqueueUploads, forgetUploadResults, reconcileUploadResults, useUploadQueue } from "@/lib/uploadQueue";
import { TimeRangeSelect, timeRangeLabels, type TimeRange } from "@/components/TimeRangeSelect";
import UploadTransferList from "./UploadTransferList";
import DuplicateFilesDialog from "./DuplicateFilesDialog";
import { resolveDuplicateUploads } from "@/lib/uploadQueue";
import { portalSessionKey, TimelineFilter, usePortalTimeline } from "@/context/PortalTimeline";

const PAGE_SIZE = 50;
const FIELD = "h-9 rounded-md border border-border bg-card px-3 text-sm text-foreground";
type DirectoryFilters = { sources: string[]; event_types: string[]; severities: string[]; uploaders: string[] };
type DeletionReceipt = { deleted_ids: number[]; graph_batch: string | null };
const ACCEPTED = [".csv", ".json", ".jsonl", ".txt", ".log", ".syslog"];
const PANEL = "rounded-2xl border border-border bg-card text-foreground shadow-lg";
const isInProgress = (item: UploadHistoryItem) => item.status === "queued" || item.status === "processing";

function formatDate(value?: string | null) {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString();
}

function formatBytes(value?: number | null) {
  if (value == null) return "—";
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function escapeCsv(value: unknown) {
  const text = value == null ? "" : String(value);
  return `"${text.replace(/"/g, '""')}"`;
}

export default function AdminLogManagement() {
  const currentSession = portalSessionKey();
  const timeline = usePortalTimeline("logs");
  const fileRef = useRef<HTMLInputElement>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [dragging, setDragging] = useState(false);
  const transfers = useUploadQueue();
  const uploading = transfers.some((item) => item.state === "uploading" || item.state === "queued");
  const latestReceipt = transfers.filter((item) => item.result?.upload_id).at(-1)?.id;
  const [activityMessage, setActivityMessage] = useState("");
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [search, setSearch] = useState("");
  const [appliedSearch, setAppliedSearch] = useState("");
  const [source, setSource] = useState("");
  const [severity, setSeverity] = useState("");
  const [eventType, setEventType] = useState("");
  const [uploader, setUploader] = useState("");
  const [directoryRange, setDirectoryRange] = useState<TimeRange>("24h");
  const [historyRange, setHistoryRange] = useState<TimeRange>("24h");
  const [page, setPage] = useState(1);
  const [selectedLog, setSelectedLog] = useState<LogEntry | null>(null);
  const [deletingId, setDeletingId] = useState<number | "all" | null>(null);
  const [graphBatches, setGraphBatches] = useState<string[]>([]);
  const [graphCleanupObserved, setGraphCleanupObserved] = useState(false);
  const [bulkConfirm, setBulkConfirm] = useState(false);
  const [exporting, setExporting] = useState(false);
  const deleteInFlight = useRef(false);

  function changeSearch(value: string) {
    setSearch(value);
    startTransition(() => {
      setPage(1);
      setAppliedSearch(value.trim());
    });
  }

  const dataVersion = `${revision}:${latestReceipt ?? ""}`;
  const summaryQuery = useCachedQuery(`admin-log-summary:${dataVersion}`,
    (_fresh, signal) => api.get<AdminLogSummary>("/logs/admin/summary", { signal }).then((response) => response.data), { staleMs: 15_000 });
  const optionQuery = useCachedQuery(`admin-log-options:${dataVersion}`,
    (fresh, signal) => api.get<DirectoryFilters>("/logs/admin/directory-filters", { params: { refresh: fresh || undefined }, signal }).then((response) => response.data), { staleMs: 30_000 });
  const uploadsQuery = useCachedQuery(`admin-log-uploads:${dataVersion}`,
    (_fresh, signal) => api.get<UploadHistoryItem[]>("/logs/uploads", { params: { limit: 100 }, signal }).then((response) => response.data),
    { staleMs: 10_000 });
  const filteredHistoryQuery = useCachedQuery(`admin-log-history:${dataVersion}:${historyRange}`, async (_fresh, signal) => {
    if (historyRange === "all") return [];
    return (await api.get<UploadHistoryItem[]>("/logs/uploads", {
      params: { limit: 100, time_range: historyRange }, signal,
    })).data;
  }, { staleMs: 10_000 });
  const directoryParams = { ...timeline.selection, search: appliedSearch, source, severity, event_type: eventType, uploader, time_range: directoryRange };
  const directoryKey = `admin-log-directory:${timeline.scopeKey}:${dataVersion}:${JSON.stringify([directoryParams, page])}`;
  const directory = useCachedQuery(directoryKey, (_fresh, signal) => api.get<LogListResponse>("/logs", {
    params: { ...directoryParams, skip: (page - 1) * PAGE_SIZE, limit: PAGE_SIZE }, signal,
  }).then((response) => response.data), { staleMs: 15_000 });

  const summary = summaryQuery.data;
  const uploads = uploadsQuery.data ?? [];
  const history = historyRange === "all" ? uploadsQuery : filteredHistoryQuery;
  const logs = directory.data?.logs ?? [];
  const total = directory.data?.total ?? 0;
  const loading = !directory.data && !directory.error;
  const searchPending = search.trim() !== appliedSearch;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const loadError = [summaryQuery.error, optionQuery.error, uploadsQuery.error, history.error, directory.error]
    .find(Boolean);

  useEffect(() => {
    if (uploadsQuery.data) reconcileUploadResults(uploadsQuery.data);
  }, [uploadsQuery.data]);

  useEffect(() => {
    if (!uploadsQuery.data?.some(isInProgress)) return;
    const id = window.setTimeout(() => void uploadsQuery.refresh(), 1000);
    return () => window.clearTimeout(id);
  }, [uploadsQuery.data, uploadsQuery.error, uploadsQuery.refresh]);

  const hadActiveUploads = useRef(false);
  useEffect(() => {
    if (!uploadsQuery.data) return;
    const active = uploadsQuery.data.some(isInProgress);
    if (hadActiveUploads.current && !active) {
      invalidateCachedQueries("admin-", true);
      invalidateCachedQueries("staff:alerts", true);
      setRevision((value) => value + 1);
    }
    hadActiveUploads.current = active;
  }, [uploadsQuery.data]);

  useEffect(() => {
    if (!graphBatches.length) return;
    let cancelled = false;
    let timer: number;
    let retryDelay = 100;
    async function check() {
      const statuses = await Promise.allSettled(graphBatches.map((batch) =>
        api.get<{ complete: boolean }>(`/logs/upload-deletions/${batch}`),
      ));
      if (cancelled) return;
      const pending = graphBatches.filter((_, index) => {
        const result = statuses[index];
        return result.status !== "fulfilled" || !result.value.data.complete;
      });
      if (pending.length !== graphBatches.length) {
        const finished = new Set(graphBatches.filter((batch) => !pending.includes(batch)));
        setGraphBatches((current) => current.filter((batch) => !finished.has(batch)));
        setGraphCleanupObserved(true);
      } else {
        timer = window.setTimeout(check, retryDelay);
        retryDelay = Math.min(retryDelay * 2, 2000);
      }
    }
    void check();
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [graphBatches]);

  const sources = optionQuery.data?.sources ?? [];
  const eventTypes = optionQuery.data?.event_types ?? [];
  const refresh = () => setRevision((value) => value + 1);

  const addFiles = (chosen: FileList | File[] | null) => {
    if (!chosen) return;
    const accepted: File[] = [];
    const rejected: string[] = [];
    for (const file of Array.from(chosen)) {
      if (ACCEPTED.some((ext) => file.name.toLowerCase().endsWith(ext))) accepted.push(file);
      else rejected.push(file.name);
    }
    setFiles((current) => [...current, ...accepted.filter((next) =>
      !current.some((file) => file.name === next.name && file.size === next.size && file.lastModified === next.lastModified)
    )]);
    setError(rejected.length ? `Unsupported files: ${rejected.join(", ")}.` : "");

  };

  const uploadFiles = async () => {
    if (!files.length || uploading) return;
    setError("");
    try {
      await enqueueUploads(files);
      setFiles([]);
      if (fileRef.current) fileRef.current.value = "";
    } catch (err) {
      setError(getErrorMessage(err, "Could not queue the selected files."));
    }
  };

  const exportLogs = async () => {
    setError("");
    setExporting(true);
    try {
      const rows: LogEntry[] = [];
      let offset = 0;
      let rowCount = 1;
      while (offset < rowCount) {
        const response = await api.get<LogListResponse>("/logs", {
          params: { skip: offset, limit: 500, ...directoryParams, search: search.trim() },
        });
        rowCount = response.data.total;
        rows.push(...response.data.logs);
        if (!response.data.logs.length) break;
        offset += response.data.logs.length;
      }
      const columns: (keyof LogEntry)[] = ["id", "timestamp", "source", "event_type", "severity", "ip_address", "username", "raw_log"];
      const csv = [columns.join(","), ...rows.map((row) => columns.map((key) => escapeCsv(row[key])).join(","))].join("\r\n");
      const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = "siem-logs.csv";
      anchor.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(getErrorMessage(err, "Could not export logs."));
    } finally {
      setExporting(false);
    }
  };

  async function deleteConfirmed(item?: UploadHistoryItem) {
    if (deleteInFlight.current) return;
    deleteInFlight.current = true;
    setDeletingId(item?.id ?? "all");
    setError("");
    setActivityMessage("Deleting uploads and related records...");
    setBulkConfirm(false);
    try {
      const { data } = item
        ? await api.delete<DeletionReceipt>(`/logs/uploads/${item.id}`, { params: { receipt: true } })
        : await api.delete<DeletionReceipt>("/logs/admin/uploads", {
          params: { confirm: true, time_range: historyRange, before: new Date().toISOString() },
        });
      const ids = new Set(data.deleted_ids);
      forgetUploadResults(ids);
      if (selectedLog?.upload_id && ids.has(selectedLog.upload_id)) setSelectedLog(null);
      if (ids.size) {
        invalidateCachedQueries("admin-", true);
        invalidateCachedQueries("staff:alerts", true);
        invalidateCachedQueries(`portal:${currentSession}:`, true);
        for (const prefix of ["admin-report:", "admin-alert-workspace:", "admin-monitoring:", "ai-workspace:", "mitre-detections:", "mitre-evidence:"]) invalidateCachedQueries(prefix, true);
        setPage(1);
        refresh();
      }
      if (data.graph_batch) {
        setGraphCleanupObserved(false);
        setGraphBatches((current) => [...current, data.graph_batch!]);
        setActivityMessage(`Deletion accepted. Records are hidden while PostgreSQL and graph cleanup runs for ${ids.size} upload(s).`);
      } else {
        setActivityMessage(ids.size ? `Deletion completed for ${ids.size} upload(s).` : "No completed or failed uploads matched this time range.");
      }
    } catch (err) {
      setActivityMessage("");
      setError(getErrorMessage(err, "Could not delete the uploads."));
    } finally {
      deleteInFlight.current = false;
      setDeletingId(null);
    }
  }

  const deleteUpload = (item: UploadHistoryItem) => {
    if (window.confirm(`Delete ${item.filename || "this upload"} and its associated logs, alerts, and graph records? Audit history is kept.`)) {
      void deleteConfirmed(item);
    }
  };

  const copyLog = async (row: LogEntry) => {
    try {
      await navigator.clipboard.writeText(row.raw_log || JSON.stringify(row));
      setActivityMessage(`Log ${row.id} copied.`);
    } catch {
      setError("Clipboard access is unavailable in this browser.");
    }
  };

  const downloadLog = (row: LogEntry) => {
    const url = URL.createObjectURL(new Blob([JSON.stringify(row, null, 2)], { type: "application/json" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `siem-log-${row.id}.json`;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    if (!uploading) addFiles(event.dataTransfer.files);
  };

  return (
    <div className="space-y-4 rounded-xl p-3 text-foreground sm:p-5">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">Log Management</h1>
          <p className="text-sm text-muted-foreground">Monitor, search, and manage security logs</p>
        </div>
        <Button type="button" onClick={() => void exportLogs()} disabled={exporting} className="bg-cyan-500 text-slate-950 hover:bg-cyan-400">
          <Download size={15} /> {exporting ? "Exporting..." : "Export Logs"}
        </Button>
      </header>

      {Boolean(error || loadError) && <p role="alert" className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-300">{error || getErrorMessage(loadError, "Could not load log management data.")}</p>}
      {(activityMessage || graphBatches.length > 0) && <p role="status" className="rounded-lg border border-primary/30 bg-primary/10 px-3 py-2 text-sm text-foreground">
        {activityMessage}{graphBatches.length > 0 ? " Neo4j cleanup is pending or retrying." :
          graphCleanupObserved && deletingId === null ? " Database visibility and Neo4j projection cleanup completed." : ""}
      </p>}
      <UploadTransferList transfers={transfers} history={uploads} />

      <section className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4" aria-label="Log ingestion summary">
        {[
          { label: "Total Logs", value: summary?.total_logs, icon: FileText, tone: "text-sky-300" },
          { label: "Logs Ingested Today", value: summary?.logs_today, icon: Activity, tone: "text-cyan-300" },
          { label: "Successfully Processed", value: summary ? `${summary.success_percent}%` : undefined, icon: CheckCircle2, tone: "text-emerald-300" },
          { label: "Failed Log Processing", value: summary ? `${summary.failure_percent}%` : undefined, icon: AlertCircle, tone: "text-orange-300" },
        ].map(({ label, value, icon: Icon, tone }) => (
          <article key={label} className={cn(PANEL, "flex min-h-20 items-center justify-between px-4 py-3")}>
            <div><p className="text-xs text-muted-foreground">{label}</p><p className="mt-1 text-2xl font-semibold">{value ?? "—"}</p></div>
            <Icon size={19} className={tone} />
          </article>
        ))}
      </section>

      <section className={cn(PANEL, "overflow-hidden")}>
        <div className="border-b border-border px-4 py-3">
          <h2 className="font-semibold">Log Ingestion</h2>
        </div>
        <div className="grid gap-4 p-4 lg:grid-cols-[1.1fr_.8fr_1.2fr]">
          <div>
            <p className="mb-2 text-xs font-medium text-muted-foreground">Log Upload</p>
            <div
              onDragOver={(event) => { event.preventDefault(); setDragging(true); }}
              onDragLeave={() => setDragging(false)}
              onDrop={onDrop}
              onClick={() => fileRef.current?.click()}
              className={cn("flex min-h-24 cursor-pointer flex-col items-center justify-center rounded-lg border border-dashed p-4 text-center text-sm transition", dragging ? "border-cyan-300 bg-cyan-500/10" : "border-border bg-card hover:border-cyan-400")}
            >
              <input ref={fileRef} type="file" multiple hidden accept={ACCEPTED.join(",")} onChange={(event) => { addFiles(event.target.files); event.currentTarget.value = ""; }} />
              <UploadCloud size={20} className="mb-1 text-cyan-300" />
              <span>{files.length ? `${files.length} file(s) selected` : "Drop logs here or browse"}</span>
              {files.length > 0 && <span className="mt-1 max-w-full truncate text-xs text-muted-foreground">{files.map((file) => file.name).join(", ")}</span>}
            </div>
            <div className="mt-2 flex items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>CSV, JSON, JSONL, TXT, LOG, SYSLOG</span>
              <Button type="button" size="sm" disabled={!files.length || uploading} onClick={(event) => { event.stopPropagation(); void uploadFiles(); }}>
                {uploading ? <><Loader2 size={14} className="animate-spin" /> Uploading</> : "Upload"}
              </Button>
            </div>
          </div>

          <div>
            <label className="mb-2 block text-xs font-medium text-muted-foreground" htmlFor="log-source-filter">Select Log Source</label>
            <select id="log-source-filter" value={source} onChange={(event) => { setSource(event.target.value); setPage(1); }} className="h-9 w-full rounded-md border border-border bg-card px-3 text-sm text-foreground">
              <option value="">All sources</option>{sources.map((value) => <option key={value} value={value}>{value}</option>)}
            </select>
            <p className="mt-3 text-xs font-medium text-muted-foreground">Supported File Formats</p>
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">JSON, JSONL, CSV, LOG, SYSLOG, TXT</p>
          </div>

          <div>
            <div className="mb-2 flex items-center justify-between gap-2">
              <h3 className="text-xs font-medium text-muted-foreground">Upload History</h3>
              <div className="flex flex-wrap items-center gap-2">
                <TimeRangeSelect label="Upload history time range" includeMonth className={FIELD} value={historyRange} onChange={setHistoryRange} />
                <Button type="button" size="sm" variant="outline" disabled={deletingId !== null || !history.data?.length}
                  onClick={() => setBulkConfirm(true)}>Delete All</Button>
              </div>
              <button type="button" onClick={() => void history.refetch()} className="text-xs text-cyan-300 hover:text-cyan-200">Refresh</button>
            </div>
            <div className="max-h-36 overflow-auto rounded-md border border-border">
              <table className="w-full text-left text-xs">
                <thead className="sticky top-0 bg-card text-muted-foreground"><tr><th className="px-2 py-1.5">Filename</th><th className="px-2 py-1.5">Uploaded by</th><th className="px-2 py-1.5">Date</th><th className="px-2 py-1.5">Size</th><th className="px-2 py-1.5">Status</th><th className="px-2 py-1.5">Action</th></tr></thead>
                <tbody>{(history.data ?? []).slice(0, 20).map((item) => <tr key={item.id} className="border-t border-border"><td className="max-w-32 truncate px-2 py-1.5" title={item.filename || ""}>{item.filename || "uploaded log"}</td><td className="px-2 py-1.5">{item.username || "—"}</td><td className="whitespace-nowrap px-2 py-1.5">{formatDate(item.created_at)}</td><td className="whitespace-nowrap px-2 py-1.5">{formatBytes(item.size_bytes)}</td><td className="px-2 py-1.5"><span className={cn("rounded px-1.5 py-0.5 capitalize", item.status === "completed" ? "bg-emerald-500/15 text-emerald-300" : item.status === "failed" ? "bg-rose-500/15 text-rose-300" : "bg-amber-500/15 text-amber-300")}>{item.status}</span></td><td className="px-2 py-1.5"><button type="button" aria-label={`Delete upload ${item.filename || item.id}`} title="Delete this upload and its records" disabled={deletingId !== null || item.status === "queued" || item.status === "processing"} onClick={() => void deleteUpload(item)} className="rounded p-1 text-muted-foreground hover:bg-rose-500/10 hover:text-rose-300 disabled:opacity-40">{deletingId === item.id ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />}</button></td></tr>)}{!history.data?.length && <tr><td colSpan={6} className="px-2 py-4 text-center text-muted-foreground">{history.error ? "Upload history unavailable." : history.data ? "No uploads in this time range." : "Loading upload history..."}</td></tr>}</tbody>
              </table>
            </div>
          </div>
        </div>
      </section>

      <section className={cn(PANEL, "overflow-hidden")}>
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3"><h2 className="font-semibold">Log Directory</h2><div className="flex flex-wrap items-center gap-2"><TimelineFilter page="logs" /><Button type="button" size="sm" variant="outline" aria-label="Refresh logs" disabled={loading} onClick={() => void directory.refetch()}><RefreshCw size={14} className={loading ? "animate-spin" : ""} /> Refresh</Button></div></div>
        <div className="flex flex-wrap gap-2 p-3">
          <label className="relative min-w-52 flex-1">
            <Search size={15} className="absolute left-3 top-2.5 text-muted-foreground" />
            <input aria-label="Search logs" maxLength={200} value={search} onChange={(event) => changeSearch(event.target.value)} placeholder="Search logs" className="h-9 w-full rounded-md border border-border bg-card pl-9 pr-3 text-sm outline-none focus:border-cyan-500" />
          </label>
          <TimeRangeSelect label="Log directory time range" includeMonth className={FIELD} value={directoryRange}
            onChange={(value) => { setDirectoryRange(value); setPage(1); }} />
          <select aria-label="Filter by log source" className={FIELD} value={source}
            onChange={(event) => { setSource(event.target.value); setPage(1); }}>
            <option value="">All sources</option>{sources.map((value) => <option key={value}>{value}</option>)}
          </select>
          <select aria-label="Filter by uploading user" className={FIELD} value={uploader}
            onChange={(event) => { setUploader(event.target.value); setPage(1); }}>
            <option value="">All uploading users</option>{optionQuery.data?.uploaders?.map((value) => <option key={value}>{value}</option>)}
          </select>
          <select aria-label="Filter by severity" value={severity} onChange={(event) => { setSeverity(event.target.value); setPage(1); }} className="h-9 rounded-md border border-border bg-card px-3 text-sm"><option value="">All severities</option>{(optionQuery.data?.severities ?? []).map((value) => <option key={value} value={value}>{value}</option>)}</select>
          <select aria-label="Filter by event type" value={eventType} onChange={(event) => { setEventType(event.target.value); setPage(1); }} className="h-9 rounded-md border border-border bg-card px-3 text-sm"><option value="">All event types</option>{eventTypes.map((value) => <option key={value} value={value}>{value}</option>)}</select>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[900px] text-left text-xs">
            <thead className="bg-card text-muted-foreground"><tr><th className="px-3 py-2">Log ID</th><th className="px-3 py-2">Timestamp</th><th className="px-3 py-2">Log Source</th><th className="px-3 py-2">Event Type</th><th className="px-3 py-2">Severity</th><th className="px-3 py-2">Source IP Address</th><th className="px-3 py-2">Username</th><th className="px-3 py-2">Actions</th></tr></thead>
            <tbody>
              {logs.map((row) => <tr key={row.id} className="border-t border-border hover:bg-accent"><td className="px-3 py-2 font-mono text-cyan-200">{row.id}</td><td className="whitespace-nowrap px-3 py-2">{formatDate(row.timestamp || row.created_at)}</td><td className="px-3 py-2">{row.source || row.source_file || "—"}</td><td className="px-3 py-2">{row.event_type || "—"}</td><td className="px-3 py-2"><span className={cn("rounded px-2 py-0.5 capitalize", ["critical", "high", "alert"].includes((row.severity || "").toLowerCase()) ? "bg-rose-500/20 text-rose-300" : ["medium", "warning"].includes((row.severity || "").toLowerCase()) ? "bg-amber-500/20 text-amber-200" : "bg-emerald-500/15 text-emerald-300")}>{row.severity || "—"}</span></td><td className="px-3 py-2 font-mono">{row.ip_address || "—"}</td><td className="px-3 py-2">{row.username || "—"}</td><td className="whitespace-nowrap px-3 py-2"><button type="button" aria-label={`View log ${row.id}`} title="View details" onClick={() => setSelectedLog(row)} className="rounded p-1 text-cyan-300 hover:bg-cyan-500/10"><Eye size={15} /></button><button type="button" aria-label={`Copy log ${row.id}`} title="Copy raw event" onClick={() => void copyLog(row)} className="rounded p-1 text-cyan-300 hover:bg-cyan-500/10"><Copy size={14} /></button><button type="button" aria-label={`Download log ${row.id}`} title="Download log JSON" onClick={() => downloadLog(row)} className="rounded p-1 text-cyan-300 hover:bg-cyan-500/10"><FileDown size={14} /></button></td></tr>)}
              {!logs.length && <tr><td colSpan={8} className="px-3 py-10 text-center text-muted-foreground">{loading || searchPending ? "Loading logs..." : directory.error ? "Logs could not be loaded." : "No logs match these filters."}</td></tr>}
            </tbody>
          </table>
        </div>
        <div className="flex items-center justify-between border-t border-border px-3 py-2 text-xs text-muted-foreground">
          <span role="status">{loading || searchPending ? "Loading logs..." : `${total.toLocaleString()} log(s)`} · Page {page} of {pages}</span>
          <div className="flex gap-2"><Button type="button" size="sm" variant="outline" disabled={page <= 1 || loading} onClick={() => setPage((value) => value - 1)}>Previous</Button><Button type="button" size="sm" variant="outline" disabled={page >= pages || loading} onClick={() => setPage((value) => value + 1)}>Next</Button><Button type="button" size="sm" variant="ghost" aria-label="Refresh logs" disabled={loading} onClick={() => void directory.refetch()}><RefreshCw size={14} className={loading ? "animate-spin" : ""} /></Button></div>
        </div>
      </section>

      <section className={cn(PANEL, "overflow-hidden")}>
        <div className="flex items-center gap-2 border-b border-border px-4 py-3"><Clock3 size={16} className="text-cyan-300" /><h2 className="font-semibold">Processing History</h2></div>
        <div className="grid gap-2 p-3">
          {uploads.filter((item) => item.status === "failed" || item.status === "processing" || item.status === "queued").slice(0, 5).map((item) => <div key={item.id} className="grid gap-1 rounded-lg border border-border bg-card p-3 text-xs sm:grid-cols-[1fr_1fr_2fr_auto] sm:items-center"><span>{formatDate(item.created_at)}</span><span className="font-mono">{item.filename || `Upload ${item.id}`}</span><span className="text-muted-foreground">{item.error_message || `${item.logs_parsed} logs parsed · ${item.logs_failed} failed`}</span><span className={item.status === "failed" ? "text-rose-300" : "text-amber-300"}>{item.status}</span><Button type="button" size="sm" variant="ghost" disabled={deletingId !== null || item.status === "processing" || item.status === "queued"} onClick={() => void deleteUpload(item)} title="Remove failed upload record">{deletingId === item.id ? <Loader2 size={14} className="animate-spin" /> : <X size={14} />}</Button></div>)}
          {!uploads.some((item) => item.status === "failed" || item.status === "processing" || item.status === "queued") && <p className="px-1 py-2 text-xs text-muted-foreground">No processing errors.</p>}
        </div>
      </section>

      {bulkConfirm && <div className="fixed inset-0 z-50 grid place-items-center bg-black/60 p-4">
        <section role="alertdialog" aria-modal="true" aria-labelledby="admin-delete-uploads" className={cn(PANEL, "w-full max-w-md space-y-4 p-5")}>
          <h2 id="admin-delete-uploads" className="text-lg font-semibold">Delete all uploads in this time range?</h2>
          <p className="text-sm text-muted-foreground">
            Delete all completed and failed uploads from all users in {timeRangeLabels[historyRange]}, including uploads beyond the visible rows.
            Associated logs, alerts, and graph records will be removed. Queued and processing uploads and audit history will be kept.
          </p>
          <div className="flex justify-end gap-2">
            <Button autoFocus variant="outline" onClick={() => setBulkConfirm(false)}>Cancel</Button>
            <Button variant="destructive" onClick={() => void deleteConfirmed()}>Confirm Delete All</Button>
          </div>
        </section>
      </div>}
      <DuplicateFilesDialog transfers={transfers} history={uploads} onResolve={async (items, action) => { await resolveDuplicateUploads(items, action); if (action !== "skip") refresh(); }} />
      {selectedLog && <div className="fixed inset-0 z-50 flex justify-end bg-black/55" onMouseDown={(event) => { if (event.target === event.currentTarget) setSelectedLog(null); }}>
        <aside role="dialog" aria-modal="true" aria-labelledby="log-details-heading" className="h-full w-full max-w-md overflow-y-auto border-l border-border bg-card p-5 shadow-2xl">
          <div className="mb-5 flex items-center justify-between"><h2 id="log-details-heading" className="text-lg font-semibold">Log Details</h2><button type="button" aria-label="Close log details" onClick={() => setSelectedLog(null)} className="rounded p-1 text-muted-foreground hover:bg-accent"><X size={18} /></button></div>
          <dl className="grid grid-cols-[130px_1fr] gap-x-3 gap-y-3 text-xs"><dt className="text-muted-foreground">Log ID</dt><dd>{selectedLog.id}</dd><dt className="text-muted-foreground">Timestamp</dt><dd>{formatDate(selectedLog.timestamp || selectedLog.created_at)}</dd><dt className="text-muted-foreground">Log Source</dt><dd>{selectedLog.source || selectedLog.source_file || "—"}</dd><dt className="text-muted-foreground">Event Type</dt><dd>{selectedLog.event_type || "—"}</dd><dt className="text-muted-foreground">Severity</dt><dd>{selectedLog.severity || "—"}</dd><dt className="text-muted-foreground">Source IP Address</dt><dd>{selectedLog.ip_address || "—"}</dd><dt className="text-muted-foreground">Username</dt><dd>{selectedLog.username || "—"}</dd><dt className="text-muted-foreground">Device</dt><dd>{selectedLog.device || "—"}</dd><dt className="text-muted-foreground">Platform</dt><dd>{selectedLog.platform || "—"}</dd></dl>
          <h3 className="mb-2 mt-6 text-xs font-semibold text-muted-foreground">Raw Event</h3><pre className="whitespace-pre-wrap break-words rounded-lg border border-border bg-card p-3 text-xs text-muted-foreground">{selectedLog.raw_log || "No raw event was stored."}</pre>
        </aside>
      </div>}
    </div>
  );
}
