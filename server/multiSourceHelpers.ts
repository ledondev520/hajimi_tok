/**
 * Input: node:fs、node:path、../src/lib/format、../src/types/telemetry、./aggregator、./opencodeScanner、./peerLedger、./piScanner、./resetStore、./scanCache、./scanner、./t3Threads 与 ./sources。
 * Output: 导出 SourceEntry、TelemetryScannerInstance、inheritStateFileIfMissing、combineScanners、createAccountDirScanner、createSourceScanner、createTaggedScanner、createMergedScanner、getFileStatSig、resolveSourceWeeklyQuota、resolveSourceWeeklyFullCostUsd 与 buildSourceInfo。
 * Pos: 多数据源编排辅助层，承载跨目录/跨源扫描器去重合并、按源类型分派 Antigravity / Pi 专属扫描器、状态文件兼容继承与单账号周剩余配额及周满额反算汇总（server/multiSourceHelpers.ts，Pi 源绝不计算 Antigravity 每周配额徽章）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import fs from "node:fs";
import path from "node:path";
import { computeWeeklyQuotaProjection, resolveWeeklyCalibration } from "../src/lib/format";
import type {
  ConversationDetail,
  DashboardSummaryPayload,
  DataSourceHealth,
  DataSourceInfo,
  ModelPriceRate,
  SourcePoolQuotaBadge,
} from "../src/types/telemetry";
import type { PoolQuotaExhaustedEvent, RateLimit429Event, TelemetryScanSnapshot } from "./adapter";
import type { InternalTelemetryProvider, TelemetryServiceOptions } from "./aggregator";
import { hashAccountEmail } from "./peerLedger";
import {
  filterConversationsByNativeAccount,
  filterQuotaExhaustedByNativeAccount,
  isNativeSplitSourceId,
  type NativeAccountSwitch,
} from "./nativeAccountTimeline";
import { createOpenCodeTelemetryScanner, OPENCODE_GOOGLE_AI_PLAN_SOURCE_ID } from "./opencodeScanner";
import { createPiTelemetryScanner } from "./piScanner";
import { mergeLiveQuotaSnapshots, readLiveQuotaSnapshots } from "./resetStore";
import { resolveScanCachePath } from "./scanCache";
import { createTelemetryScanner } from "./scanner";
import type { DiscoveredDataSource } from "./sources";
import type { T3ThreadIndex } from "./t3Threads";

export type TelemetryScannerInstance = {
  scan: (forceRefresh?: boolean) => TelemetryScanSnapshot;
  peek?: (maxAgeMs?: number) => TelemetryScanSnapshot | null;
};

export interface SourceEntry {
  meta: DiscoveredDataSource;
  scanner: TelemetryScannerInstance;
  provider: InternalTelemetryProvider;
  liveQuotaPath?: string;
  peerLiveQuota?: TelemetryServiceOptions["peerLiveQuota"];
}

/** 升级兼容：目标状态文件缺失时按优先级从旧目录非破坏复制到新目录（保留原件不动） */
export function inheritStateFileIfMissing(
  targetFile: string,
  legacyDirs: Array<string | undefined>,
  fileName: string
): void {
  if (fs.existsSync(targetFile)) return;
  for (const dir of legacyDirs) {
    if (!dir) continue;
    const srcFile = path.join(dir, fileName);
    if (srcFile === targetFile || !fs.existsSync(srcFile)) continue;
    try {
      fs.mkdirSync(path.dirname(targetFile), { recursive: true });
      fs.copyFileSync(srcFile, targetFile, fs.constants.COPYFILE_EXCL);
      return;
    } catch {
      /* 并发已创建或无权限时静默跳过，原件始终保留 */
    }
  }
}

/** 判定跨目录/跨源同 conversationId 的两条快照哪条更完整（优先步数更多、Token 更多、状态明确与更新时间更新） */
function isBetterConversationRecord(next: ConversationDetail, prev: ConversationDetail): boolean {
  if (next.steps.length !== prev.steps.length) return next.steps.length > prev.steps.length;
  if (next.totalTokens !== prev.totalTokens) return next.totalTokens > prev.totalTokens;
  const nextKnown = Boolean(next.status && next.status !== "unknown");
  const prevKnown = Boolean(prev.status && prev.status !== "unknown");
  if (nextKnown !== prevKnown) return nextKnown;
  return next.lastModifiedAt > prev.lastModifiedAt;
}

/** 合并同一会话因中途换号被拆成两段的不重叠步骤切片，保留唯一 conversationId 与准确总计 */
function mergeDisjointConversationSlices(prev: ConversationDetail, next: ConversationDetail): ConversationDetail {
  const seen = new Set<string>();
  const steps = [...prev.steps, ...next.steps]
    .filter((s) => {
      const k = `${s.callIndex}:${s.stepIndex}:${s.timestamp}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .sort((a, b) => a.callIndex - b.callIndex || a.timestamp.localeCompare(b.timestamp));
  const modelMap = new Map<string, number>();
  const toolUsageCounts: Record<string, number> = {};
  let inputTokens = 0, cacheReadTokens = 0, outputTokens = 0, thinkingTokens = 0, responseTokens = 0;
  let peakContextUsed = 0, contextLimit = 0, totalLatencyMs = 0, estimatedCostUsd = 0, cacheSavedUsd = 0;
  for (const s of steps) {
    inputTokens += s.inputTokens; cacheReadTokens += s.cacheReadTokens; outputTokens += s.outputTokens;
    thinkingTokens += s.thinkingTokens; responseTokens += s.responseTokens;
    if (s.contextUsed > peakContextUsed) peakContextUsed = s.contextUsed;
    if (s.contextLimit > contextLimit) contextLimit = s.contextLimit;
    totalLatencyMs += s.latencyMs; estimatedCostUsd += s.estimatedCostUsd; cacheSavedUsd += s.cacheSavedUsd;
    modelMap.set(s.modelName, (modelMap.get(s.modelName) ?? 0) + s.totalTokens);
    for (const t of s.toolNames) toolUsageCounts[t] = (toolUsageCounts[t] ?? 0) + 1;
  }
  const models = [...modelMap.entries()].sort((a, b) => b[1] - a[1]).map(([m]) => m);
  const totalTokens = inputTokens + cacheReadTokens + outputTokens;
  const promptSum = inputTokens + cacheReadTokens;
  const lastStep = steps[steps.length - 1];
  const latestOwner = next.lastModifiedAt >= prev.lastModifiedAt ? next : prev;
  const createdAt = prev.createdAt && next.createdAt ? (prev.createdAt <= next.createdAt ? prev.createdAt : next.createdAt) : prev.createdAt || next.createdAt;
  const lastModifiedAt = lastStep?.timestamp || latestOwner.lastModifiedAt;
  const sourceUpdatedAt =
    prev.sourceUpdatedAt && next.sourceUpdatedAt
      ? prev.sourceUpdatedAt >= next.sourceUpdatedAt ? prev.sourceUpdatedAt : next.sourceUpdatedAt
      : prev.sourceUpdatedAt || next.sourceUpdatedAt;
  return {
    ...latestOwner,
    createdAt,
    lastModifiedAt,
    ...(sourceUpdatedAt ? { sourceUpdatedAt } : {}),
    models: models.length > 0 ? models : latestOwner.models,
    primaryModel: models[0] || latestOwner.primaryModel,
    callCount: steps.length,
    stepCount: Math.max(prev.stepCount, next.stepCount),
    inputTokens, cacheReadTokens, outputTokens, thinkingTokens, responseTokens, totalTokens,
    cacheHitRate: promptSum > 0 ? cacheReadTokens / promptSum : 0,
    peakContextUsed,
    latestContextUsed: lastStep ? (lastStep.contextUsed > 0 ? lastStep.contextUsed : lastStep.inputTokens + lastStep.cacheReadTokens) : 0,
    contextLimit, totalLatencyMs, estimatedCostUsd, cacheSavedUsd, steps, toolUsageCounts,
  };
}

/** 按原生切号时间线包装共享扫描器，输出单邮箱切片（按源扫描版本记忆化避免重复切片） */
export function createNativeAccountSliceScanner(
  sharedNativeScanner: TelemetryScannerInstance,
  switches: readonly NativeAccountSwitch[],
  email: string
): TelemetryScannerInstance {
  let lastSourceVer = -1;
  let sliceVersion = 0;
  let cached: TelemetryScanSnapshot | null = null;
  return {
    peek(maxAgeMs = 15_000) {
      const snap = sharedNativeScanner.peek?.(maxAgeMs);
      return cached && snap && snap.version === lastSourceVer ? cached : null;
    },
    scan(forceRefresh = false) {
      const snap = sharedNativeScanner.scan(forceRefresh);
      if (cached && !forceRefresh && snap.version === lastSourceVer) return cached;
      lastSourceVer = snap.version;
      sliceVersion += 1;
      const conversations = filterConversationsByNativeAccount(snap.conversations, switches, email);
      const quotaExhaustedEvents = filterQuotaExhaustedByNativeAccount(snap.quotaExhaustedEvents, switches, email);
      cached = {
        conversations,
        health: snap.health,
        version: sliceVersion,
        ...(quotaExhaustedEvents ? { quotaExhaustedEvents } : {}),
      };
      return cached;
    },
  };
}

/** 通用组合扫描器：复用各子扫描器增量缓存，按 conversationId 去重择优，并汇总健康状态与告警。 */
export function combineScanners(
  items: Array<{ key: string; scanner: TelemetryScannerInstance; tag?: DiscoveredDataSource }>,
  dataDirLabel: string
): TelemetryScannerInstance {
  let compositeSig = "";
  let combinedVersion = 0;
  let lastCombined: ReturnType<TelemetryScannerInstance["scan"]> | null = null;

  return {
    peek(maxAgeMs = 15_000) {
      if (!lastCombined) return null;
      const parts: string[] = [];
      for (const item of items) {
        const snap = item.scanner.peek?.(maxAgeMs);
        if (!snap) return null;
        parts.push(`${item.key}:${snap.version}`);
      }
      return parts.join("|") === compositeSig ? lastCombined : null;
    },
    scan(forceRefresh = false) {
      const snaps = items.map((item) => ({ item, snap: item.scanner.scan(forceRefresh) }));
      const nextSig = snaps.map((x) => `${x.item.key}:${x.snap.version}`).join("|");
      if (lastCombined && !forceRefresh && nextSig === compositeSig) {
        return lastCombined;
      }
      compositeSig = nextSig;
      combinedVersion += 1;

      const byConvId = new Map<string, ConversationDetail>();
      let exists = false;
      let summaryDbAvailable = false;
      let conversationDbCount = 0;
      let transcriptCount = 0;
      let scanDurationMs = 0;
      let sqliteReadMode: DataSourceHealth["sqliteReadMode"] = "none";
      const warnings: string[] = [];
      const rateLimit429Events: RateLimit429Event[] = [];
      const quotaExhaustedEvents: PoolQuotaExhaustedEvent[] = [];

      for (const { item, snap } of snaps) {
        if (snap.health.exists) exists = true;
        if (snap.health.summaryDbAvailable) summaryDbAvailable = true;
        conversationDbCount += snap.health.conversationDbCount;
        transcriptCount += snap.health.transcriptCount;
        scanDurationMs += snap.health.scanDurationMs;
        if (snap.health.sqliteReadMode === "wal-readonly") {
          sqliteReadMode = "wal-readonly";
        } else if (sqliteReadMode === "none" && snap.health.sqliteReadMode === "immutable-fallback") {
          sqliteReadMode = "immutable-fallback";
        }
        if (item.tag) {
          for (const w of snap.health.warnings) warnings.push(`[${item.tag.label}] ${w}`);
        } else {
          warnings.push(...snap.health.warnings);
        }
        if (snap.rateLimit429Events && snap.rateLimit429Events.length > 0) {
          rateLimit429Events.push(...snap.rateLimit429Events);
        }
        if (snap.quotaExhaustedEvents && snap.quotaExhaustedEvents.length > 0) {
          quotaExhaustedEvents.push(...snap.quotaExhaustedEvents);
        }
        for (const c of snap.conversations) {
          const rec: ConversationDetail = item.tag
            ? { ...c, sourceId: item.tag.id, sourceLabel: item.tag.label }
            : c;
          const prev = byConvId.get(rec.conversationId);
          if (!prev) {
            byConvId.set(rec.conversationId, rec);
          } else if (
            isNativeSplitSourceId(prev.sourceId) &&
            isNativeSplitSourceId(rec.sourceId) &&
            prev.sourceId !== rec.sourceId
          ) {
            // shortcut: 跨账号中途换号的同一对话在 "all" 7d 视图按末步所属账号的窗口归属，拆源视图按步精确切分
            byConvId.set(rec.conversationId, mergeDisjointConversationSlices(prev, rec));
          } else if (isBetterConversationRecord(rec, prev)) {
            byConvId.set(rec.conversationId, rec);
          }
        }
      }

      lastCombined = {
        conversations: [...byConvId.values()],
        health: {
          dataDir: dataDirLabel,
          exists,
          summaryDbAvailable,
          conversationDbCount,
          transcriptCount,
          sqliteReadMode,
          scanDurationMs,
          scannedAt: new Date().toISOString(),
          warnings,
        },
        version: combinedVersion,
        ...(rateLimit429Events.length > 0 ? { rateLimit429Events } : {}),
        ...(quotaExhaustedEvents.length > 0 ? { quotaExhaustedEvents } : {}),
      };
      return lastCombined;
    },
  };
}

/** 为单个逻辑账号合并多个本地数据目录（如 T3 ACP 目录 + 同 Google 账号的原生目录与副机脱敏账本） */
export function createAccountDirScanner(
  dirs: string[],
  pricing: ModelPriceRate[],
  t3UserdataDir?: string | null,
  sharedT3ThreadIndex?: T3ThreadIndex,
  scanCacheRootDir?: string | null,
  peerScanner?: TelemetryScannerInstance | null
): TelemetryScannerInstance {
  const uniqueDirs = [...new Set(dirs.filter(Boolean))];
  const toCachePath = (dir?: string) =>
    scanCacheRootDir && dir ? resolveScanCachePath(scanCacheRootDir, dir) : undefined;
  const items: Array<{ key: string; scanner: TelemetryScannerInstance }> = uniqueDirs.map((dir) => ({
    key: dir,
    scanner: createTelemetryScanner(dir, pricing, t3UserdataDir, sharedT3ThreadIndex, toCachePath(dir)),
  }));
  if (peerScanner) {
    items.push({ key: "__peers__", scanner: peerScanner });
  }
  if (items.length <= 1) {
    return items[0]?.scanner ?? createTelemetryScanner(uniqueDirs[0], pricing, t3UserdataDir, sharedT3ThreadIndex, toCachePath(uniqueDirs[0]));
  }
  return combineScanners(
    items,
    uniqueDirs.length > 1 ? `${uniqueDirs[0]} (+${uniqueDirs.length - 1} 目录)` : uniqueDirs[0] || "多源合并"
  );
}

/**
 * 职责：按源类型分派构建单个数据源的组合扫描器：kind === "pi" 时使用 Pi 专属只读扫描器（可选并入副机账本扫描器），其余 kind 委托 createAccountDirScanner。
 * 参数：meta — 发现到的数据源描述符；pricing — 模型单价表；t3UserdataDir / sharedT3ThreadIndex / scanCacheRootDir / peerScanner — 可选上下文。
 * 返回值：可直接注入 TelemetryServiceOptions.scanner 的扫描器实例。
 */
export function createSourceScanner(
  meta: DiscoveredDataSource,
  pricing: ModelPriceRate[],
  t3UserdataDir?: string | null,
  sharedT3ThreadIndex?: T3ThreadIndex,
  scanCacheRootDir?: string | null,
  peerScanner?: TelemetryScannerInstance | null,
  sharedNativeScanner?: TelemetryScannerInstance | null
): TelemetryScannerInstance {
  if (meta.kind === "pi") {
    const ultraScanner =
      meta.id === OPENCODE_GOOGLE_AI_PLAN_SOURCE_ID
        ? createOpenCodeTelemetryScanner(meta.dataDir, pricing)
        : createPiTelemetryScanner(
            meta.dataDir,
            pricing,
            scanCacheRootDir ? resolveScanCachePath(scanCacheRootDir, meta.dataDir) : undefined,
            { id: meta.id, label: meta.label }
          );
    if (peerScanner) {
      return combineScanners(
        [{ key: meta.dataDir, scanner: ultraScanner }, { key: "__peers__", scanner: peerScanner }],
        meta.dataDir
      );
    }
    return ultraScanner;
  }
  const hasNativeSlice = Boolean(
    meta.nativeSliceEmail && meta.nativeTimelineSwitches && meta.nativeTimelineSwitches.length > 1
  );
  if (hasNativeSlice && meta.kind === "native") {
    const baseNative =
      sharedNativeScanner ??
      createAccountDirScanner([meta.dataDir, ...(meta.extraDataDirs ?? [])], pricing, t3UserdataDir, sharedT3ThreadIndex, scanCacheRootDir);
    const sliced = createNativeAccountSliceScanner(baseNative, meta.nativeTimelineSwitches!, meta.nativeSliceEmail!);
    return peerScanner
      ? combineScanners([{ key: "__native_slice__", scanner: sliced }, { key: "__peers__", scanner: peerScanner }], meta.dataDir)
      : sliced;
  }
  if (hasNativeSlice && meta.kind === "t3" && meta.nativeExtraDirs?.length) {
    const t3Scanner = createAccountDirScanner(
      [meta.dataDir, ...(meta.extraDataDirs ?? [])],
      pricing,
      t3UserdataDir,
      sharedT3ThreadIndex,
      scanCacheRootDir
    );
    const baseNative =
      sharedNativeScanner ??
      createAccountDirScanner(meta.nativeExtraDirs, pricing, t3UserdataDir, sharedT3ThreadIndex, scanCacheRootDir);
    const sliced = createNativeAccountSliceScanner(baseNative, meta.nativeTimelineSwitches!, meta.nativeSliceEmail!);
    const parts: Array<{ key: string; scanner: TelemetryScannerInstance }> = [
      { key: meta.dataDir, scanner: t3Scanner },
      { key: "__native_slice__", scanner: sliced },
    ];
    if (peerScanner) parts.push({ key: "__peers__", scanner: peerScanner });
    return combineScanners(parts, meta.dataDir);
  }
  return createAccountDirScanner(
    [meta.dataDir, ...(meta.extraDataDirs ?? [])],
    pricing,
    t3UserdataDir,
    sharedT3ThreadIndex,
    scanCacheRootDir,
    peerScanner
  );
}

/** 将单个数据源的增量扫描器包装为自动附加 sourceId / sourceLabel 的代理扫描器 */
export function createTaggedScanner(
  scanner: TelemetryScannerInstance,
  meta: DiscoveredDataSource
): TelemetryScannerInstance {
  let lastVersion = -1;
  let cachedTagged: ReturnType<TelemetryScannerInstance["scan"]> | null = null;
  return {
    peek(maxAgeMs = 15_000) {
      const snap = scanner.peek?.(maxAgeMs);
      return cachedTagged && snap && snap.version === lastVersion ? cachedTagged : null;
    },
    scan(forceRefresh = false) {
      const snap = scanner.scan(forceRefresh);
      if (cachedTagged && !forceRefresh && snap.version === lastVersion) {
        return cachedTagged;
      }
      lastVersion = snap.version;
      cachedTagged = {
        ...snap,
        conversations: snap.conversations.map((c) => ({
          ...c,
          sourceId: meta.id,
          sourceLabel: meta.label,
        })),
      };
      return cachedTagged;
    },
  };
}

/** 构造跨数据源合并扫描器，供合并态 "all" TelemetryProvider 使用 */
export function createMergedScanner(entries: SourceEntry[]): TelemetryScannerInstance {
  return combineScanners(
    entries.map((e) => ({ key: e.meta.id, scanner: e.scanner, tag: e.meta })),
    `本机多账号合并 (${entries.length} 个数据源)`
  );
}

/** 读取文件轻量指纹（mtimeMs:size:ino），路径缺失或文件不存在返回空串/"0" */
export function getFileStatSig(filePath?: string): string {
  if (!filePath) return "";
  try {
    const st = fs.statSync(filePath);
    return `${st.mtimeMs}:${st.size}:${st.ino}`;
  } catch {
    return "0";
  }
}

/** 计算单个账号当前 7d 周周期下 Gemini / Claude 两池的周剩余百分比摘要 */
export function resolveSourceWeeklyQuota(
  entry: Omit<SourceEntry, "scanner">,
  explicitNowMs?: number
): DataSourceInfo["weeklyQuota"] {
  // Pi 源为 Google 30 天试点月度池，绝不计算 Antigravity 每周配额徽章
  if (entry.meta.kind === "pi") return undefined;
  let rawLiveCache: ReturnType<typeof readLiveQuotaSnapshots> | null = null;
  const getRawLive = () => {
    if (rawLiveCache === null) {
      const nowMs = explicitNowMs ?? Date.now();
      const local = entry.liveQuotaPath
        ? readLiveQuotaSnapshots(entry.liveQuotaPath, nowMs, entry.meta.accountEmail)
        : {};
      rawLiveCache = mergeLiveQuotaSnapshots(local, entry.peerLiveQuota?.read(nowMs));
    }
    return rawLiveCache;
  };
  const calibrations = entry.provider.getCalibrations?.() ?? {};
  const out: NonNullable<DataSourceInfo["weeklyQuota"]> = {};

  for (const [badgeKey, poolKey] of [
    ["gemini", "pool:gemini"],
    ["claude", "pool:claude"],
  ] as const) {
    const poolSummary = entry.provider.getSummary({
      cycle: "7d",
      model: poolKey,
      nodeLimit: 0,
      ...(explicitNowMs !== undefined ? { nowMs: explicitNowMs } : {}),
    });
    const live = poolSummary.liveQuota?.[poolKey] ?? getRawLive()[poolKey];
    const matchedCal = resolveWeeklyCalibration(
      calibrations,
      poolKey,
      poolSummary.quotaWindow?.windowStart,
      poolSummary.quotaWindow?.windowEnd
    )?.calibration;

    const liveMs = live ? Date.parse(live.updatedAt) : 0;
    const calMs = matchedCal ? Date.parse(matchedCal.calibratedAt) : 0;
    let badge: SourcePoolQuotaBadge | undefined;

    if (live && (!matchedCal || (Number.isFinite(liveMs) && liveMs >= (Number.isFinite(calMs) ? calMs : 0)))) {
      badge = {
        remainingPct: Math.round(live.remainingPct * 10) / 10,
        source: "live",
        ...(live.resetTime ? { resetTime: live.resetTime } : {}),
        ...(live.updatedAt ? { updatedAt: live.updatedAt } : {}),
      };
    } else if (matchedCal) {
      const proj = computeWeeklyQuotaProjection(
        matchedCal,
        poolSummary.totals.estimatedCostUsd,
        poolSummary.totals.totalTokens
      );
      if (proj) {
        badge = {
          remainingPct: Math.round(proj.estimatedRemainingPct * 10) / 10,
          source: "calibrated",
          ...(poolSummary.quotaWindow?.windowEnd ? { resetTime: poolSummary.quotaWindow.windowEnd } : {}),
          ...(matchedCal.calibratedAt ? { updatedAt: matchedCal.calibratedAt } : {}),
        };
      }
    }

    if (badge) {
      out[badgeKey] = badge;
    }
  }

  return out.gemini || out.claude ? out : undefined;
}

/** 根据单个非 Pi 账号当前 7d 官方周剩余（live-quota 优先，其次手工校准）反算 100% 周满额美元上限（取各池有效最大值，供三方 Ultra 池直判 20x/5x） */
export function resolveSourceWeeklyFullCostUsd(
  entry: Omit<SourceEntry, "scanner">,
  explicitNowMs?: number
): number | undefined {
  if (entry.meta.kind === "pi") return undefined;
  const nowMs = explicitNowMs ?? Date.now();
  const local = entry.liveQuotaPath
    ? readLiveQuotaSnapshots(entry.liveQuotaPath, nowMs, entry.meta.accountEmail)
    : {};
  const rawLive = mergeLiveQuotaSnapshots(local, entry.peerLiveQuota?.read(nowMs));
  const calibrations = entry.provider.getCalibrations?.() ?? {};
  let maxFullCostUsd = 0;

  for (const poolKey of ["pool:gemini", "pool:claude"] as const) {
    const poolSummary = entry.provider.getSummary({
      cycle: "7d",
      model: poolKey,
      nodeLimit: 0,
      ...(explicitNowMs !== undefined ? { nowMs: explicitNowMs } : {}),
    });
    const live = poolSummary.liveQuota?.[poolKey] ?? rawLive[poolKey];
    const matchedCal = resolveWeeklyCalibration(
      calibrations,
      poolKey,
      poolSummary.quotaWindow?.windowStart,
      poolSummary.quotaWindow?.windowEnd
    )?.calibration;
    const extCost =
      typeof matchedCal?.externalCostUsd === "number" &&
      Number.isFinite(matchedCal.externalCostUsd) &&
      matchedCal.externalCostUsd > 0
        ? matchedCal.externalCostUsd
        : 0;
    const costUsd = poolSummary.totals.estimatedCostUsd;
    let fullCostUsd = 0;
    if (live && Number.isFinite(live.remainingPct) && live.remainingPct >= 0 && live.remainingPct <= 99 && costUsd + extCost > 0) {
      const baseLocalCost =
        typeof live.poolCostUsdAtSample === "number" && Number.isFinite(live.poolCostUsdAtSample) && live.poolCostUsdAtSample > 0
          ? live.poolCostUsdAtSample
          : costUsd;
      fullCostUsd = (baseLocalCost + extCost) / ((100 - live.remainingPct) / 100);
    } else {
      const proj = computeWeeklyQuotaProjection(matchedCal, costUsd, poolSummary.totals.totalTokens);
      if (proj && proj.fullCostUsd > 0) fullCostUsd = proj.fullCostUsd;
    }
    if (Number.isFinite(fullCostUsd) && fullCostUsd > maxFullCostUsd) {
      maxFullCostUsd = fullCostUsd;
    }
  }
  return maxFullCostUsd > 0 ? maxFullCostUsd : undefined;
}

/** 根据单源摘要结果构建对外展示的 DataSourceInfo 账单行（附带同账号归并端标记、7d 周剩余摘要与第三方池上限状态） */
export function buildSourceInfo(
  entry: Omit<SourceEntry, "scanner">,
  summary: DashboardSummaryPayload,
  weeklyQuota?: DataSourceInfo["weeklyQuota"],
  thirdPartyQuota?: DataSourceInfo["thirdPartyQuota"]
): DataSourceInfo {
  const { meta } = entry;
  const lastActiveAt = summary.conversations.reduce(
    (latest, conv) => (conv.lastModifiedAt > latest ? conv.lastModifiedAt : latest),
    ""
  );
  const accountKey = hashAccountEmail(meta.accountEmail);
  return {
    id: meta.id,
    label: meta.label,
    kind: meta.kind,
    dataDir: meta.dataDir,
    exists: summary.health.exists,
    conversationCount: summary.totals.conversationCount,
    callCount: summary.totals.callCount,
    totalTokens: summary.totals.totalTokens,
    todayTotalTokens: summary.totals.todayTotalTokens,
    todayEstimatedCostUsd: summary.totals.todayEstimatedCostUsd,
    estimatedCostUsd: summary.totals.estimatedCostUsd,
    cacheHitRate: summary.totals.cacheHitRate,
    lastActiveAt,
    ...(accountKey ? { accountKey } : {}),
    ...(meta.accountEmail ? { accountEmail: meta.accountEmail } : {}),
    ...(meta.mergedKinds && meta.mergedKinds.length > 1 ? { mergedKinds: meta.mergedKinds } : {}),
    ...(weeklyQuota ? { weeklyQuota } : {}),
    ...(thirdPartyQuota ? { thirdPartyQuota } : {}),
  };
}
