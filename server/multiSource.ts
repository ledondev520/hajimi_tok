/**
 * Input: node:os/path、./adapter、./sources、./scanner、./pricing、./aggregator、./resetStore、./peerLedger、./multiSourceHelpers、./thirdPartyQuota 与 ../src/types/telemetry 类型契约。
 * Output: 导出 createMultiSourceTelemetryService()，统一管理本机原生、T3 Code 多账号与 Pi/omp/OpenCode Google AI Ultra（kind === "pi"，严格拆源隔离：不绑定 live-quota.json、不计算 Antigravity 周配额徽章、无参重置/校准绝不落到 Pi 源，独立核算 $200 第三方池上限与 429 触顶状态）遥测聚合、同账号多目录合并、周剩余摘要及状态隔离。
 * Pos: 服务端多数据源编排层，对上透明实现 TelemetryProvider 接口，零重复扫盘并隔离各账号校准与重置记录。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import os from "node:os";
import path from "node:path";
import type {
  ConversationDetail,
  DashboardSummaryPayload,
  DataSourceHealth,
  DataSourceInfo,
  ModelPriceRate,
  QuotaCycleMode,
  QuotaCycleOption,
  TelemetryFilterOptions,
  TelemetryProvider,
} from "../src/types/telemetry";
import type { RateLimit429Event } from "./adapter";
import {
  createTelemetryService,
  type SummaryQueryOptions,
  type TelemetryServiceOptions,
} from "./aggregator";
import {
  buildSourceInfo,
  createAccountDirScanner,
  createMergedScanner,
  createSourceScanner,
  createTaggedScanner,
  getFileStatSig,
  inheritStateFileIfMissing,
  resolveSourceWeeklyFullCostUsd,
  resolveSourceWeeklyQuota,
  type SourceEntry,
} from "./multiSourceHelpers";
import { DEFAULT_MODEL_PRICING } from "./pricing";
import {
  buildLifetimeSummaryPatch, createPeerLedgerScanner, getPeerFilesSignature,
  hashAccountEmail, readPeerLifetimeExtraTokens, readPeerLiveQuotaSnapshots, readPeerSyncStatuses, resolvePeersDir, type PeerAccountMatch,
} from "./peerLedger";
import { computePerPoolQuotaRanges } from "./quotaCycle";
import { syncNativeAccountTimeline } from "./nativeAccountTimeline";
import { resolveSharedResetsPath } from "./resetStore";
import { openSqliteSafe } from "./scanner";
import { createT3ThreadIndex } from "./t3Threads";
import { computeThirdPartyQuotaStatus } from "./thirdPartyQuota";
import { discoverDisabledLocalDataDirs, discoverLocalDataSources, type DiscoveredDataSource, type DiscoverSourcesOptions } from "./sources";

/** 多数据源服务可选配置 */
export interface MultiSourceServiceOptions
  extends TelemetryServiceOptions, Omit<DiscoverSourcesOptions, "t3UserdataDir"> {
  sources?: DiscoveredDataSource[]; // 可选显式数据源列表（供单测注入）
}

/** 合并主力账号周列表与全局更早非零历史周（避免重复与零值空账期） */
function mergeAllAvailable7dCycles(lead?: QuotaCycleOption[], merged?: QuotaCycleOption[]): QuotaCycleOption[] | undefined {
  if (!lead?.length) return merged;
  const earliestLead = lead[lead.length - 1].startMs;
  const earlier = (merged ?? []).filter((c) => !c.isCurrent && c.totalTokens > 0 && c.endMs <= earliestLead + 60_000);
  return [...lead, ...earlier];
}

/** 统计当前视图下有实际消耗的各副机会话数（用于隐藏无数据的空副机徽标） */
function collectActivePeerCounts(conversations: Array<{ peerId?: string; totalTokens?: number; callCount?: number }>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const c of conversations) {
    if (!c.peerId) continue;
    if ((c.totalTokens ?? 0) <= 0 && (c.callCount ?? 0) <= 0) continue;
    counts.set(c.peerId, (counts.get(c.peerId) ?? 0) + 1);
  }
  return counts;
}

/**
 * 职责：构建自动兼容原生 Antigravity 与 T3 Code 多账号的统一遥测服务。
 * 思路：1) 仅发现 1 个逻辑账号时直接委托标准 createTelemetryService（支持单账号多目录透明合并），保持零开销与向后兼容；
 *      2) 发现 >=2 个逻辑账号时为各账号建立独立重置/校准存储，按账号精准绑定官方 live-quota.json，并提供 "all" 合并总览与单账号精准切换。
 * 参数：customDataDir — 可选自定义目录；customRates — 可选模型单价表；options — 可选隔离与路径覆盖项。
 * 返回值：实现 TelemetryProvider 契约的服务实例。
 */
export function createMultiSourceTelemetryService(
  customDataDir?: string,
  customRates?: ModelPriceRate[],
  options: MultiSourceServiceOptions = {}
): TelemetryProvider {
  const pricing = customRates && customRates.length > 0 ? customRates : DEFAULT_MODEL_PRICING;
  const discoverOpts: DiscoverSourcesOptions = {
    customDataDir,
    homeDir: options.homeDir,
    t3UserdataDir: options.t3UserdataDir || undefined,
    stateRootDir: options.stateRootDir,
    piSessionsDir: options.piSessionsDir,
    ompSessionsDir: options.ompSessionsDir,
    opencodeDbPath: options.opencodeDbPath,
    appStoragePath: options.appStoragePath,
  };
  const isolatedState = Boolean(options.isolated);
  const resolvedStateRoot =
    options.stateRootDir ||
    process.env.AGY_STATE_DIR?.trim() ||
    path.join(options.homeDir ?? os.homedir(), ".hamiji-sta");
  const scanCacheRootDir = !isolatedState && !options.sources ? resolvedStateRoot : null;
  const peersDir =
    !isolatedState && (!options.sources || Boolean(options.stateRootDir))
      ? resolvePeersDir(resolvedStateRoot)
      : null;
  const t3DirForScanner =
    options.t3UserdataDir !== undefined ? options.t3UserdataDir : options.isolated ? null : undefined;
  const sharedT3ThreadIndex =
    t3DirForScanner === null ? undefined : createT3ThreadIndex(openSqliteSafe, t3DirForScanner);
  const sharedResetsPath =
    options.sharedResetsPath ?? (!isolatedState ? (resolveSharedResetsPath() ?? undefined) : undefined);
  const innerCtx = { isolatedState, resolvedStateRoot, scanCacheRootDir, peersDir, t3DirForScanner, sharedT3ThreadIndex, sharedResetsPath };
  const initialDiscovered =
    options.sources && options.sources.length > 0 ? options.sources : discoverLocalDataSources(discoverOpts);
  let activeProvider = buildMultiSourceProvider(initialDiscovered, customDataDir, pricing, options, innerCtx);
  if (options.sources || customDataDir || isolatedState || Boolean(process.env.AGY_DATA_DIR?.trim())) {
    return activeProvider;
  }
  let currentSig = buildNativeTimelineSig(initialDiscovered);
  let currentEmailsKey = initialDiscovered.filter((s) => s.nativeSliceEmail || s.kind === "native").map((s) => s.nativeSliceEmail ?? s.accountEmail ?? "").filter(Boolean).sort().join(",");
  let currentSwLen = initialDiscovered.find((s) => s.nativeTimelineSwitches?.length)?.nativeTimelineSwitches?.length ?? 0;
  let currentSwAt = initialDiscovered.find((s) => s.nativeTimelineSwitches?.length)?.nativeTimelineSwitches?.slice(-1)[0]?.at ?? "";
  let lastCheckMs = Date.now();
  const maybeRebind = (force = false): TelemetryProvider => {
    const now = Date.now();
    if (!force && now - lastCheckMs < 5_000) return activeProvider;
    lastCheckMs = now;
    const synced = syncNativeAccountTimeline({ stateRoot: resolvedStateRoot, homeDir: options.homeDir, appStoragePath: options.appStoragePath });
    const nextEmailsKey = synced.distinctEmails.join(",");
    const nextSwLen = synced.timeline.switches.length;
    const nextSwAt = synced.timeline.switches[nextSwLen - 1]?.at ?? "";
    if (nextEmailsKey === currentEmailsKey && nextSwLen === currentSwLen && nextSwAt === currentSwAt) return activeProvider;
    const nextDiscovered = discoverLocalDataSources(discoverOpts);
    const nextSig = buildNativeTimelineSig(nextDiscovered);
    currentEmailsKey = nextEmailsKey; currentSwLen = nextSwLen; currentSwAt = nextSwAt;
    if (nextSig !== currentSig) {
      currentSig = nextSig;
      activeProvider = buildMultiSourceProvider(nextDiscovered, customDataDir, pricing, options, innerCtx);
    }
    return activeProvider;
  };
  return {
    getSourceMetas: () => maybeRebind().getSourceMetas?.() ?? [],
    getSources: () => maybeRebind().getSources?.() ?? [],
    getSummary: (filterOpts) => maybeRebind(Boolean(filterOpts?.forceRefresh)).getSummary(filterOpts),
    getConversationDetail: (id, source, includeGroup) => maybeRebind().getConversationDetail(id, source, includeGroup),
    getHealth: (source) => maybeRebind().getHealth(source),
    getResets: (source) => maybeRebind().getResets?.(source) ?? [],
    addReset: (input, source) => maybeRebind().addReset!(input, source),
    deleteReset: (id, source) => maybeRebind().deleteReset!(id, source),
    getCalibrations: (source) => maybeRebind().getCalibrations?.(source) ?? {},
    getCalibrationsState: (source) => maybeRebind().getCalibrationsState?.(source) ?? { ok: true, calibrations: {}, initialized: false },
    isCalibrationsInitialized: (source) => maybeRebind().isCalibrationsInitialized?.(source) ?? false,
    setCalibration: (k, v, opts, sourceId) => maybeRebind().setCalibration!(k, v, opts, sourceId),
    migrateCalibrationsBatch: (m, sourceId) => maybeRebind().migrateCalibrationsBatch!(m, sourceId),
    deleteCalibration: (k, d, sourceId) => maybeRebind().deleteCalibration!(k, d, sourceId),
  };
}

function buildNativeTimelineSig(sources: DiscoveredDataSource[]): string {
  const split = sources
    .filter((s) => s.nativeSliceEmail || s.kind === "native")
    .map((s) => `${s.id}:${s.nativeSliceEmail ?? s.accountEmail ?? ""}`)
    .sort()
    .join(",");
  const sw = sources.find((s) => s.nativeTimelineSwitches?.length)?.nativeTimelineSwitches ?? [];
  return `${split}|${sw.length}|${sw[sw.length - 1]?.at ?? ""}`;
}

function buildMultiSourceProvider(
  discovered: DiscoveredDataSource[],
  customDataDir: string | undefined,
  pricing: ModelPriceRate[],
  options: MultiSourceServiceOptions,
  ctx: {
    isolatedState: boolean;
    resolvedStateRoot: string;
    scanCacheRootDir: string | null;
    peersDir: string | null;
    t3DirForScanner: string | null | undefined;
    sharedT3ThreadIndex: ReturnType<typeof createT3ThreadIndex> | undefined;
    sharedResetsPath: string | undefined;
  }
): TelemetryProvider {
  const { isolatedState, resolvedStateRoot, scanCacheRootDir, peersDir, t3DirForScanner, sharedT3ThreadIndex, sharedResetsPath } = ctx;
  const makePeerLiveQuota = (match: PeerAccountMatch | null): TelemetryServiceOptions["peerLiveQuota"] =>
    peersDir && match
      ? { sig: () => getPeerFilesSignature(peersDir), read: (ms: number) => readPeerLiveQuotaSnapshots(peersDir, match, ms) }
      : undefined;
  const disabledDirs = !isolatedState && !options.sources
    ? discoverDisabledLocalDataDirs({ customDataDir, homeDir: options.homeDir, t3UserdataDir: options.t3UserdataDir || undefined, stateRootDir: options.stateRootDir })
    : [];
  const archivedScanner = disabledDirs.length > 0
    ? createAccountDirScanner(disabledDirs, pricing, t3DirForScanner, sharedT3ThreadIndex, scanCacheRootDir)
    : null;
  const readLifetimePatch = (activeConvs: ConversationDetail[], match: PeerAccountMatch) =>
    buildLifetimeSummaryPatch(activeConvs, archivedScanner ? archivedScanner.scan(false).conversations : [], readPeerLifetimeExtraTokens(peersDir, match));

  // 0. 单账号退化路径：与历史单源行为完全一致；单 T3 账号绑定 stateDir（不覆盖显式配置/环境变量，并无损继承旧状态）
  if (discovered.length <= 1) {
    const only = discovered[0];
    const isPiOnly = only?.kind === "pi";
    const targetDirs = only ? [only.dataDir, ...(only.extraDataDirs ?? [])] : [];
    const singlePeerMatch: PeerAccountMatch | null =
      peersDir && only
        ? isPiOnly
          ? { sourceId: only.id }
          : { accountKey: hashAccountEmail(only.accountEmail), sourceId: only.id, matchAll: !only.accountEmail, excludePi: true }
        : null;
    const singlePeerScanner = peersDir && singlePeerMatch ? createPeerLedgerScanner(peersDir, singlePeerMatch) : null;
    const singlePeerLiveQuota = isPiOnly ? undefined : makePeerLiveQuota(singlePeerMatch);
    const envResets = !isolatedState ? process.env.AGY_RESETS_FILE?.trim() : "";
    const envCalibrations = !isolatedState ? process.env.AGY_CALIBRATIONS_FILE?.trim() : "";
    const envLiveQuota = !isolatedState ? process.env.AGY_LIVE_QUOTA_FILE?.trim() : "";
    const bindT3State = Boolean(only?.kind === "t3" && only.stateDir && !isolatedState);
    const homeLegacyDir =
      options.homeDir || !options.stateRootDir
        ? path.join(options.homeDir ?? os.homedir(), ".hamiji-sta")
        : undefined;
    const singleLegacyDirs = [only?.legacyStateDir, resolvedStateRoot, homeLegacyDir];
    let singleResetsPath: string | null | undefined;
    if (!isPiOnly && options.resetsPath === undefined && !envResets && bindT3State && only?.stateDir) {
      singleResetsPath = path.join(only.stateDir, "resets.json");
      inheritStateFileIfMissing(singleResetsPath, singleLegacyDirs, "resets.json");
    }
    let singleCalibrationsPath: string | undefined;
    if (!isPiOnly && options.calibrationsPath === undefined && !envCalibrations && bindT3State && only?.stateDir) {
      singleCalibrationsPath = path.join(only.stateDir, "calibrations.json");
      inheritStateFileIfMissing(singleCalibrationsPath, singleLegacyDirs, "calibrations.json");
    }
    let singleLiveQuotaPath = isPiOnly
      ? undefined
      : options.liveQuotaPath ??
        (envLiveQuota ? path.resolve(envLiveQuota) : undefined) ??
        only?.liveQuotaPath;
    if (!isPiOnly && !singleLiveQuotaPath && only?.stateDir && !isolatedState) {
      singleLiveQuotaPath = path.join(only.stateDir, "live-quota.json");
      inheritStateFileIfMissing(singleLiveQuotaPath, singleLegacyDirs, "live-quota.json");
    }
    const singleScanner = isPiOnly
      ? createSourceScanner(only, pricing, t3DirForScanner, sharedT3ThreadIndex, scanCacheRootDir, singlePeerScanner)
      : targetDirs.length > 0 && (targetDirs.length > 1 || scanCacheRootDir || singlePeerScanner || archivedScanner)
        ? createAccountDirScanner(targetDirs, pricing, t3DirForScanner, sharedT3ThreadIndex, scanCacheRootDir, singlePeerScanner)
        : null;
    const singleOpts: TelemetryServiceOptions = {
      ...options,
      t3UserdataDir: t3DirForScanner,
      ...(singleScanner ? { scanner: singleScanner } : {}),
      ...(bindT3State && sharedResetsPath ? { sharedResetsPath } : {}),
      ...(singleResetsPath !== undefined ? { resetsPath: singleResetsPath } : {}),
      ...(singleCalibrationsPath !== undefined ? { calibrationsPath: singleCalibrationsPath } : {}),
      ...(singleLiveQuotaPath ? { liveQuotaPath: singleLiveQuotaPath } : {}),
      ...(singlePeerLiveQuota ? { peerLiveQuota: singlePeerLiveQuota } : {}),
      ...(only?.accountEmail && !options.expectedAccountEmail ? { expectedAccountEmail: only.accountEmail } : {}),
      ...(isPiOnly
        ? {
            isolated: true,
            resetsPath: null,
            sharedResetsPath: undefined,
            calibrationsPath: undefined,
            liveQuotaPath: undefined,
            peerLiveQuota: undefined,
            useEnvAnchors: false,
            expectedAccountEmail: undefined,
          }
        : {}),
    };
    const base = createTelemetryService(only?.dataDir ?? customDataDir, pricing, singleOpts);
    if (!only) return base;
    const onlyEntry = { meta: only, provider: base, liveQuotaPath: singleLiveQuotaPath, peerLiveQuota: singlePeerLiveQuota };
    // 单源路径同样缓存周配额与组装后的稳定引用：1) 避免每次 /api/summary 额外跑 2 次全池 getSummary；2) 保证 HTTP 层 WeakMap ETag/gzip 缓存稳定命中
    let singleWeeklyKey = "";
    let singleWeeklyVal: DataSourceInfo["weeklyQuota"] = undefined;
    let singleSourcesKey = "";
    let singleSourcesVal: DataSourceInfo[] | null = null;
    const singleAssembledCache = new WeakMap<DashboardSummaryPayload, { key: string; payload: DashboardSummaryPayload }>();
    const getSingleWeeklyQuota = (explicitNowMs?: number): DataSourceInfo["weeklyQuota"] => {
      const scanVer = singleScanner ? singleScanner.scan(false).version : 0;
      const liveSig = `${getFileStatSig(singleLiveQuotaPath)}|${singlePeerLiveQuota?.sig() ?? ""}`;
      const calSig = getFileStatSig(singleCalibrationsPath);
      const timeBucket = explicitNowMs !== undefined ? explicitNowMs : Math.floor(Date.now() / 60_000);
      const key = `${scanVer}|${liveSig}|${calSig}|${timeBucket}`;
      if (key === singleWeeklyKey) return singleWeeklyVal;
      singleWeeklyVal = resolveSourceWeeklyQuota(onlyEntry, explicitNowMs);
      singleWeeklyKey = key;
      return singleWeeklyVal;
    };
    const getSingleThirdPartyQuota = (explicitNowMs?: number): DataSourceInfo["thirdPartyQuota"] => {
      if (!isPiOnly || !singleScanner) return undefined;
      const snap = singleScanner.scan(false);
      return computeThirdPartyQuotaStatus({
        sourceConversations: snap.conversations,
        poolConversations: snap.conversations,
        rateLimit429Events: snap.rateLimit429Events,
        nowMs: explicitNowMs,
      });
    };
    return {
      ...base,
      getSourceMetas: () => [{ id: only.id, label: only.label, kind: only.kind, dataDir: only.dataDir, ...(only.accountEmail ? { accountEmail: only.accountEmail } : {}) }],
      getSources: () => {
        const wq = getSingleWeeklyQuota();
        const tpq = getSingleThirdPartyQuota();
        if (singleSourcesVal && singleSourcesKey === singleWeeklyKey) return singleSourcesVal;
        singleSourcesVal = [buildSourceInfo(onlyEntry, base.getSummary({ cycle: "all", nodeLimit: 0 }), wq, tpq)];
        singleSourcesKey = singleWeeklyKey;
        return singleSourcesVal;
      },
      getSummary: (filterOpts = {}) => {
        const s = base.getSummary(filterOpts);
        const wq = getSingleWeeklyQuota(filterOpts.nowMs);
        const tpq = getSingleThirdPartyQuota(filterOpts.nowMs);
        const peerRefConvs = filterOpts.peer
          ? base.getSummary({ ...filterOpts, peer: undefined, nodeLimit: 0 }).conversations
          : s.conversations;
        const peerStatuses = readPeerSyncStatuses(peersDir, filterOpts.nowMs, collectActivePeerCounts(peerRefConvs));
        const peerKey = peerStatuses.map((p) => `${p.peerId}:${p.syncedAt}:${p.status}:${p.conversationCount}`).join(",");
        const cacheKey = `${singleWeeklyKey}|${peerKey}|${tpq?.usedUsd ?? ""}|${tpq?.rateLimit429Count ?? 0}`;
        const hit = singleAssembledCache.get(s);
        if (hit && hit.key === cacheKey) return hit.payload;
        const lt = singleScanner ? readLifetimePatch(singleScanner.scan(false).conversations, singlePeerMatch ?? { matchAll: true }) : undefined;
        const assembled: DashboardSummaryPayload = {
          ...s,
          ...(lt ?? {}),
          ...(tpq ? { thirdPartyQuota: tpq } : {}),
          ...(peerStatuses.length > 0 ? { peerStatuses } : {}),
          activeSource: only.id,
          sources: [buildSourceInfo(onlyEntry, s, wq, tpq)],
        };
        singleAssembledCache.set(s, { key: cacheKey, payload: assembled });
        return assembled;
      },
    };
  }

  // 1.1. 为每个逻辑账号创建组合扫描器与独立校准/重置存储的单源服务（同时继承仓库公共强制重置日历 shared-resets.json）
  const primaryOwnerByAccountKey = new Map<string, string>();
  const compareCanonicalSourceId = (a: string, b: string): number =>
    a === b ? 0 : a === "native" ? -1 : b === "native" ? 1 : a.localeCompare(b);
  for (const meta of discovered) {
    if (meta.kind === "pi") continue; // Pi 源无邮箱，绝不参与 accountKey 主归属选举
    const acctKey = hashAccountEmail(meta.accountEmail);
    if (!acctKey) continue;
    const prev = primaryOwnerByAccountKey.get(acctKey);
    if (!prev || compareCanonicalSourceId(meta.id, prev) < 0) {
      primaryOwnerByAccountKey.set(acctKey, meta.id);
    }
  }
  const sliceMeta = discovered.find((m) => m.nativeSliceEmail && m.nativeTimelineSwitches && m.nativeTimelineSwitches.length > 1);
  const sharedNativeDirs = sliceMeta
    ? sliceMeta.nativeExtraDirs?.length
      ? sliceMeta.nativeExtraDirs
      : [sliceMeta.dataDir, ...(sliceMeta.extraDataDirs ?? [])]
    : [];
  const sharedNativeScanner = sharedNativeDirs.length > 0
    ? createAccountDirScanner(sharedNativeDirs, pricing, t3DirForScanner, sharedT3ThreadIndex, scanCacheRootDir)
    : null;
  const entries: SourceEntry[] = discovered.map((meta) => {
    if (meta.stateDir && !isolatedState && meta.legacyStateDir) {
      for (const f of ["resets.json", "calibrations.json", "live-quota.json"]) {
        inheritStateFileIfMissing(path.join(meta.stateDir, f), [meta.legacyStateDir], f);
      }
    }
    const acctKey = hashAccountEmail(meta.accountEmail);
    const isPi = meta.kind === "pi";
    const isPrimaryOwner = !acctKey || primaryOwnerByAccountKey.get(acctKey) === meta.id;
    const peerMatch: PeerAccountMatch | null = isPi
      ? (peersDir ? { sourceId: meta.id } : null)
      : (peersDir ? { accountKey: isPrimaryOwner ? acctKey : "", sourceId: meta.id, excludePi: true } : null);
    const peerScanner = peersDir && peerMatch ? createPeerLedgerScanner(peersDir, peerMatch) : null;
    const peerLiveQuota = isPi ? undefined : makePeerLiveQuota(peerMatch);
    const rawScanner = createSourceScanner(meta, pricing, t3DirForScanner, sharedT3ThreadIndex, scanCacheRootDir, peerScanner, sharedNativeScanner);
    const taggedScanner = createTaggedScanner(rawScanner, meta);
    const resolvedLiveQuotaPath = isPi
      ? undefined
      : meta.liveQuotaPath ??
        (meta.stateDir && !isolatedState ? path.join(meta.stateDir, "live-quota.json") : undefined);
    const sourceOpts: TelemetryServiceOptions = {
      ...options,
      scanner: taggedScanner,
      ...(!isPi && sharedResetsPath ? { sharedResetsPath } : {}),
      ...(!isPi && meta.stateDir && !isolatedState
        ? {
            resetsPath: path.join(meta.stateDir, "resets.json"),
            calibrationsPath: path.join(meta.stateDir, "calibrations.json"),
          }
        : {}),
      ...(resolvedLiveQuotaPath ? { liveQuotaPath: resolvedLiveQuotaPath } : {}),
      ...(peerLiveQuota ? { peerLiveQuota } : {}),
      ...(!isPi && meta.accountEmail ? { expectedAccountEmail: meta.accountEmail } : {}),
      ...(isPi
        ? {
            isolated: true,
            resetsPath: null,
            sharedResetsPath: undefined,
            calibrationsPath: undefined,
            liveQuotaPath: undefined,
            peerLiveQuota: undefined,
            useEnvAnchors: false,
            expectedAccountEmail: undefined,
          }
        : {}),
    };
    return {
      meta,
      scanner: rawScanner,
      provider: createTelemetryService(meta.dataDir, pricing, sourceOpts),
      liveQuotaPath: resolvedLiveQuotaPath,
      peerLiveQuota,
    };
  });

  const entryById = new Map<string, SourceEntry>(entries.map((e) => [e.meta.id, e]));
  const mergedScanner = createMergedScanner(entries);
  const mergedProvider = createTelemetryService(undefined, pricing, {
    ...options,
    isolated: true,
    resetsPath: null,
    ...(sharedResetsPath ? { sharedResetsPath } : {}),
    useEnvAnchors: false,
    scanner: mergedScanner,
  });

  const resolveMutableEntry = (sourceId?: string): SourceEntry | null => {
    const trimmed = sourceId?.trim();
    if (trimmed && trimmed !== "all") {
      return entryById.get(trimmed) ?? null;
    }
    // 无参重置/校准绝不落到 Pi 源：优先 native，其次最新切号原生账号，再其次首个非 Pi 源
    const nativeHit = entryById.get("native");
    if (nativeHit) return nativeHit;
    const sw = entries.find((e) => e.meta.nativeTimelineSwitches?.length)?.meta.nativeTimelineSwitches;
    const latestEmail = sw && sw.length > 0 ? sw[sw.length - 1].email : "";
    if (latestEmail) {
      const activeNative = entries.find((e) => e.meta.kind === "native" && e.meta.nativeSliceEmail === latestEmail)
        ?? entries.find((e) => e.meta.kind !== "pi" && e.meta.accountEmail === latestEmail);
      if (activeNative) return activeNative;
    }
    return entries.find((e) => e.meta.kind !== "pi") ?? entries[0];
  };
  const requireMutableEntry = (sourceId?: string): SourceEntry => {
    const hit = resolveMutableEntry(sourceId);
    if (!hit) throw new Error(`未找到数据源：${sourceId?.trim() || "unknown"}`);
    return hit;
  };

  // 多源组合响应缓存：数据版本、重置/校准代际与 live-quota 文件指纹均未变时直接复用同一对象引用（让 HTTP 层 ETag/gzip 零序列化命中）
  const MULTI_CACHE_TTL_MS = 15_000;
  const MULTI_CACHE_MAX = 24;
  let stateMutationGen = 0;
  const multiSummaryCache = new Map<string, { payload: DashboardSummaryPayload; expiresAt: number }>();
  const weeklyQuotaMemo = new Map<string, DataSourceInfo["weeklyQuota"]>();
  let cachedSourcesKey = "";
  let cachedSourcesVal: DataSourceInfo[] | null = null;

  const getCachedWeeklyQuota = (entry: SourceEntry, explicitNowMs?: number): DataSourceInfo["weeklyQuota"] => {
    const scanVersion = entry.scanner.scan(false).version;
    const liveSig = `${getFileStatSig(entry.liveQuotaPath)}|${entry.peerLiveQuota?.sig() ?? ""}`;
    const timeBucket = explicitNowMs !== undefined ? explicitNowMs : Math.floor(Date.now() / 60_000);
    const memoKey = `${entry.meta.id}|${scanVersion}|${liveSig}|${stateMutationGen}|${timeBucket}`;
    if (weeklyQuotaMemo.has(memoKey)) return weeklyQuotaMemo.get(memoKey);
    const computed = resolveSourceWeeklyQuota(entry, explicitNowMs);
    if (weeklyQuotaMemo.size >= 64) weeklyQuotaMemo.clear();
    weeklyQuotaMemo.set(memoKey, computed);
    return computed;
  };

  const piEntries = entries.filter((e) => e.meta.kind === "pi");
  const nonPiEntries = entries.filter((e) => e.meta.kind !== "pi");
  let weeklyFullCostMemoKey = "";
  let weeklyFullCostMemoVal: number | undefined = undefined;
  const getWeeklyFullCostUsdForThirdParty = (explicitNowMs?: number): number | undefined => {
    if (nonPiEntries.length === 0) return undefined;
    const timeBucket = explicitNowMs !== undefined ? explicitNowMs : Math.floor(Date.now() / 60_000);
    const sig = nonPiEntries
      .map((e) => `${e.meta.id}:${e.scanner.scan(false).version}:${getFileStatSig(e.liveQuotaPath)}:${e.peerLiveQuota?.sig() ?? ""}`)
      .join("|");
    const key = `${sig}|${stateMutationGen}|${timeBucket}`;
    if (key === weeklyFullCostMemoKey) return weeklyFullCostMemoVal;
    let best: number | undefined;
    for (const e of nonPiEntries) {
      const val = resolveSourceWeeklyFullCostUsd(e, explicitNowMs);
      if (val !== undefined && (best === undefined || val > best)) best = val;
    }
    weeklyFullCostMemoKey = key;
    weeklyFullCostMemoVal = best;
    return best;
  };
  const getThirdPartyQuotaForEntry = (entry: SourceEntry, explicitNowMs?: number): DataSourceInfo["thirdPartyQuota"] => {
    if (entry.meta.kind !== "pi") return undefined;
    const poolConversations: ConversationDetail[] = [];
    const rateLimit429Events: RateLimit429Event[] = [];
    let sourceConversations: ConversationDetail[] = [];
    for (const piEntry of piEntries) {
      const snap = piEntry.scanner.scan(false);
      if (piEntry === entry) sourceConversations = snap.conversations;
      poolConversations.push(...snap.conversations);
      if (snap.rateLimit429Events?.length) rateLimit429Events.push(...snap.rateLimit429Events);
    }
    return computeThirdPartyQuotaStatus({
      sourceConversations,
      poolConversations,
      rateLimit429Events,
      weeklyFullCostUsd: getWeeklyFullCostUsdForThirdParty(explicitNowMs),
      nowMs: explicitNowMs,
    });
  };

  const compareSources = (a: DataSourceInfo, b: DataSourceInfo): number =>
    (a.kind === "pi" ? 1 : 0) - (b.kind === "pi" ? 1 : 0) ||
    b.estimatedCostUsd - a.estimatedCostUsd ||
    b.totalTokens - a.totalTokens;

  const buildSourcesList = (filterOpts: SummaryQueryOptions = {}): DataSourceInfo[] => {
    const perSourceOpts: SummaryQueryOptions = { ...filterOpts, source: undefined, nodeLimit: 0 };
    return entries
      .map((entry) =>
        buildSourceInfo(
          entry,
          entry.provider.getSummary(perSourceOpts),
          getCachedWeeklyQuota(entry, filterOpts.nowMs),
          getThirdPartyQuotaForEntry(entry, filterOpts.nowMs),
        )
      )
      .sort(compareSources);
  };

  const getLiveQuotaFilesSig = (): string =>
    entries.map((e) => `${getFileStatSig(e.liveQuotaPath)}:${e.peerLiveQuota?.sig() ?? ""}`).join("|");

  const invalidateMultiCache = () => {
    stateMutationGen += 1;
    multiSummaryCache.clear();
    weeklyQuotaMemo.clear();
    cachedSourcesKey = "";
    cachedSourcesVal = null;
  };

  return {
    getSourceMetas() {
      return entries.map((e) => ({ id: e.meta.id, label: e.meta.label, kind: e.meta.kind, dataDir: e.meta.dataDir, ...(e.meta.accountEmail ? { accountEmail: e.meta.accountEmail } : {}) }));
    },

    getSources() {
      const scanSig = entries.map((e) => e.scanner.scan(false).version).join(",");
      const key = `${scanSig}|${stateMutationGen}|${getLiveQuotaFilesSig()}|${Math.floor(Date.now() / 60_000)}`;
      if (cachedSourcesVal && cachedSourcesKey === key) return cachedSourcesVal;
      cachedSourcesVal = buildSourcesList({ cycle: "all" });
      cachedSourcesKey = key;
      return cachedSourcesVal;
    },

    getSummary(filterOpts: TelemetryFilterOptions = {}): DashboardSummaryPayload {
      const requested = filterOpts.source?.trim();
      const targetEntry = requested && requested !== "all" ? entryById.get(requested) : undefined;
      const activeSource = targetEntry ? targetEntry.meta.id : "all";
      if (filterOpts.forceRefresh) {
        for (const entry of entries) entry.scanner.scan(true);
        multiSummaryCache.clear();
        weeklyQuotaMemo.clear();
      }
      const baseOpts: TelemetryFilterOptions = { ...filterOpts, source: undefined, forceRefresh: false };
      const scanSig = entries.map((e) => e.scanner.scan(false).version).join(",");
      const nowMs = filterOpts.nowMs ?? Date.now();
      const multiKey = JSON.stringify([
        activeSource,
        baseOpts.peer ?? "",
        baseOpts.cycle ?? "all",
        baseOpts.days ?? 0,
        baseOpts.workspace ?? "",
        baseOpts.model ?? "",
        baseOpts.search ?? "",
        baseOpts.includeArchived !== false,
        baseOpts.nodeLimit ?? -1,
        baseOpts.nowMs ?? 0,
        scanSig,
        stateMutationGen,
        getLiveQuotaFilesSig(),
      ]);
      if (!filterOpts.forceRefresh) {
        const hit = multiSummaryCache.get(multiKey);
        if (hit && nowMs < hit.expiresAt) {
          return hit.payload;
        }
      }

      const cycle = baseOpts.cycle;
      let payload: DashboardSummaryPayload;
      let sources: DataSourceInfo[];
      let activePerSourceWindowOverride: Record<string, { startMs: number; endMs: number } | null> | undefined;
      if (activeSource === "all" && (cycle === "7d" || cycle === "prev-7d")) {
        // 全部账号的 7d/prev-7d 按各账号各自独立重置周期汇总，既确保「全部账号 = 各账号加总」又杜绝切换全部/单账号时顶栏金额跳变
        const perEntry = entries.map((entry) => ({
          entry,
          sum: entry.provider.getSummary({ ...baseOpts, nodeLimit: 0 }),
        }));
        const perSourceWindowOverride: Record<string, { startMs: number; endMs: number } | null> = {};
        let sumActive7d = 0;
        let sumActive5h = 0;
        for (const { entry, sum } of perEntry) {
          const qw = sum.quotaWindow;
          sumActive7d += qw?.active7dTokens ?? 0;
          sumActive5h += qw?.active5hTokens ?? 0;
          const sMs = qw?.windowStart ? Date.parse(qw.windowStart) : NaN;
          const eMs = qw?.windowEnd ? Date.parse(qw.windowEnd) : NaN;
          perSourceWindowOverride[entry.meta.id] =
            !qw?.isIdleReset && Number.isFinite(sMs) && Number.isFinite(eMs) && eMs > sMs
              ? { startMs: sMs, endMs: eMs }
              : null;
        }
        activePerSourceWindowOverride = perSourceWindowOverride;
        const mergedRaw = mergedProvider.getSummary({ ...baseOpts, perSourceWindowOverride });
        const nonPiPerEntry = perEntry.filter((x) => x.entry.meta.kind !== "pi");
        const soleNonPi = nonPiPerEntry.length === 1 ? nonPiPerEntry[0].sum : undefined;
        const activeNonPi = soleNonPi
          ? [nonPiPerEntry[0]]
          : nonPiPerEntry.filter((x) => x.sum.totals.totalTokens > 0 || x.sum.totals.callCount > 0 || Boolean(x.sum.liveQuota && Object.keys(x.sum.liveQuota).length > 0));
        const leadNonPi = soleNonPi ?? (activeNonPi.length === 1 ? activeNonPi[0].sum : undefined);
        const hasActivePi = perEntry.some((x) => x.entry.meta.kind === "pi" && (x.sum.totals.totalTokens > 0 || x.sum.totals.callCount > 0));
        const baseQw = soleNonPi?.quotaWindow
          ? soleNonPi.quotaWindow
          : leadNonPi?.quotaWindow
            ? { ...leadNonPi.quotaWindow, available7dCycles: mergeAllAvailable7dCycles(leadNonPi.quotaWindow.available7dCycles, mergedRaw.quotaWindow?.available7dCycles) }
            : mergedRaw.quotaWindow;
        payload = {
          ...mergedRaw,
          ...(baseQw ? { quotaWindow: { ...baseQw, active7dTokens: sumActive7d, active5hTokens: sumActive5h } } : {}),
          ...(soleNonPi?.liveQuota && !hasActivePi ? { liveQuota: soleNonPi.liveQuota } : {}),
        };
        sources = perEntry
          .map(({ entry, sum }) =>
            buildSourceInfo(
              entry,
              sum,
              getCachedWeeklyQuota(entry, baseOpts.nowMs),
              getThirdPartyQuotaForEntry(entry, baseOpts.nowMs),
            )
          )
          .sort(compareSources);
      } else {
        payload = targetEntry
          ? targetEntry.provider.getSummary(baseOpts)
          : mergedProvider.getSummary(baseOpts);
        // 合并视图下：5h/prev-5h 复用全局分池窗口，today 与指定历史 window:start:end 按同一窗口切分各账号
        let perSourceFilter: SummaryQueryOptions = baseOpts;
        if (activeSource === "all" && (cycle === "5h" || cycle === "prev-5h")) {
          const poolWindowsOverride = computePerPoolQuotaRanges(
            mergedScanner.scan(false).conversations,
            baseOpts.model ?? "",
            cycle,
            nowMs,
            false,
            mergedProvider.getResets?.() ?? []
          );
          perSourceFilter = { ...baseOpts, poolWindowsOverride };
        } else if (activeSource === "all" && cycle && (cycle === "today" || cycle.startsWith("window:"))) {
          const startMs = payload.quotaWindow?.windowStart ? Date.parse(payload.quotaWindow.windowStart) : NaN;
          const endMs = payload.quotaWindow?.windowEnd ? Date.parse(payload.quotaWindow.windowEnd) : NaN;
          if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
            perSourceFilter = { ...baseOpts, cycle: `window:${startMs}:${endMs}` as QuotaCycleMode };
          }
        }
        const perEntry = entries.map((entry) => ({
          entry,
          sum: entry.provider.getSummary({ ...perSourceFilter, source: undefined, nodeLimit: 0 }),
        }));
        if (activeSource === "all" && nonPiEntries.length > 1 && payload.quotaWindow) {
          const liveNonPi = perEntry.filter((x) => x.entry.meta.kind !== "pi" && x.sum.liveQuota && Object.keys(x.sum.liveQuota).length > 0);
          if (liveNonPi.length === 1 && liveNonPi[0].sum.quotaWindow?.available7dCycles?.length) {
            payload = { ...payload, quotaWindow: { ...payload.quotaWindow, available7dCycles: mergeAllAvailable7dCycles(liveNonPi[0].sum.quotaWindow.available7dCycles, payload.quotaWindow.available7dCycles) } };
          }
        }
        sources = perEntry
          .map(({ entry, sum }) => buildSourceInfo(entry, sum, getCachedWeeklyQuota(entry, baseOpts.nowMs), getThirdPartyQuotaForEntry(entry, baseOpts.nowMs)))
          .sort(compareSources);
      }
      const lt = readLifetimePatch(mergedScanner.scan(false).conversations, { matchAll: true });
      const peerRefConvs = baseOpts.peer
        ? (activePerSourceWindowOverride
            ? mergedProvider.getSummary({ ...baseOpts, peer: undefined, perSourceWindowOverride: activePerSourceWindowOverride, nodeLimit: 0 })
            : (targetEntry ? targetEntry.provider : mergedProvider).getSummary({ ...baseOpts, peer: undefined, nodeLimit: 0 })
          ).conversations
        : payload.conversations;
      const peerStatuses = readPeerSyncStatuses(peersDir, nowMs, collectActivePeerCounts(peerRefConvs));
      const activeThirdPartyQuota = targetEntry?.meta.kind === "pi"
        ? getThirdPartyQuotaForEntry(targetEntry, baseOpts.nowMs)
        : undefined;
      const assembled: DashboardSummaryPayload = {
        ...payload,
        ...lt,
        ...(activeThirdPartyQuota ? { thirdPartyQuota: activeThirdPartyQuota } : {}),
        ...(peerStatuses.length > 0 ? { peerStatuses } : {}),
        activeSource,
        sources,
      };
      if (multiSummaryCache.size >= MULTI_CACHE_MAX) {
        const oldest = multiSummaryCache.keys().next().value;
        if (oldest !== undefined) multiSummaryCache.delete(oldest);
      }
      multiSummaryCache.set(multiKey, { payload: assembled, expiresAt: nowMs + MULTI_CACHE_TTL_MS });
      return assembled;
    },

    getConversationDetail(conversationId: string, source?: string, includeGroup = false): ConversationDetail | null {
      const trimmed = source?.trim();
      if (trimmed && trimmed !== "all") {
        const hit = entryById.get(trimmed);
        if (hit) {
          const detail = hit.provider.getConversationDetail(conversationId, undefined, includeGroup);
          if (detail) return detail;
        }
      } else {
        const mergedHit = mergedProvider.getConversationDetail(conversationId, undefined, includeGroup);
        if (mergedHit) return mergedHit;
      }
      for (const entry of entries) {
        const detail = entry.provider.getConversationDetail(conversationId, undefined, includeGroup);
        if (detail) return detail;
      }
      return null;
    },

    getHealth(source?: string): DataSourceHealth {
      const trimmed = source?.trim();
      if (trimmed && trimmed !== "all") {
        const hit = entryById.get(trimmed);
        if (hit) return hit.provider.getHealth();
      }
      return mergedProvider.getHealth();
    },

    getResets(source?: string) {
      return resolveMutableEntry(source)?.provider.getResets?.() ?? [];
    },

    addReset(input, source?: string) {
      const target = requireMutableEntry(source).provider;
      if (!target.addReset) throw new Error("当前数据源未启用重置记录存储");
      const res = target.addReset(input);
      invalidateMultiCache();
      return res;
    },

    deleteReset(id: string, source?: string) {
      const target = requireMutableEntry(source).provider;
      if (!target.deleteReset) throw new Error("当前数据源未启用重置记录存储");
      const res = target.deleteReset(id);
      invalidateMultiCache();
      return res;
    },

    getCalibrations(source?: string) {
      return resolveMutableEntry(source)?.provider.getCalibrations?.() ?? {};
    },

    getCalibrationsState(source?: string) {
      const target = resolveMutableEntry(source)?.provider;
      if (target?.getCalibrationsState) return target.getCalibrationsState();
      return { ok: true as const, calibrations: {}, initialized: false };
    },

    isCalibrationsInitialized(source?: string) {
      return resolveMutableEntry(source)?.provider.isCalibrationsInitialized?.() ?? false;
    },

    setCalibration(key, value, opts, sourceId?: string) {
      const target = requireMutableEntry(sourceId).provider;
      if (!target.setCalibration) throw new Error("当前数据源未启用周校准存储");
      const res = target.setCalibration(key, value, opts);
      invalidateMultiCache();
      return res;
    },

    migrateCalibrationsBatch(entriesMap, sourceId?: string) {
      const target = requireMutableEntry(sourceId).provider;
      if (!target.migrateCalibrationsBatch) throw new Error("当前数据源未启用周校准批量迁移");
      const res = target.migrateCalibrationsBatch(entriesMap);
      invalidateMultiCache();
      return res;
    },

    deleteCalibration(key, deletedAt, sourceId?: string) {
      const target = requireMutableEntry(sourceId).provider;
      if (!target.deleteCalibration) throw new Error("当前数据源未启用周校准存储");
      const res = target.deleteCalibration(key, deletedAt);
      invalidateMultiCache();
      return res;
    },
  };
}
