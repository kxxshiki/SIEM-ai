import { useCallback, useEffect, useRef, useState } from "react";
import { usePageRefresh } from "@/lib/pageRefresh";

const store = new Map<string, { value: unknown; updated: number }>();
type Pending = { promise: Promise<unknown>; invalidated: boolean; fresh: boolean };
const pending = new Map<string, Pending>();
let cacheRevision = 0;
const invalidationListeners = new Set<(prefix: string) => void>();

export function seedQueryCache<T>(key: string, value: T): void {
  store.delete(key);
  store.set(key, { value, updated: Date.now() });
  if (store.size > 250) store.delete(store.keys().next().value!);
}

/** Called on sign-in, sign-out and after an upload, so no stale page data survives. */
export function clearQueryCache(): void {
  cacheRevision += 1;
  store.clear();
  pending.clear();
}

export function invalidateCachedQueries(prefix: string, refreshMounted = false): void {
  for (const key of store.keys()) {
    if (key.startsWith(prefix)) store.delete(key);
  }
  for (const [key, request] of pending) {
    if (!key.startsWith(prefix)) continue;
    request.invalidated = true;
    pending.delete(key);
  }
  if (refreshMounted) invalidationListeners.forEach((listener) => listener(prefix));
}

interface Options {
  pollMs?: number;
  staleMs?: number;
  enabled?: boolean;
  registerRefresh?: boolean;
}

export function useCachedQuery<T>(key: string, fetcher: (fresh: boolean) => Promise<T>, options: Options = {}) {
  const { pollMs = 0, staleMs = 0, enabled = true, registerRefresh = true } = options;
  const [result, setResult] = useState<{ key: string; value?: T; error?: unknown }>();
  const fetcherRef = useRef(fetcher);
  const keyRef = useRef(key);
  fetcherRef.current = fetcher;
  keyRef.current = key;

  const fetchQuery = useCallback(async (fresh: boolean) => {
    const requestKey = keyRef.current;
    const revision = cacheRevision;
    let request = pending.get(requestKey);
    if (fresh && request && !request.fresh) {
      request.invalidated = true;
      pending.delete(requestKey);
      request = undefined;
    }
    try {
      if (!request) {
        const started = { promise: fetcherRef.current(fresh), invalidated: false, fresh };
        request = started;
        pending.set(requestKey, started);
        const release = () => { if (pending.get(requestKey) === started) pending.delete(requestKey); };
        void started.promise.then(release, release);
      }
      const value = await request.promise as T;
      if (revision !== cacheRevision || request.invalidated) return;
      seedQueryCache(requestKey, value);
      if (keyRef.current === requestKey) setResult({ key: requestKey, value });
      return true;
    } catch (err) {
      if (revision === cacheRevision && !request?.invalidated && keyRef.current === requestKey) {
        setResult({ key: requestKey, value: store.get(requestKey)?.value as T | undefined, error: err });
      }
      return false;
    }
  }, []);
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
    const onInvalidate = (prefix: string) => { if (key.startsWith(prefix)) void refresh(); };
    invalidationListeners.add(onInvalidate);
    return () => { invalidationListeners.delete(onInvalidate); };
  }, [enabled, key, refresh]);

  const current = result?.key === key ? result : undefined;
  return { data: store.get(key)?.value as T | undefined, error: current?.error, refresh, refetch, mutate };
}
