import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CheckCircle2, CircleX, Loader2, TriangleAlert, X } from "lucide-react";
import { api } from "@/lib/api";
import { useUploadQueue } from "@/lib/uploadQueue";

export type OperationState = "processing" | "success" | "warning" | "failure";
export type StepState = "pending" | "processing" | "retrying" | "complete" | "failed" | "not_required";
export type OperationStep = { label: string; status: StepState; detail?: string | null };
export type OperationNotice = {
  id: string;
  title: string;
  message: string;
  status: OperationState;
  steps?: OperationStep[];
  monitorPath?: string;
  monitorPaths?: string[];
  createdAt: number;
  dismissed?: boolean;
};

type NoticeInput = Omit<OperationNotice, "createdAt" | "dismissed">;
type OperationContextValue = {
  active: OperationNotice | null;
  notify: (notice: NoticeInput) => void;
  update: (id: string, next: Partial<Pick<OperationNotice, "title" | "message" | "status" | "steps" | "monitorPath" | "monitorPaths">>) => void;
  close: () => void;
  dismiss: () => void;
  continueInBackground: () => void;
};

const empty: OperationContextValue = {
  active: null, notify: () => undefined, update: () => undefined,
  close: () => undefined, dismiss: () => undefined, continueInBackground: () => undefined,
};
const Context = createContext<OperationContextValue>(empty);
const terminal = (status: OperationState) => status === "success" || status === "failure";

function normalizeStageStatus(value: unknown): StepState {
  return value === "pending" || value === "processing" || value === "retrying" || value === "complete" || value === "failed" || value === "not_required"
    ? value : "pending";
}

export function OperationNotificationProvider({ children }: { children: ReactNode }) {
  const transfers = useUploadQueue();
  const [notices, setNotices] = useState<Record<string, OperationNotice>>({});
  const noticesRef = useRef(notices);
  const [activeId, setActiveId] = useState<string | null>(null);
  const queue = useRef<string[]>([]);
  const transferRevision = useRef(new Map<string, string>());
  noticesRef.current = notices;

  const notify = useCallback((input: NoticeInput) => {
    setNotices((current) => {
      const existing = current[input.id];
      const next = { ...existing, ...input, createdAt: existing?.createdAt ?? Date.now(), dismissed: existing?.dismissed ?? false };
      const same = existing && existing.title === next.title && existing.message === next.message &&
        existing.status === next.status && existing.monitorPath === next.monitorPath &&
        JSON.stringify(existing.monitorPaths) === JSON.stringify(next.monitorPaths) &&
        JSON.stringify(existing.steps) === JSON.stringify(next.steps);
      if (same) return current;
      return { ...current, [input.id]: next };
    });
    const old = noticesRef.current[input.id];
    if (old?.dismissed) return;
    setActiveId((active) => {
      if (!active || active === input.id) return input.id;
      if (!queue.current.includes(input.id)) queue.current.push(input.id);
      return active;
    });
  }, []);

  const update = useCallback((id: string, next: Partial<Pick<OperationNotice, "title" | "message" | "status" | "steps" | "monitorPath" | "monitorPaths">>) => {
    setNotices((current) => current[id] ? { ...current, [id]: { ...current[id], ...next } } : current);
  }, []);

  const hideActive = useCallback((dismissed: boolean) => {
    setNotices((current) => {
      if (!activeId || !current[activeId]) return current;
      return { ...current, [activeId]: { ...current[activeId], dismissed: dismissed || current[activeId].dismissed } };
    });
    queue.current = queue.current.filter((id) => id !== activeId);
    const nextId = queue.current.find((id) => noticesRef.current[id] && !noticesRef.current[id].dismissed) ?? null;
    setActiveId(nextId);
  }, [activeId]);
  const close = useCallback(() => hideActive(false), [hideActive]);
  const dismiss = useCallback(() => hideActive(true), [hideActive]);
  const continueInBackground = useCallback(() => hideActive(true), [hideActive]);

  // Upload queue state survives route changes, so the modal and server polling
  // remain session-wide even when the user dismisses the modal or navigates away.
  useEffect(() => {
    for (const transfer of transfers) {
      const uploadId = transfer.result?.upload_id;
      const id = `transfer:${transfer.id}`;
      const status = transfer.result?.status === "duplicate" ? "warning"
        : transfer.serverStatus === "failed" || transfer.state === "failed" ? "failure"
          : "processing";
      const signature = JSON.stringify([status, transfer.state, transfer.serverStatus, transfer.message, transfer.result?.logs_parsed,
        transfer.result?.logs_failed, transfer.result?.alerts_created, transfer.result?.status]);
      if (transferRevision.current.get(id) === signature) continue;
      transferRevision.current.set(id, signature);
      const duplicate = transfer.result?.status === "duplicate";
      const monitorPath = uploadId && !duplicate && status !== "failure"
        ? `/logs/uploads/${uploadId}/operation-status` : undefined;
      notify({
        id, title: duplicate ? "Duplicate upload" : status === "failure" ? "Log upload failed" : "Log upload",
        message: duplicate ? transfer.message || "This file matches an existing upload; no new data was created."
          : transfer.message || "Upload accepted; ingestion, detection, and graph synchronization are processing.",
        status, monitorPath,
        steps: uploadId && !duplicate ? [
          { label: "PostgreSQL ingestion", status: normalizeStageStatus(transfer.serverStatus === "completed" ? "complete" : transfer.serverStatus === "failed" ? "failed" : "processing") },
          { label: "Threat detection", status: normalizeStageStatus(transfer.serverStatus === "completed" ? "complete" : transfer.serverStatus === "failed" ? "failed" : "pending") },
          { label: "Graph synchronization", status: "pending" },
          { label: "Dashboard synchronization", status: "pending" },
        ] : undefined,
      });
    }
  }, [notify, transfers]);

  const monitored = useMemo(() => Object.values(notices)
    .filter((notice) => (notice.monitorPath || notice.monitorPaths?.length) && notice.status !== "success" && notice.status !== "failure")
    .map((notice) => `${notice.id}|${notice.monitorPath ?? notice.monitorPaths?.join(",")}`).sort().join(";"), [notices]);

  useEffect(() => {
    if (!monitored) return;
    let alive = true;
    let timer = 0;
    const poll = async () => {
      const targets = Object.values(noticesRef.current).filter((notice) => (notice.monitorPath || notice.monitorPaths?.length) &&
        notice.status !== "success" && notice.status !== "failure");
      await Promise.all(targets.map(async (notice) => {
        try {
          const paths = notice.monitorPaths?.length ? notice.monitorPaths : [notice.monitorPath!];
          const responses = await Promise.all(paths.map((path) => api.get<Record<string, unknown>>(path, { timeout: 8000 })));
          if (!alive) return;
          const data = responses.map((response) => response.data);
          if (data.every((item) => Array.isArray(item.steps))) {
            const item = data[0];
            const allSteps = data.flatMap((entry) => entry.steps as Array<Record<string, unknown>>);
            const normalized = allSteps.flatMap((step) => typeof step.label === "string" ? [{
              label: step.label, status: normalizeStageStatus(step.status),
              detail: typeof step.detail === "string" ? step.detail : undefined,
            }] : []);
            const statuses = data.map((entry) => entry.status);
            const status: OperationState = statuses.every((value) => value === "success") ? "success"
              : statuses.some((value) => value === "failure") ? "failure"
                : statuses.some((value) => value === "warning") ? "warning" : "processing";
            update(notice.id, { status, steps: normalized,
              message: data.find((entry) => entry.status === "failure" && typeof entry.message === "string")?.message as string
                ?? data.find((entry) => entry.status === "warning" && typeof entry.message === "string")?.message as string
                ?? (typeof item.message === "string" ? item.message : notice.message),
              monitorPath: status === "success" || status === "failure" ? undefined : notice.monitorPath });
            return;
          }
          const complete = data.every((item) => item.complete === true);
          const failed = data.some((item) => item.status === "failure");
          const stageNames = ["postgresql", "neo4j", "dashboard"] as const;
          const graphLabel = data.some((item) => item.graph_backend === "postgres") ? "Graph cleanup" : "Neo4j graph cleanup";
          const labels: Record<(typeof stageNames)[number], string> = {
            postgresql: "PostgreSQL cleanup", neo4j: graphLabel, dashboard: "Dashboard synchronization",
          };
          const steps = stageNames.flatMap((key) => {
            const states = data.map((item) => normalizeStageStatus(item[key]));
            if (states.every((state) => state === "pending")) return [];
            const status: StepState = states.includes("retrying") ? "retrying" : states.includes("failed") ? "failed"
              : states.includes("processing") ? "processing" : states.every((state) => state === "complete" || state === "not_required")
                ? "complete" : "pending";
            const details = data.map((item) => item[`${key}_detail`]).filter((detail): detail is string => typeof detail === "string");
            return [{ label: labels[key], status, detail: details[0] }];
          });
          if (data.some((item) => typeof item.complete === "boolean")) {
            const retrying = steps.some((step) => step.status === "retrying" || step.status === "failed");
            update(notice.id, { status: complete ? "success" : failed ? "failure" : retrying ? "warning" : "processing",
              steps: steps.length ? steps : notice.steps,
              message: complete ? "Deletion and cleanup completed." : failed ? "Cleanup failed; some records may remain in the graph." : retrying
                ? "Cleanup is retrying in the background; records remain hidden."
                : "Deletion was accepted; records remain hidden while cleanup runs.",
              monitorPath: complete || failed ? undefined : notice.monitorPath,
              monitorPaths: complete || failed ? undefined : notice.monitorPaths });
          }
        } catch {
          // A transient status read failure does not change the operation's backend state.
          // Keep polling without presenting a false retry/failure state.
        }
      }));
      if (alive) timer = window.setTimeout(poll, 1500);
    };
    void poll();
    return () => { alive = false; window.clearTimeout(timer); };
  }, [monitored, update]);

  const active = activeId ? notices[activeId] ?? null : null;
  const value = useMemo(() => ({ active, notify, update, close, dismiss, continueInBackground }),
    [active, notify, update, close, dismiss, continueInBackground]);
  return <Context.Provider value={value}>
    {children}
    {active && <OperationStatusModal notice={active} onClose={close} onDismiss={dismiss} onBackground={continueInBackground} />}
  </Context.Provider>;
}

export function useOperationNotifications() { return useContext(Context); }

function statusIcon(status: OperationState) {
  if (status === "processing") return <Loader2 size={24} className="animate-spin text-violet-300" aria-hidden="true" />;
  if (status === "success") return <CheckCircle2 size={25} className="text-emerald-300" aria-hidden="true" />;
  if (status === "warning") return <TriangleAlert size={25} className="text-amber-300" aria-hidden="true" />;
  return <CircleX size={25} className="text-rose-300" aria-hidden="true" />;
}

function statusText(status: StepState) {
  return ({ pending: "Pending", processing: "Processing", retrying: "Retrying", complete: "Complete",
    failed: "Failed", not_required: "Not required" } as const)[status];
}

function OperationStatusModal({ notice, onClose, onDismiss, onBackground }: {
  notice: OperationNotice; onClose: () => void; onDismiss: () => void; onBackground: () => void;
}) {
  return <div className="fixed inset-0 z-[110] grid place-items-center bg-slate-950/70 p-4 backdrop-blur-sm" data-operation-modal>
    <section role={notice.status === "failure" ? "alertdialog" : "dialog"} aria-modal="true"
      aria-labelledby="operation-notice-title" aria-describedby="operation-notice-message"
      className="w-full max-w-lg rounded-2xl border border-violet-400/25 bg-card text-card-foreground shadow-[0_24px_90px_rgba(0,0,0,.62)]">
      <header className="flex items-start gap-4 border-b border-border px-5 py-5">
        <div className="mt-0.5 grid size-11 shrink-0 place-items-center rounded-xl bg-violet-500/10">{statusIcon(notice.status)}</div>
        <div className="min-w-0 flex-1">
          <p className="text-[10px] font-bold uppercase tracking-[.2em] text-violet-300">SIEM AI · Operation status</p>
          <h2 id="operation-notice-title" className="mt-1 text-lg font-semibold">{notice.title}</h2>
          <p id="operation-notice-message" className="mt-1 text-sm text-muted-foreground">{notice.message}</p>
        </div>
        <button type="button" onClick={onClose} aria-label="Close notification" className="rounded-lg p-2 text-muted-foreground hover:bg-accent hover:text-foreground"><X size={17} /></button>
      </header>
      <div className="px-5 py-4">
        <div className="mb-3 flex items-center justify-between rounded-lg border border-border bg-background/50 px-3 py-2">
          <span className="text-xs font-medium text-muted-foreground">Operation state</span>
          <span className={`rounded-full px-2.5 py-1 text-xs font-semibold capitalize ${notice.status === "success" ? "bg-emerald-500/10 text-emerald-300" : notice.status === "failure" ? "bg-rose-500/10 text-rose-300" : notice.status === "warning" ? "bg-amber-500/10 text-amber-300" : "bg-violet-500/10 text-violet-200"}`}>
            {notice.status}
          </span>
        </div>
        {notice.steps?.length ? <ul className="space-y-2" aria-label="Operation steps">
          {notice.steps.map((step) => <li key={step.label} className="flex items-center justify-between gap-3 rounded-lg border border-border/70 px-3 py-2">
            <span className="text-sm">{step.label}</span>
            <span className={`shrink-0 text-xs font-medium ${step.status === "complete" || step.status === "not_required" ? "text-emerald-300" : step.status === "failed" || step.status === "retrying" ? "text-amber-300" : step.status === "processing" ? "text-violet-200" : "text-muted-foreground"}`}>
              {statusText(step.status)}{step.detail ? ` · ${step.detail}` : ""}
            </span>
          </li>)}
        </ul> : null}
      </div>
      <footer className="flex flex-wrap justify-end gap-2 border-t border-border px-5 py-4">
        <button type="button" onClick={onDismiss} className="rounded-lg border border-border px-3 py-2 text-sm text-muted-foreground hover:bg-accent">Dismiss</button>
        {!terminal(notice.status) && <button type="button" onClick={onBackground} className="rounded-lg bg-gradient-to-r from-violet-500 to-purple-500 px-4 py-2 text-sm font-semibold text-white hover:brightness-110">Continue in Background</button>}
        {terminal(notice.status) && <button type="button" onClick={onClose} className="rounded-lg bg-gradient-to-r from-violet-500 to-purple-500 px-4 py-2 text-sm font-semibold text-white hover:brightness-110">Close</button>}
      </footer>
    </section>
  </div>;
}
