import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { api, TOKEN_KEY } from "@/lib/api";

export interface Notice {
  id: number;
  kind: "alert" | "upload" | "investigation" | "resolved";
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
  popup: Notice | null;
}

function useNotificationFeed(enabled: boolean) {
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
  }, [enabled, revision]);

  const mutate = useCallback(async (path: string, id?: number, read = false) => {
    setActionError(false);
    try {
      await api.post(path);
      if (read) setOlder((items) => items.map((item) => id === undefined || item.id === id ? { ...item, read: true } : item));
      setSnapshot((previous) => previous && {
        ...previous,
        popup: id === previous.popup?.id || (read && id === undefined) ? null : previous.popup,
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
    unread: snapshot?.unread_count ?? 0, popup: snapshot?.popup ?? null,
    markRead, markAll, dismiss, loadMore, hasMore: Boolean(next), loadingMore,
  };
}

const NotificationContext = createContext<ReturnType<typeof useNotificationFeed> | null>(null);

export function NotificationProvider({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  const value = useNotificationFeed(enabled);
  return <NotificationContext.Provider value={value}>{children}</NotificationContext.Provider>;
}

export function useNotifications() {
  const value = useContext(NotificationContext);
  if (!value) throw new Error("NotificationProvider is missing");
  return value;
}
