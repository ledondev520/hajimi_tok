/**
 * Input: 浏览器全局 fetch、AbortController、document 可见性状态与可选重试/超时参数。
 * Output: 导出 fetchWithRetry（瞬断退避重试 + 单次超时）、isSilentFetchAbort（识别 Safari 后台/取消假错）、isTransientNetworkError 与 bindPageResumeLifecycle。
 * Pos: 前端抗 Safari/iOS WebKit 网络瞬断与 BFCache 唤醒竞态的轻量请求原语（src/lib/resilientFetch.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */

const RETRYABLE_HTTP_STATUS = new Set([502, 503, 504]);
const DEFAULT_RETRY_DELAYS_MS = [300, 900];
const DEFAULT_TIMEOUT_MS = 12_000;

/** fetchWithRetry 配置项 */
export interface ResilientFetchOptions {
  retryDelaysMs?: readonly number[];
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/** 判定是否为浏览器网络层瞬断错误（含 Safari "Load failed"、Chrome "Failed to fetch" 与请求超时） */
export function isTransientNetworkError(err: unknown): boolean {
  if (err instanceof TypeError) return true;
  if (err instanceof Error) {
    return /load failed|failed to fetch|networkerror|network request failed|fetch timeout/i.test(
      err.message
    );
  }
  return false;
}

/**
 * 职责：判定异常是否应静默吞掉而非弹出红条（避免 Safari 切后台/取消请求时抛 "Load failed" 留下幽灵报错）。
 * 参数：err — 捕获异常；signal — 本次调用外层取消信号。
 * 返回值：true 表示属于取消或后台挂起导致的静默中止。
 */
export function isSilentFetchAbort(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (err instanceof DOMException && err.name === "AbortError") return true;
  if (err instanceof Error && err.name === "AbortError") return true;
  if (
    typeof document !== "undefined" &&
    document.visibilityState === "hidden" &&
    isTransientNetworkError(err)
  ) {
    return true;
  }
  return false;
}

/** 可被外层 AbortSignal 中断的轻量退避等待 */
function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * 职责：对 GET 统计接口执行带单次超时与短退避自动重试的 fetch，平滑消化 Safari 唤醒瞬断、旧 Keep-Alive 断链与冷启动 502/503/504。
 * 思路：1) 每次尝试绑定独立超时控制器并与外层 signal 联动；2) 仅对瞬断错误或 502/503/504 重试；3) 外层已取消或页面转后台时立即停止重试。
 * 参数：input — 请求 URL；init — RequestInit；options — 重试退避与单次超时配置。
 * 返回值：最终 Response 对象。
 */
export async function fetchWithRetry(
  input: RequestInfo | URL,
  init: RequestInit = {},
  options: ResilientFetchOptions = {}
): Promise<Response> {
  const retryDelays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchFn = options.fetchImpl ?? fetch;
  const outerSignal = init.signal ?? undefined;

  for (let attempt = 0; ; attempt += 1) {
    if (outerSignal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }

    const attemptController = new AbortController();
    let timedOut = false;
    const onOuterAbort = () => attemptController.abort();
    outerSignal?.addEventListener("abort", onOuterAbort, { once: true });
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            attemptController.abort();
          }, timeoutMs)
        : null;

    let res: Response | null = null;
    let lastErr: unknown = null;
    try {
      res = await fetchFn(input, { ...init, signal: attemptController.signal });
    } catch (err) {
      if (outerSignal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      lastErr = timedOut ? new Error("Fetch timeout") : err;
    } finally {
      if (timer !== null) clearTimeout(timer);
      outerSignal?.removeEventListener("abort", onOuterAbort);
    }

    const canRetry =
      attempt < retryDelays.length &&
      !outerSignal?.aborted &&
      (typeof document === "undefined" || document.visibilityState !== "hidden");

    if (res) {
      if (!RETRYABLE_HTTP_STATUS.has(res.status) || !canRetry) {
        return res;
      }
      void res.body?.cancel().catch(() => undefined);
    } else if (!isTransientNetworkError(lastErr) || !canRetry) {
      throw lastErr;
    }

    await sleepWithSignal(retryDelays[attempt], outerSignal);
  }
}

/**
 * 职责：统一绑定前台可见、BFCache 恢复（pageshow）与联网恢复（online）防抖重连监听，切后台时主动中止在途请求。
 * 参数：onResume — 恢复前台后回调；onHidden — 切入后台时回调；debounceMs — 唤醒防抖延时（避开 Safari 0ms 网络未就绪）。
 * 返回值：解绑全部事件与定时器的清理函数。
 */
export function bindPageResumeLifecycle(
  onResume: () => void,
  onHidden: () => void,
  debounceMs = 120
): () => void {
  let resumeTimer: number | null = null;
  const scheduleResume = () => {
    if (document.visibilityState !== "visible") return;
    if (resumeTimer !== null) window.clearTimeout(resumeTimer);
    resumeTimer = window.setTimeout(() => {
      resumeTimer = null;
      onResume();
    }, debounceMs);
  };
  const onVisibility = () => {
    if (document.visibilityState === "hidden") {
      if (resumeTimer !== null) {
        window.clearTimeout(resumeTimer);
        resumeTimer = null;
      }
      onHidden();
      return;
    }
    scheduleResume();
  };
  const onPageShow = (e: PageTransitionEvent) => {
    if (e.persisted) scheduleResume();
  };
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("pageshow", onPageShow);
  window.addEventListener("online", scheduleResume);
  return () => {
    if (resumeTimer !== null) window.clearTimeout(resumeTimer);
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("pageshow", onPageShow);
    window.removeEventListener("online", scheduleResume);
  };
}
