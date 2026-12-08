import { useSyncExternalStore } from "react";
import { api, getErrorMessage, TOKEN_KEY } from "@/lib/api";
import { clearQueryCache } from "@/lib/queryCache";
import type { UploadHistoryItem, UploadResult } from "@/types";

const MAX_FILES = 20;
const MAX_BATCH_BYTES = 256 * 1024 * 1024;
const MAX_PENDING_BYTES = 512 * 1024 * 1024;
const STORE = "transfers";

export interface Transfer {
  id: string;
  session: string;
  filename: string;
  size: number;
  queuedAt: number;
  position: number;
  state: "queued" | "uploading" | "received" | "failed";
  file?: File;
  result?: UploadResult;
  message?: string;
  progress?: number;
  serverStatus?: string;
  retryFailed?: boolean;
}

const EMPTY: Transfer[] = [];
let transfers = EMPTY;
let session: string | undefined;
let generation = 0;
let ready: Promise<void> = Promise.resolve();
let running = false;
let controller: AbortController | undefined;
const listeners = new Set<() => void>();
let database: Promise<IDBDatabase> | undefined;
const persisting = new Set<string>();

function publish(next: Transfer[]) {
  transfers = next;
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function sessionId(token: string | null) {
  try {
    const body = token?.split(".")[1];
    if (!body) return "";
    const { sid } = JSON.parse(atob(body.replace(/-/g, "+").replace(/_/g, "/")));
    return typeof sid === "string" ? sid : "";
  } catch {
    return "";
  }
}

function openDatabase() {
  database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("siem-upload-queue", 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE, { keyPath: "id" }).createIndex("session", "session");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return database;
}

async function readSession(id: string) {
  const db = await openDatabase();
  return new Promise<Transfer[]>((resolve, reject) => {
    const request = db.transaction(STORE).objectStore(STORE).index("session").getAll(id);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function save(items: Transfer[], remove = false) {
  if (!items.length || !items[0].session) return;
  const db = await openDatabase();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
    const store = tx.objectStore(STORE);
    items.forEach((item) => remove ? store.delete(item.id) : store.put(item));
  });
}

function update(items: Transfer[]) {
  const latest = new Map(items.map((item) => [item.id, item]));
  publish(transfers.map((item) => latest.get(item.id) ?? item));
}

export function startUploadQueue() {
  const token = localStorage.getItem(TOKEN_KEY);
  const id = sessionId(token);
  if (session === id) return;
  session = id;
  const epoch = ++generation;
  controller?.abort();
  publish(EMPTY);
  ready = id ? readSession(id).then((items) => {
    if (generation !== epoch) return;
    const recovered = items
      .sort((a, b) => a.queuedAt - b.queuedAt || a.position - b.position)
      .map((item): Transfer => item.file && item.state !== "failed" ? { ...item, state: "queued", retryFailed: false } : item);
    publish([...recovered, ...transfers]);
  }).catch(() => {
    // A new submission reports storage failures to the user.
  }) : Promise.resolve();
  void ready.then(drain);
}

export function discardUploadQueue() {
  const id = session;
  ++generation;
  controller?.abort();
  session = undefined;
  publish(EMPTY);
  if (id) void readSession(id).then((items) => save(items, true)).catch(() => undefined);
}

function nextBatch() {
  const batch: Transfer[] = [];
  let size = 0;
  for (const item of transfers) {
    if (item.state !== "queued" || !item.file || persisting.has(item.id)) continue;
    if (batch.length === MAX_FILES || (batch.length && (size + item.size > MAX_BATCH_BYTES || batch[0].retryFailed !== item.retryFailed))) break;
    batch.push(item);
    size += item.size;
  }
  return batch;
}

async function drain() {
  if (running) return;
  running = true;
  try {
    let batch = nextBatch();
    while (batch.length) {
      const epoch = generation;
      const token = localStorage.getItem(TOKEN_KEY);
      if (sessionId(token) !== session) return;
      controller = new AbortController();
      update(batch.map((item) => ({ ...item, state: "uploading" })));
      let finished: Transfer[];
      try {
        const body = new FormData();
        batch.forEach((item) => body.append("files", item.file!));
        body.append("retry_failed", String(batch[0].retryFailed === true));
        const { data } = await api.post<{ file_results: UploadResult[] }>("/logs/upload/batch", body, {
          signal: controller.signal,
          ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
          onUploadProgress(event) {
            if (epoch !== generation || !event.total) return;
            const progress = Math.min(100, Math.floor(event.loaded * 100 / event.total));
            update(batch.map((item) => ({ ...item, state: "uploading", progress })));
          },
        });
        if (data.file_results.length !== batch.length) throw new Error("The server returned an incomplete upload result.");
        finished = batch.map((item, index) => {
          const result = data.file_results[index];
          return { ...item, file: undefined, result, state: result.status === "failed" ? "failed" : "received", message: result.message };
        });
        clearQueryCache();
      } catch (error) {
        const message = getErrorMessage(error, "Upload failed.");
        finished = batch.map((item) => ({ ...item, state: "failed", message }));
      }
      if (epoch !== generation || sessionId(localStorage.getItem(TOKEN_KEY)) !== session) return;
      update(finished);
      const removable = transfers.filter((item) => item.state === "received" || item.state === "failed").slice(0, -100);
      try {
        await save(finished);
        await save(removable, true);
        if (epoch === generation && removable.length) {
          const ids = new Set(removable.map((item) => item.id));
          publish(transfers.filter((item) => !ids.has(item.id)));
        }
      } catch {
        // Server-accepted files still have their authoritative upload history.
      }
      batch = nextBatch();
    }
  } finally {
    controller = undefined;
    running = false;
    if (session !== undefined && sessionId(localStorage.getItem(TOKEN_KEY)) === session && nextBatch().length) void drain();
  }
}

export async function enqueueUploads(files: File[]) {
  startUploadQueue();
  const id = session ?? "";
  const epoch = generation;
  if (files.some((file) => file.size > MAX_BATCH_BYTES)) throw new Error("The maximum size per file is 256 MiB.");
  const queuedAt = performance.timeOrigin + performance.now();
  const batch = files.map((file, position): Transfer => ({
    id: crypto.randomUUID(), session: id, filename: file.name, size: file.size, queuedAt, position, state: "queued", file, retryFailed: true,
  }));
  batch.forEach((item) => persisting.add(item.id));
  publish([...transfers, ...batch]);
  try {
    await ready;
    if (epoch !== generation) return;
    const pendingBytes = transfers.reduce((total, item) => total + (item.file?.size ?? 0), 0);
    if (pendingBytes > MAX_PENDING_BYTES) throw new Error("The local upload queue can hold up to 512 MiB at a time.");
    await save(batch);
    if (epoch !== generation) await save(batch, true);
  } catch (err) {
    const message = err instanceof Error ? err.message : "The browser could not save the queued files.";
    if (epoch === generation) update(batch.map((item) => ({ ...item, file: undefined, state: "failed", message })));
    throw err;
  } finally {
    batch.forEach((item) => persisting.delete(item.id));
    if (epoch === generation) void drain();
  }
}

export function forgetUploadResults(ids: Set<number>) {
  const removed = transfers.filter((item) => item.result && ids.has(item.result.upload_id));
  const deleted = new Set(removed.map((item) => item.id));
  publish(transfers.filter((item) => !deleted.has(item.id)));
  void save(removed, true).catch(() => undefined);
}

export async function retryUpload(id: string) {
  const item = transfers.find((entry) => entry.id === id);
  if (!item?.file || item.state !== "failed" || sessionId(localStorage.getItem(TOKEN_KEY)) !== session) return;
  const epoch = generation;
  const queued: Transfer = { ...item, state: "queued", message: undefined };
  persisting.add(id);
  update([queued]);
  try {
    await save([queued]);
    if (epoch !== generation) await save([queued], true);
  } catch {
    if (epoch === generation) update([{ ...item, message: "The browser could not save the upload retry." }]);
  } finally {
    persisting.delete(id);
    if (epoch === generation) void drain();
  }
}

export function removeFailedUpload(id: string) {
  const removed = transfers.filter((item) => item.id === id && item.state === "failed" && item.file);
  if (!removed.length) return;
  publish(transfers.filter((item) => item.id !== id));
  void save(removed, true).catch(() => undefined);
}

export function reconcileUploadResults(history: UploadHistoryItem[]) {
  const byId = new Map(history.map((item) => [item.id, item]));
  const changed = transfers.flatMap((item): Transfer[] => {
    if (!item.result) return [];
    const saved = byId.get(item.result.upload_id);
    if (!saved) return [];
    const result = item.result.status === "duplicate" ? item.result : {
      ...item.result,
      status: saved.status,
      logs_parsed: saved.logs_parsed,
      logs_failed: saved.logs_failed,
      alerts_created: saved.alerts_created,
      message: saved.error_message || item.result.message,
    };
    const message = saved.error_message || item.message;
    if (item.serverStatus === saved.status && item.message === message &&
        item.result.logs_parsed === result.logs_parsed && item.result.logs_failed === result.logs_failed &&
        item.result.alerts_created === result.alerts_created) return [];
    return [{ ...item, serverStatus: saved.status, message, result }];
  });
  if (!changed.length) return;
  update(changed);
  void save(changed).catch(() => undefined);
}

export function useUploadQueue() {
  return useSyncExternalStore(subscribe, () => transfers, () => EMPTY);
}
