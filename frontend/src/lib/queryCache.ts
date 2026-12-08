import { useCallback, useEffect, useRef, useState } from "react";

const store = new Map<string, { value: unknown; updated: number }>();
type Pending = { promise: Promise<unknown>; invalidated: boolean };
const pending = new Map<string, Pending>();
let cacheRevision = 0;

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

export function invalidateCachedQueries(prefix: string): void {
  for (const key of store.keys()) {
    if (key.startsWith(prefix)) store.delete(key);
  }
  for (const [key, request] of pending) {
    if (!key.startsWith(prefix)) continue;
    request.invalidated = true;
    pending.delete(key);
  }
}

interface Options {
  pollMs?: number;
  staleMs?: number;
}

export function useCachedQuery<T>(key: string, fetcher: () => Promise<T>, options: Options = {}) {
  const { pollMs = 0, staleMs = 0 } = options;
  const [result, setResult] = useState<{ key: string; value?: T; error?: unknown }>();
  const fetcherRef = useRef(fetcher);
  const keyRef = useRef(key);
  fetcherRef.current = fetcher;
  keyRef.current = key;

  const refresh = useCallback(async () => {
    const requestKey = keyRef.current;
    const revision = cacheRevision;
    let request = pending.get(requestKey);
    try {
      if (!request) {
        const started = { promise: fetcherRef.current(), invalidated: false };
        request = started;
        pending.set(requestKey, started);
        const release = () => { if (pending.get(requestKey) === started) pending.delete(requestKey); };
        void started.promise.then(release, release);
      }
      const value = await request.promise as T;
      if (revision !== cacheRevision || request.invalidated) return;
      seedQueryCache(requestKey, value);
      if (keyRef.current === requestKey) setResult({ key: requestKey, value });
    } catch (err) {
      if (revision === cacheRevision && !request?.invalidated && keyRef.current === requestKey) {
        setResult({ key: requestKey, value: store.get(requestKey)?.value as T | undefined, error: err });
      }
    }
  }, []);

  const mutate = useCallback((update: (prev: T | undefined) => T | undefined) => {
    const currentKey = keyRef.current;
    const next = update(store.get(currentKey)?.value as T | undefined);
    if (next === undefined) store.delete(currentKey);
    else seedQueryCache(currentKey, next);
    setResult({ key: currentKey, value: next });
  }, []);

  useEffect(() => {
    const cached = store.get(key);
    if (!cached || Date.now() - cached.updated >= staleMs) void refresh();
  }, [key, refresh, staleMs]);

  useEffect(() => {
    if (!pollMs) return;
    const id = window.setInterval(() => {
      if (!document.hidden) void refresh();
    }, pollMs);
    return () => window.clearInterval(id);
  }, [key, pollMs, refresh]);

  const current = result?.key === key ? result : undefined;
  return { data: store.get(key)?.value as T | undefined, error: current?.error, refresh, mutate };
}
