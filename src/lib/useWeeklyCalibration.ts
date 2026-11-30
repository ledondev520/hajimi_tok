/**
 * Input: React 钩子、GlobalKpiTotals/LivePoolQuotaSnapshot/QuotaCycleInfo 类型、@/lib/format 周校准计算工具与 @/lib/resilientFetch 抗瞬断请求原语。
 * Output: 导出 useWeeklyCalibration Hook 及 resolveLiveWeeklyCalibration / selectActiveWeeklyCalibration 纯函数，封装周配额剩余%读取、只读云端镜像实时快照跟随与按池隔离防抖写回/卸载立即刷盘逻辑。
 * Pos: 看板周配额校准状态逻辑层（src/lib/useWeeklyCalibration.ts），解耦 KpiCards 展示组件与网络同步细节。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { GlobalKpiTotals, LivePoolQuotaSnapshot, QuotaCycleInfo } from "@/types/telemetry";
import {
  computeWeeklyQuotaProjection,
  readStoredJson,
  resolveWeeklyCalibration,
  writeStoredJson,
  type WeeklyQuotaCalibration,
} from "@/lib/format";
import { fetchWithRetry, isSilentFetchAbort } from "@/lib/resilientFetch";

const WEEKLY_CALIBRATION_STORAGE_KEY = "agy_weekly_quota_calibrations_v1";

/** 根据当前 7d 窗口与官方实时快照构造有效周校准对象（跨窗或非法值返回 null） */
export function resolveLiveWeeklyCalibration(
  liveQuota: LivePoolQuotaSnapshot | undefined,
  quotaWindow: QuotaCycleInfo | undefined,
  totals: Pick<GlobalKpiTotals, "estimatedCostUsd" | "totalTokens">
): WeeklyQuotaCalibration | null {
  if (!liveQuota || !quotaWindow?.windowStart || quotaWindow.mode !== "7d") return null;
  if (!Number.isFinite(liveQuota.remainingPct) || liveQuota.remainingPct < 0 || liveQuota.remainingPct >= 100) {
    return null;
  }
  if (liveQuota.windowStart && liveQuota.windowStart !== quotaWindow.windowStart) return null;
  const liveMs = Date.parse(liveQuota.updatedAt);
  const startMs = Date.parse(quotaWindow.windowStart);
  const endMs = quotaWindow.windowEnd ? Date.parse(quotaWindow.windowEnd) : 0;
  if (!Number.isFinite(liveMs) || (startMs > 0 && liveMs < startMs) || (endMs > 0 && liveMs >= endMs)) {
    return null;
  }
  const sampleCostUsd =
    typeof liveQuota.poolCostUsdAtSample === "number" && liveQuota.poolCostUsdAtSample >= 0
      ? liveQuota.poolCostUsdAtSample
      : totals.estimatedCostUsd;
  const sampleTokens =
    typeof liveQuota.poolTokensAtSample === "number" && liveQuota.poolTokensAtSample >= 0
      ? liveQuota.poolTokensAtSample
      : totals.totalTokens;
  if (sampleTokens <= 0) return null;
  return {
    remainingPct: Math.round(liveQuota.remainingPct * 10) / 10,
    calibratedCostUsd: sampleCostUsd,
    calibratedTokens: sampleTokens,
    calibratedAt: liveQuota.updatedAt,
  };
}

/** 在已保存校准与官方实时快照之间择优（只读镜像端优先采纳更新的实时快照，确保与顶栏一致） */
export function selectActiveWeeklyCalibration(
  stored: WeeklyQuotaCalibration | null,
  live: WeeklyQuotaCalibration | null,
  preferLive: boolean
): WeeklyQuotaCalibration | null {
  if (!preferLive || !live) return stored;
  if (!stored) return live;
  const liveMs = Date.parse(live.calibratedAt || "");
  const storedMs = Date.parse(stored.calibratedAt || "");
  return Number.isFinite(liveMs) && (!Number.isFinite(storedMs) || liveMs >= storedMs) ? live : stored;
}

interface UseWeeklyCalibrationArgs {
  totals: GlobalKpiTotals;
  activePoolKey: string;
  quotaWindow?: QuotaCycleInfo;
  liveQuota?: LivePoolQuotaSnapshot;
  isWorkspaceFiltered: boolean;
  activeSource: string;
}

export function useWeeklyCalibration({
  totals,
  activePoolKey,
  quotaWindow,
  liveQuota,
  isWorkspaceFiltered,
  activeSource,
}: UseWeeklyCalibrationArgs) {
  const srcQ = activeSource && activeSource !== "all" ? `source=${encodeURIComponent(activeSource)}` : "";
  const calUrl = srcQ ? `/api/calibrations?${srcQ}` : "/api/calibrations";
  const calStoreKey = srcQ ? `${WEEKLY_CALIBRATION_STORAGE_KEY}:${activeSource}` : WEEKLY_CALIBRATION_STORAGE_KEY;

  const isWeeklyPoolView = Boolean(
    activePoolKey &&
      !isWorkspaceFiltered &&
      quotaWindow?.windowStart &&
      (quotaWindow.mode === "7d" || quotaWindow.mode.startsWith("window:"))
  );
  const [calibrationsSynced, setCalibrationsSynced] = useState(false);
  const [serverReadOnly, setServerReadOnly] = useState(false);
  const [calibrationSyncError, setCalibrationSyncError] = useState("");
  const canWriteWeeklyCalibration = Boolean(
    calibrationsSynced && !serverReadOnly && isWeeklyPoolView && quotaWindow?.mode === "7d"
  );
  const calibrationKey = isWeeklyPoolView ? `${activePoolKey}:${quotaWindow!.windowStart}` : "";
  const [calibrations, setCalibrations] = useState<Record<string, WeeklyQuotaCalibration>>(() =>
    readStoredJson<Record<string, WeeklyQuotaCalibration>>(calStoreKey, {})
  );
  const matchedCalibration = useMemo(
    () =>
      isWeeklyPoolView
        ? resolveWeeklyCalibration(calibrations, activePoolKey, quotaWindow?.windowStart, quotaWindow?.windowEnd)
        : null,
    [calibrations, isWeeklyPoolView, activePoolKey, quotaWindow?.windowStart, quotaWindow?.windowEnd]
  );
  const storedCalibration = matchedCalibration?.calibration ?? null;
  const liveCalibration = useMemo(
    () =>
      isWeeklyPoolView && calibrationKey
        ? resolveLiveWeeklyCalibration(liveQuota, quotaWindow, totals)
        : null,
    [
      isWeeklyPoolView,
      calibrationKey,
      liveQuota,
      quotaWindow,
      totals.estimatedCostUsd,
      totals.totalTokens,
    ]
  );
  const activeCalibration = useMemo(
    () => selectActiveWeeklyCalibration(storedCalibration, liveCalibration, serverReadOnly),
    [storedCalibration, liveCalibration, serverReadOnly]
  );
  const [draftPct, setDraftPct] = useState<string>(() => (activeCalibration ? String(activeCalibration.remainingPct) : ""));

  const userTouchedKeysRef = useRef<Set<string>>(new Set());
  const keyMutationSeqRef = useRef<Map<string, number>>(new Map());
  const deletedAtByKeyRef = useRef<Map<string, number>>(new Map());
  const isUserEditingRef = useRef(false);
  const prevCalibrationKeyRef = useRef(calibrationKey);
  const pendingTimersRef = useRef<Map<string, { timer: number; flush: () => void }>>(new Map());
  const mountedRef = useRef(true);
  const appliedLiveAtRef = useRef("");

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const clearPendingTimer = (k: string) => {
    const pending = pendingTimersRef.current.get(k);
    if (pending) {
      window.clearTimeout(pending.timer);
      pendingTimersRef.current.delete(k);
    }
  };
  const flushAllPendingTimers = () => {
    const entries = [...pendingTimersRef.current.values()];
    pendingTimersRef.current.clear();
    for (const entry of entries) {
      window.clearTimeout(entry.timer);
      entry.flush();
    }
  };

  const bumpKeySeq = (k: string): number => {
    const next = (keyMutationSeqRef.current.get(k) ?? 0) + 1;
    keyMutationSeqRef.current.set(k, next);
    return next;
  };
  const syncAuthoritativeKey = (
    reqKey: string,
    reqSeq: number | undefined,
    payload: { calibrations?: Record<string, WeeklyQuotaCalibration> } | null
  ) => {
    if (keyMutationSeqRef.current.get(reqKey) === reqSeq && !pendingTimersRef.current.has(reqKey)) {
      userTouchedKeysRef.current.delete(reqKey);
    }
    if (!mountedRef.current || !payload?.calibrations || keyMutationSeqRef.current.get(reqKey) !== reqSeq) return;
    const authoritative = payload.calibrations[reqKey];
    setCalibrations((prev) => {
      const next = { ...prev };
      if (authoritative) next[reqKey] = authoritative;
      else delete next[reqKey];
      writeStoredJson(calStoreKey, next);
      return next;
    });
  };

  useEffect(() => {
    let cancelled = false;
    let synced = false;
    let activeController: AbortController | null = null;
    let retryTimer: number | null = null;
    setCalibrationsSynced(false);
    setServerReadOnly(false);

    const scheduleRetryIfUnsynced = () => {
      if (cancelled || synced || retryTimer !== null) return;
      retryTimer = window.setTimeout(() => {
        retryTimer = null;
        if (!cancelled && !synced && document.visibilityState === "visible") {
          void syncFromServer();
        }
      }, 15_000);
    };

    const syncFromServer = async () => {
      if (cancelled) return;
      activeController?.abort();
      const controller = new AbortController();
      activeController = controller;
      try {
        const res = await fetchWithRetry(calUrl, { signal: controller.signal });
        if (cancelled || controller.signal.aborted) return;
        if (!res.ok) {
          const errJson = (await res.json().catch(() => null)) as { error?: string } | null;
          setCalibrationSyncError(errJson?.error || "周校准读取异常");
          scheduleRetryIfUnsynced();
          return;
        }
        const data = (await res.json()) as {
          calibrations?: Record<string, WeeklyQuotaCalibration>;
          initialized?: boolean;
          readOnly?: boolean;
        } | null;
        if (cancelled || controller.signal.aborted || !data?.calibrations) return;
        const isReadOnly = Boolean(data.readOnly);
        setServerReadOnly(isReadOnly);

        if (data.initialized || isReadOnly) {
          setCalibrations((prev) => {
            const next = { ...data.calibrations! };
            for (const k of userTouchedKeysRef.current) {
              if (k in prev) next[k] = prev[k];
              else delete next[k];
            }
            writeStoredJson(calStoreKey, next);
            return next;
          });
          setCalibrationSyncError("");
          synced = true;
          setCalibrationsSynced(true);
          return;
        }

        const local = readStoredJson<Record<string, WeeklyQuotaCalibration>>(calStoreKey, {});
        if (Object.keys(local).length === 0) {
          setCalibrations(data.calibrations);
          writeStoredJson(calStoreKey, data.calibrations);
          setCalibrationSyncError("");
          synced = true;
          setCalibrationsSynced(true);
          return;
        }

        const postRes = await fetch(calUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ batch: local }),
          signal: controller.signal,
        });
        if (cancelled || controller.signal.aborted) return;
        const payload = (await postRes.json().catch(() => null)) as { calibrations?: Record<string, WeeklyQuotaCalibration>; error?: string } | null;
        if ((postRes.ok || postRes.status === 409) && payload?.calibrations) {
          setCalibrations(payload.calibrations);
          writeStoredJson(calStoreKey, payload.calibrations);
          setCalibrationSyncError("");
          synced = true;
          setCalibrationsSynced(true);
        } else if (!cancelled) {
          setCalibrationSyncError(payload?.error || "历史校准迁移失败");
          scheduleRetryIfUnsynced();
        }
      } catch (err) {
        if (cancelled || isSilentFetchAbort(err, controller.signal)) return;
        setCalibrationSyncError("周校准同步失败");
        scheduleRetryIfUnsynced();
      }
    };

    void syncFromServer();
    const onResume = () => {
      if (document.visibilityState === "visible") void syncFromServer();
    };
    document.addEventListener("visibilitychange", onResume);
    window.addEventListener("online", onResume);
    return () => {
      cancelled = true;
      activeController?.abort();
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      document.removeEventListener("visibilitychange", onResume);
      window.removeEventListener("online", onResume);
      flushAllPendingTimers();
    };
  }, [calUrl, calStoreKey]);

  useEffect(() => {
    if (!calibrationsSynced || !canWriteWeeklyCalibration || !calibrationKey || !liveCalibration) return;
    const liveMs = Date.parse(liveCalibration.calibratedAt);
    if (!Number.isFinite(liveMs)) return;
    const liveSig = `${calibrationKey}|${liveCalibration.calibratedAt}|${liveCalibration.remainingPct}|${liveCalibration.calibratedTokens}`;
    if (appliedLiveAtRef.current === liveSig) return;
    const deletedMs = deletedAtByKeyRef.current.get(calibrationKey) ?? 0;
    const activeAtMs = storedCalibration ? Date.parse(storedCalibration.calibratedAt || "") : 0;
    if (Math.max(Number.isFinite(activeAtMs) ? activeAtMs : 0, deletedMs) >= liveMs) {
      appliedLiveAtRef.current = liveSig;
      return;
    }
    appliedLiveAtRef.current = liveSig;
    const reqKey = calibrationKey;
    const reqSeq = bumpKeySeq(reqKey);
    void fetch(calUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: reqKey, source: "auto", ...liveCalibration }),
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((payload) => syncAuthoritativeKey(reqKey, reqSeq, payload))
      .catch(() => undefined);
  }, [calibrationsSynced, canWriteWeeklyCalibration, calibrationKey, liveCalibration, storedCalibration, calUrl]);

  useEffect(() => {
    const keyChanged = prevCalibrationKeyRef.current !== calibrationKey;
    prevCalibrationKeyRef.current = calibrationKey;
    if (keyChanged || !isUserEditingRef.current) {
      if (keyChanged) isUserEditingRef.current = false;
      setDraftPct(activeCalibration ? String(activeCalibration.remainingPct) : "");
    }
  }, [calibrationKey, matchedCalibration?.key, activeCalibration?.remainingPct]);

  const weeklyProjection = useMemo(
    () => computeWeeklyQuotaProjection(activeCalibration, totals.estimatedCostUsd, totals.totalTokens),
    [activeCalibration, totals.estimatedCostUsd, totals.totalTokens]
  );

  const handleRemainingPctChange = (raw: string) => {
    if (!canWriteWeeklyCalibration || !calibrationKey) return;
    const reqKey = calibrationKey;
    isUserEditingRef.current = true;
    userTouchedKeysRef.current.add(reqKey);
    setDraftPct(raw);
    clearPendingTimer(reqKey);
    const trimmed = raw.trim();
    if (!trimmed) {
      const keysToRemove = Array.from(new Set([reqKey, matchedCalibration?.key].filter((k): k is string => Boolean(k))));
      const delSeqMap = new Map<string, number>();
      const deletedAtMs = Date.now();
      const deletedAtIso = new Date(deletedAtMs).toISOString();
      for (const k of keysToRemove) {
        delSeqMap.set(k, bumpKeySeq(k));
        deletedAtByKeyRef.current.set(k, deletedAtMs);
        userTouchedKeysRef.current.add(k);
      }
      setCalibrations((prev) => {
        const next = { ...prev };
        let changed = false;
        for (const k of keysToRemove) {
          if (k in next) { delete next[k]; changed = true; }
        }
        if (!changed) return prev;
        writeStoredJson(calStoreKey, next);
        return next;
      });
      const flush = () => {
        pendingTimersRef.current.delete(reqKey);
        if (pendingTimersRef.current.size === 0) isUserEditingRef.current = false;
        for (const k of keysToRemove) {
          const reqSeq = delSeqMap.get(k);
          void fetch(`/api/calibrations?${srcQ ? `${srcQ}&` : ""}key=${encodeURIComponent(k)}&at=${encodeURIComponent(deletedAtIso)}`, { method: "DELETE" })
            .then((res) => (res.ok ? res.json() : null))
            .then((payload) => syncAuthoritativeKey(k, reqSeq, payload))
            .catch(() => undefined);
        }
      };
      const timer = window.setTimeout(flush, 250);
      pendingTimersRef.current.set(reqKey, { timer, flush });
      return;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed >= 100) return;
    const reqSeq = bumpKeySeq(reqKey);
    deletedAtByKeyRef.current.delete(reqKey);
    const entry: WeeklyQuotaCalibration = {
      remainingPct: parsed,
      calibratedCostUsd: totals.estimatedCostUsd,
      calibratedTokens: totals.totalTokens,
      calibratedAt: new Date().toISOString(),
    };
    setCalibrations((prev) => {
      const next = { ...prev, [reqKey]: entry };
      writeStoredJson(calStoreKey, next);
      return next;
    });
    const flush = () => {
      pendingTimersRef.current.delete(reqKey);
      if (pendingTimersRef.current.size === 0) isUserEditingRef.current = false;
      void fetch(calUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: reqKey, source: "manual", ...entry }),
      })
        .then((res) => (res.ok ? res.json() : null))
        .then((payload) => syncAuthoritativeKey(reqKey, reqSeq, payload))
        .catch(() => undefined);
    };
    const timer = window.setTimeout(flush, 300);
    pendingTimersRef.current.set(reqKey, { timer, flush });
  };

  return {
    isWeeklyPoolView,
    canWriteWeeklyCalibration,
    isCalibrationReadOnly: serverReadOnly,
    calibrationSyncError,
    activeCalibration,
    weeklyProjection,
    draftPct,
    handleRemainingPctChange,
    onDraftBlur: () => {
      isUserEditingRef.current = false;
      const trimmed = draftPct.trim();
      if (trimmed !== "") {
        const parsed = Number(trimmed);
        if (!Number.isFinite(parsed) || parsed < 0 || parsed >= 100) {
          setDraftPct(activeCalibration ? String(activeCalibration.remainingPct) : "");
        }
      }
    },
  };
}
