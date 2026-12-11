import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, Copy, Loader2, RefreshCw, Replace } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { UploadHistoryItem } from "@/types";
import type { Transfer, DuplicateResolution } from "@/lib/uploadQueue";

interface Props {
  transfers: Transfer[];
  history: UploadHistoryItem[];
  onResolve: (items: Transfer[], action: DuplicateResolution) => Promise<void>;
}

function bytes(value: number) {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

export default function DuplicateFilesDialog({ transfers, history, onResolve }: Props) {
  const [open, setOpen] = useState(false);
  const [confirmOverwrite, setConfirmOverwrite] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [dismissed, setDismissed] = useState<Set<string>>(new Set());
  const duplicates = useMemo(() => transfers.filter((item) => item.result?.status === "duplicate" && item.file && item.result.upload_id), [transfers]);
  const statusOf = (item: Transfer) => item.result?.duplicate_upload?.status ?? history.find((entry) => entry.id === item.result?.upload_id)?.status ?? "duplicate";

  useEffect(() => {
    if (duplicates.some((item) => !dismissed.has(item.id))) setOpen(true);
  }, [duplicates, dismissed]);

  const close = () => {
    setDismissed((current) => new Set([...current, ...duplicates.map((item) => item.id)]));
    setConfirmOverwrite(false); setError(""); setOpen(false);
  };
  const run = async (action: DuplicateResolution) => {
    setBusy(true); setError("");
    try {
      await onResolve(duplicates, action);
      setConfirmOverwrite(false);
      setOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "The duplicate action could not be completed.");
    } finally { setBusy(false); }
  };

  if (!duplicates.length) return null;
  if (!open) return <Button type="button" variant="outline" onClick={() => setOpen(true)} className="fixed bottom-4 right-4 z-[80] border-amber-400/30 bg-[#171b22] text-amber-200 shadow-xl hover:bg-[#252d39]">Review duplicate files ({duplicates.length})</Button>;
  return <div className="fixed inset-0 z-[100] grid place-items-center overflow-y-auto bg-black/70 p-4 backdrop-blur-sm" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) close(); }}>
    <section role="alertdialog" aria-modal="true" aria-labelledby="duplicate-files-title" aria-describedby="duplicate-files-description" className="my-6 w-full max-w-3xl overflow-hidden rounded-2xl border border-slate-600/70 bg-[#171b22] text-slate-100 shadow-2xl">
      <header className="flex items-start gap-3 border-b border-white/10 px-5 py-4 sm:px-6">
        <span className="mt-0.5 grid h-10 w-10 shrink-0 place-items-center rounded-xl border border-amber-400/25 bg-amber-400/10 text-amber-300"><Copy size={18} /></span>
        <div className="min-w-0 flex-1"><h2 id="duplicate-files-title" className="text-lg font-semibold">Duplicate Files Detected</h2><p id="duplicate-files-description" className="mt-1 text-sm text-slate-400">These files match uploads already in your workspace. Choose how to handle the {duplicates.length === 1 ? "file" : "files"}.</p></div>
        <button type="button" aria-label="Cancel" onClick={close} className="rounded-md p-1.5 text-slate-400 hover:bg-white/5 hover:text-white">×</button>
      </header>
      <div className="max-h-[48vh] overflow-auto px-5 py-4 sm:px-6">
        <div className="overflow-hidden rounded-lg border border-white/10">
          <table className="w-full min-w-[600px] text-left text-xs">
            <thead className="bg-white/[.04] text-[10px] uppercase tracking-wide text-slate-400"><tr><th className="px-3 py-2.5">Filename</th><th className="px-3 py-2.5">File size</th><th className="px-3 py-2.5">Previous upload</th><th className="px-3 py-2.5">Status</th></tr></thead>
            <tbody>{duplicates.map((item) => {
              const prior = history.find((entry) => entry.id === item.result?.upload_id);
              const metadata = item.result?.duplicate_upload;
              const status = metadata?.status ?? prior?.status ?? "duplicate";
              return <tr key={item.id} className="border-t border-white/10"><td className="max-w-[260px] truncate px-3 py-3 font-medium" title={item.filename}>{item.filename}</td><td className="px-3 py-3 text-slate-300">{bytes(item.size)}</td><td className="px-3 py-3 text-slate-300">{metadata?.created_at || prior?.created_at ? new Date(metadata?.created_at ?? prior!.created_at).toLocaleString() : "Timestamp unavailable"}</td><td className="px-3 py-3"><span className={cn("rounded-full border px-2 py-1 text-[10px] capitalize", status === "completed" ? "border-emerald-400/25 bg-emerald-400/10 text-emerald-300" : status === "failed" ? "border-red-400/25 bg-red-400/10 text-red-300" : "border-amber-400/25 bg-amber-400/10 text-amber-200")}>{status === "completed" ? "Duplicate · completed" : `Duplicate · ${status}`}</span></td></tr>;
            })}</tbody>
          </table>
        </div>
        {error && <p role="alert" className="mt-3 rounded-md border border-red-400/25 bg-red-400/10 px-3 py-2 text-xs text-red-300">{error}</p>}
        {confirmOverwrite && <div role="alert" className="mt-4 flex gap-3 rounded-lg border border-red-400/25 bg-red-400/[.07] p-3 text-xs text-red-100"><AlertTriangle size={16} className="mt-0.5 shrink-0 text-red-300" /><p>Overwrite will replace the selected previous upload and remove only records produced by it. Shared graph entities and audit history are retained. This cannot be undone.</p></div>}
      </div>
      <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-white/10 bg-white/[.02] px-5 py-4 sm:px-6">
        {confirmOverwrite ? <><Button type="button" variant="outline" disabled={busy} onClick={() => setConfirmOverwrite(false)}>Back</Button><div className="flex flex-wrap justify-end gap-2"><Button type="button" variant="outline" disabled={busy} onClick={close}>Cancel</Button><Button type="button" variant="destructive" disabled={busy || duplicates.some((item) => ["queued", "processing"].includes(statusOf(item)))} onClick={() => void run("overwrite")}>{busy && <Loader2 size={14} className="animate-spin" />}Confirm Overwrite</Button></div></> : <><Button type="button" variant="outline" disabled={busy} onClick={close}>Cancel</Button><div className="flex flex-wrap justify-end gap-2"><Button type="button" variant="outline" disabled={busy || duplicates.some((item) => statusOf(item) !== "completed")} onClick={() => void run("reprocess")}><RefreshCw size={14} />Reprocess Existing Upload</Button><Button type="button" variant="outline" disabled={busy || duplicates.some((item) => ["queued", "processing"].includes(statusOf(item)))} onClick={() => setConfirmOverwrite(true)}><Replace size={14} />Overwrite</Button><Button type="button" variant="gradient" disabled={busy} onClick={() => void run("skip")}>{busy ? <Loader2 size={14} className="animate-spin" /> : null}Skip Duplicates <span className="rounded border border-white/20 px-1 py-0.5 text-[9px]">DEFAULT</span></Button></div></>}
      </footer>
    </section>
  </div>;
}
