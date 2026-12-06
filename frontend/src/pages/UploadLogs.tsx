import { useEffect, useRef, useState, type DragEvent } from "react";
import { useCallback } from "react";
import { Link, useLocation } from "react-router-dom";
import axios from "axios";
import { CheckCircle2, FileText, Loader2, RefreshCw, ServerCrash, Trash2, UploadCloud, XCircle } from "lucide-react";
import { api, getErrorMessage } from "@/lib/api";
import type { UploadHistoryItem, UploadResult } from "@/types";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import { clearQueryCache } from "@/lib/queryCache";
import { useAuth } from "@/context/AuthContext";
import AdminLogManagement from "@/components/logs/AdminLogManagement";

const ALLOWED = [".log", ".txt", ".csv", ".json"];
const MAX_UPLOAD_BATCH = 20;

export default function UploadLogs() {
  const { user } = useAuth();
  return user?.role === "admin" ? <AdminLogManagement /> : <UserUploadLogs />;
}

function UserUploadLogs() {
  const { hash } = useLocation();
  const inputRef = useRef<HTMLInputElement>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [results, setResults] = useState<UploadResult[]>([]);
  const [error, setError] = useState("");
  const [failureAlert, setFailureAlert] = useState("");
  const [uploadHistory, setUploadHistory] = useState<UploadHistoryItem[]>([]);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [historyError, setHistoryError] = useState("");
  const [deletingUploadId, setDeletingUploadId] = useState<number | null>(null);
  const [deletingAll, setDeletingAll] = useState(false);
  const [deleteAllConfirmOpen, setDeleteAllConfirmOpen] = useState(false);

  useEffect(() => {
    if (hash === "#uploaded-files") {
      document.getElementById("uploaded-files")?.scrollIntoView?.({ block: "start" });
    }
  }, [hash]);

  const loadUploadHistory = useCallback(async (showLoader = true) => {
    if (showLoader) setHistoryLoading(true);
    try {
      const response = await api.get<UploadHistoryItem[]>("/logs/uploads");
      setUploadHistory(response.data);
      setResults((current) => current.map((result) => {
        const saved = response.data.find((item) => item.id === result.upload_id);
        return saved ? {
          ...result,
          status: saved.status,
          message: saved.error_message || result.message,
          logs_parsed: saved.logs_parsed,
          logs_failed: saved.logs_failed,
          alerts_created: saved.alerts_created,
        } : result;
      }));
      setHistoryError("");
    } catch (err) {
      setHistoryError(getErrorMessage(err, "Could not load uploaded files."));
    } finally {
      if (showLoader) setHistoryLoading(false);
    }
  }, []);

  useEffect(() => { void loadUploadHistory(); }, [loadUploadHistory]);
  useEffect(() => {
    if (!uploadHistory.some((item) => item.status === "queued" || item.status === "processing")) return;
    const timer = window.setInterval(() => { void loadUploadHistory(false); }, 1500);
    return () => window.clearInterval(timer);
  }, [uploadHistory, loadUploadHistory]);

  useEffect(() => {
    if (!uploading) return;
    setElapsed(0);
    const id = window.setInterval(() => setElapsed((seconds) => seconds + 1), 1000);
    return () => window.clearInterval(id);
  }, [uploading]);

  const addFiles = (selectedFiles: FileList | File[] | null) => {
    if (!selectedFiles?.length) return;
    const accepted: File[] = [];
    const rejected: string[] = [];
    for (const file of Array.from(selectedFiles)) {
      if (ALLOWED.some((extension) => file.name.toLowerCase().endsWith(extension))) accepted.push(file);
      else rejected.push(file.name);
    }
    setFiles((current) => {
      const next = [...current];
      for (const file of accepted) {
        if (!next.some((item) => item.name === file.name && item.size === file.size && item.lastModified === file.lastModified)) next.push(file);
      }
      return next;
    });
    setResults([]);
    setFailureAlert("");
    setError(rejected.length ? `Unsupported file type: ${rejected.join(", ")}. Use ${ALLOWED.join(", ")}.` : "");
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    if (!uploading) addFiles(event.dataTransfer.files);
  };

  const upload = async () => {
    if (!files.length || uploading) return;
    setUploading(true);
    setError("");
    setFailureAlert("");
    setResults([]);
    setUploadProgress(0);
    const succeeded: UploadResult[] = [];
    const failedFiles: File[] = [];
    const failureMessages: string[] = [];
    const serverFailureMessages: string[] = [];
    const queue = [...files];
    try {
      for (let start = 0; start < queue.length; start += MAX_UPLOAD_BATCH) {
        const batch = queue.slice(start, start + MAX_UPLOAD_BATCH);
        const formData = new FormData();
        for (const file of batch) formData.append("files", file);
        try {
          const { data } = await api.post<{ file_results: UploadResult[] }>("/logs/upload/batch", formData);
          data.file_results.forEach((result, index) => {
            if (result.status !== "failed") {
              succeeded.push(result);
              return;
            }
            failedFiles.push(batch[index]);
            failureMessages.push(`${result.filename}: ${result.message}`);
          });
          setResults([...succeeded]);
        } catch (err) {
          const message = getErrorMessage(err, "Upload failed.");
          failedFiles.push(...batch);
          if (!axios.isAxiosError(err) || !err.response || err.response.status >= 500) {
            serverFailureMessages.push(message);
          } else {
            failureMessages.push(message);
          }
        } finally {
          setUploadProgress((count) => count + batch.length);
        }
      }
      if (succeeded.length) {
        clearQueryCache();
        void loadUploadHistory(false);
      }
      setFiles(failedFiles);
      if (inputRef.current) inputRef.current.value = "";
      if (serverFailureMessages.length) {
        setFailureAlert(serverFailureMessages.join("\n"));
      } else if (failureMessages.length) {
        setError(`Some files could not be uploaded. ${failureMessages.join(" ")}`);
      }
    } finally {
      setUploading(false);
    }
  };

  const total = (field: "logs_parsed" | "logs_failed" | "alerts_created") =>
    results.reduce((sum, result) => sum + result[field], 0);
  const duplicateResults = results.filter((result) => result.status === "duplicate");

  const deleteUpload = async (item: UploadHistoryItem) => {
    const filename = item.filename || "this upload";
    if (!window.confirm(`Delete ${filename} and all logs and alerts generated from it? This cannot be undone.`)) return;
    setDeletingUploadId(item.id);
    setHistoryError("");
    const previousHistory = uploadHistory;
    const previousResults = results;
    setUploadHistory((current) => current.filter((upload) => upload.id !== item.id));
    setResults((current) => current.filter((result) => result.upload_id !== item.id));
    try {
      await api.delete(`/logs/uploads/${item.id}`);
      clearQueryCache();
    } catch (err) {
      setUploadHistory(previousHistory);
      setResults(previousResults);
      setHistoryError(getErrorMessage(err, `Could not delete ${filename}.`));
    } finally {
      setDeletingUploadId(null);
    }
  };

  const deleteAllUploads = async () => {
    const deletableUploads = uploadHistory.filter((item) => item.status !== "queued" && item.status !== "processing");
    if (deletableUploads.length === 0 || deletingAll) return;
    setDeletingAll(true);
    setHistoryError("");
    const previousResults = results;
    const deletingIds = new Set(deletableUploads.map((item) => item.id));
    setUploadHistory((current) => current.filter((item) => !deletingIds.has(item.id)));
    setResults((current) => current.filter((result) => !deletingIds.has(result.upload_id)));

    const outcomes = await Promise.allSettled(deletableUploads.map(async (item) => {
      await api.delete(`/logs/uploads/${item.id}`);
    }));
    const failedIds = new Set<number>();
    const failures: string[] = [];
    outcomes.forEach((outcome, index) => {
      if (outcome.status === "rejected") {
        failedIds.add(deletableUploads[index].id);
        failures.push(deletableUploads[index].filename || "An uploaded file");
      }
    });
    if (deletableUploads.length > failedIds.size) clearQueryCache();
    if (failures.length > 0) {
      const failedUploads = deletableUploads.filter((item) => failedIds.has(item.id));
      setUploadHistory((current) => {
        const currentIds = new Set(current.map((item) => item.id));
        return [...failedUploads.filter((item) => !currentIds.has(item.id)), ...current];
      });
      setResults((current) => [
        ...previousResults.filter((result) => failedIds.has(result.upload_id)),
        ...current,
      ]);
      setHistoryError(`Could not start deletion for ${failures.length} file(s): ${failures.join(", ")}.`);
    }
    setDeletingAll(false);
  };

  const deletableUploadCount = uploadHistory.filter((item) => item.status !== "queued" && item.status !== "processing").length;
  const inProgressUploadCount = uploadHistory.length - deletableUploadCount;

  return (
    <div className="space-y-6">
      <div>
        <p className="text-[11px] font-semibold uppercase tracking-widest text-muted-foreground">Ingestion</p>
        <h1 className="text-2xl font-bold tracking-tight">Upload Logs</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Linux, Windows, Apache, Nginx and firewall logs in {ALLOWED.join(" · ")} format.
        </p>
      </div>

      <div className="grid w-full gap-5">
        <Card className="overflow-hidden border-primary/25 bg-card/95 shadow-xl">
          <CardHeader className="flex flex-row items-center justify-between gap-4 border-b border-border/70 px-5 py-4">
            <div>
              <CardTitle className="text-base">Upload log file</CardTitle>
              <CardDescription>Choose a supported log file to begin processing.</CardDescription>
            </div>
            <span className="shrink-0 rounded-lg border border-border bg-background px-3 py-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">CSV · LOG · TXT · JSON</span>
          </CardHeader>
          <CardContent className="p-4 sm:p-5">
        <div
          onDragOver={(event) => { event.preventDefault(); if (!uploading) setDragging(true); }}
          onDragLeave={() => setDragging(false)}
          onDrop={onDrop}
          onClick={() => { if (!uploading) inputRef.current?.click(); }}
          className={cn(
            "flex min-h-32 cursor-pointer items-center gap-4 rounded-xl border border-dashed px-5 py-6 text-left transition-colors sm:px-7",
            dragging ? "border-primary bg-primary/10" : "border-primary/40 bg-primary/[0.035] hover:border-primary/70 hover:bg-primary/[0.07]",
            uploading && "pointer-events-none opacity-60"
          )}
        >
          <input
            ref={inputRef}
            type="file"
            accept={ALLOWED.join(",")}
            multiple
            hidden
            disabled={uploading}
            onChange={(event) => { addFiles(event.target.files); event.currentTarget.value = ""; }}
          />
          <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl border border-primary/25 bg-primary/10 text-primary">
            <UploadCloud size={22} />
          </div>
          <div className="min-w-0 flex-1">
            <p className="font-semibold">Drag and drop your log files</p>
            <p className="mt-1 text-sm text-muted-foreground">Select files from your device or drop them here</p>
            {files.length > 0 && <p className="mt-2 truncate text-xs font-medium text-primary">{files.length} selected · {files.map((file) => file.name).join(", ")}</p>}
          </div>
          <Button type="button" variant="outline" className="shrink-0" disabled={uploading} onClick={(event) => { event.stopPropagation(); inputRef.current?.click(); }}>
            Browse files
          </Button>
        </div>

        {files.length > 0 && (
          <section aria-label="Files selected for upload" className="space-y-2">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold">Selected files</h2>
              <span className="text-xs text-muted-foreground">{files.length} file{files.length === 1 ? "" : "s"}</span>
            </div>
            <ul className="divide-y divide-border rounded-xl border border-border bg-card/80">
              {files.map((file, index) => (
                <li key={`${file.name}-${file.size}-${file.lastModified}`} className="flex min-w-0 items-center gap-3 px-4 py-3">
                  <FileText size={17} className="shrink-0 text-primary" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">{file.name}</p>
                    <p className="text-xs text-muted-foreground">{(file.size / 1024).toFixed(1)} KB</p>
                  </div>
                  <Button type="button" variant="ghost" size="icon" aria-label={`Remove ${file.name}`} disabled={uploading}
                    onClick={(event) => { event.stopPropagation(); setFiles((current) => current.filter((_, fileIndex) => fileIndex !== index)); }}>
                    <Trash2 size={16} />
                  </Button>
                </li>
              ))}
            </ul>
          </section>
        )}

        {error && (
          <div role="alert" className="flex items-center gap-2 rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2.5 text-sm text-red-600 dark:text-red-400">
            <XCircle size={16} /><span>{error}</span>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-end gap-4 border-t border-border/70 pt-4">
          <Button variant="gradient" onClick={() => void upload()} disabled={!files.length || uploading}>
            {uploading ? <><Loader2 size={16} className="animate-spin" />Uploading {uploadProgress}/{files.length}…</> : <><UploadCloud size={16} />Upload</>}
          </Button>
          {uploading && <span role="status" className="font-mono text-sm text-muted-foreground">{elapsed}s — transferring files</span>}
        </div>

        {results.length > 0 && (
          <Card className="gradient-border">
            <CardHeader>
              <CardTitle className={cn("flex items-center gap-2", results.some((result) => result.status === "failed") ? "text-red-400" : results.some((result) => result.status === "queued" || result.status === "processing") ? "text-primary" : "text-green-500")}>
                {results.some((result) => result.status === "queued" || result.status === "processing") ? <Loader2 size={18} className="animate-spin" /> : results.some((result) => result.status === "failed") ? <XCircle size={18} /> : <CheckCircle2 size={18} />}
                {results.some((result) => result.status === "queued" || result.status === "processing") ? "Upload received · processing in background" : results.some((result) => result.status === "failed") ? "Upload processing failed" : duplicateResults.length ? "Upload results" : results.length === 1 ? "Log analysed successfully" : `${results.length} logs analysed successfully`}
              </CardTitle>
              <CardDescription>{results.map((result) => result.filename).join(" · ")}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                {[
                  { label: "Logs parsed", value: total("logs_parsed") },
                  { label: "Failed lines", value: total("logs_failed") },
                  { label: "Alerts created", value: total("alerts_created") },
                ].map((stat) => (
                  <div key={stat.label} className="rounded-lg border bg-muted/40 p-3">
                    <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">{stat.label}</p>
                    <p className="mt-1 text-2xl font-bold">{stat.value.toLocaleString()}</p>
                  </div>
                ))}
              </div>
              {results.some((result) => result.status === "queued" || result.status === "processing") && <p role="status" className="text-sm text-muted-foreground">Analysis is running on the server. You can continue to Alerts; results will appear as processing completes.</p>}
              {results.some((result) => result.status === "failed") && <p role="alert" className="text-sm text-red-400">{results.filter((result) => result.status === "failed").map((result) => result.message).join(" ")}</p>}
              {duplicateResults.map((result, index) => <p key={`${result.filename}-${index}`} role="status" className="text-sm text-muted-foreground">{result.filename} · {result.message}</p>)}
              <Link to="/alerts"><Button variant="outline">View alerts</Button></Link>
            </CardContent>
          </Card>
        )}

          </CardContent>
        </Card>

        <Card id="uploaded-files" className="scroll-mt-16 overflow-hidden border-border bg-card/95">
          <CardHeader className="flex flex-row items-center justify-between gap-4 border-b border-border/70 px-5 py-4">
            <div>
              <CardTitle className="text-base">Uploaded files</CardTitle>
              <CardDescription>Your upload history is saved and stays available while you review alerts.</CardDescription>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={historyLoading || deletingAll || deletableUploadCount === 0}
                onClick={() => setDeleteAllConfirmOpen(true)}
                className="border-rose-500/30 bg-rose-500/10 text-rose-700 hover:border-rose-500/45 hover:bg-rose-500/15 hover:text-rose-800 dark:text-rose-300 dark:hover:text-rose-200"
              >
                {deletingAll ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />}
                Delete all files
              </Button>
              <Button type="button" variant="outline" size="sm" disabled={historyLoading} onClick={() => void loadUploadHistory()}>
                <RefreshCw size={14} className={historyLoading ? "animate-spin" : ""} />Refresh
              </Button>
            </div>
          </CardHeader>
          <CardContent className="p-0">
            {historyError ? (
              <p role="alert" className="m-4 rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-400">{historyError}</p>
            ) : historyLoading && uploadHistory.length === 0 ? (
              <p role="status" className="p-10 text-center text-sm text-muted-foreground">Loading uploaded files…</p>
            ) : uploadHistory.length === 0 ? (
              <div className="p-10 text-center text-sm text-muted-foreground"><FileText className="mx-auto mb-2 text-primary/70" size={22} />No files uploaded yet.</div>
            ) : (
              <ul className="divide-y divide-border">
                {uploadHistory.map((item) => (
                  <li key={item.id} className="flex flex-wrap items-center gap-3 px-5 py-3.5">
                    <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary"><FileText size={17} /></span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium">{item.filename || "uploaded-log"}</span>
                      <span className="mt-0.5 block text-xs text-muted-foreground">{new Date(item.created_at).toLocaleString()}</span>
                    </span>
                    <span className="text-xs text-muted-foreground">{item.logs_parsed.toLocaleString()} logs</span>
                    <span className="rounded-full border border-primary/25 bg-primary/10 px-2.5 py-1 text-xs font-medium text-primary">{item.alerts_created.toLocaleString()} alerts</span>
                    <span title={item.error_message || undefined} className={cn("rounded-full border px-2.5 py-1 text-xs font-medium capitalize", item.status === "completed" ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-400" : item.status === "failed" ? "border-red-500/25 bg-red-500/10 text-red-400" : "border-amber-500/25 bg-amber-500/10 text-amber-300")}>{item.status}</span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label={`Delete ${item.filename || "uploaded file"}`}
                      title={item.status === "queued" || item.status === "processing" ? "Available after processing finishes" : "Delete upload and generated logs and alerts"}
                      disabled={deletingUploadId === item.id || item.status === "queued" || item.status === "processing"}
                      onClick={() => void deleteUpload(item)}
                      className="text-muted-foreground hover:bg-red-500/10 hover:text-red-400 disabled:opacity-40"
                    >
                      {deletingUploadId === item.id ? <Loader2 size={16} className="animate-spin" /> : <Trash2 size={16} />}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      </div>
      {deleteAllConfirmOpen && (
        <div className="fixed inset-0 z-[90] grid place-items-center bg-black/65 p-5 backdrop-blur-sm" onMouseDown={(event) => { if (event.target === event.currentTarget) setDeleteAllConfirmOpen(false); }}>
          <section role="alertdialog" aria-modal="true" aria-labelledby="delete-all-title" aria-describedby="delete-all-description" className="w-full max-w-md rounded-2xl border border-rose-500/30 bg-card p-6 text-card-foreground shadow-2xl">
            <div className="mb-4 flex h-11 w-11 items-center justify-center rounded-xl border border-rose-500/30 bg-rose-500/10 text-rose-600 dark:text-rose-300"><Trash2 size={20} /></div>
            <h2 id="delete-all-title" className="text-lg font-semibold">Delete all uploaded files?</h2>
            <p id="delete-all-description" className="mt-2 text-sm text-muted-foreground">
              This will delete {deletableUploadCount} file(s), along with their logs and alerts. This cannot be undone.
              {inProgressUploadCount > 0 && ` ${inProgressUploadCount} file(s) still processing will be kept.`}
            </p>
            <div className="mt-6 flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={() => setDeleteAllConfirmOpen(false)}>No, keep files</Button>
              <Button
                type="button"
                disabled={deletingAll || deletableUploadCount === 0}
                onClick={() => { setDeleteAllConfirmOpen(false); void deleteAllUploads(); }}
                className="border border-rose-500/30 bg-rose-600 text-white hover:bg-rose-700"
              >
                Yes, delete all
              </Button>
            </div>
          </section>
        </div>
      )}
      {failureAlert && (
        <div className="fixed inset-0 z-[100] grid place-items-center bg-black/65 p-5 backdrop-blur-sm" onClick={() => setFailureAlert("")}>
          <button
            type="button"
            role="alert"
            aria-label="Server error. Click to dismiss."
            onClick={() => setFailureAlert("")}
            className="group relative w-full max-w-lg cursor-pointer overflow-hidden rounded-2xl border border-rose-400/60 bg-[#100b18]/95 p-6 text-left text-white shadow-[0_0_45px_rgba(168,85,247,0.35)] outline-none transition hover:scale-[1.02] focus-visible:ring-2 focus-visible:ring-purple-400"
          >
            <span className="pointer-events-none absolute inset-0 animate-pulse bg-gradient-to-br from-rose-500/10 via-transparent to-purple-500/20" />
            <span className="relative flex items-start gap-4">
              <span className="flex h-12 w-12 shrink-0 animate-pulse items-center justify-center rounded-xl border border-rose-400/40 bg-rose-500/15 text-rose-300 shadow-[0_0_24px_rgba(244,63,94,0.3)]">
                <ServerCrash size={25} />
              </span>
              <span className="min-w-0 flex-1">
                <strong className="block text-lg font-semibold text-rose-200">Server error</strong>
                <span className="mt-1 block whitespace-pre-line break-words text-sm text-white/75">{failureAlert}</span>
                <span className="mt-4 block text-xs text-purple-300 group-hover:text-purple-200">Click anywhere on this alert to dismiss</span>
              </span>
              <XCircle size={18} className="shrink-0 text-white/50 transition group-hover:text-white" />
            </span>
          </button>
        </div>
      )}
    </div>
  );
}
