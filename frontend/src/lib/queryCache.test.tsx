import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearQueryCache, invalidateCachedQueries, useCachedQuery } from "./queryCache";

describe("useCachedQuery", () => {
  beforeEach(() => clearQueryCache());

  it("returns cached data instantly on the next visit, then refreshes it", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce("first").mockResolvedValueOnce("second");
    const a = renderHook(() => useCachedQuery("k", fetcher));
    expect(a.result.current.data).toBeUndefined();
    await waitFor(() => expect(a.result.current.data).toBe("first"));
    a.unmount();

    const b = renderHook(() => useCachedQuery("k", fetcher));
    expect(b.result.current.data).toBe("first"); // instant, from the cache
    await waitFor(() => expect(b.result.current.data).toBe("second"));
  });

  it("forgets everything after clearQueryCache", async () => {
    const fetcher = vi.fn().mockResolvedValue("value");
    const a = renderHook(() => useCachedQuery("k", fetcher));
    await waitFor(() => expect(a.result.current.data).toBe("value"));
    a.unmount();
    clearQueryCache();
    const b = renderHook(() => useCachedQuery("k", fetcher));
    expect(b.result.current.data).toBeUndefined();
  });

  it("keeps the old data visible when a refresh fails", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce("ok").mockRejectedValueOnce(new Error("down"));
    const { result } = renderHook(() => useCachedQuery("k", fetcher));
    await waitFor(() => expect(result.current.data).toBe("ok"));
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.data).toBe("ok");
    expect(result.current.error).toBeTruthy();
  });

  it("replaces a pending background request when the user refreshes", async () => {
    let finishBackground!: (data: string) => void;
    const background = new Promise<string>((resolve) => { finishBackground = resolve; });
    const fetcher = vi.fn((fresh: boolean) => fresh ? Promise.resolve("fresh") : background);
    const { result } = renderHook(() => useCachedQuery("k", fetcher));

    await act(async () => { await result.current.refetch(); });
    await act(async () => { finishBackground("old"); await background; });

    expect(fetcher.mock.calls.map(([fresh]) => fresh)).toEqual([false, true]);
    expect(result.current.data).toBe("fresh");
  });

  it("aborts obsolete requests when their route unmounts", async () => {
    let requestSignal!: AbortSignal;
    const fetcher = vi.fn((_fresh: boolean, signal: AbortSignal) => {
      requestSignal = signal;
      return new Promise<string>(() => undefined);
    });
    const query = renderHook(() => useCachedQuery("portal:s:dashboard", fetcher));
    await waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    query.unmount();
    expect(requestSignal.aborted).toBe(true);
  });

  it("invalidates only matching mounted queries", async () => {
    const dashboard = vi.fn().mockResolvedValue("dashboard");
    const report = vi.fn().mockResolvedValue("report");
    const a = renderHook(() => useCachedQuery("portal:s:dashboard", dashboard));
    const b = renderHook(() => useCachedQuery("portal:s:report", report));
    await waitFor(() => expect(a.result.current.data).toBe("dashboard"));
    await waitFor(() => expect(b.result.current.data).toBe("report"));
    invalidateCachedQueries("portal:s:", true, (key) => key.endsWith(":dashboard"));
    await waitFor(() => expect(dashboard).toHaveBeenCalledTimes(2));
    expect(report).toHaveBeenCalledOnce();
    a.unmount();
    b.unmount();
  });
});
