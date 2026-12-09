import { useEffect, useRef, useState } from "react";
import { ShieldAlert } from "lucide-react";
import { api } from "@/lib/api";
import type { Alert, AlertListResponse, User } from "@/types";

function readReviewed(key: string): number[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(value) ? value.filter((id): id is number => Number.isSafeInteger(id)) : [];
  } catch {
    return [];
  }
}

export function useSpamAlerts(user: User | null) {
  const key = user && (user.role === "admin" || user.role === "user")
    ? `siem-reviewed-spam:${user.role}:${user.username}` : "";
  const [snapshot, setSnapshot] = useState<{ key: string; alerts: Alert[]; pending: Alert[] }>();
  const [reviewed, setReviewed] = useState(() => ({ key, ids: readReviewed(key) }));
  const [error, setError] = useState(false);
  const refresh = useRef<() => Promise<boolean>>(async () => true);

  useEffect(() => {
    if (!key) return;
    setReviewed({ key, ids: readReviewed(key) });
    const controller = new AbortController();
    let timer: number;
    async function load() {
      try {
        const { data } = await api.get<AlertListResponse>("/alerts/spam", {
          signal: controller.signal, timeout: 8000,
        });
        if (!controller.signal.aborted) {
          const alerts = data.alerts ?? [];
          setSnapshot((previous) => {
            const pending = previous?.key === key ? previous.pending : [];
            const unique = new Map([...alerts, ...pending].map((alert) => [alert.id, alert]));
            return { key, alerts, pending: [...unique.values()].sort((a, b) => b.id - a.id).slice(0, 50) };
          });
          setError(false);
        }
        return true;
      } catch {
        if (!controller.signal.aborted) setError(true);
        return false;
      }
    }
    let pending: Promise<boolean> | undefined;
    function poll() {
      window.clearTimeout(timer);
      pending ??= load().finally(() => {
        pending = undefined;
        if (!controller.signal.aborted) timer = window.setTimeout(poll, 3000);
      });
      return pending;
    }
    refresh.current = poll;
    void poll();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [key]);

  const alerts = snapshot?.key === key ? snapshot.alerts : [];
  const ids = reviewed.key === key ? reviewed.ids : readReviewed(key);
  const unread = (snapshot?.key === key ? snapshot.pending : []).filter((alert) => !ids.includes(alert.id));

  const acknowledge = () => {
    const next = [...new Set([...unread.map((alert) => alert.id), ...ids])].slice(0, 200);
    setReviewed({ key, ids: next });
    try {
      localStorage.setItem(key, JSON.stringify(next));
    } catch {
      // Acknowledgment still works for the current session.
    }
  };

  return { alerts, unread, acknowledge, error, refresh: () => refresh.current(),
    loading: Boolean(key) && snapshot?.key !== key && !error };
}

export default function SpamAlertNotice({ count, onReview }: { count: number; onReview: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    ref.current?.showModal();
  }, []);

  return (
    <dialog
      ref={ref}
      role="alertdialog"
      aria-labelledby="spam-notice-title"
      aria-describedby="spam-notice-description"
      onCancel={(event) => event.preventDefault()}
      className="w-[calc(100%-2rem)] max-w-xl overflow-visible bg-transparent p-0 text-center text-white backdrop:bg-black/70"
    >
      <div className="relative mx-auto mb-6 grid size-24 place-items-center rounded-full border-4 border-amber-400 text-amber-300 shadow-[0_0_46px_rgba(251,191,36,0.35)]">
        <span aria-hidden="true" className="absolute -inset-2 rounded-full border border-amber-400/70 motion-safe:animate-pulse" />
        <ShieldAlert size={48} aria-hidden="true" />
      </div>
      <div className="rounded-2xl border border-amber-400/30 bg-card px-6 py-8 shadow-2xl sm:px-10">
        <h2 id="spam-notice-title" className="text-3xl font-bold tracking-tight">Spam detected</h2>
        <p id="spam-notice-description" className="mt-3 text-muted-foreground">
          {count === 1 ? "A new spam alert is ready to review." : `${count} spam alerts are ready to review.`}
        </p>
        <button type="button" onClick={onReview} autoFocus
                className="mt-6 rounded-xl bg-gradient-to-r from-amber-300 to-orange-400 px-6 py-3 font-semibold text-slate-950 shadow-[0_0_28px_rgba(251,191,36,0.28)] hover:brightness-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-200 focus-visible:ring-offset-2 focus-visible:ring-offset-slate-950">
          Review spam alerts
        </button>
      </div>
    </dialog>
  );
}
