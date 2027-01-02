/**
 * Input: ./aggregatorHelpers、./scanner、./pricing、./quotaCycle、./resetStore 与 ../src/types/telemetry 类型契约。
 * Output: 导出 createTelemetryService() 及配额池匹配与周期切分重导出，实现 TelemetryProvider。
 * Pos: 服务端聚合计算层，衔接底层增量扫描器、配额周期引擎与上层 HTTP API / CLI。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import type {
  CallNodePoint, ConversationDetail, ConversationUsageSummary, DashboardSummaryPayload,
  GlobalKpiTotals, LivePoolQuotaSnapshot, ModelPriceRate, ModelUsageBreakdown, QuotaCycleMode, QuotaResetEvent,
  StepUsageRecord, TelemetryFilterOptions, TelemetryProvider, UsageTimeBucket, WorkspaceUsageBreakdown,
} from "../src/types/telemetry";
import { applyQuotaExhaustionToLiveQuota, computePrevCycleComparison, detectMidCycleRefills, filterContradictedSharedResets, getLiveQuotaFileSig, projectConversationSteps, RAW_TTL_CACHE, stripSteps, toLocalBucketKeys } from "./aggregatorHelpers";
import { DEFAULT_MODEL_PRICING } from "./pricing";
import { computeQuotaCycleWindow, getStepsTimestampMs, matchesModelQuery, resolveQuotaCycleBlocks, type PoolWindowsOverride } from "./quotaCycle";
import { createTelemetryScanner, TEMP_CHAT_WORKSPACE } from "./scanner";
import { createCalibrationStore, createResetStore, mergeLiveQuotaSnapshots, readLiveQuotaSnapshots } from "./resetStore";
import {
  aggregateCacheTtlObservations,
  analyzeStepCacheTtl,
  type CacheTtlObservation,
  type StepCacheTtlAnnotation,
} from "../src/lib/cacheTtl";
import { attachConversationGroupMembers } from "../src/lib/conversationGroups";

export { matchesModelQuery, resolveQuotaCycleBlocks };

const MAX_CALL_TIMELINE_NODES = 5000; // 折线图返回的调用节点上限，确保几千轮长程工作也能完整查看全量节点曲线

/** 服务端内部扩展查询选项（支持多账号聚合下按配额池或按源覆写周期时间窗） */
export interface SummaryQueryOptions extends TelemetryFilterOptions {
  poolWindowsOverride?: PoolWindowsOverride;
  perSourceWindowOverride?: Record<string, { startMs: number; endMs: number } | null>;
}

/** 服务端内部 TelemetryProvider（兼容公共契约，额外支持按池覆写时间窗） */
export interface InternalTelemetryProvider extends TelemetryProvider {
  getSummary(options?: SummaryQueryOptions): DashboardSummaryPayload;
}

/** createTelemetryService 可选隔离与存储配置（解耦生产自定义数据目录与单测隔离） */
export interface TelemetryServiceOptions {
  isolated?: boolean; // 单测隔离模式：不读取宿主机默认 resets / calibrations / env 锚点 / live-quota
  resetsPath?: string | null; // 可选自定义 resets.json 路径（null 表示仅读公共重置）
  sharedResetsPath?: string; // 可选公共强制重置种子文件路径（多账号模式下显式透传仓库 shared-resets.json）
  calibrationsPath?: string; // 可选自定义 calibrations.json 路径
  liveQuotaPath?: string; // 可选自定义 live-quota.json 路径
  peerLiveQuota?: { sig: () => string; read: (nowMs: number) => Record<string, LivePoolQuotaSnapshot> }; // 可选同账号副机实时配额源
  expectedAccountEmail?: string; // 可选预期账号邮箱（防 live-quota.json 串号）
  useEnvAnchors?: boolean; // 是否读取环境变量锚点（默认非隔离态启用）
  t3UserdataDir?: string | null; // 可选 T3 userdata 目录（null 表示禁用 statev2 线程归并）
  scanner?: Pick<ReturnType<typeof createTelemetryScanner>, "scan"> &
    Partial<Pick<ReturnType<typeof createTelemetryScanner>, "peek">>; // 可选外部注入扫描器（供多源聚合与单测复用缓存避免重复扫盘）
}

/**
 * 职责：构建符合 TelemetryProvider 接口的聚合查询服务。
 * 思路：调用增量扫描器获取全量会话详情，提取下拉可选项后执行多条件筛选，一次遍历汇总全局 KPI、模型/项目拆解与时间桶。
 * 参数：customDataDir — 可选数据目录；customRates — 可选模型费率表；resetsPathOrOptions — 可选配置对象或兼容旧签名的重置文件路径；customCalibrationsPath — 兼容旧签名的校准文件路径。
 * 返回值：TelemetryProvider 实例。
 */
export function createTelemetryService(
  customDataDir?: string,
  customRates?: ModelPriceRate[],
  resetsPathOrOptions?: string | TelemetryServiceOptions,
  customCalibrationsPath?: string
): InternalTelemetryProvider {
  const serviceOpts: TelemetryServiceOptions =
    typeof resetsPathOrOptions === "string"
      ? { resetsPath: resetsPathOrOptions, calibrationsPath: customCalibrationsPath }
      : {
          ...(resetsPathOrOptions ?? {}),
          ...(customCalibrationsPath && !resetsPathOrOptions?.calibrationsPath
            ? { calibrationsPath: customCalibrationsPath }
            : {}),
        };
  const isolated = Boolean(serviceOpts.isolated);
  const useEnvAnchors = serviceOpts.useEnvAnchors ?? !isolated;
  const pricing = customRates && customRates.length > 0 ? customRates : DEFAULT_MODEL_PRICING; // 生效费率配置
  const t3Dir = serviceOpts.t3UserdataDir !== undefined ? serviceOpts.t3UserdataDir : isolated ? null : undefined;
  const scanner = serviceOpts.scanner ?? createTelemetryScanner(customDataDir, pricing, t3Dir); // 增量扫描器实例
  const resetStore =
    !isolated || serviceOpts.resetsPath || serviceOpts.sharedResetsPath
      ? createResetStore(serviceOpts.resetsPath, serviceOpts.sharedResetsPath)
      : null;
  const calibrationStore =
    !isolated || serviceOpts.calibrationsPath
      ? createCalibrationStore(serviceOpts.calibrationsPath)
      : null;
  const SUMMARY_CACHE_TTL_MS = 15_000, SUMMARY_CACHE_MAX = 24;
  let cachedScanVersion = -1, lastLiveSyncedSig = "", detailRefreshInFlight = false;
  let cachedLiveQuotaKey = "", cachedLiveQuotaVal: Record<string, LivePoolQuotaSnapshot> = {};
  const summaryCache = new Map<string, { payload: DashboardSummaryPayload; expiresAt: number }>();
  const readMergedLiveQuota = (nowMs: number): Record<string, LivePoolQuotaSnapshot> => {
    const local = !isolated || serviceOpts.liveQuotaPath
      ? readLiveQuotaSnapshots(serviceOpts.liveQuotaPath, nowMs, serviceOpts.expectedAccountEmail)
      : {};
    return mergeLiveQuotaSnapshots(local, serviceOpts.peerLiveQuota?.read(nowMs));
  };
  const getEffectiveResets = (nowMs: number): QuotaResetEvent[] =>
    resetStore ? filterContradictedSharedResets(resetStore.list(), readMergedLiveQuota(nowMs), nowMs) : [];
  const syncLiveResets = (nowMs: number, allDetails?: ConversationDetail[]): string => {
    const localSig = !isolated || serviceOpts.liveQuotaPath ? getLiveQuotaFileSig(serviceOpts.liveQuotaPath) : "";
    const peerSig = serviceOpts.peerLiveQuota?.sig() ?? "";
    const baseSig = peerSig ? `${localSig}|${peerSig}` : localSig;
    const syncSig = `${baseSig}|${allDetails ? "d" : "m"}`;
    if (resetStore && ((localSig && localSig !== "0") || peerSig) && syncSig !== lastLiveSyncedSig) {
      lastLiveSyncedSig = syncSig;
      const liveSnapshots = readMergedLiveQuota(nowMs);
      let activePoolWindowStarts: Partial<Record<"gemini" | "claude", number>> | undefined, naturalDriftPools: Set<"gemini" | "claude"> | undefined, midCycleRefills: Partial<Record<"gemini" | "claude", { refillAtMs: number; prevWindowStartMs: number }>> | undefined;
      if (allDetails && allDetails.length > 0 && Object.keys(liveSnapshots).length > 0) {
        const curResets = filterContradictedSharedResets(resetStore.list(), liveSnapshots, nowMs);
        midCycleRefills = calibrationStore ? detectMidCycleRefills(liveSnapshots, allDetails, curResets, calibrationStore.list(), nowMs, useEnvAnchors) : undefined;
        activePoolWindowStarts = {}; naturalDriftPools = new Set();
        const hasPoolStepInRange = (poolKey: string, startMs: number, endMs: number): boolean => {
          for (const conv of allDetails) {
            const tsList = getStepsTimestampMs(conv.steps);
            for (let i = 0; i < conv.steps.length; i++) if (tsList[i] >= startMs && tsList[i] < endMs && matchesModelQuery(conv.steps[i].modelName, conv.steps[i].modelId, poolKey)) return true;
          }
          return false;
        };
        for (const [poolKey, poolName] of [["pool:gemini", "gemini"], ["pool:claude", "claude"]] as const) {
          const snap = liveSnapshots[poolKey];
          if (!snap?.resetTime || snap.remainingPct >= 100) continue;
          const resetMs = Date.parse(snap.resetTime), cycleStartMs = resetMs - 7 * 86_400_000;
          if (!Number.isFinite(cycleStartMs) || cycleStartMs <= 1000) continue;
          // 跨机先用导致本机首调窗口晚于官方起点 >1h 或处于闲置态时，允许自然到期锚点落盘对齐（到期已对齐的中途重置除外）
          const curWin = computeQuotaCycleWindow(allDetails, poolKey, "7d", undefined, nowMs, useEnvAnchors, curResets).quotaWindow;
          const curWinStartMs = !curWin.isIdleReset && curWin.windowStart ? Date.parse(curWin.windowStart) : 0;
          const curWinEndMs = !curWin.isIdleReset && curWin.windowEnd ? Date.parse(curWin.windowEnd) : 0;
          if (curWin.isIdleReset || (curWinStartMs > 0 && curWinStartMs - cycleStartMs > 3_600_000 && (!curWinEndMs || Math.abs(curWinEndMs - resetMs) > 3_600_000))) naturalDriftPools.add(poolName);
          // 站在本次周期起点前一刻（排除本波 ±18h 重置）回溯旧周期，且必须存在该池真实调用，彻底隔离新用户并支持历史波次补报
          const priorResets = curResets.filter((r) => Date.parse(r.timestamp) < cycleStartMs - 18 * 3_600_000);
          const win = computeQuotaCycleWindow(allDetails, poolKey, "7d", undefined, cycleStartMs - 1000, useEnvAnchors, priorResets).quotaWindow;
          if (!win.isIdleReset && win.windowStart) {
            const ws = Date.parse(win.windowStart), we = win.windowEnd ? Date.parse(win.windowEnd) : Number.NaN;
            const cutShort = !Number.isFinite(we) || we - cycleStartMs >= 6 * 3_600_000;
            if (Number.isFinite(ws) && ws > 0 && ws < cycleStartMs && cutShort && hasPoolStepInRange(poolKey, ws, cycleStartMs)) {
              activePoolWindowStarts[poolName] = ws;
            }
          }
        }
      }
      resetStore.syncFromLiveQuota(liveSnapshots, nowMs, activePoolWindowStarts, naturalDriftPools, midCycleRefills);
    }
    return baseSig;
  };

  return {
    /**
     * 职责：按过滤条件返回会话列表与顶部统计汇总。
     * 参数：options — 时间窗、工作区、模型、关键词、归档与强制刷新选项。
     * 返回值：DashboardSummaryPayload。
     */
    getSummary(options: SummaryQueryOptions = {}): DashboardSummaryPayload {
      // 0. 扫描本地数据；若扫描版本号未变且命中同条件缓存，直接 O(1) 返回避免切池重算
      const { conversations: allDetails, health, version, quotaExhaustedEvents } = scanner.scan(Boolean(options.forceRefresh));
      if (version !== cachedScanVersion) {
        summaryCache.clear();
        cachedScanVersion = version;
      }
      const includeArchived = options.includeArchived !== false;
      const nowMs = options.nowMs ?? Date.now();
      const cycleMode: QuotaCycleMode = options.cycle ?? "all";
      const q = options.search?.trim().toLowerCase() || "";
      const modelQuery = options.model?.trim() || "";
      const peerFilter = options.peer?.trim() || "";
      const liveQuotaSig = syncLiveResets(nowMs, allDetails);
      const registeredResets = getEffectiveResets(nowMs);
      const resetsSig = registeredResets.map((r) => `${r.timestamp}:${r.pool}`).join(",");
      const cacheKey = JSON.stringify([
        cycleMode, options.days ?? 0, options.workspace ?? "", modelQuery, peerFilter, q, includeArchived,
        options.nodeLimit ?? -1, options.nowMs ?? 0, resetsSig, liveQuotaSig,
        options.poolWindowsOverride ?? null, options.perSourceWindowOverride ?? null,
      ]);
      if (!options.forceRefresh) {
        const cached = summaryCache.get(cacheKey);
        if (cached && nowMs < cached.expiresAt) {
          return cached.payload;
        }
      }

      const wsSet = new Set<string>();
      const modelSet = new Set<string>();
      for (const c of allDetails) {
        if (c.workspaceName) wsSet.add(c.workspaceName);
        for (const m of c.models) if (m) modelSet.add(m);
        if (c.primaryModel) modelSet.add(c.primaryModel);
      }

      // 1.1. 计算配额周期边界与基础筛选条件（归档、工作区、关键词）
      const { quotaWindow, stepTimeFilter } = computeQuotaCycleWindow(
        allDetails,
        modelQuery,
        cycleMode,
        options.days,
        nowMs,
        useEnvAnchors,
        registeredResets,
        options.poolWindowsOverride
      );

      const baseFiltered = allDetails.filter((c) => {
        if (!includeArchived && c.archived) return false;
        if (peerFilter === "local" && c.peerId) return false;
        if (peerFilter && peerFilter !== "local" && c.peerId !== peerFilter) return false;
        if (options.workspace && c.workspaceName !== options.workspace && c.workspacePath !== options.workspace) return false;
        if (q) {
          const hay = `${c.title} ${c.firstPromptPreview} ${c.conversationId} ${c.workspaceName}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });

      // 1.2. 若启用了模型筛选或配额周期时间窗，按单步级别精确裁剪，并保留有匹配子代理的顶层父会话壳
      const perSrcWin = options.perSourceWindowOverride;
      const filterForConv = (c: ConversationDetail) => {
        if (!perSrcWin) return stepTimeFilter;
        const r = c.sourceId ? perSrcWin[c.sourceId] : null;
        return r && r.endMs > r.startMs ? (_mn: string, _mi: string, tsMs: number) => tsMs >= r.startMs && tsMs < r.endMs : () => false;
      };
      let filtered: ConversationDetail[];
      if (!modelQuery && !stepTimeFilter && !perSrcWin) {
        filtered = baseFiltered;
      } else {
        const baseById = new Map(baseFiltered.map((c) => [c.conversationId, c]));
        const projectedMap = new Map<string, ConversationDetail>();
        for (const c of baseFiltered) {
          const proj = projectConversationSteps(c, modelQuery, filterForConv(c), false);
          if (proj) projectedMap.set(c.conversationId, proj);
        }
        for (const proj of [...projectedMap.values()]) {
          let curParentId = proj.parentConversationId;
          const seen = new Set<string>([proj.conversationId]);
          while (curParentId && !seen.has(curParentId)) {
            seen.add(curParentId);
            if (!projectedMap.has(curParentId) && baseById.has(curParentId)) {
              const parentConv = baseById.get(curParentId)!;
              const shell = projectConversationSteps(parentConv, modelQuery, filterForConv(parentConv), true);
              if (shell) projectedMap.set(curParentId, shell);
            }
            curParentId = baseById.get(curParentId)?.parentConversationId || "";
          }
        }
        filtered = [...projectedMap.values()];
      }

      // 2. 聚合全局 KPI、增量调用节点序列、时间桶、模型、工作区与工具频次
      const allById = new Map(allDetails.map((c) => [c.conversationId, c]));
      const resolveRootConv = (conv: ConversationDetail): ConversationDetail => {
        let cur = conv;
        const seen = new Set<string>([cur.conversationId]);
        while (cur.parentConversationId && allById.has(cur.parentConversationId)) {
          if (seen.has(cur.parentConversationId)) break;
          seen.add(cur.parentConversationId);
          cur = allById.get(cur.parentConversationId)!;
        }
        return cur;
      };

      const rawStepEntries: Array<{ conv: ConversationDetail; rootConv: ConversationDetail; step: StepUsageRecord; tsMs: number }> = [];
      const needTimeline = options.nodeLimit !== 0;
      const todayKey = toLocalBucketKeys(nowMs)?.dayKey ?? "";
      const dayMap = new Map<string, UsageTimeBucket>();
      const dayModelMaps = new Map<string, Map<string, NonNullable<UsageTimeBucket["models"]>[number]>>();
      const modelAgg = new Map<
        string,
        ModelUsageBreakdown & { convIds: Set<string>; latencySum: number; timedCalls: number; timedOut: number; timedLatMs: number; streamOut: number; streamMs: number }
      >();
      const wsAgg = new Map<string, WorkspaceUsageBreakdown>();
      const wsTtlObsMap = new Map<string, CacheTtlObservation[]>();
      const allTtlObs: CacheTtlObservation[] = [];
      const convTtlMap = new Map<string, ReturnType<typeof analyzeStepCacheTtl>["summary"]>();
      const convDaysMap = new Map<string, Set<string>>();

      let subagentCount = 0, callCount = 0, inputTokens = 0, cacheReadTokens = 0, outputTokens = 0;
      let thinkingTokens = 0, responseTokens = 0, latencySum = 0, estimatedCostUsd = 0, cacheSavedUsd = 0;
      let todayTotalTokens = 0, todayEstimatedCostUsd = 0, peerTotalTokens = 0, peerEstimatedCostUsd = 0;
      let timedCalls = 0, ttftSum = 0, timedOut = 0, timedLatMs = 0, streamOut = 0, streamMs = 0;

      for (const conv of filtered) {
        if (conv.nestingDepth > 0 || conv.parentConversationId) subagentCount++;
        callCount += conv.callCount;
        inputTokens += conv.inputTokens;
        cacheReadTokens += conv.cacheReadTokens;
        outputTokens += conv.outputTokens;
        thinkingTokens += conv.thinkingTokens;
        responseTokens += conv.responseTokens;
        if (conv.peerId) { peerTotalTokens += conv.totalTokens; peerEstimatedCostUsd += conv.estimatedCostUsd; }
        latencySum += conv.totalLatencyMs;
        estimatedCostUsd += conv.estimatedCostUsd;
        cacheSavedUsd += conv.cacheSavedUsd;

        // 2.1. 工作区维度累加
        const wk = conv.workspaceName || TEMP_CHAT_WORKSPACE;
        const curWs = wsAgg.get(wk) ?? {
          workspaceName: wk, workspacePath: conv.workspacePath, conversationCount: 0, subagentCount: 0,
          callCount: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, totalTokens: 0,
          cacheHitRate: 0, estimatedCostUsd: 0, lastActiveAt: conv.lastModifiedAt, shareOfTotalTokens: 0,
        };
        curWs.conversationCount++;
        if (conv.nestingDepth > 0 || conv.parentConversationId) curWs.subagentCount++;
        curWs.callCount += conv.callCount;
        curWs.inputTokens += conv.inputTokens;
        curWs.cacheReadTokens += conv.cacheReadTokens;
        curWs.outputTokens += conv.outputTokens;
        curWs.totalTokens += conv.totalTokens;
        curWs.estimatedCostUsd += conv.estimatedCostUsd;
        if (conv.lastModifiedAt > curWs.lastActiveAt) curWs.lastActiveAt = conv.lastModifiedAt;
        wsAgg.set(wk, curWs);

        // 2.1.1. 基于会话未过滤原始步序判定缓存 TTL（仅常驻紧凑 observations，不常驻 8 万+ step 的 byStep Map 防止堆膨胀）
        const rawConv = allById.get(conv.conversationId) ?? conv;
        if (rawConv.steps.length >= 2) {
          let ttlRes = RAW_TTL_CACHE.get(rawConv.steps);
          if (!ttlRes) {
            ttlRes = { observations: analyzeStepCacheTtl(rawConv.steps, false).observations };
            RAW_TTL_CACHE.set(rawConv.steps, ttlRes);
          }
          const convTimeFilter = filterForConv(conv);
          const matchedObs = !modelQuery && !convTimeFilter
            ? ttlRes.observations
            : ttlRes.observations.filter((obs) => {
                const mName = obs.modelName ?? "";
                const mId = obs.modelId ?? "";
                if (modelQuery && !matchesModelQuery(mName, mId, modelQuery)) return false;
                if (convTimeFilter) {
                  const ts = Date.parse(obs.timestamp);
                  if (Number.isNaN(ts) || !convTimeFilter(mName, mId, ts)) return false;
                }
                return true;
              });
          if (matchedObs.length > 0) {
            convTtlMap.set(conv.conversationId, aggregateCacheTtlObservations(matchedObs, false));
            const wsObs = wsTtlObsMap.get(wk) ?? [];
            wsObs.push(...matchedObs);
            wsTtlObsMap.set(wk, wsObs);
            allTtlObs.push(...matchedObs);
          }
        }

        const rootConv = resolveRootConv(conv);

        // 2.2. 逐推理步累加模型、时间桶、今日指标与工具关联（nodeLimit=0 时免分配 8 万+ rawStepEntries 临时数组）
        const convTsList = getStepsTimestampMs(conv.steps);
        const convDays = new Set<string>();
        for (let stepIdx = 0; stepIdx < conv.steps.length; stepIdx++) {
          const s = conv.steps[stepIdx];
          const safeTsMs = convTsList[stepIdx];
          if (needTimeline) rawStepEntries.push({ conv, rootConv, step: s, tsMs: safeTsMs });
          const mk = s.modelName || "Unknown Model";
          const bk = toLocalBucketKeys(safeTsMs);
          if (bk) {
            convDays.add(bk.dayKey);
            if (todayKey && bk.dayKey === todayKey) {
              todayTotalTokens += s.totalTokens;
              todayEstimatedCostUsd += s.estimatedCostUsd;
            }
            let b = dayMap.get(bk.dayKey);
            let bmMap = dayModelMaps.get(bk.dayKey);
            if (!b || !bmMap) {
              b = {
                bucketKey: bk.dayKey, label: bk.dayLabel, callCount: 0, inputTokens: 0, cacheReadTokens: 0,
                outputTokens: 0, thinkingTokens: 0, totalTokens: 0, estimatedCostUsd: 0, models: [],
              };
              bmMap = new Map();
              dayMap.set(bk.dayKey, b);
              dayModelMaps.set(bk.dayKey, bmMap);
            }
            b.callCount++;
            b.inputTokens += s.inputTokens;
            b.cacheReadTokens += s.cacheReadTokens;
            b.outputTokens += s.outputTokens;
            b.thinkingTokens += s.thinkingTokens;
            b.totalTokens += s.totalTokens;
            b.estimatedCostUsd += s.estimatedCostUsd;
            let bm = bmMap.get(mk);
            if (!bm) {
              bm = {
                modelName: mk, modelId: s.modelId || mk, callCount: 0,
                inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostUsd: 0,
              };
              b.models!.push(bm);
              bmMap.set(mk, bm);
            }
            bm.callCount++;
            bm.inputTokens += s.inputTokens;
            bm.cacheReadTokens += s.cacheReadTokens;
            bm.outputTokens += s.outputTokens;
            bm.totalTokens += s.totalTokens;
            bm.estimatedCostUsd += s.estimatedCostUsd;
          }
          const mItem = modelAgg.get(mk) ?? {
            modelName: mk, modelId: s.modelId || mk, conversationCount: 0, callCount: 0,
            inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, thinkingTokens: 0, responseTokens: 0,
            totalTokens: 0, cacheHitRate: 0, avgLatencyMs: 0, avgOutputTps: 0, avgStreamingTps: 0,
            estimatedCostUsd: 0, cacheSavedUsd: 0, shareOfTotalTokens: 0, convIds: new Set<string>(),
            latencySum: 0, timedCalls: 0, timedOut: 0, timedLatMs: 0, streamOut: 0, streamMs: 0,
          };
          mItem.convIds.add(conv.conversationId);
          mItem.callCount++;
          mItem.inputTokens += s.inputTokens;
          mItem.cacheReadTokens += s.cacheReadTokens;
          mItem.outputTokens += s.outputTokens;
          mItem.thinkingTokens += s.thinkingTokens;
          mItem.responseTokens += s.responseTokens;
          mItem.totalTokens += s.totalTokens;
          mItem.latencySum += s.latencyMs;
          if (s.latencyMs > 0 && s.outputTokens > 0) {
            const sDur = Math.max(0, s.latencyMs - s.ttftMs);
            timedCalls++;
            ttftSum += s.ttftMs;
            timedOut += s.outputTokens;
            timedLatMs += s.latencyMs;
            mItem.timedCalls++;
            mItem.timedOut += s.outputTokens;
            mItem.timedLatMs += s.latencyMs;
            if (sDur >= 3000) {
              streamOut += s.outputTokens;
              streamMs += sDur;
              mItem.streamOut += s.outputTokens;
              mItem.streamMs += sDur;
            }
          }
          mItem.estimatedCostUsd += s.estimatedCostUsd;
          mItem.cacheSavedUsd += s.cacheSavedUsd;
          modelAgg.set(mk, mItem);
        }
        if (convDays.size > 0) convDaysMap.set(conv.conversationId, convDays);
      }

      // 3. 归一化比例、生成速率 TPS 并排序返回
      const totalTokens = inputTokens + cacheReadTokens + outputTokens;
      const promptTotal = inputTokens + cacheReadTokens;
      const avgOutputTps = timedLatMs > 0 ? Number((timedOut / (timedLatMs / 1000)).toFixed(1)) : 0;
      const avgStreamingTps =
        streamMs > 0 ? Number((streamOut / (streamMs / 1000)).toFixed(1)) : avgOutputTps;
      const hasAnyPeer = !peerFilter && (peerTotalTokens > 0 || allDetails.some((c) => Boolean(c.peerId)));
      const totals: GlobalKpiTotals = {
        conversationCount: filtered.length, subagentCount, callCount,
        inputTokens, cacheReadTokens, outputTokens, thinkingTokens, responseTokens, totalTokens,
        ...(hasAnyPeer ? { localTotalTokens: Math.max(0, totalTokens - peerTotalTokens), peerTotalTokens, localEstimatedCostUsd: Math.max(0, estimatedCostUsd - peerEstimatedCostUsd), peerEstimatedCostUsd } : {}),
        cacheHitRate: promptTotal > 0 ? cacheReadTokens / promptTotal : 0,
        avgLatencyMs:
          timedCalls > 0
            ? Math.round(timedLatMs / timedCalls)
            : callCount > 0
              ? Math.round(latencySum / callCount)
              : 0,
        avgTtftMs: timedCalls > 0 ? Math.round(ttftSum / timedCalls) : 0,
        avgOutputTps,
        avgStreamingTps,
        estimatedCostUsd, cacheSavedUsd, todayTotalTokens, todayEstimatedCostUsd,
      };

      const byModel: ModelUsageBreakdown[] = [...modelAgg.values()]
        .map(({ convIds, latencySum: lSum, timedCalls: mTc, timedOut: mOut, timedLatMs: mLat, streamOut: mSOut, streamMs: mSMs, ...rest }) => {
          const pSum = rest.inputTokens + rest.cacheReadTokens;
          const mE2eTps = mLat > 0 ? Number((mOut / (mLat / 1000)).toFixed(1)) : 0;
          const mStreamTps = mSMs > 0 ? Number((mSOut / (mSMs / 1000)).toFixed(1)) : mE2eTps;
          return {
            ...rest,
            conversationCount: convIds.size,
            cacheHitRate: pSum > 0 ? rest.cacheReadTokens / pSum : 0,
            avgLatencyMs:
              mTc > 0 ? Math.round(mLat / mTc) : rest.callCount > 0 ? Math.round(lSum / rest.callCount) : 0,
            avgOutputTps: mE2eTps,
            avgStreamingTps: mStreamTps,
            shareOfTotalTokens: totalTokens > 0 ? rest.totalTokens / totalTokens : 0,
          };
        })
        .sort((a, b) => b.totalTokens - a.totalTokens);

      const byWorkspace: WorkspaceUsageBreakdown[] = [...wsAgg.values()]
        .map((w) => {
          const pSum = w.inputTokens + w.cacheReadTokens;
          const wsObs = wsTtlObsMap.get(w.workspaceName);
          return {
            ...w,
            cacheHitRate: pSum > 0 ? w.cacheReadTokens / pSum : 0,
            shareOfTotalTokens: totalTokens > 0 ? w.totalTokens / totalTokens : 0,
            ...(wsObs && wsObs.length > 0
              ? { cacheTtl: aggregateCacheTtlObservations(wsObs, true) }
              : {}),
          };
        })
        .sort((a, b) => b.totalTokens - a.totalTokens);

      const conversations = filtered
        .slice()
        .sort((a, b) => b.lastModifiedAt.localeCompare(a.lastModifiedAt))
        .map((c) => {
          const stripped = stripSteps(c);
          const ttl = convTtlMap.get(c.conversationId);
          const days = convDaysMap.get(c.conversationId);
          const lastDay = toLocalBucketKeys(Date.parse(c.lastModifiedAt))?.dayKey ?? "";
          const activeDays = days && (days.size > 1 || (days.size === 1 && !days.has(lastDay))) ? [...days].sort() : undefined;
          return { ...stripped, ...(ttl ? { cacheTtl: ttl } : {}), ...(activeDays ? { activeDays } : {}) };
        });

      // 3.1. 按时间升序生成逐次调用增量节点序列（严格遵守 nodeLimit 上限，避免高活跃日单次响应膨胀至 MB 级；今日全量汇总由 dailyTrend 今日桶提供）
      let callTimeline: CallNodePoint[] = [];
      if (options.nodeLimit !== 0) {
        rawStepEntries.sort((a, b) => {
          if (a.tsMs !== b.tsMs) return a.tsMs - b.tsMs;
          if (a.conv.conversationId !== b.conv.conversationId) {
            return a.conv.conversationId.localeCompare(b.conv.conversationId);
          }
          return a.step.callIndex - b.step.callIndex;
        });
        const effLimit =
          options.nodeLimit && options.nodeLimit > 0
            ? Math.min(MAX_CALL_TIMELINE_NODES, options.nodeLimit)
            : MAX_CALL_TIMELINE_NODES;
        const sliceStart = Math.max(0, rawStepEntries.length - effLimit);
        let runningAllTokens = 0;
        const runningByFamily = new Map<string, number>();
        // 仅对最终输出窗内涉及的少量会话按需计算逐 step TTL 标注，用完即随请求释放
        const emittedTtlMaps = new Map<string, Map<StepUsageRecord, StepCacheTtlAnnotation>>();
        const getEmittedTtlAnn = (convId: string, step: StepUsageRecord): StepCacheTtlAnnotation | undefined => {
          let m = emittedTtlMaps.get(convId);
          if (!m) {
            m = new Map<StepUsageRecord, StepCacheTtlAnnotation>();
            const rawC = allById.get(convId);
            if (rawC && rawC.steps.length >= 2) {
              const anns = analyzeStepCacheTtl(rawC.steps, false).annotations;
              for (let i = 0; i < rawC.steps.length; i++) m.set(rawC.steps[i], anns[i]);
            }
            emittedTtlMaps.set(convId, m);
          }
          return m.get(step);
        };
        for (let idx = 0; idx < rawStepEntries.length; idx++) {
          const { conv, rootConv, step } = rawStepEntries[idx];
          const modelLabel = step.modelName || "Unknown Model";
          const familyKey = modelLabel.replace(/\s*\([^)]*\)\s*$/g, "").trim().toLowerCase();
          runningAllTokens += step.totalTokens;
          const nextModelCum = (runningByFamily.get(familyKey) ?? 0) + step.totalTokens;
          runningByFamily.set(familyKey, nextModelCum);
          if (idx < sliceStart) continue;
          const ttlAnn = getEmittedTtlAnn(conv.conversationId, step);
          const outputTps =
            step.latencyMs > 0 && step.outputTokens > 0
              ? Number((step.outputTokens / (step.latencyMs / 1000)).toFixed(1))
              : 0;
          callTimeline.push({
            seq: idx + 1,
            conversationId: conv.conversationId,
            conversationTitle: conv.title || `会话 ${conv.conversationId.slice(0, 8)}`,
            rootConversationId: rootConv.conversationId,
            rootConversationTitle: rootConv.title || `会话 ${rootConv.conversationId.slice(0, 8)}`,
            ...(conv.agentName ? { agentName: conv.agentName } : {}),
            callIndex: step.callIndex,
            timestamp: step.timestamp,
            modelName: modelLabel,
            inputTokens: step.inputTokens,
            cacheReadTokens: step.cacheReadTokens,
            outputTokens: step.outputTokens,
            totalTokens: step.totalTokens,
            cumulativeTokens: runningAllTokens,
            modelCumulativeTokens: nextModelCum,
            latencyMs: step.latencyMs,
            ttftMs: step.ttftMs,
            outputTps,
            estimatedCostUsd: step.estimatedCostUsd,
            ...(ttlAnn && ttlAnn.gapMs !== null ? { prevStepGapMs: ttlAnn.gapMs } : {}),
            ...(ttlAnn && ttlAnn.status !== "normal" ? { cacheTtlStatus: ttlAnn.status } : {}),
          });
        }
      }

      // 3.2. 按 (version, liveQuotaSig, resetsSig) 缓存官方周剩余快照对齐，避免每次切周期/切模型重复扫描全量 8 万+ 步
      const liveCacheKey = options.nowMs === undefined
        ? `${version}|${liveQuotaSig}|${resetsSig}|${Math.floor(nowMs / 60_000)}`
        : "";
      let liveQuota: Record<string, LivePoolQuotaSnapshot>;
      if (liveCacheKey && liveCacheKey === cachedLiveQuotaKey) {
        liveQuota = cachedLiveQuotaVal;
      } else {
        const rawLiveQuota = readMergedLiveQuota(nowMs);
        liveQuota = {};
        for (const [poolKey, snap] of Object.entries(rawLiveQuota)) {
          const liveMs = Date.parse(snap.updatedAt);
          if (!Number.isFinite(liveMs) || liveMs <= 0) continue;
          const poolWin = computeQuotaCycleWindow(
            allDetails, poolKey, "7d", undefined, nowMs, useEnvAnchors, registeredResets
          ).quotaWindow;
          const resetMs = snap.resetTime ? Date.parse(snap.resetTime) : Number.NaN;
          if (poolWin.isIdleReset) {
            if (Number.isFinite(resetMs) && resetMs > nowMs) {
              liveQuota[poolKey] = { ...snap, windowStart: "", poolCostUsdAtSample: 0, poolTokensAtSample: 0 };
            }
            continue;
          }
          const winStartMs = poolWin.windowStart ? Date.parse(poolWin.windowStart) : 0;
          const winEndMs = poolWin.windowEnd ? Date.parse(poolWin.windowEnd) : 0;
          if (!poolWin.windowStart || winStartMs <= 0 || winEndMs <= winStartMs || liveMs >= winEndMs) continue;
          if (liveMs < winStartMs) {
            const nearStart = winStartMs - liveMs <= 15 * 60_000;
            if (nearStart && Number.isFinite(resetMs) && resetMs >= winEndMs - 15 * 60_000 && resetMs > nowMs) {
              liveQuota[poolKey] = { ...snap, windowStart: poolWin.windowStart, poolCostUsdAtSample: 0, poolTokensAtSample: 0 };
            }
            continue;
          }
          let poolCostUsdAtSample = 0, poolTokensAtSample = 0, firstCallInWinMs = 0;
          for (const c of allDetails) {
            const lastMs = Date.parse(c.lastModifiedAt);
            if (Number.isFinite(lastMs) && lastMs < winStartMs) continue;
            const tsList = getStepsTimestampMs(c.steps);
            for (let i = 0; i < c.steps.length; i++) {
              const st = c.steps[i], stMs = tsList[i];
              if (stMs < winStartMs || stMs > liveMs) continue;
              if (!matchesModelQuery(st.modelName, st.modelId, poolKey)) continue;
              if (firstCallInWinMs === 0 || stMs < firstCallInWinMs) firstCallInWinMs = stMs;
              poolCostUsdAtSample += st.estimatedCostUsd;
              poolTokensAtSample += st.totalTokens;
            }
          }
          const liveStartMs = Number.isFinite(resetMs) ? resetMs - 7 * 86_400_000 : Number.NaN;
          if (Number.isFinite(liveStartMs) && Math.abs(liveStartMs - winStartMs) > 3_600_000 && !(Number.isFinite(resetMs) && Math.abs(resetMs - winEndMs) <= 3_600_000) && !(firstCallInWinMs > 0 && Math.abs(liveStartMs - firstCallInWinMs) <= 3_600_000)) {
            continue; // 官方 resetTime 属于另一轮周期（既不对齐窗口起点也不对齐窗口首调），拒绝污染旧周期校准
          }
          liveQuota[poolKey] = { ...snap, windowStart: poolWin.windowStart, poolCostUsdAtSample, poolTokensAtSample };
          if (
            calibrationStore?.isInitialized() &&
            Number.isFinite(snap.remainingPct) &&
            snap.remainingPct >= 0 &&
            snap.remainingPct < 100 &&
            poolTokensAtSample > 0
          ) {
            try {
              calibrationStore.set(
                `${poolKey}:${poolWin.windowStart}`,
                {
                  remainingPct: Math.round(snap.remainingPct * 10) / 10,
                  calibratedCostUsd: poolCostUsdAtSample,
                  calibratedTokens: poolTokensAtSample,
                  calibratedAt: snap.updatedAt,
                },
                { source: "auto" }
              );
            } catch {
              /* 校准文件异常时不阻断主汇总输出 */
            }
          }
        }
        applyQuotaExhaustionToLiveQuota(liveQuota, quotaExhaustedEvents, allDetails, nowMs, useEnvAnchors, registeredResets);
        if (liveCacheKey) {
          cachedLiveQuotaKey = liveCacheKey;
          cachedLiveQuotaVal = liveQuota;
        }
      }
      const allTotalTok = allDetails.reduce((acc, c) => acc + c.totalTokens, 0);
      const allPeerTok = allDetails.reduce((acc, c) => acc + (c.peerId ? c.totalTokens : 0), 0);
      const prevCycleComparison =
        quotaWindow &&
        !quotaWindow.isIdleReset &&
        (cycleMode === "7d" || cycleMode.startsWith("window:")) &&
        quotaWindow.windowStart &&
        quotaWindow.windowEnd
          ? computePrevCycleComparison(baseFiltered, modelQuery, totals, quotaWindow.windowStart, quotaWindow.windowEnd)
          : undefined;
      let finalQuotaWindow = quotaWindow;
      if (peerFilter && quotaWindow) {
        const a7End = quotaWindow.active7dResetsAt ? Date.parse(quotaWindow.active7dResetsAt) : NaN;
        const a7Start = Number.isFinite(a7End) ? a7End - 7 * 86_400_000 : NaN;
        const a5End = quotaWindow.active5hResetsAt ? Date.parse(quotaWindow.active5hResetsAt) : NaN;
        const a5Start = Number.isFinite(a5End) ? a5End - 5 * 3_600_000 : NaN;
        let p7 = 0;
        let p5 = 0;
        for (const c of baseFiltered) {
          const tsList = getStepsTimestampMs(c.steps);
          for (let i = 0; i < c.steps.length; i++) {
            const st = c.steps[i];
            if (modelQuery && !matchesModelQuery(st.modelName, st.modelId, modelQuery)) continue;
            const t = tsList[i];
            if (Number.isFinite(a7Start) && t >= a7Start && t < a7End) p7 += st.totalTokens;
            if (Number.isFinite(a5Start) && t >= a5Start && t < a5End) p5 += st.totalTokens;
          }
        }
        finalQuotaWindow = {
          ...quotaWindow,
          ...(Number.isFinite(a7Start) ? { active7dTokens: p7 } : {}),
          ...(Number.isFinite(a5Start) ? { active5hTokens: p5 } : {}),
        };
      }
      const payload: DashboardSummaryPayload = {
        health,
        totals,
        ...(prevCycleComparison ? { prevCycleComparison } : {}),
        lifetimeTotalTokens: allTotalTok,
        ...(allPeerTok > 0 ? { lifetimeBreakdown: { localTokens: Math.max(0, allTotalTok - allPeerTok), peerTokens: allPeerTok } } : {}),
        quotaWindow: finalQuotaWindow,
        callTimeline,
        dailyTrend: [...dayMap.values()]
          .map((b) => ({
            ...b,
            models: b.models?.slice().sort((a, m2) => m2.estimatedCostUsd - a.estimatedCostUsd || m2.totalTokens - a.totalTokens),
          }))
          .sort((a, b) => a.bucketKey.localeCompare(b.bucketKey)),
        byModel,
        byWorkspace,
        conversations,
        availableWorkspaces: [...wsSet].sort(),
        availableModels: [...modelSet].sort(),
        cacheTtl: aggregateCacheTtlObservations(allTtlObs, true),
        ...(!peerFilter && Object.keys(liveQuota).length > 0 ? { liveQuota } : {}),
      };
      if (summaryCache.size >= SUMMARY_CACHE_MAX) {
        const oldestKey = summaryCache.keys().next().value;
        if (oldestKey !== undefined) summaryCache.delete(oldestKey);
      }
      summaryCache.set(cacheKey, { payload, expiresAt: nowMs + SUMMARY_CACHE_TTL_MS });
      return payload;
    },

    /** 按会话 UUID 查询单步详情（优先命中新鲜内存快照；15s~45s 内先直返并后台异步刷新；includeGroup=true 时附带同组子代理/同线程成员）。 */
    getConversationDetail(conversationId: string, _source?: string, includeGroup = false): ConversationDetail | null {
      const pick = (list: ConversationDetail[]) =>
        includeGroup
          ? attachConversationGroupMembers(list, conversationId)
          : (list.find((c) => c.conversationId === conversationId) ?? null);
      const peeked = scanner.peek?.();
      const hit = peeked ? pick(peeked.conversations) : null;
      if (hit) return hit;
      const stale = scanner.peek?.(45_000);
      const staleHit = stale && stale !== peeked ? pick(stale.conversations) : null;
      if (!staleHit) return pick(scanner.scan(false).conversations);
      if (!detailRefreshInFlight) {
        detailRefreshInFlight = true;
        setImmediate(() => { try { scanner.scan(false); } catch { /* ignore */ } finally { detailRefreshInFlight = false; } });
      }
      return staleHit;
    },

    /**
     * 职责：获取数据源健康检查摘要。
     * 返回值：DataSourceHealth。
     */
    getHealth() {
      // 0. 触发轻量增量扫描并返回健康对象
      return scanner.scan(false).health;
    },

    /** 职责：读取全部已登记的配额重置时间记录（同步检查 live-quota 自动落盘的新周期并过滤被官方采样证伪的共识重置）。 */
    getResets() {
      const nowMs = Date.now();
      syncLiveResets(nowMs);
      return getEffectiveResets(nowMs);
    },

    /** 职责：新增一条配额重置时间记录并立即失效聚合缓存。 */
    addReset(input) {
      if (!resetStore) throw new Error("当前测试上下文未启用重置记录存储");
      const next = resetStore.add(input);
      summaryCache.clear();
      return next;
    },

    /** 职责：按 ID 删除一条已登记的配额重置记录并立即失效聚合缓存。 */
    deleteReset(id) {
      if (!resetStore) throw new Error("当前测试上下文未启用重置记录存储");
      const next = resetStore.remove(id);
      summaryCache.clear();
      return next;
    },

    /** 职责：读取全部已持久化的周剩余%校准快照。 */
    getCalibrations() { return calibrationStore ? calibrationStore.list() : {}; },

    /** 职责：严格读取周校准存储状态，文件损坏时明确返回错误而非折成已初始化空表。 */
    getCalibrationsState() { return calibrationStore ? calibrationStore.readState() : { ok: true as const, calibrations: {}, initialized: false }; },

    /** 职责：判断服务端周校准存储文件是否已初始化（用于阻止旧客户端回填复活已删除记录）。 */
    isCalibrationsInitialized() { return calibrationStore ? calibrationStore.isInitialized() : false; },

    /** 职责：写入或更新一条周剩余%校准快照（服务端按时间戳保护较新校准）。 */
    setCalibration(key, value, options) {
      if (!calibrationStore) throw new Error("当前测试上下文未启用周校准存储");
      return calibrationStore.set(key, value, options);
    },

    /** 职责：首次迁移时整批原子验证落盘；若服务端已初始化则返回 conflict 保留权威状态。 */
    migrateCalibrationsBatch(entries) {
      if (!calibrationStore) throw new Error("当前测试上下文未启用周校准存储");
      return calibrationStore.migrateBatch(entries);
    },

    /** 职责：删除一条周剩余%校准快照（记录删除时间戳防旧采样复活，并拒绝早于当前值的迟到删除）。 */
    deleteCalibration(key, deletedAt) {
      if (!calibrationStore) throw new Error("当前测试上下文未启用周校准存储");
      return calibrationStore.remove(key, deletedAt);
    },
  };
}
