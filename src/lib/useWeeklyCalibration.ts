/**
 * Input: React 钩子、GlobalKpiTotals/LivePoolQuotaSnapshot/QuotaCycleInfo 类型、@/lib/format 周校准计算工具与 @/lib/resilientFetch 抗瞬断请求原语。
 * Output: 导出 useWeeklyCalibration Hook 及 resolveLiveWeeklyCalibration / selectActiveWeeklyCalibration / classifyRemainingPctInput / classifyExternalCostInput / applyRemainingPctInputGate / mergeServerCalibrations / 跨卸载持久化写回队列与单键版本保护函数，封装周配额剩余%读取、另端美元消耗补录、只读云端镜像实时快照跟随、非法草稿防误取消、跨切换/卸载失败写回自动重放与慢 GET 防回滚逻辑。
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
import { isLoopbackOrigin } from "@/lib/summaryCache";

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
  const chosen = Number.isFinite(liveMs) && (!Number.isFinite(storedMs) || liveMs >= storedMs) ? live : stored;
  if (chosen === live && stored.externalCostUsd && stored.externalCostUsd > 0 && live.externalCostUsd === undefined) {
    return { ...live, externalCostUsd: stored.externalCostUsd };
  }
  return chosen;
}

/** 校验另端消耗美元输入：允许可选前置 $，空串归零，[0, 1_000_000] 保留两位小数 */
export function classifyExternalCostInput(
  raw: string
): { kind: "valid"; value: number } | { kind: "invalid" } {
  const cleaned = raw.trim().replace(/^\$\s*/, "");
  if (!cleaned) return { kind: "valid", value: 0 };
  const parsed = Number(cleaned);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1_000_000) return { kind: "invalid" };
  return { kind: "valid", value: Math.round(parsed * 100) / 100 };
}

export type RemainingPctInputAction =
  | { kind: "clear" }
  | { kind: "valid"; value: number }
  | { kind: "invalid" };

/** 校验周剩余百分比输入：空串清空，[0, 100) 有效，其余视为临时草稿 */
export function classifyRemainingPctInput(raw: string): RemainingPctInputAction {
  const trimmed = raw.trim();
  if (!trimmed) return { kind: "clear" };
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed >= 100) return { kind: "invalid" };
  return { kind: "valid", value: parsed };
}

/** 仅在输入为有效值或清空时才标记键已编辑并取消旧防抖定时器，防止非法草稿（如 100）误杀前一次有效写回 */
export function applyRemainingPctInputGate(
  raw: string,
  reqKey: string,
  userTouchedKeys: Set<string>,
  cancelPendingKey: (key: string) => void
): RemainingPctInputAction {
  const action = classifyRemainingPctInput(raw);
  if (action.kind === "invalid") return action;
  userTouchedKeys.add(reqKey);
  cancelPendingKey(reqKey);
  return action;
}

export interface DurableCalibrationWrite {
  seq: number;
  kind: "upsert" | "delete";
  entry?: WeeklyQuotaCalibration;
  deletedAtIso?: string;
  srcQ: string;
  calStoreKey: string;
}

interface ScopeSyncListener {
  userTouchedKeys: Set<string>;
  pendingTimers: Map<string, unknown>;
  onConfirmed: (reqKey: string, authoritative: WeeklyQuotaCalibration | undefined) => void;
  onFailed: () => void;
}

const durableFailedOpsByScope = new Map<string, Map<string, DurableCalibrationWrite>>();
const durableInFlightByScope = new Map<string, Map<string, number>>();
const durableKeySeqMap = new Map<string, number>();
const keyVersionMap = new Map<string, number>();
const activeScopeListeners = new Map<string, ScopeSyncListener>();
let nextDurableSeq = 0;

function scopeKey(calStoreKey: string, k: string): string {
  return `${calStoreKey}::${k}`;
}

export function getDurableFailedOps(calStoreKey: string): Map<string, DurableCalibrationWrite> {
  let map = durableFailedOpsByScope.get(calStoreKey);
  if (!map) {
    map = new Map();
    durableFailedOpsByScope.set(calStoreKey, map);
  }
  return map;
}

function getScopeInFlight(calStoreKey: string): Map<string, number> {
  let map = durableInFlightByScope.get(calStoreKey);
  if (!map) {
    map = new Map();
    durableInFlightByScope.set(calStoreKey, map);
  }
  return map;
}

export function getCalibrationKeyVersion(calStoreKey: string, k: string): number {
  return keyVersionMap.get(scopeKey(calStoreKey, k)) ?? 0;
}

/** 递增单键版本（用户编辑/删除与服务端确认时都递增，防止确认前发起的慢 GET 覆盖新值） */
export function bumpCalibrationKeyVersion(calStoreKey: string, k: string): number {
  const ck = scopeKey(calStoreKey, k);
  const next = (keyVersionMap.get(ck) ?? 0) + 1;
  keyVersionMap.set(ck, next);
  return next;
}

/** 为单次写回分配全局递增序号并同步递增键版本 */
export function bumpCalibrationKeyMutation(calStoreKey: string, k: string): number {
  nextDurableSeq += 1;
  durableKeySeqMap.set(scopeKey(calStoreKey, k), nextDurableSeq);
  bumpCalibrationKeyVersion(calStoreKey, k);
  return nextDurableSeq;
}

/** 在发起 GET 前快照当前作用域全部单键版本 */
export function snapshotScopeKeyVersions(calStoreKey: string): Map<string, number> {
  const prefix = `${calStoreKey}::`;
  const snap = new Map<string, number>();
  for (const [ck, ver] of keyVersionMap) {
    if (ck.startsWith(prefix)) snap.set(ck.slice(prefix.length), ver);
  }
  return snap;
}

/** 挂载时从模块级持久化失败/在途队列恢复受保护键，防止首次 GET 覆盖未同步编辑 */
export function createInitialTouchedKeys(calStoreKey: string): Set<string> {
  const keys = new Set<string>();
  const failed = durableFailedOpsByScope.get(calStoreKey);
  if (failed) for (const k of failed.keys()) keys.add(k);
  const inFlight = durableInFlightByScope.get(calStoreKey);
  if (inFlight) for (const k of inFlight.keys()) keys.add(k);
  return keys;
}

/** 汇总 GET 合并时须保护的键：用户未确认编辑、持久化失败/在途写回、或 GET 期间版本变化键 */
export function collectProtectedCalibrationKeys(
  calStoreKey: string,
  userTouchedKeys: Iterable<string>,
  startVersionByKey: Map<string, number>
): Set<string> {
  const protectedKeys = new Set<string>(userTouchedKeys);
  const failed = durableFailedOpsByScope.get(calStoreKey);
  if (failed) for (const k of failed.keys()) protectedKeys.add(k);
  const inFlight = durableInFlightByScope.get(calStoreKey);
  if (inFlight) for (const k of inFlight.keys()) protectedKeys.add(k);
  const prefix = `${calStoreKey}::`;
  for (const [ck, curVer] of keyVersionMap) {
    if (!ck.startsWith(prefix)) continue;
    const k = ck.slice(prefix.length);
    if ((startVersionByKey.get(k) ?? 0) !== curVer) protectedKeys.add(k);
  }
  return protectedKeys;
}

/** 根据 POST/DELETE 结果收敛模块级持久化队列：失败保留并排队，确认后写回存储、递增版本再释放 */
export function reconcileDurableCalibrationMutation(
  calStoreKey: string,
  reqKey: string,
  reqSeq: number | undefined,
  payload: { calibrations?: Record<string, WeeklyQuotaCalibration> } | null,
  writeOp?: DurableCalibrationWrite,
  userTouchedKeys?: Set<string>
): { status: "stale" | "failed" } | { status: "confirmed"; authoritative: WeeklyQuotaCalibration | undefined } {
  const ck = scopeKey(calStoreKey, reqKey);
  const inFlight = durableInFlightByScope.get(calStoreKey);
  if (reqSeq !== undefined && inFlight?.get(reqKey) === reqSeq) inFlight.delete(reqKey);
  const failedMap = durableFailedOpsByScope.get(calStoreKey);
  if (reqSeq === undefined || durableKeySeqMap.get(ck) !== reqSeq) {
    if (reqSeq !== undefined && failedMap?.get(reqKey)?.seq === reqSeq) failedMap.delete(reqKey);
    return { status: "stale" };
  }
  const listener = activeScopeListeners.get(calStoreKey);
  if (!payload?.calibrations) {
    if (writeOp && !listener?.pendingTimers.has(reqKey)) {
      getDurableFailedOps(calStoreKey).set(reqKey, writeOp);
    }
    if (writeOp) listener?.onFailed();
    return { status: "failed" };
  }
  failedMap?.delete(reqKey);
  const touched = listener?.userTouchedKeys ?? userTouchedKeys;
  if (touched && !listener?.pendingTimers.has(reqKey)) touched.delete(reqKey);
  bumpCalibrationKeyVersion(calStoreKey, reqKey);
  const authoritative = payload.calibrations[reqKey];
  // 卸载后完成的确认同样写回 localStorage，确保切回账号时本地基线一致
  const stored = readStoredJson<Record<string, WeeklyQuotaCalibration>>(calStoreKey, {});
  const nextStored = { ...stored };
  if (authoritative) nextStored[reqKey] = authoritative;
  else delete nextStored[reqKey];
  writeStoredJson(calStoreKey, nextStored);
  listener?.onConfirmed(reqKey, authoritative);
  return { status: "confirmed", authoritative };
}

/** 执行单条可跨卸载恢复的 POST/DELETE 写回 */
export async function executeDurableCalibrationWrite(
  reqKey: string,
  op: DurableCalibrationWrite,
  fetchImpl: typeof fetch = fetch,
  userTouchedKeys?: Set<string>
): Promise<{ status: "stale" | "failed" } | { status: "confirmed"; authoritative: WeeklyQuotaCalibration | undefined }> {
  const ck = scopeKey(op.calStoreKey, reqKey);
  if (durableKeySeqMap.get(ck) !== op.seq) {
    const failedMap = durableFailedOpsByScope.get(op.calStoreKey);
    if (failedMap?.get(reqKey)?.seq === op.seq) failedMap.delete(reqKey);
    return { status: "stale" };
  }
  getScopeInFlight(op.calStoreKey).set(reqKey, op.seq);
  const calUrl = op.srcQ ? `/api/calibrations?${op.srcQ}` : "/api/calibrations";
  const url =
    op.kind === "delete"
      ? `/api/calibrations?${op.srcQ ? `${op.srcQ}&` : ""}key=${encodeURIComponent(reqKey)}&at=${encodeURIComponent(op.deletedAtIso || new Date().toISOString())}`
      : calUrl;
  const init: RequestInit =
    op.kind === "delete"
      ? { method: "DELETE" }
      : {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ key: reqKey, source: "manual", ...op.entry }),
        };
  const payload = await fetchImpl(url, init)
    .then((res) => (res.ok ? (res.json().catch(() => null) as Promise<{ calibrations?: Record<string, WeeklyQuotaCalibration> } | null>) : null))
    .catch(() => null);
  return reconcileDurableCalibrationMutation(op.calStoreKey, reqKey, op.seq, payload, op, userTouchedKeys);
}

/** 按 seq 顺序重放当前作用域的失败写回（仅在服务端确认后才从持久化队列清除） */
export async function replayDurableFailedCalibrations(
  calStoreKey: string,
  fetchImpl: typeof fetch = fetch,
  userTouchedKeys?: Set<string>
): Promise<void> {
  const failedMap = durableFailedOpsByScope.get(calStoreKey);
  if (!failedMap || failedMap.size === 0) return;
  const inFlight = getScopeInFlight(calStoreKey);
  const ordered = [...failedMap.entries()].sort((a, b) => a[1].seq - b[1].seq);
  for (const [k, op] of ordered) {
    if (durableKeySeqMap.get(scopeKey(calStoreKey, k)) !== op.seq) {
      if (failedMap.get(k)?.seq === op.seq) failedMap.delete(k);
      continue;
    }
    if (activeScopeListeners.get(calStoreKey)?.pendingTimers.has(k) || inFlight.get(k) === op.seq) continue;
    await executeDurableCalibrationWrite(k, op, fetchImpl, userTouchedKeys);
  }
}

/** 合并服务端 GET 校准表，保护本地尚未确认的用户修改与新确认结果不被旧服务端数据覆盖 */
export function mergeServerCalibrations(
  serverCalibrations: Record<string, WeeklyQuotaCalibration>,
  localCalibrations: Record<string, WeeklyQuotaCalibration>,
  protectedKeys: Iterable<string>
): Record<string, WeeklyQuotaCalibration> {
  const next = { ...serverCalibrations };
  for (const k of protectedKeys) {
    if (k in localCalibrations) next[k] = localCalibrations[k];
    else delete next[k];
  }
  return next;
}

/** 测试用清理钩子：重置模块级持久化失败队列与单键版本表 */
export function clearDurableCalibrationQueueForTest(): void {
  durableFailedOpsByScope.clear();
  durableInFlightByScope.clear();
  durableKeySeqMap.clear();
  keyVersionMap.clear();
  activeScopeListeners.clear();
  nextDurableSeq = 0;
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
  // 远程非环回镜像默认以只读态启动，使首屏 0ms 即采纳更新的 liveQuota（避免 GET /api/calibrations 慢或超时时闪现/卡死多日前旧周剩）
  const [serverReadOnly, setServerReadOnly] = useState(() => !isLoopbackOrigin());
  const [calibrationSyncError, setCalibrationSyncError] = useState(() =>
    getDurableFailedOps(calStoreKey).size > 0 ? "周校准保存失败，恢复连接后自动重试" : ""
  );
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
  const [draftExternalCost, setDraftExternalCost] = useState<string>(() =>
    activeCalibration?.externalCostUsd && activeCalibration.externalCostUsd > 0
      ? String(activeCalibration.externalCostUsd)
      : ""
  );

  const userTouchedKeysRef = useRef<Set<string>>(createInitialTouchedKeys(calStoreKey));
  const deletedAtByKeyRef = useRef<Map<string, number>>(new Map());
  const isUserEditingRef = useRef(false);
  const isUserEditingExternalRef = useRef(false);
  const prevCalibrationKeyRef = useRef(calibrationKey);
  const prevCalStoreKeyRef = useRef(calStoreKey);
  const pendingTimersRef = useRef<Map<string, { timer: number; flush: () => void }>>(new Map());
  const appliedLiveAtRef = useRef("");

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

  useEffect(() => {
    let cancelled = false;
    let synced = false;
    let activeController: AbortController | null = null;
    let retryTimer: number | null = null;
    if (prevCalStoreKeyRef.current !== calStoreKey) {
      prevCalStoreKeyRef.current = calStoreKey;
      userTouchedKeysRef.current = createInitialTouchedKeys(calStoreKey);
      setCalibrations(readStoredJson<Record<string, WeeklyQuotaCalibration>>(calStoreKey, {}));
      setCalibrationSyncError(getDurableFailedOps(calStoreKey).size > 0 ? "周校准保存失败，恢复连接后自动重试" : "");
    } else {
      for (const k of createInitialTouchedKeys(calStoreKey)) userTouchedKeysRef.current.add(k);
    }
    setCalibrationsSynced(false);
    setServerReadOnly(!isLoopbackOrigin());

    const listener: ScopeSyncListener = {
      userTouchedKeys: userTouchedKeysRef.current,
      pendingTimers: pendingTimersRef.current,
      onConfirmed: (reqKey, authoritative) => {
        if (cancelled) return;
        if (getDurableFailedOps(calStoreKey).size === 0) setCalibrationSyncError("");
        setCalibrations((prev) => {
          const next = { ...prev };
          if (authoritative) next[reqKey] = authoritative;
          else delete next[reqKey];
          writeStoredJson(calStoreKey, next);
          return next;
        });
      },
      onFailed: () => {
        if (!cancelled) setCalibrationSyncError("周校准保存失败，恢复连接后自动重试");
      },
    };
    activeScopeListeners.set(calStoreKey, listener);

    const replayFailed = () => replayDurableFailedCalibrations(calStoreKey);

    const scheduleRetryIfUnsynced = () => {
      if (cancelled || synced || retryTimer !== null) return;
      retryTimer = window.setTimeout(() => {
        retryTimer = null;
        if (!cancelled && !synced && document.visibilityState === "visible") {
          void replayFailed().then(() => {
            if (!cancelled && !synced && document.visibilityState === "visible") void syncFromServer();
          });
        }
      }, 15_000);
    };

    const applyServerCalibrations = (
      serverMap: Record<string, WeeklyQuotaCalibration>,
      startVersionByKey: Map<string, number>
    ) => {
      setCalibrations((prev) => {
        const protectedKeys = collectProtectedCalibrationKeys(
          calStoreKey,
          userTouchedKeysRef.current,
          startVersionByKey
        );
        const next = mergeServerCalibrations(serverMap, prev, protectedKeys);
        writeStoredJson(calStoreKey, next);
        return next;
      });
      if (getDurableFailedOps(calStoreKey).size === 0) setCalibrationSyncError("");
      synced = true;
      setCalibrationsSynced(true);
    };

    const syncFromServer = async () => {
      if (cancelled) return;
      activeController?.abort();
      const controller = new AbortController();
      activeController = controller;
      const startVersionByKey = snapshotScopeKeyVersions(calStoreKey);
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
          applyServerCalibrations(data.calibrations, startVersionByKey);
          return;
        }

        const local = readStoredJson<Record<string, WeeklyQuotaCalibration>>(calStoreKey, {});
        if (Object.keys(local).length === 0) {
          applyServerCalibrations(data.calibrations, startVersionByKey);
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
          applyServerCalibrations(payload.calibrations, startVersionByKey);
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

    if (getDurableFailedOps(calStoreKey).size > 0) {
      void replayFailed().then(() => {
        if (!cancelled) void syncFromServer();
      });
    } else {
      void syncFromServer();
    }
    const onResume = () => {
      if (document.visibilityState !== "visible") return;
      void replayFailed().then(() => {
        if (!cancelled && document.visibilityState === "visible") void syncFromServer();
      });
    };
    const onOnline = () => {
      void replayFailed().then(() => {
        if (!cancelled && document.visibilityState === "visible") void syncFromServer();
      });
    };
    document.addEventListener("visibilitychange", onResume);
    window.addEventListener("online", onOnline);
    return () => {
      cancelled = true;
      activeController?.abort();
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      document.removeEventListener("visibilitychange", onResume);
      window.removeEventListener("online", onOnline);
      if (activeScopeListeners.get(calStoreKey) === listener) {
        activeScopeListeners.delete(calStoreKey);
      }
      // 严禁清空模块级 durableFailedOps；卸载前立即刷出待发防抖请求，若卸载后失败仍持久化待切回重放
      flushAllPendingTimers();
    };
  }, [calUrl, calStoreKey]);

  useEffect(() => {
    if (!calibrationsSynced || !canWriteWeeklyCalibration || !calibrationKey || !liveCalibration) return;
    if (
      getDurableFailedOps(calStoreKey).has(calibrationKey) ||
      getScopeInFlight(calStoreKey).has(calibrationKey) ||
      pendingTimersRef.current.has(calibrationKey)
    ) {
      return;
    }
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
    const reqSeq = bumpCalibrationKeyMutation(calStoreKey, reqKey);
    void fetch(calUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: reqKey, source: "auto", ...liveCalibration }),
    })
      .then((res) => (res.ok ? res.json().catch(() => null) : null))
      .catch(() => null)
      .then((payload) => reconcileDurableCalibrationMutation(calStoreKey, reqKey, reqSeq, payload));
  }, [calibrationsSynced, canWriteWeeklyCalibration, calibrationKey, liveCalibration, storedCalibration, calUrl, calStoreKey]);

  useEffect(() => {
    const keyChanged = prevCalibrationKeyRef.current !== calibrationKey;
    prevCalibrationKeyRef.current = calibrationKey;
    if (keyChanged) {
      isUserEditingRef.current = false;
      isUserEditingExternalRef.current = false;
    }
    if (keyChanged || !isUserEditingRef.current) {
      setDraftPct(activeCalibration ? String(activeCalibration.remainingPct) : "");
    }
    if (keyChanged || !isUserEditingExternalRef.current) {
      setDraftExternalCost(
        activeCalibration?.externalCostUsd && activeCalibration.externalCostUsd > 0
          ? String(activeCalibration.externalCostUsd)
          : ""
      );
    }
  }, [calibrationKey, matchedCalibration?.key, activeCalibration?.remainingPct, activeCalibration?.externalCostUsd]);

  const weeklyProjection = useMemo(
    () => computeWeeklyQuotaProjection(activeCalibration, totals.estimatedCostUsd, totals.totalTokens),
    [activeCalibration, totals.estimatedCostUsd, totals.totalTokens]
  );

  const handleRemainingPctChange = (raw: string) => {
    if (!canWriteWeeklyCalibration || !calibrationKey) return;
    const reqKey = calibrationKey;
    isUserEditingRef.current = true;
    setDraftPct(raw);
    const action = applyRemainingPctInputGate(raw, reqKey, userTouchedKeysRef.current, clearPendingTimer);
    if (action.kind === "invalid") return;
    if (action.kind === "clear") {
      const keysToRemove = Array.from(new Set([reqKey, matchedCalibration?.key].filter((k): k is string => Boolean(k))));
      const delOps: Array<{ key: string; op: DurableCalibrationWrite }> = [];
      const deletedAtMs = Date.now();
      const deletedAtIso = new Date(deletedAtMs).toISOString();
      for (const k of keysToRemove) {
        clearPendingTimer(k);
        const seq = bumpCalibrationKeyMutation(calStoreKey, k);
        getDurableFailedOps(calStoreKey).delete(k);
        deletedAtByKeyRef.current.set(k, deletedAtMs);
        userTouchedKeysRef.current.add(k);
        delOps.push({ key: k, op: { seq, kind: "delete", deletedAtIso, srcQ, calStoreKey } });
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
        for (const item of delOps) {
          void executeDurableCalibrationWrite(item.key, item.op);
        }
      };
      const timer = window.setTimeout(flush, 250);
      pendingTimersRef.current.set(reqKey, { timer, flush });
      return;
    }
    const parsed = action.value;
    const reqSeq = bumpCalibrationKeyMutation(calStoreKey, reqKey);
    getDurableFailedOps(calStoreKey).delete(reqKey);
    deletedAtByKeyRef.current.delete(reqKey);
    const entry: WeeklyQuotaCalibration = {
      remainingPct: parsed,
      calibratedCostUsd: totals.estimatedCostUsd,
      calibratedTokens: totals.totalTokens,
      calibratedAt: new Date().toISOString(),
      ...(activeCalibration?.externalCostUsd && activeCalibration.externalCostUsd > 0
        ? { externalCostUsd: activeCalibration.externalCostUsd }
        : {}),
    };
    const op: DurableCalibrationWrite = {
      seq: reqSeq,
      kind: "upsert",
      entry,
      srcQ,
      calStoreKey,
    };
    setCalibrations((prev) => {
      const next = { ...prev, [reqKey]: entry };
      writeStoredJson(calStoreKey, next);
      return next;
    });
    const flush = () => {
      pendingTimersRef.current.delete(reqKey);
      if (pendingTimersRef.current.size === 0) isUserEditingRef.current = false;
      void executeDurableCalibrationWrite(reqKey, op);
    };
    const timer = window.setTimeout(flush, 300);
    pendingTimersRef.current.set(reqKey, { timer, flush });
  };

  const handleExternalCostChange = (raw: string) => {
    if (!canWriteWeeklyCalibration || !calibrationKey || !activeCalibration) return;
    const reqKey = calibrationKey;
    isUserEditingExternalRef.current = true;
    setDraftExternalCost(raw);
    const action = classifyExternalCostInput(raw);
    if (action.kind === "invalid") return;
    clearPendingTimer(reqKey);
    userTouchedKeysRef.current.add(reqKey);
    const reqSeq = bumpCalibrationKeyMutation(calStoreKey, reqKey);
    getDurableFailedOps(calStoreKey).delete(reqKey);
    deletedAtByKeyRef.current.delete(reqKey);
    const entry: WeeklyQuotaCalibration = {
      remainingPct: activeCalibration.remainingPct,
      calibratedCostUsd: activeCalibration.calibratedCostUsd,
      calibratedTokens: activeCalibration.calibratedTokens,
      calibratedAt: new Date().toISOString(),
      ...(action.value > 0 ? { externalCostUsd: action.value } : {}),
    };
    const op: DurableCalibrationWrite = { seq: reqSeq, kind: "upsert", entry, srcQ, calStoreKey };
    setCalibrations((prev) => {
      const next = { ...prev, [reqKey]: entry };
      writeStoredJson(calStoreKey, next);
      return next;
    });
    const flush = () => {
      pendingTimersRef.current.delete(reqKey);
      if (pendingTimersRef.current.size === 0) {
        isUserEditingRef.current = false;
        isUserEditingExternalRef.current = false;
      }
      void executeDurableCalibrationWrite(reqKey, op);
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
    draftExternalCost,
    handleRemainingPctChange,
    handleExternalCostChange,
    onDraftBlur: () => {
      isUserEditingRef.current = false;
      if (classifyRemainingPctInput(draftPct).kind === "invalid") {
        setDraftPct(activeCalibration ? String(activeCalibration.remainingPct) : "");
      }
    },
    onExternalCostBlur: () => {
      isUserEditingExternalRef.current = false;
      const saved =
        activeCalibration?.externalCostUsd && activeCalibration.externalCostUsd > 0
          ? String(activeCalibration.externalCostUsd)
          : "";
      setDraftExternalCost(saved);
    },
  };
}
