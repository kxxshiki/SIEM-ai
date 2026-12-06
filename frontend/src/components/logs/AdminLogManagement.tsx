import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import {
  Activity, AlertCircle, CheckCircle2, Clock3, Copy, Download, Eye, FileDown, FileText,
  Loader2, RefreshCw, Search, Trash2, UploadCloud, X,
} from "lucide-react";
import { api, getErrorMessage } from "@/lib/api";
import type { AdminLogSummary, LogEntry, LogListResponse, UploadHistoryItem } from "@/types";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { clearQueryCache } from "@/lib/queryCache";

const PAGE_SIZE = 50;
const ACCEPTED = [".csv", ".json", ".jsonl", ".txt", ".log", ".syslog"];
const PANEL = "rounded-xl border border-slate-700/80 bg-[#101b2a] text-slate-100 shadow-lg";
type QueuedUpload = { filename: string } & (
  { status: "queued"; upload_id: number; size_bytes: number } | { status: "duplicate" }
);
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
  const fileRef = useRef<HTMLInputElement>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadMessage, setUploadMessage] = useState("");
  const [error, setError] = useState("");
  const [summary, setSummary] = useState<AdminLogSummary | null>(null);
  const [uploads, setUploads] = useState<UploadHistoryItem[]>([]);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [revision, setRevision] = useState(0);
  const [search, setSearch] = useState("");
  const [appliedSearch, setAppliedSearch] = useState("");
  const [source, setSource] = useState("");
  const [severity, setSeverity] = useState("");
  const [eventType, setEventType] = useState("");
  const [page, setPage] = useState(1);
  const [selectedLog, setSelectedLog] = useState<LogEntry | null>(null);
  const [deletingId, setDeletingId] = useState<number | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setPage(1);
      setAppliedSearch(search.trim());
    }, 250);
    return () => window.clearTimeout(timer);
  }, [search]);

  const loadUploadsAndSummary = useCallback(async () => {
    const [summaryResponse, uploadsResponse] = await Promise.all([
      api.get<AdminLogSummary>("/logs/admin/summary"),
      api.get<UploadHistoryItem[]>("/logs/uploads", { params: { limit: 100 } }),
    ]);
    setSummary(summaryResponse.data);
    setUploads(uploadsResponse.data);
  }, []);

  const loadLogs = useCallback(async () => {
    const response = await api.get<LogListResponse>("/logs", {
      params: {
        skip: (page - 1) * PAGE_SIZE,
        limit: PAGE_SIZE,
        search: appliedSearch || undefined,
        source: source || undefined,
        severity: severity || undefined,
        event_type: eventType || undefined,
      },
    });
    setLogs(response.data.logs);
    setTotal(response.data.total);
  }, [page, appliedSearch, source, severity, eventType]);

  const reload = useCallback(async (showLoader = true) => {
    if (showLoader) setRefreshing(true);
    setError("");
    try {
      await Promise.all([loadUploadsAndSummary(), loadLogs()]);
    } catch (err) {
      setError(getErrorMessage(err, "Could not load log management data."));
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [loadLogs, loadUploadsAndSummary]);

  useEffect(() => { void reload(false); }, [reload, revision]);

  useEffect(() => {
    if (!uploads.some(isInProgress)) return;
    let cancelled = false;
    let timer: number;
    const poll = async () => {
      try {
        const response = await api.get<UploadHistoryItem[]>("/logs/uploads", { params: { limit: 100 } });
        if (cancelled) return;
        setUploads(response.data);
        if (!response.data.some(isInProgress)) {
          clearQueryCache();
          setRevision((value) => value + 1);
        }
      } catch {
        if (!cancelled) timer = window.setTimeout(poll, 1500);
      }
    };
    timer = window.setTimeout(poll, 1000);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [uploads]);

  const sources = useMemo(() => Array.from(new Set(logs.map((row) => row.source).filter(Boolean) as string[])), [logs]);
  const eventTypes = useMemo(() => Array.from(new Set(logs.map((row) => row.event_type).filter(Boolean) as string[])), [logs]);
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));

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
    setUploadMessage("");
  };

  const uploadFiles = async () => {
    if (!files.length || uploading) return;
    setUploading(true);
    setError("");
    setUploadMessage("");
    let accepted = 0;
    let duplicates = 0;
    const failed: File[] = [];
    const failures: string[] = [];
    let nextIndex = 0;
    const sendNext = async () => {
      while (nextIndex < files.length) {
        const file = files[nextIndex++];
        const body = new FormData();
        body.append("file", file);
        try {
          const { data } = await api.post<QueuedUpload>("/logs/admin/upload", body);
          if (data.status === "duplicate") {
            duplicates++;
            continue;
          }
          accepted++;
          const item: UploadHistoryItem = {
            id: data.upload_id, filename: data.filename, size_bytes: data.size_bytes,
            status: "queued", logs_parsed: 0,
            logs_failed: 0, alerts_created: 0, created_at: new Date().toISOString(),
          };
          setUploads((current) => current.some((row) => row.id === item.id) ? current : [item, ...current]);
          setUploadMessage(`${accepted} file(s) queued. Processing continues in the background.`);
        } catch (err) {
          failed.push(file);
          failures.push(`${file.name}: ${getErrorMessage(err, "Upload failed.")}`);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, files.length) }, sendNext));
    setFiles(failed);
    if (fileRef.current) fileRef.current.value = "";
    if (duplicates) {
      setUploadMessage((message) => `${message ? `${message} ` : ""}${duplicates} duplicate file(s) skipped.`);
    }
    if (failures.length) setError(failures.join(" "));
    setUploading(false);
  };

  const exportLogs = async () => {
    setError("");
    try {
      const rows: LogEntry[] = [];
      let offset = 0;
      let rowCount = 1;
      while (offset < rowCount) {
        const response = await api.get<LogListResponse>("/logs", {
          params: { skip: offset, limit: 500, search: appliedSearch || undefined, source: source || undefined, severity: severity || undefined, event_type: eventType || undefined },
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
    }
  };

  const deleteUpload = async (item: UploadHistoryItem) => {
    if (!window.confirm(`Delete ${item.filename || "this upload"} and its generated logs and alerts?`)) return;
    setDeletingId(item.id);
    setError("");
    try {
      await api.delete(`/logs/uploads/${item.id}`);
      if (selectedLog?.upload_id === item.id) setSelectedLog(null);
      clearQueryCache();
      setRevision((value) => value + 1);
    } catch (err) {
      setError(getErrorMessage(err, "Could not delete the upload."));
    } finally {
      setDeletingId(null);
    }
  };

  const copyLog = async (row: LogEntry) => {
    try {
      await navigator.clipboard.writeText(row.raw_log || JSON.stringify(row));
      setUploadMessage(`Log ${row.id} copied.`);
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
    <div className="space-y-4 rounded-xl bg-[#0b1421] p-3 text-slate-100 sm:p-5">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">Log Management</h1>
          <p className="text-sm text-slate-400">Monitor, search, and manage security logs</p>
        </div>
        <Button type="button" onClick={() => void exportLogs()} className="bg-cyan-500 text-slate-950 hover:bg-cyan-400">
          <Download size={15} /> Export Logs
        </Button>
      </header>

      {error && <p role="alert" className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-300">{error}</p>}
      {uploadMessage && <p role="status" className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-sm text-emerald-300">{uploadMessage}</p>}

      <section className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4" aria-label="Log ingestion summary">
        {[
          { label: "Total Logs", value: summary?.total_logs, icon: FileText, tone: "text-sky-300" },
          { label: "Logs Ingested Today", value: summary?.logs_today, icon: Activity, tone: "text-cyan-300" },
          { label: "Successfully Processed", value: summary ? `${summary.success_percent}%` : undefined, icon: CheckCircle2, tone: "text-emerald-300" },
          { label: "Failed Log Processing", value: summary ? `${summary.failure_percent}%` : undefined, icon: AlertCircle, tone: "text-orange-300" },
        ].map(({ label, value, icon: Icon, tone }) => (
          <article key={label} className={cn(PANEL, "flex min-h-20 items-center justify-between px-4 py-3")}>
            <div><p className="text-xs text-slate-400">{label}</p><p className="mt-1 text-2xl font-semibold">{error ? "—" : loading && value == null ? "—" : value ?? 0}</p></div>
            <Icon size={19} className={tone} />
          </article>
        ))}
      </section>

      <section className={cn(PANEL, "overflow-hidden")}>
        <div className="border-b border-slate-700/70 px-4 py-3">
          <h2 className="font-semibold">Log Ingestion</h2>
        </div>
        <div className="grid gap-4 p-4 lg:grid-cols-[1.1fr_.8fr_1.2fr]">
          <div>
            <p className="mb-2 text-xs font-medium text-slate-300">Log Upload</p>
            <div
              onDragOver={(event) => { event.preventDefault(); setDragging(true); }}
              onDragLeave={() => setDragging(false)}
              onDrop={onDrop}
              onClick={() => fileRef.current?.click()}
              className={cn("flex min-h-24 cursor-pointer flex-col items-center justify-center rounded-lg border border-dashed p-4 text-center text-sm transition", dragging ? "border-cyan-300 bg-cyan-500/10" : "border-slate-600 bg-slate-900/40 hover:border-cyan-400")}
            >
              <input ref={fileRef} type="file" multiple hidden accept={ACCEPTED.join(",")} onChange={(event) => { addFiles(event.target.files); event.currentTarget.value = ""; }} />
              <UploadCloud size={20} className="mb-1 text-cyan-300" />
              <span>{files.length ? `${files.length} file(s) selected` : "Drop logs here or browse"}</span>
              {files.length > 0 && <span className="mt-1 max-w-full truncate text-xs text-slate-400">{files.map((file) => file.name).join(", ")}</span>}
            </div>
            <div className="mt-2 flex items-center justify-between gap-2 text-xs text-slate-400">
              <span>CSV, JSON, JSONL, TXT, LOG, SYSLOG</span>
              <Button type="button" size="sm" disabled={!files.length || uploading} onClick={(event) => { event.stopPropagation(); void uploadFiles(); }}>
                {uploading ? <><Loader2 size={14} className="animate-spin" /> Uploading</> : "Upload"}
              </Button>
            </div>
          </div>

          <div>
            <label className="mb-2 block text-xs font-medium text-slate-300" htmlFor="log-source-filter">Select Log Source</label>
            <select id="log-source-filter" value={source} onChange={(event) => { setSource(event.target.value); setPage(1); }} className="h-9 w-full rounded-md border border-slate-700 bg-slate-950 px-3 text-sm text-slate-100">
              <option value="">All sources</option>{sources.map((value) => <option key={value} value={value}>{value}</option>)}
            </select>
            <p className="mt-3 text-xs font-medium text-slate-300">Supported File Formats</p>
            <p className="mt-1 text-xs leading-relaxed text-slate-400">JSON, JSONL, CSV, LOG, SYSLOG, TXT</p>
          </div>

          <div>
            <div className="mb-2 flex items-center justify-between gap-2">
              <h3 className="text-xs font-medium text-slate-300">Upload History</h3>
              <button type="button" onClick={() => setRevision((value) => value + 1)} className="text-xs text-cyan-300 hover:text-cyan-200">Refresh</button>
            </div>
            <div className="max-h-36 overflow-auto rounded-md border border-slate-700">
              <table className="w-full text-left text-xs">
                <thead className="sticky top-0 bg-slate-800 text-slate-300"><tr><th className="px-2 py-1.5">Filename</th><th className="px-2 py-1.5">Uploaded by</th><th className="px-2 py-1.5">Date</th><th className="px-2 py-1.5">Size</th><th className="px-2 py-1.5">Status</th><th className="px-2 py-1.5">Action</th></tr></thead>
                <tbody>{uploads.slice(0, 20).map((item) => <tr key={item.id} className="border-t border-slate-800"><td className="max-w-32 truncate px-2 py-1.5" title={item.filename || ""}>{item.filename || "uploaded log"}</td><td className="px-2 py-1.5">{item.username || "—"}</td><td className="whitespace-nowrap px-2 py-1.5">{formatDate(item.created_at)}</td><td className="whitespace-nowrap px-2 py-1.5">{formatBytes(item.size_bytes)}</td><td className="px-2 py-1.5"><span className={cn("rounded px-1.5 py-0.5 capitalize", item.status === "completed" ? "bg-emerald-500/15 text-emerald-300" : item.status === "failed" ? "bg-rose-500/15 text-rose-300" : "bg-amber-500/15 text-amber-300")}>{item.status}</span></td><td className="px-2 py-1.5"><button type="button" aria-label={`Delete upload ${item.filename || item.id}`} title="Delete this upload and its records" disabled={deletingId === item.id || item.status === "queued" || item.status === "processing"} onClick={() => void deleteUpload(item)} className="rounded p-1 text-slate-400 hover:bg-rose-500/10 hover:text-rose-300 disabled:opacity-40">{deletingId === item.id ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />}</button></td></tr>)}{!uploads.length && <tr><td colSpan={6} className="px-2 py-4 text-center text-slate-500">No uploads yet</td></tr>}</tbody>
              </table>
            </div>
          </div>
        </div>
      </section>

      <section className={cn(PANEL, "overflow-hidden")}>
        <div className="border-b border-slate-700/70 px-4 py-3"><h2 className="font-semibold">Log Directory</h2></div>
        <div className="flex flex-wrap gap-2 p-3">
          <label className="relative min-w-52 flex-1">
            <Search size={15} className="absolute left-3 top-2.5 text-slate-500" />
            <input aria-label="Search logs" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search logs" className="h-9 w-full rounded-md border border-slate-700 bg-slate-950 pl-9 pr-3 text-sm outline-none focus:border-cyan-500" />
          </label>
          <select aria-label="Filter by severity" value={severity} onChange={(event) => { setSeverity(event.target.value); setPage(1); }} className="h-9 rounded-md border border-slate-700 bg-slate-950 px-3 text-sm"><option value="">All severities</option>{["critical", "high", "medium", "low", "alert"].map((value) => <option key={value} value={value}>{value}</option>)}</select>
          <select aria-label="Filter by event type" value={eventType} onChange={(event) => { setEventType(event.target.value); setPage(1); }} className="h-9 rounded-md border border-slate-700 bg-slate-950 px-3 text-sm"><option value="">All event types</option>{eventTypes.map((value) => <option key={value} value={value}>{value}</option>)}</select>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[900px] text-left text-xs">
            <thead className="bg-slate-800/80 text-slate-300"><tr><th className="px-3 py-2">Log ID</th><th className="px-3 py-2">Timestamp</th><th className="px-3 py-2">Log Source</th><th className="px-3 py-2">Event Type</th><th className="px-3 py-2">Severity</th><th className="px-3 py-2">Source IP Address</th><th className="px-3 py-2">Username</th><th className="px-3 py-2">Actions</th></tr></thead>
            <tbody>
              {logs.map((row) => <tr key={row.id} className="border-t border-slate-800 hover:bg-slate-800/35"><td className="px-3 py-2 font-mono text-cyan-200">{row.id}</td><td className="whitespace-nowrap px-3 py-2">{formatDate(row.timestamp || row.created_at)}</td><td className="px-3 py-2">{row.source || row.source_file || "—"}</td><td className="px-3 py-2">{row.event_type || "—"}</td><td className="px-3 py-2"><span className={cn("rounded px-2 py-0.5 capitalize", ["critical", "high", "alert"].includes((row.severity || "").toLowerCase()) ? "bg-rose-500/20 text-rose-300" : ["medium", "warning"].includes((row.severity || "").toLowerCase()) ? "bg-amber-500/20 text-amber-200" : "bg-emerald-500/15 text-emerald-300")}>{row.severity || "—"}</span></td><td className="px-3 py-2 font-mono">{row.ip_address || "—"}</td><td className="px-3 py-2">{row.username || "—"}</td><td className="whitespace-nowrap px-3 py-2"><button type="button" aria-label={`View log ${row.id}`} title="View details" onClick={() => setSelectedLog(row)} className="rounded p-1 text-cyan-300 hover:bg-cyan-500/10"><Eye size={15} /></button><button type="button" aria-label={`Copy log ${row.id}`} title="Copy raw event" onClick={() => void copyLog(row)} className="rounded p-1 text-cyan-300 hover:bg-cyan-500/10"><Copy size={14} /></button><button type="button" aria-label={`Download log ${row.id}`} title="Download log JSON" onClick={() => downloadLog(row)} className="rounded p-1 text-cyan-300 hover:bg-cyan-500/10"><FileDown size={14} /></button></td></tr>)}
              {!logs.length && <tr><td colSpan={8} className="px-3 py-10 text-center text-slate-500">{loading ? "Loading logs…" : "No logs match these filters."}</td></tr>}
            </tbody>
          </table>
        </div>
        <div className="flex items-center justify-between border-t border-slate-700/70 px-3 py-2 text-xs text-slate-400">
          <span>{total.toLocaleString()} log(s) · Page {page} of {pages}</span>
          <div className="flex gap-2"><Button type="button" size="sm" variant="outline" disabled={page <= 1 || loading} onClick={() => setPage((value) => value - 1)}>Previous</Button><Button type="button" size="sm" variant="outline" disabled={page >= pages || loading} onClick={() => setPage((value) => value + 1)}>Next</Button><Button type="button" size="sm" variant="ghost" disabled={refreshing} onClick={() => setRevision((value) => value + 1)}><RefreshCw size={14} className={refreshing ? "animate-spin" : ""} /></Button></div>
        </div>
      </section>

      <section className={cn(PANEL, "overflow-hidden")}>
        <div className="flex items-center gap-2 border-b border-slate-700/70 px-4 py-3"><Clock3 size={16} className="text-cyan-300" /><h2 className="font-semibold">Processing History</h2></div>
        <div className="grid gap-2 p-3">
          {uploads.filter((item) => item.status === "failed" || item.status === "processing" || item.status === "queued").slice(0, 5).map((item) => <div key={item.id} className="grid gap-1 rounded-lg border border-slate-700/70 bg-slate-900/45 p-3 text-xs sm:grid-cols-[1fr_1fr_2fr_auto] sm:items-center"><span>{formatDate(item.created_at)}</span><span className="font-mono">{item.filename || `Upload ${item.id}`}</span><span className="text-slate-400">{item.error_message || `${item.logs_parsed} logs parsed · ${item.logs_failed} failed`}</span><span className={item.status === "failed" ? "text-rose-300" : "text-amber-300"}>{item.status}</span><Button type="button" size="sm" variant="ghost" disabled={deletingId === item.id || item.status === "processing" || item.status === "queued"} onClick={() => void deleteUpload(item)} title="Remove failed upload record">{deletingId === item.id ? <Loader2 size={14} className="animate-spin" /> : <X size={14} />}</Button></div>)}
          {!uploads.some((item) => item.status === "failed" || item.status === "processing" || item.status === "queued") && <p className="px-1 py-2 text-xs text-slate-500">No processing errors.</p>}
        </div>
      </section>

      {selectedLog && <div className="fixed inset-0 z-50 flex justify-end bg-black/55" onMouseDown={(event) => { if (event.target === event.currentTarget) setSelectedLog(null); }}>
        <aside role="dialog" aria-modal="true" aria-labelledby="log-details-heading" className="h-full w-full max-w-md overflow-y-auto border-l border-slate-700 bg-[#101b2a] p-5 shadow-2xl">
          <div className="mb-5 flex items-center justify-between"><h2 id="log-details-heading" className="text-lg font-semibold">Log Details</h2><button type="button" aria-label="Close log details" onClick={() => setSelectedLog(null)} className="rounded p-1 text-slate-400 hover:bg-slate-800"><X size={18} /></button></div>
          <dl className="grid grid-cols-[130px_1fr] gap-x-3 gap-y-3 text-xs"><dt className="text-slate-400">Log ID</dt><dd>{selectedLog.id}</dd><dt className="text-slate-400">Timestamp</dt><dd>{formatDate(selectedLog.timestamp || selectedLog.created_at)}</dd><dt className="text-slate-400">Log Source</dt><dd>{selectedLog.source || selectedLog.source_file || "—"}</dd><dt className="text-slate-400">Event Type</dt><dd>{selectedLog.event_type || "—"}</dd><dt className="text-slate-400">Severity</dt><dd>{selectedLog.severity || "—"}</dd><dt className="text-slate-400">Source IP Address</dt><dd>{selectedLog.ip_address || "—"}</dd><dt className="text-slate-400">Username</dt><dd>{selectedLog.username || "—"}</dd><dt className="text-slate-400">Device</dt><dd>{selectedLog.device || "—"}</dd><dt className="text-slate-400">Platform</dt><dd>{selectedLog.platform || "—"}</dd></dl>
          <h3 className="mb-2 mt-6 text-xs font-semibold text-slate-300">Raw Event</h3><pre className="whitespace-pre-wrap break-words rounded-lg border border-slate-700 bg-slate-950 p-3 text-xs text-slate-300">{selectedLog.raw_log || "No raw event was stored."}</pre>
        </aside>
      </div>}
    </div>
  );
}
