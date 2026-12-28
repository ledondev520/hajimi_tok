/**
 * Input: node:fs、node:os、node:path、./adapter、./quotaCycle、../src/lib/cacheTtl 与 ../src/types/telemetry 类型契约。
 * Output: 导出 CachedRawTtl、RAW_TTL_CACHE、getLiveQuotaFileSig、toLocalBucketKeys、stripSteps、projectConversationSteps、computePrevCycleComparison、applyQuotaExhaustionToLiveQuota、filterContradictedSharedResets 与 detectMidCycleRefills。
 * Pos: 服务端聚合计算辅助层，提供 TTL 缓存引用表、15 分钟日桶键缓存、轻量列表剥离、跨周期单步精确投影、紧邻上周期环比汇总、官方配额耗尽报错归零校准、被实时配额或已证实 7d 官方锚点对证伪的共识重置过滤及同到期中途补满检测（server/aggregatorHelpers.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  ConversationDetail,
  ConversationUsageSummary,
  CycleComparisonSummary,
  LivePoolQuotaSnapshot,
  QuotaResetEvent,
  StepUsageRecord,
  WeeklyQuotaCalibration,
} from "../src/types/telemetry";
import type { PoolQuotaExhaustedEvent } from "./adapter";
import { analyzeStepCacheTtl } from "../src/lib/cacheTtl";
import { computeQuotaCycleWindow, getStepsTimestampMs, matchesModelQuery } from "./quotaCycle";

export interface CachedRawTtl {
  observations: ReturnType<typeof analyzeStepCacheTtl>["observations"];
}

export const RAW_TTL_CACHE = new WeakMap<StepUsageRecord[], CachedRawTtl>();
const BUCKET_KEY_CACHE = new Map<number, { dayKey: string; dayLabel: string }>();

/** 读取 live-quota.json 的轻量文件指纹（mtimeMs:size:ino），缺失返回 "0" */
export function getLiveQuotaFileSig(customPath?: string): string {
  const p = customPath || process.env.AGY_LIVE_QUOTA_FILE?.trim() || path.join(os.homedir(), ".hamiji-sta", "live-quota.json");
  try { const st = fs.statSync(p); return `${st.mtimeMs}:${st.size}:${st.ino}`; } catch { return "0"; }
}

/** 将毫秒时间戳转换为本地时区的 YYYY-MM-DD 日期键（15 分钟槽缓存，无效时间戳返回 null） */
export function toLocalBucketKeys(tsMs: number): { dayKey: string; dayLabel: string } | null {
  if (!Number.isFinite(tsMs) || tsMs <= 0) return null;
  const slot = Math.floor(tsMs / 900_000);
  const hit = BUCKET_KEY_CACHE.get(slot);
  if (hit) return hit;

  const valid = new Date(tsMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  const mm = pad(valid.getMonth() + 1);
  const dd = pad(valid.getDate());
  const out = { dayKey: `${valid.getFullYear()}-${mm}-${dd}`, dayLabel: `${mm}-${dd}` };
  if (BUCKET_KEY_CACHE.size >= 512) BUCKET_KEY_CACHE.clear();
  BUCKET_KEY_CACHE.set(slot, out);
  return out;
}

/** 剥离 steps 大数组生成轻量会话列表项 */
export function stripSteps(detail: ConversationDetail): ConversationUsageSummary {
  const { steps: _steps, toolUsageCounts: _tools, ...summary } = detail;
  return summary;
}

/** 将会话按单步配额池窗口判定器精确裁剪，杜绝跨周期长会话把旧周期 Token 混入当前周期 */
export function projectConversationSteps(
  conv: ConversationDetail,
  modelQuery: string,
  stepTimeFilter: ((modelName: string, modelId: string, tsMs: number) => boolean) | null,
  keepAsZeroShell = false
): ConversationDetail | null {
  const stepTsList = stepTimeFilter ? getStepsTimestampMs(conv.steps) : null;
  const matchedSteps = conv.steps.filter((s, idx) => {
    if (!matchesModelQuery(s.modelName, s.modelId, modelQuery)) return false;
    if (stepTimeFilter) {
      const ts = stepTsList![idx];
      if (ts <= 0 || !stepTimeFilter(s.modelName, s.modelId, ts)) return false;
    }
    return true;
  });

  if (matchedSteps.length === 0) {
    if (conv.steps.length === 0 && matchesModelQuery(conv.primaryModel, "", modelQuery)) {
      const modTs = Date.parse(conv.lastModifiedAt);
      const inWindow =
        !stepTimeFilter || (!Number.isNaN(modTs) && stepTimeFilter(conv.primaryModel, "", modTs));
      if (inWindow) return conv;
    }
    if (!keepAsZeroShell) return null;
  }

  const modelMap = new Map<string, number>();
  const toolUsageCounts: Record<string, number> = {};
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let thinkingTokens = 0;
  let responseTokens = 0;
  let peakContextUsed = 0;
  let contextLimit = 0;
  let totalLatencyMs = 0;
  let estimatedCostUsd = 0;
  let cacheSavedUsd = 0;

  for (const s of matchedSteps) {
    inputTokens += s.inputTokens;
    cacheReadTokens += s.cacheReadTokens;
    outputTokens += s.outputTokens;
    thinkingTokens += s.thinkingTokens;
    responseTokens += s.responseTokens;
    if (s.contextUsed > peakContextUsed) peakContextUsed = s.contextUsed;
    if (s.contextLimit > contextLimit) contextLimit = s.contextLimit;
    totalLatencyMs += s.latencyMs;
    estimatedCostUsd += s.estimatedCostUsd;
    cacheSavedUsd += s.cacheSavedUsd;
    modelMap.set(s.modelName, (modelMap.get(s.modelName) ?? 0) + s.totalTokens);
    for (const t of s.toolNames) {
      toolUsageCounts[t] = (toolUsageCounts[t] ?? 0) + 1;
    }
  }

  const models = [...modelMap.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([m]) => m);
  const totalTokens = inputTokens + cacheReadTokens + outputTokens;
  const promptSum = inputTokens + cacheReadTokens;
  const lastStep = matchedSteps[matchedSteps.length - 1];
  const lastStepTs = lastStep ? lastStep.timestamp : conv.lastModifiedAt;
  const latestContextUsed = lastStep
    ? lastStep.contextUsed > 0
      ? lastStep.contextUsed
      : lastStep.inputTokens + lastStep.cacheReadTokens
    : 0;

  return {
    ...conv,
    lastModifiedAt: lastStepTs || conv.lastModifiedAt,
    sourceUpdatedAt: conv.lastModifiedAt,
    models: models.length > 0 ? models : conv.models,
    primaryModel: models[0] || conv.primaryModel,
    callCount: matchedSteps.length,
    inputTokens,
    cacheReadTokens,
    outputTokens,
    thinkingTokens,
    responseTokens,
    totalTokens,
    cacheHitRate: promptSum > 0 ? cacheReadTokens / promptSum : 0,
    peakContextUsed,
    latestContextUsed,
    contextLimit,
    totalLatencyMs,
    estimatedCostUsd,
    cacheSavedUsd,
    steps: matchedSteps,
    toolUsageCounts,
  };
}

const round1 = (v: number): number => Math.round(v * 10) / 10;

function calcDeltaPct(cur: number, prev: number): number | null {
  if (!Number.isFinite(prev) || prev <= 0) return null;
  return round1(((cur - prev) / prev) * 100);
}

/** 计算当前 7d 窗口对比紧邻上一等长窗口的环比汇总（若上一窗口无有效调用返回 undefined） */
export function computePrevCycleComparison(
  baseFiltered: ConversationDetail[],
  modelQuery: string,
  current: { totalTokens: number; estimatedCostUsd: number; cacheHitRate: number; callCount: number },
  windowStartIso: string,
  windowEndIso: string
): CycleComparisonSummary | undefined {
  const startMs = Date.parse(windowStartIso);
  const endMs = Date.parse(windowEndIso);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return undefined;
  const spanMs = endMs - startMs;
  const prevEndMs = startMs;
  const prevStartMs = startMs - spanMs;

  let prevInput = 0;
  let prevCache = 0;
  let prevOutput = 0;
  let prevCost = 0;
  let prevCalls = 0;
  for (const conv of baseFiltered) {
    const tsList = getStepsTimestampMs(conv.steps);
    for (let i = 0; i < conv.steps.length; i++) {
      const ts = tsList[i];
      if (ts < prevStartMs || ts >= prevEndMs) continue;
      const st = conv.steps[i];
      if (modelQuery && !matchesModelQuery(st.modelName, st.modelId, modelQuery)) continue;
      prevCalls += 1;
      prevInput += st.inputTokens;
      prevCache += st.cacheReadTokens;
      prevOutput += st.outputTokens;
      prevCost += st.estimatedCostUsd;
    }
  }
  const prevTotalTokens = prevInput + prevCache + prevOutput;
  if (prevCalls === 0 && prevTotalTokens === 0) return undefined;
  const prevPrompt = prevInput + prevCache;
  const prevCacheHitRate = prevPrompt > 0 ? prevCache / prevPrompt : 0;
  return {
    prevWindowStart: new Date(prevStartMs).toISOString(),
    prevWindowEnd: new Date(prevEndMs).toISOString(),
    prevTotalTokens,
    prevEstimatedCostUsd: prevCost,
    prevCacheHitRate,
    prevCallCount: prevCalls,
    tokensDeltaPct: calcDeltaPct(current.totalTokens, prevTotalTokens),
    costDeltaPct: calcDeltaPct(current.estimatedCostUsd, prevCost),
    cacheHitRateDeltaPp: prevPrompt > 0 ? round1((current.cacheHitRate - prevCacheHitRate) * 100) : null,
    callsDeltaPct: calcDeltaPct(current.callCount, prevCalls),
  };
}

/** 若当前 7d 活跃窗口内捕获到官方配额耗尽报错且之后无新成功调用/未过刷新时刻，将对应池剩余精确归零（修正残余 0.1% 仍被拒单的显示） */
export function applyQuotaExhaustionToLiveQuota(
  liveQuota: Record<string, LivePoolQuotaSnapshot>,
  events: PoolQuotaExhaustedEvent[] | undefined,
  allDetails: ConversationDetail[],
  nowMs: number,
  useEnvAnchors: boolean,
  registeredResets: QuotaResetEvent[]
): void {
  if (!events || events.length === 0) return;
  for (const poolKey of ["pool:gemini", "pool:claude"] as const) {
    const poolWin = computeQuotaCycleWindow(
      allDetails, poolKey, "7d", undefined, nowMs, useEnvAnchors, registeredResets
    ).quotaWindow;
    if (poolWin.isIdleReset || !poolWin.windowStart || !poolWin.windowEnd) continue;
    const winStartMs = Date.parse(poolWin.windowStart);
    const winEndMs = Date.parse(poolWin.windowEnd);
    if (!Number.isFinite(winStartMs) || !Number.isFinite(winEndMs) || winEndMs <= winStartMs) continue;

    let latestEv: PoolQuotaExhaustedEvent | null = null;
    let latestEvMs = 0;
    for (const ev of events) {
      if (ev.pool !== poolKey) continue;
      const tsMs = Date.parse(ev.timestamp);
      if (!Number.isFinite(tsMs) || tsMs < winStartMs || tsMs >= winEndMs) continue;
      if (tsMs >= latestEvMs) { latestEvMs = tsMs; latestEv = ev; }
    }
    if (!latestEv) continue;
    if (latestEv.resetTime) {
      const parsedReset = Date.parse(latestEv.resetTime);
      if (Number.isFinite(parsedReset) && parsedReset <= nowMs) continue;
    }

    let latestStepMs = 0, poolCostUsdAtSample = 0, poolTokensAtSample = 0;
    for (const c of allDetails) {
      const tsList = getStepsTimestampMs(c.steps);
      for (let i = 0; i < c.steps.length; i++) {
        const st = c.steps[i], stMs = tsList[i];
        if (stMs < winStartMs || stMs >= winEndMs) continue;
        if (!matchesModelQuery(st.modelName, st.modelId, poolKey)) continue;
        if (st.totalTokens > 0 && stMs > latestStepMs) latestStepMs = stMs;
        if (stMs <= latestEvMs) { poolCostUsdAtSample += st.estimatedCostUsd; poolTokensAtSample += st.totalTokens; }
      }
    }
    if (latestStepMs > latestEvMs) continue;

    const existing = liveQuota[poolKey];
    if (existing) {
      const existingUpdMs = Date.parse(existing.updatedAt);
      if (Number.isFinite(existingUpdMs) && existingUpdMs > latestEvMs && existing.remainingPct >= 5) continue;
      liveQuota[poolKey] = {
        ...existing,
        remainingPct: 0,
        ...(latestEv.resetTime && !existing.resetTime ? { resetTime: latestEv.resetTime } : {}),
      };
    } else {
      liveQuota[poolKey] = {
        remainingPct: 0,
        resetTime: latestEv.resetTime || poolWin.windowEnd,
        updatedAt: latestEv.timestamp,
        windowStart: poolWin.windowStart,
        poolCostUsdAtSample,
        poolTokensAtSample,
      };
    }
  }
}

const SEVEN_DAYS_MS = 7 * 86_400_000;
const SHARED_RESET_JITTER_MS = 30 * 60_000;

/** 过滤被本机未过期官方 live-quota 或已证实 7d 官方锚点对证伪的公共/共识重置（保留 keepCycleEnd 中途重置） */
export function filterContradictedSharedResets(
  resets: QuotaResetEvent[],
  liveQuota: Record<string, LivePoolQuotaSnapshot>,
  nowMs = Date.now()
): QuotaResetEvent[] {
  if (resets.length === 0) return resets;
  const bounds: Partial<Record<"gemini" | "claude", { startMs: number; sampledMs: number }>> = {};
  const spansByPool: Record<"gemini" | "claude", Array<{ start: number; end: number }>> = { gemini: [], claude: [] };
  for (const [poolKey, pool] of [["pool:gemini", "gemini"], ["pool:claude", "claude"]] as const) {
    const snap = liveQuota[poolKey];
    let liveStartMs = 0;
    if (snap?.resetTime && Number.isFinite(snap.remainingPct) && snap.remainingPct < 100) {
      const resetMs = Date.parse(snap.resetTime);
      const sampledMs = Date.parse(snap.updatedAt);
      if (Number.isFinite(resetMs) && Number.isFinite(sampledMs) && resetMs > nowMs && resetMs - nowMs <= SEVEN_DAYS_MS + 600_000) {
        const startMs = resetMs - SEVEN_DAYS_MS;
        if (startMs > 0) {
          liveStartMs = startMs;
          if (sampledMs >= startMs) bounds[pool] = { startMs, sampledMs };
        }
      }
    }
    const anchors: number[] = [];
    for (const r of resets) {
      if (r.source !== "local" || !r.id.startsWith("auto-live:") || r.keepCycleEnd || (r.pool !== pool && r.pool !== "all")) continue;
      const ms = Date.parse(r.timestamp);
      if (Number.isFinite(ms) && ms > 0) anchors.push(ms);
    }
    if (liveStartMs > 0) anchors.push(liveStartMs);
    anchors.sort((a, b) => a - b);
    const deduped: number[] = [];
    for (const ms of anchors) {
      if (deduped.length === 0 || ms - deduped[deduped.length - 1] > SHARED_RESET_JITTER_MS) deduped.push(ms);
    }
    for (let i = 1; i < deduped.length; i++) {
      if (Math.abs((deduped[i] - deduped[i - 1]) - SEVEN_DAYS_MS) <= SHARED_RESET_JITTER_MS) {
        spansByPool[pool].push({ start: deduped[i - 1] + SHARED_RESET_JITTER_MS, end: deduped[i] - SHARED_RESET_JITTER_MS });
      }
    }
  }
  if (!bounds.gemini && !bounds.claude && spansByPool.gemini.length === 0 && spansByPool.claude.length === 0) return resets;
  return resets.filter((r) => {
    if (r.source !== "shared" || r.keepCycleEnd || (r.pool !== "gemini" && r.pool !== "claude")) return true;
    const tsMs = Date.parse(r.timestamp);
    if (!Number.isFinite(tsMs)) return true;
    const bound = bounds[r.pool];
    if (bound && tsMs > bound.startMs + SHARED_RESET_JITTER_MS && tsMs <= bound.sampledMs) return false;
    return !spansByPool[r.pool].some((sp) => tsMs > sp.start && tsMs < sp.end);
  });
}

const REFILL_MIN_JUMP_PP = 15; // 同到期时刻剩余%跳升 >=15pp 判定为官方中途补满/重置
const REFILL_BURST_GAP_MS = 2 * 3_600_000; // 倒扫新调用突发起点时的停顿切分间隔（2 小时）

/** 自动检测“到期时间未变但剩余%大幅跳升（含回到 100%）”的官方中途重置，反推重置发生时刻与原窗口起点 */
export function detectMidCycleRefills(
  liveSnapshots: Record<string, LivePoolQuotaSnapshot>,
  allDetails: ConversationDetail[],
  curResets: QuotaResetEvent[],
  calibrations: Record<string, WeeklyQuotaCalibration>,
  nowMs: number,
  useEnvAnchors: boolean
): Partial<Record<"gemini" | "claude", { refillAtMs: number; prevWindowStartMs: number }>> {
  const out: Partial<Record<"gemini" | "claude", { refillAtMs: number; prevWindowStartMs: number }>> = {};
  for (const [poolKey, poolName] of [["pool:gemini", "gemini"], ["pool:claude", "claude"]] as const) {
    const snap = liveSnapshots[poolKey];
    if (!snap?.resetTime || !Number.isFinite(snap.remainingPct)) continue;
    const resetMs = Date.parse(snap.resetTime);
    const sampledMs = Date.parse(snap.updatedAt);
    if (!Number.isFinite(resetMs) || !Number.isFinite(sampledMs)) continue;
    if (resetMs <= nowMs || resetMs - nowMs > SEVEN_DAYS_MS + 600_000) continue;

    const curWin = computeQuotaCycleWindow(allDetails, poolKey, "7d", undefined, nowMs, useEnvAnchors, curResets).quotaWindow;
    if (curWin.isIdleReset || !curWin.windowStart || !curWin.windowEnd) continue;
    const curWinStartMs = Date.parse(curWin.windowStart);
    const curWinEndMs = Date.parse(curWin.windowEnd);
    if (!Number.isFinite(curWinStartMs) || !Number.isFinite(curWinEndMs)) continue;
    if (Math.abs(resetMs - curWinEndMs) > 3_600_000) continue;

    const prevCal = calibrations[`${poolKey}:${curWin.windowStart}`];
    if (!prevCal || prevCal.calibratedTokens <= 0) continue;
    const prevCalAtMs = Date.parse(prevCal.calibratedAt);
    if (!Number.isFinite(prevCalAtMs) || sampledMs <= prevCalAtMs) continue;
    if (snap.remainingPct - prevCal.remainingPct < REFILL_MIN_JUMP_PP) continue;

    let refillAtMs = sampledMs;
    if (snap.remainingPct < 99.5) {
      const stepTimes: number[] = [];
      for (const conv of allDetails) {
        const tsList = getStepsTimestampMs(conv.steps);
        for (let i = 0; i < conv.steps.length; i++) {
          const t = tsList[i];
          if (t > prevCalAtMs && t <= sampledMs && matchesModelQuery(conv.steps[i].modelName, conv.steps[i].modelId, poolKey)) {
            stepTimes.push(t);
          }
        }
      }
      if (stepTimes.length > 0) {
        stepTimes.sort((a, b) => a - b);
        let burstStart = stepTimes[stepTimes.length - 1];
        for (let i = stepTimes.length - 2; i >= 0; i--) {
          if (burstStart - stepTimes[i] >= REFILL_BURST_GAP_MS) break;
          burstStart = stepTimes[i];
        }
        refillAtMs = burstStart;
      }
    }

    if (refillAtMs > curWinStartMs + 3_600_000 && refillAtMs < curWinEndMs - 60_000) {
      out[poolName] = { refillAtMs, prevWindowStartMs: curWinStartMs };
    }
  }
  return out;
}
