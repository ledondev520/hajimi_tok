/**
 * Input: node:fs、node:path、node:os，以及 ./protobuf、./pricing、./t3Threads、./scanCache、./scannerParsers、./workspaceNormalize 与 src/types/telemetry.ts。
 * Output: 导出 resolveDefaultDataDir、openSqliteSafe、parseWorkspaceUris、TEMP_CHAT_WORKSPACE、parsePbtxtAnnotation 与 createTelemetryScanner。
 * Pos: 服务端数据采集核心层，零侵入只读融合 SQLite gen_metadata、transcript.jsonl、conversation_summaries、pbtxt 与 T3 线程归档/标题索引，并委托底层解析与工作区归一化。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ConversationDetail, DataSourceHealth, ModelPriceRate, StepUsageRecord } from "../src/types/telemetry";
import type { PoolQuotaExhaustedEvent, TelemetryScanSnapshot } from "./adapter";
import { calculateStepCost, DEFAULT_MODEL_PRICING, matchModelRate } from "./pricing";
import { matchesModelQuery } from "./quotaCycle";
import { decodeGenMetadata, type ParsedGenMetadata } from "./protobuf";
import {
  createPersistentScanCache,
  internStepRecords,
  loadArchiveHistory,
  resolveArchiveHistoryPath,
  saveArchiveHistory,
} from "./scanCache";
import {
  getFileMtimeMs,
  getFileSig,
  mergeHybridSteps,
  normalizeIsoTime,
  openSqliteSafe,
  parsePbtxtAnnotation,
  parseTranscriptJsonlIncremental,
  type JsonlStepItem,
  type JsonlTailState,
} from "./scannerParsers";
import { createT3ThreadIndex, type T3ThreadIndex } from "./t3Threads";
import {
  filterEmptyConversations,
  normalizeConversationWorkspaces,
  parseWorkspaceUris,
  TEMP_CHAT_WORKSPACE,
} from "./workspaceNormalize";

export { openSqliteSafe, parsePbtxtAnnotation, parseWorkspaceUris, TEMP_CHAT_WORKSPACE };

/** conversation_summaries 表查询行结构 */
interface SummaryDbRow {
  conversation_id: string; title: string | null; step_count: number | null;
  last_modified_time: string | number | null; workspace_uris: string | null;
  status: string | null; agent_name: string | null; parent_conversation_id: string | null; nesting_depth: number | null;
}

/** 单会话增量缓存项 */
interface CachedConversationEntry {
  fingerprint: string; // 多源文件 mtimeMs:size 组合指纹
  detail: ConversationDetail; // 已构建的会话详情快照
  readMode: "wal-readonly" | "immutable-fallback" | "none"; // 最近一次 SQLite 读取模式
  quotaExhaustedEvents?: PoolQuotaExhaustedEvent[]; // 可选：该会话捕获的配额耗尽报错事件
}

/** 活跃长会话增量尾部游标（仅缓存最近 8 条变更中的会话，支持 JSONL 追加读与 SQLite 主键尾部 O(log N) 增量读） */
interface ActiveConvTail {
  jsonlTail: JsonlTailState | null;
  dbSig: string;
  dbIno: number;
  dbSize: number;
  dbMaxIdx: number;
  dbLastRowLen: number;
  dbMetas: ParsedGenMetadata[];
  trajectoryType: number;
  inheritedParentId: string;
  inheritedMaxStep: number;
  convMode: "wal-readonly" | "immutable-fallback" | "none";
}

const ACTIVE_TAIL_CACHE_MAX = 8; // 限制活跃尾缓存条数，稳态额外内存 < 3MB

/**
 * 职责：解析默认 AntiGravity 本地数据根目录。
 * 参数：无。
 * 返回值：数据目录绝对路径。
 */
export function resolveDefaultDataDir(): string {
  // 0. 环境变量优先，默认指向 ~/.gemini/antigravity
  return process.env.AGY_DATA_DIR || path.join(os.homedir(), ".gemini", "antigravity");
}

/**
 * 职责：创建带 mtimeMs+size 增量缓存的 AntiGravity 遥测扫描器。
 * 思路：合并索引库、会话库与轨迹流三类 ID 并集，按文件指纹跳过未变更会话，最后回填子代理数与健康指标。
 * 参数：customDataDir — 可选数据目录；customRates — 可选单价配置。
 * 返回值：暴露 scan(forceRefresh) 的扫描器实例。
 */
export function createTelemetryScanner(
  customDataDir?: string,
  customRates?: ModelPriceRate[],
  t3UserdataDir?: string | null,
  sharedT3ThreadIndex?: T3ThreadIndex,
  scanCachePath?: string | null,
) {
  const dataDir = customDataDir || resolveDefaultDataDir(); // 实际扫描根目录
  const rates = customRates && customRates.length > 0 ? customRates : DEFAULT_MODEL_PRICING; // 生效单价表
  const t3ThreadIndex = sharedT3ThreadIndex ?? createT3ThreadIndex(openSqliteSafe, t3UserdataDir); // T3 线程与正式标题只读索引器（多源模式共享单例）
  const diskCache = scanCachePath ? createPersistentScanCache(scanCachePath, dataDir, rates) : null; // 可选落盘扫描索引（加速重启冷启动与 CLI）
  const archivePath = scanCachePath ? resolveArchiveHistoryPath(scanCachePath) : null; // 已删会话的永久历史账本路径
  const cache = new Map<string, CachedConversationEntry>(); // 会话级增量缓存
  const archivedHistory = new Map<string, ConversationDetail>(); // 已删会话永久历史（避免清理磁盘后 token 统计掉数）
  let diskCacheLoaded = false; // 是否已从磁盘加载冷启动快照
  let hasDiskCacheSeed = false; // 是否已存在可用的磁盘缓存种子（决定首次建档后走异步防抖落盘）
  const _envScanTtl = Number(process.env.MITOK_SCAN_TTL_MS);
  const SCAN_TTL_MS = Number.isFinite(_envScanTtl) && _envScanTtl >= 1000 ? _envScanTtl : 4000; // 短时扫描结果复用窗口（默认 4s，可经 MITOK_SCAN_TTL_MS 调大以防多源推送重复扫盘）
  let scanVersion = 0; // 数据实际变更版本号，供聚合层安全命中结果缓存
  let lastScanAt = 0; // 上次完整增量扫描的时间戳
  let lastSnapshot: TelemetryScanSnapshot | null = null;
  let lastSummarySig = ""; // conversation_summaries.db + -wal 指纹缓存，未变时免拷贝重开 SQLite
  let lastSummaryMap = new Map<string, SummaryDbRow>();
  let lastSummaryMode: "wal-readonly" | "immutable-fallback" | "none" = "none";
  const pbtxtSideTitlesCache = new Map<string, { sig: string; titles: Record<string, string> }>(); // 跨扫描缓存父会话 .pbtxt 侧栏标题
  const activeTailCache = new Map<string, ActiveConvTail>(); // 活跃长会话尾部增量缓存（LRU 上限 8 条）
  const putActiveTail = (id: string, entry: ActiveConvTail) => {
    activeTailCache.delete(id);
    if (activeTailCache.size >= ACTIVE_TAIL_CACHE_MAX) {
      const oldest = activeTailCache.keys().next().value;
      if (oldest !== undefined) activeTailCache.delete(oldest);
    }
    activeTailCache.set(id, entry);
  };

  return {
    /** 快速读取仍在新鲜窗口内的内存快照（供详情钻取零阻塞直返，过期或未初始化返回 null）。 */
    peek(maxAgeMs = 15_000) {
      return lastSnapshot && Date.now() - lastScanAt < maxAgeMs ? lastSnapshot : null;
    },
    /** 执行增量或强制全量扫描（forceRefresh 清空指纹缓存重读）。 */
    scan(forceRefresh = false): TelemetryScanSnapshot {
      const now = Date.now();
      if (!forceRefresh && lastSnapshot && now - lastScanAt < SCAN_TTL_MS) {
        return lastSnapshot;
      }
      const t0 = performance.now();
      if (forceRefresh) {
        // 强制刷新时跳过 TTL、摘要表与活跃尾部缓存，但不清空几百条已封存老会话的内存缓存，避免重开 590 个 SQLite 冻住事件循环 10s+ 与 RSS 飙升
        lastSummarySig = "";
        activeTailCache.clear();
      }
      if (diskCache && !diskCacheLoaded) {
        diskCacheLoaded = true;
        const loaded = diskCache.load();
        hasDiskCacheSeed = loaded.size > 0;
        for (const [k, v] of loaded.entries()) cache.set(k, v);
        if (archivePath) {
          for (const [k, v] of loadArchiveHistory(archivePath).entries()) archivedHistory.set(k, v);
        }
      }
      let changed = forceRefresh || lastSnapshot === null;
      let parsedCount = 0;
      const warnings: string[] = [];
      let sqliteReadMode: "wal-readonly" | "immutable-fallback" | "none" = "none";
      const trackMode = (m: "wal-readonly" | "immutable-fallback" | "none") => {
        if (m === "immutable-fallback") sqliteReadMode = "immutable-fallback";
        else if (m === "wal-readonly" && sqliteReadMode === "none") sqliteReadMode = "wal-readonly";
      };

      if (!fs.existsSync(dataDir)) {
        scanVersion++;
        lastScanAt = Date.now();
        lastSnapshot = {
          conversations: [],
          health: {
            dataDir, exists: false, summaryDbAvailable: false, conversationDbCount: 0, transcriptCount: 0,
            sqliteReadMode: "none", scanDurationMs: Math.round(performance.now() - t0),
            scannedAt: new Date().toISOString(), warnings: [`数据目录不存在: ${dataDir}`],
          },
          version: scanVersion,
        };
        return lastSnapshot;
      }

      // 1. 读取 conversation_summaries.db（文件与 -wal 指纹未变时复用内存索引，免重复临时拷贝；瞬态失败保留旧索引避免全库雪崩）
      let summaryMap = new Map<string, SummaryDbRow>();
      let summaryDbAvailable = false;
      let summaryReadFailed = false;
      const sumDbPath = path.join(dataDir, "conversation_summaries.db");
      const sumSig = `${getFileSig(sumDbPath)}#${getFileSig(`${sumDbPath}-wal`)}`;
      if (!forceRefresh && sumSig !== "0:0:0#0:0:0" && sumSig === lastSummarySig) {
        summaryMap = lastSummaryMap;
        summaryDbAvailable = true;
        trackMode(lastSummaryMode);
      } else if (fs.existsSync(sumDbPath)) {
        let opened: ReturnType<typeof openSqliteSafe> | null = null;
        try {
          opened = openSqliteSafe(sumDbPath);
          trackMode(opened.mode);
          const rows = opened.db
            .prepare("SELECT conversation_id, title, step_count, last_modified_time, workspace_uris, status, agent_name, parent_conversation_id, nesting_depth FROM conversation_summaries")
            .all() as unknown as SummaryDbRow[];
          summaryDbAvailable = true;
          for (const r of rows) if (r.conversation_id) summaryMap.set(r.conversation_id, r);
          lastSummarySig = sumSig;
          lastSummaryMap = summaryMap;
          lastSummaryMode = opened.mode;
        } catch (e) {
          summaryReadFailed = true;
          lastSummarySig = "";
          warnings.push(`读取 conversation_summaries.db 失败: ${(e as Error).message}`);
          if (lastSummaryMap.size > 0) {
            summaryMap = lastSummaryMap;
            summaryDbAvailable = true;
            trackMode(lastSummaryMode);
          }
        }
        finally { try { opened?.db.close(); } catch { /* ignore */ } opened?.cleanup(); }
      } else {
        lastSummarySig = "";
        lastSummaryMap = new Map<string, SummaryDbRow>();
      }

      // 2. 收集会话 ID 并集
      const allIds = new Set<string>(summaryMap.keys());
      let conversationDbCount = 0, transcriptCount = 0;
      const convDir = path.join(dataDir, "conversations"), brainDir = path.join(dataDir, "brain");
      if (fs.existsSync(convDir)) {
        for (const ent of fs.readdirSync(convDir, { withFileTypes: true })) {
          if (ent.isFile() && ent.name.endsWith(".db")) { conversationDbCount++; allIds.add(ent.name.slice(0, -3)); }
        }
      }
      if (fs.existsSync(brainDir)) {
        for (const ent of fs.readdirSync(brainDir, { withFileTypes: true })) {
          if (ent.isDirectory() && fs.existsSync(path.join(brainDir, ent.name, ".system_generated", "logs", "transcript.jsonl"))) {
            transcriptCount++; allIds.add(ent.name);
          }
        }
      }

      // 3. 逐会话增量扫描（单会话读取异常隔离且不缓存失败快照，恢复后下次自动重试）
      const t3ThreadMap = t3ThreadIndex.load(forceRefresh);
      const conversations: ConversationDetail[] = [];
      const quotaExhaustedEvents: PoolQuotaExhaustedEvent[] = [];
      let hadAnyReadError = false;
      for (const id of allIds) {
        const dbPath = path.join(convDir, `${id}.db`), jsonlPath = path.join(brainDir, id, ".system_generated", "logs", "transcript.jsonl");
        const pbtxtPath = path.join(dataDir, "annotations", `${id}.pbtxt`), sRow = summaryMap.get(id);
        const t3Link = t3ThreadMap.get(id.toLowerCase());
        const t3Sig = t3Link ? `${t3Link.t3ThreadId}|${t3Link.t3ThreadTitle}|${t3Link.t3Archived ? 1 : 0}|${t3Link.parentConversationId ?? ""}|${t3Link.parentRole ?? ""}` : "";
        const dbSig = `${getFileSig(dbPath)}#${getFileSig(`${dbPath}-wal`)}`;
        const baseFp = `${dbSig}#${getFileSig(jsonlPath)}#${getFileSig(pbtxtPath)}#${t3Sig}`;
        const fp = `${baseFp}#${sRow ? `${sRow.title ?? ""}|${sRow.step_count ?? 0}|${sRow.last_modified_time ?? ""}|${sRow.workspace_uris ?? ""}|${sRow.status ?? ""}|${sRow.parent_conversation_id ?? ""}` : ""}`;
        const hit = cache.get(id);
        const fpMatched = Boolean(
          hit &&
          (hit.fingerprint === fp || (summaryReadFailed && lastSummaryMap.size === 0 && hit.fingerprint.startsWith(`${baseFp}#`)))
        );
        const canReuseHit = Boolean(
          hit &&
          fpMatched &&
          (!forceRefresh || now - Math.max(getFileMtimeMs(jsonlPath), getFileMtimeMs(dbPath)) > 60_000)
        );
        if (canReuseHit && hit) {
          trackMode(hit.readMode);
          conversations.push(hit.detail);
          if (hit.quotaExhaustedEvents?.length) quotaExhaustedEvents.push(...hit.quotaExhaustedEvents);
          continue;
        }
        changed = true;
        parsedCount += 1;

        let hadConvReadError = false;
        const prevTail = activeTailCache.get(id) ?? null;
        const latestMtime = Math.max(getFileMtimeMs(jsonlPath), getFileMtimeMs(dbPath));
        const fallbackIso = normalizeIsoTime(sRow?.last_modified_time, new Date(latestMtime > 0 ? latestMtime : Date.now()).toISOString());
        const pbtxt = parsePbtxtAnnotation(pbtxtPath);
        let jsonl: ReturnType<typeof parseTranscriptJsonlIncremental>["result"] = { steps: [] as JsonlStepItem[], firstPromptPreview: "", activeModelFromSettings: "", maxStepIndex: -1, earliestAt: "", latestAt: "" };
        let nextJsonlTail: JsonlTailState | null = null;
        try {
          const parsedJsonl = parseTranscriptJsonlIncremental(jsonlPath, fallbackIso, prevTail?.jsonlTail);
          jsonl = parsedJsonl.result;
          nextJsonlTail = parsedJsonl.tail;
        } catch (e) {
          hadConvReadError = true;
          warnings.push(`读取会话轨迹 ${id}/transcript.jsonl 失败: ${(e as Error).message}`);
        }
        let dbMetas: ParsedGenMetadata[] = [];
        let convMode: "wal-readonly" | "immutable-fallback" | "none" = "none";
        let trajectoryType = 0, inheritedParentId = "", inheritedMaxStep = -1;
        let dbIno = 0, dbSize = 0, dbMaxIdx = -1, dbLastRowLen = -1;
        if (prevTail && prevTail.dbSig === dbSig) {
          // 仅 transcript.jsonl / pbtxt / summaries 变更且 .db + -wal 未动时零开销复用 gen_metadata
          dbMetas = prevTail.dbMetas;
          convMode = prevTail.convMode;
          trajectoryType = prevTail.trajectoryType;
          inheritedParentId = prevTail.inheritedParentId;
          inheritedMaxStep = prevTail.inheritedMaxStep;
          dbIno = prevTail.dbIno;
          dbSize = prevTail.dbSize;
          dbMaxIdx = prevTail.dbMaxIdx;
          dbLastRowLen = prevTail.dbLastRowLen;
          trackMode(convMode);
        } else if (fs.existsSync(dbPath)) {
          let opened: ReturnType<typeof openSqliteSafe> | null = null;
          try {
            const dbSt = fs.statSync(dbPath);
            dbIno = dbSt.ino;
            dbSize = dbSt.size;
            opened = openSqliteSafe(dbPath); convMode = opened.mode; trackMode(opened.mode);
            const appendRows = (rows: Array<{ idx: number; data: Uint8Array }>) => {
              for (const r of rows) {
                if (r.idx > dbMaxIdx) {
                  dbMaxIdx = r.idx;
                  dbLastRowLen = r.data instanceof Uint8Array ? r.data.byteLength : -1;
                }
                if (!(r.data instanceof Uint8Array)) continue;
                const d = decodeGenMetadata(r.data);
                if (!d) continue;
                // 剥离 /btw 或分叉会话从父轨迹拷贝的历史 gen_metadata，防止重复计费与错位 callIndex
                if (d.cascadeId && d.cascadeId !== id) {
                  if (!inheritedParentId) inheritedParentId = d.cascadeId;
                  if (d.lastStepIndex !== null && d.lastStepIndex + 1 > inheritedMaxStep) inheritedMaxStep = d.lastStepIndex + 1;
                  continue;
                }
                dbMetas.push(d);
              }
            };
            let usedDbTail = false;
            if (prevTail && prevTail.dbIno === dbIno && dbSize >= prevTail.dbSize && prevTail.dbMaxIdx >= -1) {
              const maxRow = opened.db.prepare("SELECT COALESCE(MAX(idx), -1) AS maxIdx FROM gen_metadata").get() as { maxIdx?: number } | undefined;
              const curMaxIdx = typeof maxRow?.maxIdx === "number" ? maxRow.maxIdx : -1;
              let anchorValid = prevTail.dbMaxIdx < 0;
              if (!anchorValid && curMaxIdx >= prevTail.dbMaxIdx) {
                const anchor = opened.db.prepare("SELECT length(data) AS len FROM gen_metadata WHERE idx = ?").get(prevTail.dbMaxIdx) as { len?: number } | undefined;
                anchorValid = typeof anchor?.len === "number" && anchor.len === prevTail.dbLastRowLen;
              }
              if (anchorValid && curMaxIdx >= prevTail.dbMaxIdx) {
                dbMetas = [...prevTail.dbMetas];
                trajectoryType = prevTail.trajectoryType;
                inheritedParentId = prevTail.inheritedParentId;
                inheritedMaxStep = prevTail.inheritedMaxStep;
                dbMaxIdx = prevTail.dbMaxIdx;
                dbLastRowLen = prevTail.dbLastRowLen;
                if (curMaxIdx > prevTail.dbMaxIdx) {
                  const newRows = opened.db.prepare("SELECT idx, data FROM gen_metadata WHERE idx > ? ORDER BY idx ASC").all(prevTail.dbMaxIdx) as Array<{ idx: number; data: Uint8Array }>;
                  appendRows(newRows);
                }
                usedDbTail = true;
              }
            }
            if (!usedDbTail) {
              try {
                const tm = opened.db.prepare("SELECT trajectory_type FROM trajectory_meta LIMIT 1").get() as { trajectory_type?: number } | undefined;
                if (typeof tm?.trajectory_type === "number") trajectoryType = tm.trajectory_type;
              } catch { /* 旧库或精简测试库无 trajectory_meta 表时忽略 */ }
              const rows = opened.db.prepare("SELECT idx, data FROM gen_metadata ORDER BY idx ASC").all() as Array<{ idx: number; data: Uint8Array }>;
              appendRows(rows);
            }
          } catch (e) {
            hadConvReadError = true;
            warnings.push(`读取会话库 ${id}.db 失败: ${(e as Error).message}`);
          }
          finally { try { opened?.db.close(); } catch { /* ignore */ } opened?.cleanup(); }
        }

        const ownJsonlSteps = inheritedMaxStep >= 0 ? jsonl.steps.filter((s) => s.stepIndex > inheritedMaxStep) : jsonl.steps;
        const steps = internStepRecords(mergeHybridSteps(dbMetas, ownJsonlSteps, fallbackIso, rates)), ws = parseWorkspaceUris(sRow?.workspace_uris);
        const modelMap = new Map<string, number>(), toolUsageCounts: Record<string, number> = {};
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
        const totalTokens = inputTokens + cacheReadTokens + outputTokens, promptSum = inputTokens + cacheReadTokens;
        const lastStep = steps[steps.length - 1];
        const latestContextUsed = lastStep ? (lastStep.contextUsed > 0 ? lastStep.contextUsed : lastStep.inputTokens + lastStep.cacheReadTokens) : 0;
        const lastModifiedAt = jsonl.latestAt && jsonl.latestAt > fallbackIso ? jsonl.latestAt : fallbackIso;
        const rawTitle = sRow?.title?.trim() || pbtxt.title || jsonl.firstPromptPreview || `会话 ${id.slice(0, 8)}`;
        const parentConversationId = sRow?.parent_conversation_id || inheritedParentId || t3Link?.parentConversationId || "";
        const isRootConv = !parentConversationId;
        const resolvedTitle = (isRootConv || Boolean(t3Link?.parentRole)) && t3Link?.t3ThreadTitle ? t3Link.t3ThreadTitle : rawTitle;
        const runTitle =
          isRootConv && t3Link?.t3ThreadTitle && rawTitle !== t3Link.t3ThreadTitle && !rawTitle.startsWith("会话 ")
            ? rawTitle
            : undefined;
        const firstOwnAt = inheritedMaxStep >= 0 ? (ownJsonlSteps[0]?.timestamp || "") : jsonl.earliestAt;
        const isOrchestrator = pbtxt.planExecute || steps.some((s) => /orchestrator/i.test(s.modelName) || /orchestrator/i.test(s.modelId));
        const isSwarm = Boolean(toolUsageCounts.swarm);
        const detail: ConversationDetail = {
          conversationId: id, title: resolvedTitle,
          firstPromptPreview: jsonl.firstPromptPreview, workspaceUri: ws.workspaceUri, workspaceName: ws.workspaceName, workspacePath: ws.workspacePath,
          parentConversationId, nestingDepth: Math.max(Number(sRow?.nesting_depth ?? 0), parentConversationId ? 1 : 0),
          agentName: sRow?.agent_name || (trajectoryType === 22 ? "btw" : t3Link?.parentRole || ""), archived: pbtxt.archived || Boolean(t3Link?.t3Archived), status: sRow?.status || "unknown",
          createdAt: firstOwnAt || steps[0]?.timestamp || lastModifiedAt, lastModifiedAt, models,
          primaryModel: models[0] || jsonl.activeModelFromSettings || "Unknown Model", callCount: steps.length,
          stepCount: Math.max(Number(sRow?.step_count ?? 0), jsonl.maxStepIndex + 1, steps.length),
          inputTokens, cacheReadTokens, outputTokens, thinkingTokens, responseTokens, totalTokens,
          cacheHitRate: promptSum > 0 ? cacheReadTokens / promptSum : 0, peakContextUsed, latestContextUsed, contextLimit,
          totalLatencyMs, estimatedCostUsd, cacheSavedUsd, subagentCount: 0, steps, toolUsageCounts,
          ...((isRootConv || Boolean(t3Link?.parentRole)) && t3Link?.t3ThreadId ? { t3ThreadId: t3Link.t3ThreadId } : {}),
          ...(runTitle ? { runTitle } : {}),
          ...(isOrchestrator ? { orchestrator: true } : {}),
          ...(isSwarm ? { swarm: true } : {}),
        };
        const convExhausted: PoolQuotaExhaustedEvent[] = [];
        if (jsonl.quotaExhausted?.length) {
          for (const ev of jsonl.quotaExhausted) {
            const modelName = ev.modelHint || lastStep?.modelName || detail.primaryModel;
            const modelId = lastStep?.modelId || "";
            const pool: PoolQuotaExhaustedEvent["pool"] | null = matchesModelQuery(modelName, modelId, "pool:claude")
              ? "pool:claude"
              : matchesModelQuery(modelName, modelId, "pool:gemini")
                ? "pool:gemini"
                : null;
            if (pool) {
              convExhausted.push({ pool, timestamp: ev.timestamp, ...(ev.resetTime ? { resetTime: ev.resetTime } : {}), message: ev.message });
            }
          }
          if (convExhausted.length > 0) quotaExhaustedEvents.push(...convExhausted);
        }
        if (hadConvReadError) {
          hadAnyReadError = true;
          cache.delete(id);
          activeTailCache.delete(id);
        } else {
          cache.set(id, { fingerprint: fp, detail, readMode: convMode, ...(convExhausted.length > 0 ? { quotaExhaustedEvents: convExhausted } : {}) });
          if (nextJsonlTail || dbIno > 0) {
            putActiveTail(id, {
              jsonlTail: nextJsonlTail,
              dbSig,
              dbIno,
              dbSize,
              dbMaxIdx,
              dbLastRowLen,
              dbMetas,
              trajectoryType,
              inheritedParentId,
              inheritedMaxStep,
              convMode,
            });
          }
        }
        conversations.push(detail);
      }

      // 4. 清理过期缓存（已删会话有 token 消耗时先转入永久历史账本，避免清硬盘掉统计）；若本轮零变更零淘汰则复用既有快照
      let evicted = false;
      let archiveDirty = false;
      for (const k of cache.keys()) {
        if (!allIds.has(k)) {
          const prev = cache.get(k);
          if (archivePath && prev && prev.detail.totalTokens > 0) {
            const old = archivedHistory.get(k);
            if (!old || prev.detail.totalTokens >= old.totalTokens) {
              archivedHistory.set(k, { ...prev.detail, archived: true });
              archiveDirty = true;
            }
          }
          cache.delete(k);
          activeTailCache.delete(k);
          changed = true;
          evicted = true;
        }
      }
      if (archiveDirty && archivePath) {
        saveArchiveHistory(archivePath, dataDir, archivedHistory);
      }
      for (const [id, detail] of archivedHistory.entries()) {
        if (!allIds.has(id)) conversations.push(detail);
      }
      if (!changed && !evicted && !hadAnyReadError && !summaryReadFailed && lastSnapshot && lastSnapshot.health.warnings.length === 0) {
        lastScanAt = Date.now();
        return lastSnapshot;
      }
      const working = conversations.map((c) => ({ ...c }));
      const byId = new Map(working.map((c) => [c.conversationId, c]));
      normalizeConversationWorkspaces(working, byId);
      const activeConversations = filterEmptyConversations(working, byId);
      const activeById = new Map(activeConversations.map((c) => [c.conversationId, c]));
      const resolveAncestorModel = (conv: ConversationDetail): string => {
        let curId = conv.parentConversationId;
        const seen = new Set<string>([conv.conversationId]);
        while (curId && !seen.has(curId)) {
          seen.add(curId);
          const anc = activeById.get(curId) ?? byId.get(curId);
          if (!anc) break;
          if (anc.primaryModel && anc.primaryModel !== "Unknown Model") return anc.primaryModel;
          curId = anc.parentConversationId;
        }
        return "";
      };
      const childCounts = new Map<string, number>();
      const parentSideTitlesCache = new Map<string, Record<string, string>>();
      for (const c of activeConversations) {
        if (c.parentConversationId) {
          childCounts.set(c.parentConversationId, (childCounts.get(c.parentConversationId) ?? 0) + 1);
          const parent = activeById.get(c.parentConversationId) ?? byId.get(c.parentConversationId);
          if (parent && c.agentName === "monitor") parent.swarm = true;
          if (c.agentName === "btw") {
            let sqMap = parentSideTitlesCache.get(c.parentConversationId);
            if (!sqMap) {
              const pPath = path.join(dataDir, "annotations", `${c.parentConversationId}.pbtxt`);
              const pSig = getFileSig(pPath);
              const cachedPb = pbtxtSideTitlesCache.get(c.parentConversationId);
              if (cachedPb && cachedPb.sig === pSig) {
                sqMap = cachedPb.titles;
              } else {
                sqMap = parsePbtxtAnnotation(pPath).sideQuestionTitles;
                pbtxtSideTitlesCache.set(c.parentConversationId, { sig: pSig, titles: sqMap });
              }
              parentSideTitlesCache.set(c.parentConversationId, sqMap);
            }
            if (sqMap[c.conversationId]) c.title = sqMap[c.conversationId];
          }
          if (parent && c.title.startsWith("会话 ")) {
            const roleTag = c.agentName || c.conversationId.slice(0, 8);
            c.title = `${parent.title} · 子代理 (${roleTag})`;
          }
          // 4.1. 未落库的子代理若缺少模型标记，继承祖先主模型并克隆 steps 重算单步与会话成本
          const inheritedModel = resolveAncestorModel(c);
          if (inheritedModel) {
            const needsStepInherit = c.steps.some((s) => !s.modelName || s.modelName === "Unknown Model");
            let inherited = false;
            if (needsStepInherit) {
              const rate = matchModelRate(inheritedModel, "", rates);
              let nextCostUsd = 0, nextSavedUsd = 0;
              c.steps = c.steps.map((s) => {
                if (s.modelName && s.modelName !== "Unknown Model") {
                  nextCostUsd += s.estimatedCostUsd;
                  nextSavedUsd += s.cacheSavedUsd;
                  return s;
                }
                const { estimatedCostUsd, cacheSavedUsd } = calculateStepCost(s.inputTokens, s.cacheReadTokens, s.outputTokens, rate);
                nextCostUsd += estimatedCostUsd;
                nextSavedUsd += cacheSavedUsd;
                return { ...s, modelName: inheritedModel, estimatedCostUsd, cacheSavedUsd };
              });
              c.estimatedCostUsd = nextCostUsd;
              c.cacheSavedUsd = nextSavedUsd;
              inherited = true;
            }
            if (c.primaryModel === "Unknown Model") {
              c.primaryModel = inheritedModel;
              inherited = true;
            }
            if (inherited) {
              c.models = [...new Set(c.steps.map((s) => s.modelName).filter(Boolean))];
              if (c.models.length === 0) c.models = [inheritedModel];
            }
          }
        }
      }
      for (const c of activeConversations) c.subagentCount = childCounts.get(c.conversationId) ?? 0;

      // 4.2. 子代理沿父链动态继承祖先归档状态（不回写缓存内原对象，确保取消归档时可即时恢复）
      const hasArchivedAncestor = (conv: ConversationDetail): boolean => {
        let curParentId = conv.parentConversationId;
        const seen = new Set<string>([conv.conversationId]);
        while (curParentId && !seen.has(curParentId)) {
          seen.add(curParentId);
          const ancestor = activeById.get(curParentId) ?? byId.get(curParentId);
          if (!ancestor) break;
          if (ancestor.archived) return true;
          curParentId = ancestor.parentConversationId;
        }
        return false;
      };
      const resolvedConversations = activeConversations.map((c) =>
        !c.archived && c.parentConversationId && hasArchivedAncestor(c) ? { ...c, archived: true } : c
      );

      if (changed) scanVersion++;
      if (diskCache && !hadAnyReadError && !summaryReadFailed && (parsedCount > 0 || evicted)) {
        // 仅首次冷建档同步落盘，日常增量（含 Swarm 多子代理并发更新）一律走异步防抖，避免阻塞 HTTP 主线程
        const immediate = !hasDiskCacheSeed;
        hasDiskCacheSeed = true;
        diskCache.scheduleSave(cache, immediate);
      }
      lastScanAt = hadAnyReadError ? 0 : Date.now();
      lastSnapshot = {
        conversations: resolvedConversations,
        health: {
          dataDir, exists: true, summaryDbAvailable, conversationDbCount, transcriptCount,
          sqliteReadMode, scanDurationMs: Math.round(performance.now() - t0), scannedAt: new Date().toISOString(), warnings,
        },
        version: scanVersion,
        ...(quotaExhaustedEvents.length > 0 ? { quotaExhaustedEvents } : {}),
      };
      return lastSnapshot;
    },
  };
}
