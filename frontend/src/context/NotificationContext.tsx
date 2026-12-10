import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { api, TOKEN_KEY } from "@/lib/api";
import { invalidatePortalOperationalQueries } from "@/lib/queryCache";

export interface Notice {
  id: number;
  kind: "alert" | "upload" | "investigation" | "resolved" | "feedback" | "feedback_reply" | "feedback_admin";
  category: "Security" | "System";
  title: string;
  description: string;
  timestamp: string;
  to: string;
  action: string;
  severity: string | null;
  read: boolean;
}

interface NoticePage {
  items: Notice[];
  next_before: number | null;
}

interface Snapshot extends NoticePage {
  unread_count: number;
  popups: Notice[];
}

function useNotificationFeed(enabled: boolean, session: string) {
  const popupStorage = `siem-notification-popups:${session}`;
  const lastNotice = useRef<number>();
  const seen = useRef(new Set<number>());
  const [popup, setPopup] = useState<Notice | null>(null);

  useEffect(() => {
    try { seen.current = new Set(JSON.parse(sessionStorage.getItem(popupStorage) ?? "[]")); }
    catch { seen.current = new Set(); }
  }, [popupStorage]);
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [older, setOlder] = useState<Notice[]>([]);
  const [olderCursor, setOlderCursor] = useState<number | null>();
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState(false);
  const [actionError, setActionError] = useState(false);
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const signal = controller.signal;
    let retry: number;
    const accept = (value: Snapshot) => {
      if (signal.aborted) return;
      const newest = value.items?.[0]?.id ?? 0;
      if (lastNotice.current !== undefined && newest > lastNotice.current) {
        const latest = value.items?.[0];
        if (latest && ["alert", "upload", "investigation", "resolved"].includes(latest.kind)) {
          invalidatePortalOperationalQueries(session);
        }
      }
      lastNotice.current = newest;
      setSnapshot(value);
      setError(false);
    };
    const connect = async () => {
      let delay = 300;
      let receivedSnapshot = false;
      try {
        const { data } = await api.get<Snapshot>("/notifications", { signal, timeout: 8000 });
        if (signal.aborted) return;
        accept(data);
        receivedSnapshot = true;
        const token = localStorage.getItem(TOKEN_KEY);
        if (!token) return;
        const response = await fetch(`${api.defaults.baseURL}/notifications/events`, {
          headers: { Authorization: `Bearer ${token}`, Accept: "text/event-stream" }, signal,
        });
        if (!response.ok || !response.body) throw new Error("Notification stream unavailable");
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let pending = "";
        try {
          while (!signal.aborted) {
            const { done, value } = await reader.read();
            if (done) break;
            pending += decoder.decode(value, { stream: true });
            let boundary = pending.indexOf("\n\n");
            while (boundary !== -1) {
              const frame = pending.slice(0, boundary);
              pending = pending.slice(boundary + 2);
              if (frame.startsWith("data: ")) accept(JSON.parse(frame.slice(6)) as Snapshot);
              boundary = pending.indexOf("\n\n");
            }
          }
        } finally {
          reader.releaseLock();
        }
      } catch {
        if (!signal.aborted) {
          if (!receivedSnapshot) setError(true);
          delay = 2000;
        }
      } finally {
        if (!signal.aborted) retry = window.setTimeout(connect, delay);
      }
    };
    void connect();
    return () => {
      controller.abort();
      window.clearTimeout(retry);
    };
  }, [enabled, revision, session]);

  useEffect(() => {
    if (!snapshot) return;
    const candidates = snapshot.popups ?? [];
    if (popup && candidates.some((notice) => notice.id === popup.id)) return;
    const next = candidates.find((notice) => !seen.current.has(notice.id)) ?? null;
    if (next) {
      seen.current.add(next.id);
      try { sessionStorage.setItem(popupStorage, JSON.stringify([...seen.current])); }
      catch { /* resume deduplication while this page is open */ }
    }
    setPopup(next);
  }, [snapshot, popup, popupStorage]);

  const mutate = useCallback(async (path: string, id?: number, read = false) => {
    setActionError(false);
    try {
      await api.post(path);
      if (read) setOlder((items) => items.map((item) => id === undefined || item.id === id ? { ...item, read: true } : item));
      setSnapshot((previous) => previous && {
        ...previous,
        popups: (previous.popups ?? []).filter((notice) => id !== undefined && notice.id !== id),
        items: read ? previous.items.map((notice) => id === undefined || notice.id === id
          ? { ...notice, read: true } : notice) : previous.items,
        unread_count: read && id === undefined ? 0 : previous.unread_count,
      });
      refresh();
      return true;
    } catch {
      setActionError(true);
      return false;
    }
  }, [refresh]);

  const markRead = useCallback((id: number) => mutate(`/notifications/${id}/read`, id, true), [mutate]);
  const markAll = useCallback(() => mutate("/notifications/read-all", undefined, true), [mutate]);
  const dismiss = useCallback((id: number) => mutate(`/notifications/${id}/dismiss`, id), [mutate]);
  const next = olderCursor === undefined ? snapshot?.next_before : olderCursor;
  const loadMore = async () => {
    if (!next || loadingMore) return;
    setLoadingMore(true);
    setActionError(false);
    try {
      const { data } = await api.get<NoticePage>("/notifications", { params: { before: next } });
      setOlder((items) => [...items, ...data.items]);
      setOlderCursor(data.next_before);
    } catch {
      setActionError(true);
    } finally {
      setLoadingMore(false);
    }
  };

  const items = [...new Map([...older, ...(snapshot?.items ?? [])].map((item) => [item.id, item])).values()]
    .sort((a, b) => b.id - a.id);
  return {
    items, loaded: Boolean(snapshot), error, actionError, refresh,
    unread: snapshot?.unread_count ?? 0, popup,
    markRead, markAll, dismiss, loadMore, hasMore: Boolean(next), loadingMore,
  };
}

const NotificationContext = createContext<ReturnType<typeof useNotificationFeed> | null>(null);

export function NotificationProvider({ enabled, session = "", children }: { enabled: boolean; session?: string; children: ReactNode }) {
  const value = useNotificationFeed(enabled, session);
  return <NotificationContext.Provider value={value}>{children}</NotificationContext.Provider>;
}

export function useNotifications() {
  const value = useContext(NotificationContext);
  if (!value) throw new Error("NotificationProvider is missing");
  return value;
}
