import { useSyncExternalStore } from "react";
import { api, getErrorMessage, TOKEN_KEY } from "@/lib/api";
import { invalidateCachedQueries, invalidatePortalOperationalQueries } from "@/lib/queryCache";
import type { UploadHistoryItem, UploadResult } from "@/types";

const MAX_FILES = 20;
const MAX_BATCH_BYTES = 256 * 1024 * 1024;
const MAX_PENDING_BYTES = 512 * 1024 * 1024;
const SOLO_BYTES = 32 * 1024 * 1024;
const MAX_TRANSFERS = 2;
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
const controllers = new Set<AbortController>();
let trackingTimer: number | undefined;
let tracking = false;
const listeners = new Set<() => void>();
let database: Promise<IDBDatabase> | undefined;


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
  controllers.forEach((controller) => controller.abort());
  publish(EMPTY);
  ready = id ? readSession(id).then((items) => {
    if (generation !== epoch) return;
    const recovered = items
      .sort((a, b) => a.queuedAt - b.queuedAt || a.position - b.position)
      .map((item): Transfer => item.file && (item.state === "queued" || item.state === "uploading") ? { ...item, state: "queued", retryFailed: false } : item);
    publish([...recovered.filter((item) => !transfers.some((current) => current.id === item.id)), ...transfers]);
  }).catch(() => {
    // A new submission reports storage failures to the user.
  }) : Promise.resolve();
  void ready.then(() => { drain(); scheduleTracking(); });
}

export function discardUploadQueue() {
  const id = session;
  ++generation;
  controllers.forEach((controller) => controller.abort());
  session = undefined;
  window.clearTimeout(trackingTimer);
  trackingTimer = undefined;
  publish(EMPTY);
  if (id) void readSession(id).then((items) => save(items, true)).catch(() => undefined);
}

function nextBatch() {
  const batch: Transfer[] = [];
  let size = 0;
  for (const item of transfers) {
    if (item.state !== "queued" || !item.file) continue;
    if (batch.length >= MAX_FILES || (batch.length &&
        (size + item.size > MAX_BATCH_BYTES || item.size > SOLO_BYTES || batch[0].retryFailed !== item.retryFailed))) break;
    batch.push(item);
    size += item.size;
    if (item.size > SOLO_BYTES) break;
  }
  return batch;
}

function drain() {
  while (controllers.size < MAX_TRANSFERS) {
    const batch = nextBatch();
    const token = localStorage.getItem(TOKEN_KEY);
    if (!batch.length || sessionId(token) !== session) return;
    const controller = new AbortController();
    controllers.add(controller);
    void transfer(batch, token, controller, generation);
  }
}

async function transfer(batch: Transfer[], token: string | null, controller: AbortController, epoch: number) {
  try {
    update(batch.map((item) => ({ ...item, state: "uploading" })));
    let finished: Transfer[];
    try {
      const body = new FormData();
      batch.forEach((item) => body.append("files", item.file!));
      body.append("retry_failed", String(batch[0].retryFailed === true));
      const { data } = await api.post<{ file_results: UploadResult[] }>("/logs/upload/batch", body, {
        signal: controller.signal,
        timeout: 0,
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
        return { ...item, file: result.status === "completed" ? undefined : item.file,
                 result, state: result.status === "failed" ? "failed" : "received", message: result.message };
      });
    } catch (error) {
      const message = getErrorMessage(error, "Upload failed.");
      finished = batch.map((item) => ({ ...item, state: "failed", message }));
    }
    if (epoch !== generation || sessionId(localStorage.getItem(TOKEN_KEY)) !== session) return;
    update(finished);
    scheduleTracking();
    const removable = transfers.filter((item) => !item.file && (item.state === "received" || item.state === "failed")).slice(0, -100);
    void save(finished).then(() => save(removable, true)).then(() => {
      if (epoch === generation && removable.length) {
        const ids = new Set(removable.map((item) => item.id));
        publish(transfers.filter((item) => !ids.has(item.id)));
      }
    }).catch(() => {
      // The accepted file still has authoritative server upload history.
    });
  } finally {
    controllers.delete(controller);
    drain();
  }
}

function scheduleTracking(delay = 0) {
  if (tracking || trackingTimer !== undefined) return;
  const ids = [...new Set(transfers.flatMap((item) => item.result?.upload_id &&
    ["queued", "processing", "duplicate"].includes(item.serverStatus ?? item.result.status)
    ? [item.result.upload_id] : []))];
  if (!ids.length) return;
  const epoch = generation;
  trackingTimer = window.setTimeout(async () => {
    trackingTimer = undefined;
    if (epoch !== generation) return;
    tracking = true;
    try {
      for (let offset = 0; offset < ids.length && epoch === generation; offset += 100) {
        const params = new URLSearchParams(ids.slice(offset, offset + 100).map((id) => ["ids", String(id)]));
        const { data } = await api.get<UploadHistoryItem[]>("/logs/uploads", { params, timeout: 8000 });
        if (epoch === generation) reconcileUploadResults(data);
      }
    } catch {
      // An unreachable status endpoint does not change the accepted upload's state.
    } finally {
      tracking = false;
      scheduleTracking(1500);
    }
  }, delay);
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
  if (transfers.reduce((total, item) => total + (item.file?.size ?? 0), 0)
      + files.reduce((total, file) => total + file.size, 0) > MAX_PENDING_BYTES) {
    throw new Error("The local upload queue can hold up to 512 MiB at a time.");
  }
  publish([...transfers, ...batch]);
  void save(batch).then(() => {
    if (epoch !== generation) return save(batch, true);
  }).catch(() => {
    if (epoch === generation) {
      const ids = new Set(batch.map((item) => item.id));
      update(transfers.filter((item) => ids.has(item.id) && item.state !== "received").map((item) => ({
        ...item, message: item.message ?? "This transfer may need to restart if the page is reloaded.",
      })));
    }
  });
  drain();
}

export function forgetUploadResults(ids: Set<number>) {
  const removed = transfers.filter((item) => item.result && ids.has(item.result.upload_id));
  const deleted = new Set(removed.map((item) => item.id));
  publish(transfers.filter((item) => !deleted.has(item.id)));
  void save(removed, true).catch(() => undefined);
}

export type DuplicateResolution = "skip" | "overwrite" | "reprocess";

export async function resolveDuplicateUploads(items: Transfer[], resolution: DuplicateResolution): Promise<void> {
  const duplicates = items.filter((item) => item.result?.status === "duplicate" && item.file && item.result.upload_id);
  if (!duplicates.length) return;
  if (resolution === "skip") {
    const skipped = duplicates.map((item) => ({ ...item, file: undefined, message: "Duplicate skipped; the existing upload was kept." }));
    update(skipped);
    await save(skipped);
    return;
  }
  const accepted: Transfer[] = [];
  const failures: string[] = [];
  const unique = new Map<number, Transfer[]>();
  for (const item of duplicates) unique.set(item.result!.upload_id, [...(unique.get(item.result!.upload_id) ?? []), item]);
  for (const group of unique.values()) {
    const item = group[0];
    try {
      let response;
      if (resolution === "overwrite") {
        const body = new FormData();
        body.append("file", item.file!, item.filename);
        response = await api.post<UploadResult>(`/logs/uploads/${item.result!.upload_id}/overwrite`, body, { timeout: 0 });
      } else {
        response = await api.post<UploadResult>(`/logs/uploads/${item.result!.upload_id}/reprocess`, undefined, { timeout: 0 });
      }
      accepted.push(...group.map((duplicate) => ({ ...duplicate, file: undefined, state: "received" as const,
        result: { ...duplicate.result!, ...response.data }, serverStatus: response.data.status, message: response.data.message })));
    } catch (error) {
      failures.push(`${item.filename}: ${getErrorMessage(error, `Could not ${resolution} this upload.`)}`);
    }
  }
  if (accepted.length) {
    update(accepted);
    await save(accepted);
    invalidateCachedQueries("admin-", true);
    invalidateCachedQueries("staff:alerts", true);
    invalidateCachedQueries("graph-", true);
    invalidatePortalOperationalQueries(session ?? "");
  }
  if (failures.length) throw new Error(failures.join(" "));
  scheduleTracking();
}

export async function retryUpload(id: string) {
  const item = transfers.find((entry) => entry.id === id);
  if (!item?.file || (item.serverStatus ?? item.state) !== "failed" || sessionId(localStorage.getItem(TOKEN_KEY)) !== session) return;
  const queued: Transfer = { ...item, state: "queued", result: undefined, serverStatus: undefined,
                            progress: undefined, message: undefined, retryFailed: true };
  update([queued]);
  void save([queued]).catch(() => undefined);
  drain();
}

export function removeFailedUpload(id: string) {
  const removed = transfers.filter((item) => item.id === id && (item.serverStatus ?? item.state) === "failed" && item.file);
  if (!removed.length) return;
  publish(transfers.filter((item) => item.id !== id));
  void save(removed, true).catch(() => undefined);
}

export function reconcileUploadResults(history: UploadHistoryItem[]) {
  const byId = new Map(history.map((item) => [item.id, item]));
  let completedNewUpload = false;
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
    if (item.result.status !== "duplicate" && saved.status === "completed" &&
        item.serverStatus !== "completed" && (saved.logs_parsed > 0 || saved.alerts_created > 0)) {
      completedNewUpload = true;
    }
    return [{ ...item, serverStatus: saved.status, message, result,
      file: item.result.status !== "duplicate" && saved.status === "completed" ? undefined : item.file }];
  });
  if (!changed.length) return;
  update(changed);
  void save(changed).catch(() => undefined);
  if (completedNewUpload && session) invalidatePortalOperationalQueries(session);
}

export function useUploadQueue() {
  return useSyncExternalStore(subscribe, () => transfers, () => EMPTY);
}
