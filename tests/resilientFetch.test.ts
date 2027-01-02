/**
 * Input: vitest 断言与 mock 工具，以及 src/lib/resilientFetch 的 fetchWithRetry / isSilentFetchAbort。
 * Output: 校验 Safari "Load failed" 自动重试恢复、503 退避恢复、挂起超时重试、持续故障暴露错误及后台/取消假错静默过滤。
 * Pos: 前端抗网络瞬断与 Safari 唤醒竞态回归测试（tests/resilientFetch.test.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  bindPageResumeLifecycle,
  fetchWithRetry,
  isSilentFetchAbort,
} from "../src/lib/resilientFetch";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("resilientFetch", () => {
  it("silently retries transient Safari Load failed errors and succeeds", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError("Load failed"))
      .mockRejectedValueOnce(new TypeError("Load failed"))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));

    const res = await fetchWithRetry(
      "/api/summary",
      {},
      { retryDelaysMs: [1, 1, 1], timeoutMs: 500, fetchImpl: fetchMock }
    );

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("retries transient 503 responses and recovers without throwing", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("warming", { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));

    const res = await fetchWithRetry(
      "/api/summary",
      {},
      { retryDelaysMs: [1, 1], timeoutMs: 500, fetchImpl: fetchMock }
    );

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("aborts hung sockets on timeout and recovers on next retry", async () => {
    const fetchMock = vi.fn<typeof fetch>((_input, init) => {
      if (fetchMock.mock.calls.length === 1) {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }
      return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    });

    const res = await fetchWithRetry(
      "/api/summary",
      {},
      { retryDelaysMs: [1], timeoutMs: 25, fetchImpl: fetchMock }
    );

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("uses a 12 second default attempt timeout for cold-start mobile requests", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi.fn<typeof fetch>((_input, init) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      }));
      const pending = fetchWithRetry("/api/summary", { signal: undefined }, { retryDelaysMs: [], fetchImpl: fetchMock });
      const rejected = expect(pending).rejects.toThrow("Fetch timeout");
      await vi.advanceTimersByTimeAsync(11_999);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await rejected;
    } finally {
      vi.useRealTimers();
    }
  });

  it("surfaces error only after all retries are exhausted", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockRejectedValue(new TypeError("Load failed"));

    await expect(
      fetchWithRetry(
        "/api/summary",
        {},
        { retryDelaysMs: [1, 1], timeoutMs: 500, fetchImpl: fetchMock }
      )
    ).rejects.toThrow("Load failed");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("treats WebKit aborted or hidden-tab Load failed as silent abort", () => {
    const controller = new AbortController();
    controller.abort();
    expect(isSilentFetchAbort(new TypeError("Load failed"), controller.signal)).toBe(true);

    vi.stubGlobal("document", { visibilityState: "hidden" });
    expect(isSilentFetchAbort(new TypeError("Load failed"))).toBe(true);

    vi.stubGlobal("document", { visibilityState: "visible" });
    expect(isSilentFetchAbort(new TypeError("Load failed"))).toBe(false);
  });

  it("debounces Safari resume bursts (visibilitychange/pageshow/online) and aborts on hidden", () => {
    vi.useFakeTimers();
    try {
      const docListeners = new Map<string, Set<EventListener>>();
      const winListeners = new Map<string, Set<EventListener>>();
      const docObj = {
        visibilityState: "visible" as DocumentVisibilityState,
        addEventListener: (ev: string, fn: EventListener) => {
          if (!docListeners.has(ev)) docListeners.set(ev, new Set());
          docListeners.get(ev)!.add(fn);
        },
        removeEventListener: (ev: string, fn: EventListener) => {
          docListeners.get(ev)?.delete(fn);
        },
      };
      const winObj = {
        setTimeout,
        clearTimeout,
        addEventListener: (ev: string, fn: EventListener) => {
          if (!winListeners.has(ev)) winListeners.set(ev, new Set());
          winListeners.get(ev)!.add(fn);
        },
        removeEventListener: (ev: string, fn: EventListener) => {
          winListeners.get(ev)?.delete(fn);
        },
      };
      vi.stubGlobal("document", docObj);
      vi.stubGlobal("window", winObj);

      const onResume = vi.fn();
      const onHidden = vi.fn();
      const unbind = bindPageResumeLifecycle(onResume, onHidden, 120);

      // 连续触发唤醒事件应合并为单次防抖重连
      for (const fn of docListeners.get("visibilitychange") ?? []) fn({} as Event);
      for (const fn of winListeners.get("pageshow") ?? []) fn({ persisted: true } as unknown as Event);
      for (const fn of winListeners.get("online") ?? []) fn({} as Event);
      expect(onResume).not.toHaveBeenCalled();

      vi.advanceTimersByTime(120);
      expect(onResume).toHaveBeenCalledTimes(1);

      // 切后台应立刻中止在途请求并取消尚未触发的唤醒定时器
      for (const fn of winListeners.get("online") ?? []) fn({} as Event);
      docObj.visibilityState = "hidden";
      for (const fn of docListeners.get("visibilitychange") ?? []) fn({} as Event);
      vi.advanceTimersByTime(200);
      expect(onHidden).toHaveBeenCalledTimes(1);
      expect(onResume).toHaveBeenCalledTimes(1);

      unbind();
      expect(docListeners.get("visibilitychange")?.size ?? 0).toBe(0);
      expect(winListeners.get("pageshow")?.size ?? 0).toBe(0);
      expect(winListeners.get("online")?.size ?? 0).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
