import type { Transfer } from "@/lib/uploadQueue";
import type { UploadHistoryItem } from "@/types";
import { removeFailedUpload, retryUpload } from "@/lib/uploadQueue";

export default function UploadTransferList({ transfers, history }: {
  transfers: Transfer[];
  history: UploadHistoryItem[];
}) {
  if (!transfers.length) return null;
  const byId = new Map(history.map((item) => [item.id, item]));
  return (
    <section aria-label="Upload progress" className="min-w-0 rounded-2xl border border-border bg-card p-4">
      <h2 className="mb-3 text-sm font-semibold">Upload progress</h2>
      <ul className="max-h-80 divide-y divide-border overflow-y-auto">
        {transfers.map((item) => {
          const saved = item.result && byId.get(item.result.upload_id);
          const status = saved?.status ?? item.serverStatus ?? item.result?.status ?? item.state;
          const message = saved?.error_message ?? (status === "failed" || status === "duplicate" || status === "queued" || status === "uploading" ? item.message : undefined);
          return (
            <li key={item.id} className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1 py-2 text-sm">
              <div className="min-w-0">
                <p className="truncate font-medium" title={item.filename}>{item.filename}</p>
                <p className="text-xs text-muted-foreground">{(item.size / 1024).toLocaleString(undefined, { maximumFractionDigits: 1 })} KiB</p>
              </div>
              <span className={`self-start rounded-full px-2 py-1 text-xs capitalize ${status === "failed" ? "bg-rose-500/15 text-rose-300" : status === "completed" ? "bg-emerald-500/15 text-emerald-300" : "bg-primary/15 text-foreground"}`}>
                {status === "duplicate" ? "Already uploaded" : status}
              </span>
              {status === "uploading" && item.progress !== undefined && <span className="col-span-2 text-xs text-muted-foreground">Batch transfer {item.progress}%</span>}
              {message && <p className="col-span-2 text-xs text-muted-foreground [overflow-wrap:anywhere]">{message}</p>}
              {status === "failed" && item.file && <div className="col-span-2 flex gap-3 text-xs text-primary">
                <button type="button" onClick={() => void retryUpload(item.id)} aria-label={`Retry ${item.filename}`}>Retry</button>
                <button type="button" onClick={() => removeFailedUpload(item.id)} aria-label={`Remove failed transfer ${item.filename}`}>Remove</button>
              </div>}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
