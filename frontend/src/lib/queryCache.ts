import { useCallback, useEffect, useRef, useState } from "react";
import { usePageRefresh } from "@/lib/pageRefresh";

const store = new Map<string, { value: unknown; updated: number }>();
type Pending = {
  key: string;
  promise: Promise<unknown>;
  invalidated: boolean;
  fresh: boolean;
  controller: AbortController;
  consumers: Set<object>;
  settled: boolean;
};
const pending = new Map<string, Pending>();
let cacheRevision = 0;
const invalidationListeners = new Set<(prefix: string, matches: (key: string) => boolean) => void>();

export function seedQueryCache<T>(key: string, value: T): void {
  store.delete(key);
  store.set(key, { value, updated: Date.now() });
  if (store.size > 250) store.delete(store.keys().next().value!);
}

/** Called on sign-in, sign-out and after an upload, so no stale page data survives. */
export function clearQueryCache(): void {
  cacheRevision += 1;
  for (const request of pending.values()) {
    request.invalidated = true;
    request.controller.abort();
  }
  store.clear();
  pending.clear();
}

export function invalidateCachedQueries(
  prefix: string,
  refreshMounted = false,
  matches: (key: string) => boolean = () => true,
): void {
  for (const key of store.keys()) {
    if (key.startsWith(prefix) && matches(key)) store.delete(key);
  }
  for (const [key, request] of pending) {
    if (!key.startsWith(prefix) || !matches(key)) continue;
    request.invalidated = true;
    request.controller.abort();
    pending.delete(key);
  }
  if (refreshMounted) invalidationListeners.forEach((listener) => listener(prefix, matches));
}

export function invalidatePortalOperationalQueries(session: string): void {
  if (!session) return;
  invalidateCachedQueries(`portal:${session}:`, true, (key) =>
    key.endsWith(":dashboard") || key.includes(":alerts:") || key.endsWith(":alert-uploads") ||
    key.includes(":reports:") || key.includes(":logs:") ||
    key.endsWith("-health") || key.includes("-visualization:"));
}

interface Options {
  pollMs?: number;
  staleMs?: number;
  enabled?: boolean;
  registerRefresh?: boolean;
}

export function useCachedQuery<T>(key: string, fetcher: (fresh: boolean, signal: AbortSignal) => Promise<T>, options: Options = {}) {
  const { pollMs = 0, staleMs = 0, enabled = true, registerRefresh = true } = options;
  const [result, setResult] = useState<{ key: string; value?: T; error?: unknown }>();
  const fetcherRef = useRef(fetcher);
  const keyRef = useRef(key);
  const consumerRef = useRef<object>({});
  const activeRequestRef = useRef<Pending>();
  fetcherRef.current = fetcher;
  keyRef.current = key;

  const releaseRequest = useCallback(() => {
    const request = activeRequestRef.current;
    if (!request) return;
    activeRequestRef.current = undefined;
    request.consumers.delete(consumerRef.current);
    if (!request.settled && request.consumers.size === 0 && pending.get(request.key) === request) {
      request.invalidated = true;
      pending.delete(request.key);
      request.controller.abort();
    }
  }, []);

  const fetchQuery = useCallback(async (fresh: boolean) => {
    const requestKey = keyRef.current;
    const revision = cacheRevision;
    let request = pending.get(requestKey);
    if (fresh && request && !request.fresh) {
      request.invalidated = true;
      request.controller.abort();
      pending.delete(requestKey);
      request = undefined;
    }
    try {
      if (!request) {
        const controller = new AbortController();
        const started: Pending = {
          key: requestKey,
          promise: Promise.resolve(fetcherRef.current(fresh, controller.signal)),
          invalidated: false,
          fresh,
          controller,
          consumers: new Set(),
          settled: false,
        };
        request = started;
        pending.set(requestKey, started);
        const release = () => {
          started.settled = true;
          if (pending.get(requestKey) === started) pending.delete(requestKey);
        };
        void started.promise.then(release, release);
      }
      if (activeRequestRef.current !== request) releaseRequest();
      request.consumers.add(consumerRef.current);
      activeRequestRef.current = request;
      const value = await request.promise as T;
      if (revision !== cacheRevision || request.invalidated || request.controller.signal.aborted) return;
      seedQueryCache(requestKey, value);
      if (keyRef.current === requestKey) setResult({ key: requestKey, value });
      return true;
    } catch (err) {
      if (revision === cacheRevision && !request?.invalidated && !request?.controller.signal.aborted && keyRef.current === requestKey) {
        setResult({ key: requestKey, value: store.get(requestKey)?.value as T | undefined, error: err });
      }
      return false;
    }
  }, [releaseRequest]);
  const refresh = useCallback(() => fetchQuery(false), [fetchQuery]);
  const refetch = useCallback(() => fetchQuery(true), [fetchQuery]);
  usePageRefresh(refetch, enabled && registerRefresh);

  const mutate = useCallback((update: (prev: T | undefined) => T | undefined) => {
    const currentKey = keyRef.current;
    const next = update(store.get(currentKey)?.value as T | undefined);
    if (next === undefined) store.delete(currentKey);
    else seedQueryCache(currentKey, next);
    setResult({ key: currentKey, value: next });
  }, []);

  useEffect(() => {
    if (!enabled) return;
    const cached = store.get(key);
    if (!cached || Date.now() - cached.updated >= staleMs) void refresh();
  }, [enabled, key, refresh, staleMs]);

  useEffect(() => {
    if (!enabled || !pollMs) return;
    const id = window.setInterval(() => {
      if (!document.hidden) void refresh();
    }, pollMs);
    return () => window.clearInterval(id);
  }, [enabled, key, pollMs, refresh]);

  useEffect(() => {
    if (!enabled || !key.startsWith("portal:")) return;
    const onInvalidate = (prefix: string, matches: (key: string) => boolean) => {
      if (key.startsWith(prefix) && matches(key)) void refresh();
    };
    invalidationListeners.add(onInvalidate);
    return () => { invalidationListeners.delete(onInvalidate); };
  }, [enabled, key, refresh]);

  useEffect(() => releaseRequest, [enabled, key, releaseRequest]);

  const current = result?.key === key ? result : undefined;
  return { data: store.get(key)?.value as T | undefined, error: current?.error, refresh, refetch, mutate };
}
