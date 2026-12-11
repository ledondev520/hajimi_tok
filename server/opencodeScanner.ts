/**
 * Input: node:fs、node:os、node:path，以及 ./adapter、./multiSourceHelpers、./piScanner、./pricing、./scanCache、./scannerParsers、./thirdPartyQuota、./workspaceNormalize 与 src/types/telemetry.ts。
 * Output: 导出 OpenCode Google AI Ultra（providerID="google-ai-plan"）常量、resolveDefaultOpenCodeDbPath、hasOpenCodeGoogleAiPlanSessions 与 createOpenCodeTelemetryScanner 只读 SQLite 采集 API（含 429 报错采集）。
 * Pos: 服务端 OpenCode 独立会话数据源采集模块（server/opencodeScanner.ts），仅以只读零拷贝模式读取 ~/.local/share/opencode/opencode.db 中的 session_v2 与 session_message 表（严禁触碰 credential/account 等表），仅采集 providerID="google-ai-plan" 的非 fork 继承步骤与 429 报错事件。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ConversationDetail, ModelPriceRate, StepUsageRecord } from "../src/types/telemetry";
import type { RateLimit429Event, TelemetryAdapter, TelemetryScanSnapshot } from "./adapter";
import type { TelemetryScannerInstance } from "./multiSourceHelpers";
import { formatPiModelName, inferPiContextLimit } from "./piScanner";
import { calculateStepCost, DEFAULT_MODEL_PRICING, matchModelRate } from "./pricing";
import { internStepRecords } from "./scanCache";
import { getFileSig, normalizeIsoTime, openSqliteSafe } from "./scannerParsers";
import { detectRateLimit429 } from "./thirdPartyQuota";
import { parseWorkspaceUris } from "./workspaceNormalize";

/** OpenCode Google AI Ultra 订阅源常量（上游 packages/core/src/plugin/provider/google-ai-plan.ts 固定 providerID） */
export const OPENCODE_GOOGLE_AI_PLAN_PROVIDER = "google-ai-plan";
export const OPENCODE_GOOGLE_AI_PLAN_SOURCE_ID = "pi:opencode";
export const OPENCODE_GOOGLE_AI_PLAN_LABEL = "OpenCode · Google AI Ultra";

const SCAN_TTL_MS = 4000; // 短时扫描结果复用窗口（4s），避免多源汇总期间重复开库

/** 解析默认 OpenCode SQLite 路径（尊重 XDG_DATA_HOME，显式传入 homeDir 时严格隔离到测试目录） */
export function resolveDefaultOpenCodeDbPath(homeDir?: string): string {
  const dataRoot = homeDir
    ? path.join(homeDir, ".local", "share")
    : process.env.XDG_DATA_HOME?.trim() || path.join(os.homedir(), ".local", "share");
  return path.join(dataRoot, "opencode", "opencode.db");
}

function toNonNegInt(raw: unknown): number {
  const n = typeof raw === "number" ? raw : Number(raw ?? 0);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function hasOpenCodeSessionTables(db: { prepare: (sql: string) => { all: () => unknown[] } }): boolean {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('session_v2', 'session_message')")
    .all() as Array<{ name?: string }>;
  const names = new Set(rows.map((r) => r.name));
  return names.has("session_v2") && names.has("session_message");
}

function getOpenCodeDbSig(dbPath: string): string {
  return `${getFileSig(dbPath)}|${getFileSig(`${dbPath}-wal`)}`;
}

/** 快速只读探测 opencode.db 是否存在至少 1 条非零用量的 google-ai-plan assistant 记录（绝不读取凭证表） */
export function hasOpenCodeGoogleAiPlanSessions(dbPath: string): boolean {
  if (!dbPath || !fs.existsSync(dbPath)) return false;
  const opened = openSqliteSafe(dbPath);
  if (!opened) return false;
  try {
    if (!hasOpenCodeSessionTables(opened.db)) return false;
    const hit = opened.db
      .prepare(
        `SELECT 1 AS hit
         FROM session_message AS m
         JOIN session_v2 AS s ON s.id = m.session_id
         WHERE m.type = 'assistant'
           AND json_extract(m.data, '$.model.providerID') = ?
           AND (s.fork_session_id IS NULL OR m.time_created >= s.time_created)
           AND (
             COALESCE(CAST(json_extract(m.data, '$.tokens.input') AS INTEGER), 0)
             + COALESCE(CAST(json_extract(m.data, '$.tokens.output') AS INTEGER), 0)
             + COALESCE(CAST(json_extract(m.data, '$.tokens.reasoning') AS INTEGER), 0)
             + COALESCE(CAST(json_extract(m.data, '$.tokens.cache.read') AS INTEGER), 0)
             + COALESCE(CAST(json_extract(m.data, '$.tokens.cache.write') AS INTEGER), 0)
           ) > 0
         LIMIT 1`
      )
      .get(OPENCODE_GOOGLE_AI_PLAN_PROVIDER);
    return Boolean(hit);
  } catch {
    return false;
  } finally {
    try { opened.db.close(); } catch { /* ignore */ }
    opened.cleanup();
  }
}

interface RawAssistantRow {
  sessionId: string;
  seq: number;
  msgTimeCreated: number;
  msgData: string;
  parentId: string | null;
  directory: string | null;
  title: string | null;
  sessionTimeCreated: number;
  timeArchived: number | null;
}

interface ParsedSessionBucket {
  sessionId: string;
  parentId: string;
  directory: string;
  title: string;
  sessionTimeCreated: number;
  archived: boolean;
  lastStatus: string;
  steps: StepUsageRecord[];
}

function resolveOpenCodeStatus(data: Record<string, unknown>): string {
  if (data.error) return "error";
  const finish = typeof data.finish === "string" ? data.finish : "";
  if (finish === "tool-calls") return "running";
  return "done";
}

function readUntitledPreviews(
  db: { prepare: (sql: string) => { all: (...args: string[]) => unknown[] } },
  untitledIds: string[],
): Map<string, string> {
  const out = new Map<string, string>();
  if (untitledIds.length === 0) return out;
  const CHUNK = 200;
  for (let i = 0; i < untitledIds.length; i += CHUNK) {
    const slice = untitledIds.slice(i, i + CHUNK);
    const placeholders = slice.map(() => "?").join(",");
    try {
      const rows = db
        .prepare(
          `SELECT session_id AS sessionId, json_extract(data, '$.text') AS text
           FROM session_message
           WHERE type = 'user' AND session_id IN (${placeholders})
           ORDER BY session_id ASC, seq ASC`
        )
        .all(...slice) as Array<{ sessionId?: string; text?: unknown }>;
      for (const r of rows) {
        if (!r.sessionId || out.has(r.sessionId) || typeof r.text !== "string") continue;
        const cleaned = r.text.replace(/\s+/g, " ").trim().slice(0, 140);
        if (cleaned) out.set(r.sessionId, cleaned);
      }
    } catch { /* 忽略单批预览读取异常 */ }
  }
  return out;
}

/**
 * 职责：只读解析 OpenCode opencode.db 中全部 google-ai-plan 会话，按官方牌价重算费用并转换为共享 ConversationDetail 契约。
 * 参数：dbPath — opencode.db 路径；rates — 模型单价表。
 * 返回值：{ conversations, readMode, warnings }。
 */
export function scanOpenCodeGoogleAiPlanDb(
  dbPath: string,
  rates: ModelPriceRate[] = DEFAULT_MODEL_PRICING,
): { conversations: ConversationDetail[]; readMode: "wal-readonly" | "immutable-fallback" | "none"; warnings: string[]; rateLimit429Events: RateLimit429Event[] } {
  const warnings: string[] = [];
  const rateLimit429Events: RateLimit429Event[] = [];
  if (!dbPath || !fs.existsSync(dbPath)) return { conversations: [], readMode: "none", warnings, rateLimit429Events };
  const opened = openSqliteSafe(dbPath);
  if (!opened) {
    warnings.push(`无法只读打开 OpenCode 数据库: ${dbPath}`);
    return { conversations: [], readMode: "none", warnings, rateLimit429Events };
  }
  try {
    if (!hasOpenCodeSessionTables(opened.db)) {
      return { conversations: [], readMode: opened.mode, warnings, rateLimit429Events };
    }
    const rows = opened.db
      .prepare(
        `SELECT
           m.session_id AS sessionId,
           m.seq AS seq,
           m.time_created AS msgTimeCreated,
           m.data AS msgData,
           s.parent_id AS parentId,
           s.directory AS directory,
           s.title AS title,
           s.time_created AS sessionTimeCreated,
           s.time_archived AS timeArchived
         FROM session_message AS m
         JOIN session_v2 AS s ON s.id = m.session_id
         WHERE m.type = 'assistant'
           AND json_extract(m.data, '$.model.providerID') = ?
           AND (s.fork_session_id IS NULL OR m.time_created >= s.time_created)
         ORDER BY m.session_id ASC, m.seq ASC`
      )
      .all(OPENCODE_GOOGLE_AI_PLAN_PROVIDER) as unknown as RawAssistantRow[];

    const buckets = new Map<string, ParsedSessionBucket>();
    for (const row of rows) {
      let data: Record<string, unknown>;
      try { data = JSON.parse(row.msgData) as Record<string, unknown>; } catch { continue; }
      const timeObjPre = (data.time ?? {}) as Record<string, unknown>;
      const createdMsPre = toNonNegInt(timeObjPre.created) || toNonNegInt(row.msgTimeCreated);
      const hit429 = detectRateLimit429({
        error: data.error,
        status: data.status,
        statusCode: data.statusCode,
        code: data.code,
      });
      if (hit429) {
        const errTs = normalizeIsoTime(createdMsPre > 0 ? new Date(createdMsPre).toISOString() : "", new Date().toISOString());
        rateLimit429Events.push({ timestamp: errTs, message: hit429 });
      }
      const tokens = (data.tokens ?? {}) as Record<string, unknown>;
      const cache = (tokens.cache ?? {}) as Record<string, unknown>;
      const rawInput = toNonNegInt(tokens.input);
      const rawCacheRead = toNonNegInt(cache.read);
      const rawCacheWrite = toNonNegInt(cache.write);
      const rawOutput = toNonNegInt(tokens.output);
      const rawReasoning = toNonNegInt(tokens.reasoning);
      const inputTokens = rawInput + rawCacheWrite;
      const cacheReadTokens = rawCacheRead;
      // OpenCode 源码 session/usage.ts 中 output 为可见输出、reasoning 为独立思考链，总输出 = output + reasoning
      const outputTokens = rawOutput + rawReasoning;
      const totalTokens = inputTokens + cacheReadTokens + outputTokens;
      if (totalTokens <= 0) continue;

      const modelObj = (data.model ?? {}) as Record<string, unknown>;
      const modelId = typeof modelObj.id === "string" ? modelObj.id.trim() : "";
      const variant = typeof modelObj.variant === "string" ? modelObj.variant.trim() : undefined;
      const modelName = formatPiModelName(modelId, variant);
      const rate = matchModelRate(modelName, modelId, rates);
      const { estimatedCostUsd, cacheSavedUsd } = calculateStepCost(inputTokens, cacheReadTokens, outputTokens, rate);

      const timeObj = (data.time ?? {}) as Record<string, unknown>;
      const createdMs = toNonNegInt(timeObj.created) || toNonNegInt(row.msgTimeCreated);
      const completedMs = toNonNegInt(timeObj.completed) || toNonNegInt(timeObj.streamed);
      const firstTokenMs = toNonNegInt(timeObj.firstToken);
      const latencyMs = completedMs > createdMs ? completedMs - createdMs : 0;
      const ttftMs = firstTokenMs > createdMs ? firstTokenMs - createdMs : 0;
      const ts = normalizeIsoTime(createdMs > 0 ? new Date(createdMs).toISOString() : "", new Date().toISOString());

      const toolNames: string[] = [];
      if (Array.isArray(data.content)) {
        for (const item of data.content) {
          if (item && typeof item === "object" && (item as { type?: unknown }).type === "tool" && typeof (item as { name?: unknown }).name === "string") {
            toolNames.push((item as { name: string }).name);
          }
        }
      }

      let bucket = buckets.get(row.sessionId);
      if (!bucket) {
        bucket = {
          sessionId: row.sessionId,
          parentId: typeof row.parentId === "string" ? row.parentId.trim() : "",
          directory: typeof row.directory === "string" ? row.directory.trim() : "",
          title: typeof row.title === "string" ? row.title.trim() : "",
          sessionTimeCreated: toNonNegInt(row.sessionTimeCreated),
          archived: Boolean(row.timeArchived),
          lastStatus: "done",
          steps: [],
        };
        buckets.set(row.sessionId, bucket);
      }
      bucket.lastStatus = resolveOpenCodeStatus(data);
      bucket.steps.push({
        callIndex: bucket.steps.length, stepIndex: bucket.steps.length, timestamp: ts, modelId, modelName,
        inputTokens, cacheReadTokens, outputTokens, thinkingTokens: rawReasoning, responseTokens: rawOutput,
        totalTokens, contextUsed: inputTokens + cacheReadTokens, contextLimit: inferPiContextLimit(modelId),
        latencyMs, ttftMs, toolNames, estimatedCostUsd, cacheSavedUsd, dataSource: "db",
      });
    }

    const untitledIds = [...buckets.values()].filter((b) => !b.title).map((b) => b.sessionId);
    const previews = readUntitledPreviews(opened.db, untitledIds);
    const childCounts = new Map<string, number>();
    for (const b of buckets.values()) {
      if (b.parentId && buckets.has(b.parentId)) {
        childCounts.set(b.parentId, (childCounts.get(b.parentId) ?? 0) + 1);
      }
    }

    const conversations: ConversationDetail[] = [];
    for (const b of buckets.values()) {
      if (b.steps.length === 0) continue;
      internStepRecords(b.steps);
      const ws = parseWorkspaceUris(b.directory ? JSON.stringify([b.directory]) : "");
      const modelMap = new Map<string, number>(), toolUsageCounts: Record<string, number> = {};
      let inputTokens = 0, cacheReadTokens = 0, outputTokens = 0, thinkingTokens = 0, responseTokens = 0;
      let peakContextUsed = 0, contextLimit = 0, totalLatencyMs = 0, estimatedCostUsd = 0, cacheSavedUsd = 0;
      for (const s of b.steps) {
        inputTokens += s.inputTokens; cacheReadTokens += s.cacheReadTokens; outputTokens += s.outputTokens;
        thinkingTokens += s.thinkingTokens; responseTokens += s.responseTokens;
        if (s.contextUsed > peakContextUsed) peakContextUsed = s.contextUsed;
        if (s.contextLimit > contextLimit) contextLimit = s.contextLimit;
        totalLatencyMs += s.latencyMs; estimatedCostUsd += s.estimatedCostUsd; cacheSavedUsd += s.cacheSavedUsd;
        modelMap.set(s.modelName, (modelMap.get(s.modelName) ?? 0) + s.totalTokens);
        for (const t of s.toolNames) toolUsageCounts[t] = (toolUsageCounts[t] ?? 0) + 1;
      }
      const models = [...modelMap.entries()].sort((a, b2) => b2[1] - a[1]).map(([m]) => m);
      const promptSum = inputTokens + cacheReadTokens, totalTokens = promptSum + outputTokens;
      const lastStep = b.steps[b.steps.length - 1];
      const preview = previews.get(b.sessionId) ?? "";
      const hasLinkedParent = Boolean(b.parentId && buckets.has(b.parentId));
      const sessionCreatedIso = b.sessionTimeCreated > 0 ? new Date(b.sessionTimeCreated).toISOString() : "";
      conversations.push({
        conversationId: b.sessionId,
        title: b.title || preview || `OpenCode 会话 ${b.sessionId.slice(0, 8)}`,
        firstPromptPreview: preview,
        workspaceUri: ws.workspaceUri, workspaceName: ws.workspaceName, workspacePath: ws.workspacePath,
        parentConversationId: hasLinkedParent ? b.parentId : "", nestingDepth: hasLinkedParent ? 1 : 0,
        agentName: "", archived: b.archived, status: b.lastStatus,
        createdAt: b.steps[0].timestamp || sessionCreatedIso, lastModifiedAt: lastStep.timestamp,
        models, primaryModel: models[0] || "Unknown Model", callCount: b.steps.length, stepCount: b.steps.length,
        inputTokens, cacheReadTokens, outputTokens, thinkingTokens, responseTokens, totalTokens,
        cacheHitRate: promptSum > 0 ? cacheReadTokens / promptSum : 0,
        peakContextUsed, latestContextUsed: lastStep.contextUsed, contextLimit,
        totalLatencyMs, estimatedCostUsd, cacheSavedUsd, subagentCount: childCounts.get(b.sessionId) ?? 0,
        sourceId: OPENCODE_GOOGLE_AI_PLAN_SOURCE_ID, sourceLabel: OPENCODE_GOOGLE_AI_PLAN_LABEL,
        steps: b.steps, toolUsageCounts,
      });
    }
    return { conversations, readMode: opened.mode, warnings, rateLimit429Events };
  } catch (err) {
    warnings.push(`OpenCode 数据库读取失败: ${err instanceof Error ? err.message : String(err)}`);
    return { conversations: [], readMode: opened.mode, warnings, rateLimit429Events };
  } finally {
    try { opened.db.close(); } catch { /* ignore */ }
    opened.cleanup();
  }
}

/** 创建 OpenCode Google AI Ultra 只读遥测扫描器（带 4s TTL + DB/WAL 指纹缓存） */
export function createOpenCodeTelemetryScanner(
  dbPath?: string,
  customRates?: ModelPriceRate[],
): TelemetryAdapter & TelemetryScannerInstance {
  const targetDbPath = dbPath || resolveDefaultOpenCodeDbPath();
  const rates = customRates && customRates.length > 0 ? customRates : DEFAULT_MODEL_PRICING;
  let scanVersion = 0;
  let lastScanAt = 0;
  let lastDbSig = "";
  let lastSnapshot: TelemetryScanSnapshot | null = null;

  return {
    id: OPENCODE_GOOGLE_AI_PLAN_SOURCE_ID,
    label: OPENCODE_GOOGLE_AI_PLAN_LABEL,
    kind: "pi" as const,
    peek(maxAgeMs = 15_000): TelemetryScanSnapshot | null {
      return lastSnapshot && Date.now() - lastScanAt < maxAgeMs ? lastSnapshot : null;
    },
    scan(forceRefresh = false): TelemetryScanSnapshot {
      const now = Date.now();
      if (!forceRefresh && lastSnapshot && now - lastScanAt < SCAN_TTL_MS) return lastSnapshot;
      const exists = Boolean(targetDbPath && fs.existsSync(targetDbPath));
      const sig = exists ? getOpenCodeDbSig(targetDbPath) : "missing";
      if (!forceRefresh && lastSnapshot && sig === lastDbSig) {
        lastScanAt = now;
        return lastSnapshot;
      }
      const t0 = performance.now();
      const { conversations, readMode, warnings, rateLimit429Events } = exists
        ? scanOpenCodeGoogleAiPlanDb(targetDbPath, rates)
        : { conversations: [], readMode: "none" as const, warnings: [], rateLimit429Events: [] };
      scanVersion++;
      lastDbSig = sig;
      lastScanAt = Date.now();
      lastSnapshot = {
        conversations,
        health: {
          dataDir: targetDbPath, exists, summaryDbAvailable: false,
          conversationDbCount: exists ? 1 : 0, transcriptCount: conversations.length,
          sqliteReadMode: readMode, scanDurationMs: Math.round(performance.now() - t0),
          scannedAt: new Date().toISOString(), warnings,
        },
        version: scanVersion,
        ...(rateLimit429Events.length > 0 ? { rateLimit429Events } : {}),
      };
      return lastSnapshot;
    },
  };
}
