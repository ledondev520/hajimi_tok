/**
 * Input: node:fs、node:os、node:path，以及 ./adapter、./multiSourceHelpers、./pricing、./scanCache、./scannerParsers、./thirdPartyQuota、./workspaceNormalize 与 src/types/telemetry.ts。
 * Output: 导出 Pi 与 omp（Oh My Pi）Google AI Ultra 源常量、resolveDefaultPiSessionsDir、resolveDefaultOmpSessionsDir、formatPiModelName、inferPiContextLimit、listPiSessionFiles、hasPiGoogleAiUltraSessions、parsePiSessionFile 与 createPiTelemetryScanner 只读采集 API（含 429 限流报错事件捕获）。
 * Pos: 服务端 Pi / omp 独立会话数据源采集模块（server/piScanner.ts），递归只读扫描 ~/.pi/agent/sessions 或 ~/.omp/agent/sessions 下 JSONL 会话账本，仅采集 provider=google-ai-ultra 的 assistant 消息与 429 报错事件并融合为共享 ConversationDetail 契约（支持 omp 标题、inheritedThroughEntryId 与旧版 tan-fork-boundary 继承防复算；标记指向的条目不在文件中时 fail-open 保留新用量，严禁读取 auth.json/agent.db 等凭证文件）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ConversationDetail, ModelPriceRate, StepUsageRecord } from "../src/types/telemetry";
import type { RateLimit429Event, TelemetryAdapter, TelemetryScanSnapshot } from "./adapter";
import type { TelemetryScannerInstance } from "./multiSourceHelpers";
import { calculateStepCost, DEFAULT_MODEL_PRICING, matchModelRate } from "./pricing";
import { createPersistentScanCache, internStepRecords, type PersistedScanEntry } from "./scanCache";
import { getFileMtimeMs, getFileSig, normalizeIsoTime } from "./scannerParsers";
import { detectRateLimit429 } from "./thirdPartyQuota";
import { parseWorkspaceUris } from "./workspaceNormalize";

/** Pi 与 omp Google AI Ultra 源常量：provider 匹配键 / 聚合层全局源 ID / 前端展示名称 */
export const PI_GOOGLE_AI_ULTRA_PROVIDER = "google-ai-ultra";
export const PI_GOOGLE_AI_ULTRA_SOURCE_ID = "pi:google-ai-ultra";
export const PI_GOOGLE_AI_ULTRA_LABEL = "Pi · Google AI Ultra";
export const OMP_GOOGLE_AI_ULTRA_SOURCE_ID = "pi:omp";
export const OMP_GOOGLE_AI_ULTRA_LABEL = "omp · Google AI Ultra";

const PROVIDER_PREFIX_RE = /^google-ai-ultra\//i; // 模型 ID 可选 provider 前缀
const _envPiScanTtl = Number(process.env.MITOK_SCAN_TTL_MS);
const SCAN_TTL_MS = Number.isFinite(_envPiScanTtl) && _envPiScanTtl >= 1000 ? _envPiScanTtl : 4000; // 短时扫描结果复用窗口（默认 4s，可经 MITOK_SCAN_TTL_MS 调大）

/** 解析默认 Pi 会话账本根目录（~/.pi/agent/sessions） */
export function resolveDefaultPiSessionsDir(homeDir: string = os.homedir()): string {
  return path.join(homeDir, ".pi", "agent", "sessions");
}

/** 解析默认 omp（Oh My Pi）会话账本根目录（~/.omp/agent/sessions） */
export function resolveDefaultOmpSessionsDir(homeDir: string = os.homedir()): string {
  return path.join(homeDir, ".omp", "agent", "sessions");
}

/** 已知 Pi / omp / OpenCode Google Ultra 模型 ID → 可读名称精确映射表（其余模型走通用分词规范化） */
const KNOWN_PI_MODEL_NAMES: Readonly<Record<string, string>> = {
  "gemini-4-neon": "Gemini 4 Neon", "gemini-4-carbon": "Gemini 4 Carbon",
  "gemini-4-hydrogen": "Gemini 4 Hydrogen", "gemini-4-argon": "Gemini 4 Argon",
  "gemini-3.5-flash-lite": "Gemini 3.5 Flash-Lite",
  "gemini-flash-lite-latest": "Gemini Flash-Lite",
};

/** thinkingLevel → 可读名称括号后缀（off / 空值不追加） */
const THINKING_LEVEL_SUFFIXES: Readonly<Record<string, string>> = {
  xhigh: " (XHigh)", high: " (High)", medium: " (Medium)", low: " (Low)", minimal: " (Minimal)",
};

/** 去掉模型 ID 上可选的 google-ai-ultra/ provider 前缀 */
function stripPiProviderPrefix(modelId: string): string {
  return (modelId || "").trim().replace(PROVIDER_PREFIX_RE, "");
}

/** 非负整数保护：非法 / 负数 / NaN 一律归零取整 */
function toNonNegInt(raw: unknown): number {
  const n = typeof raw === "number" ? raw : Number(raw ?? 0);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * 职责：将 Pi 模型 ID 规范化为可读模型名称并按需追加 thinkingLevel 括号后缀。
 * 思路：去 provider 前缀 → 精确映射表优先 → 回退按 -/_ 分词首字母大写（相邻 flash+lite 拼为 Flash-Lite，纯数字版本号原样保留）。
 */
export function formatPiModelName(modelId: string, thinkingLevel?: string): string {
  const baseId = stripPiProviderPrefix(modelId);
  let base = KNOWN_PI_MODEL_NAMES[baseId.toLowerCase()];
  if (!base) {
    const tokens = baseId.toLowerCase().split(/[-_]+/).filter(Boolean);
    const parts: string[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok === "flash" && tokens[i + 1] === "lite") { parts.push("Flash-Lite"); i++; continue; }
      if (/^\d+(?:\.\d+)?$/.test(tok)) { parts.push(tok); continue; } // 纯数字或版本号原样保留
      parts.push(tok.charAt(0).toUpperCase() + tok.slice(1));
    }
    base = parts.join(" ") || "Unknown Model";
  }
  return base + (THINKING_LEVEL_SUFFIXES[(thinkingLevel || "").trim().toLowerCase()] ?? "");
}

/** 依据模型 ID 前缀推断上下文窗口上限（Gemini 系列 1M，其余未知返回 0） */
export function inferPiContextLimit(modelId: string): number {
  return /^gemini-/i.test(stripPiProviderPrefix(modelId)) ? 1_048_576 : 0;
}

/**
 * 职责：递归只读遍历 Pi 会话目录，收集全部 .jsonl 文件路径。
 * 思路：深度上限 6，realpathSync 集合防符号链接环，无权限/瞬态目录项静默忽略，结果按路径升序返回。
 */
export function listPiSessionFiles(sessionsDir: string): string[] {
  const out: string[] = [];
  const seenRealDirs = new Set<string>();
  const walk = (dir: string, depth: number): void => {
    if (depth > 6) return;
    let real: string;
    try { real = fs.realpathSync(dir); } catch { return; }
    if (seenRealDirs.has(real)) return;
    seenRealDirs.add(real);
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      try {
        if (ent.isSymbolicLink()) {
          const st = fs.statSync(full);
          if (st.isDirectory()) walk(full, depth + 1);
          else if (st.isFile() && ent.name.endsWith(".jsonl")) out.push(full);
        } else if (ent.isDirectory()) {
          walk(full, depth + 1);
        } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
          out.push(full);
        }
      } catch { /* 忽略无权限或瞬态目录项 */ }
    }
  };
  walk(sessionsDir, 0);
  return out.sort();
}

/** 快速判定会话目录内是否存在至少 1 条非零用量的 google-ai-ultra assistant 记录 */
export function hasPiGoogleAiUltraSessions(sessionsDir: string): boolean {
  if (!fs.existsSync(sessionsDir)) return false;
  for (const file of listPiSessionFiles(sessionsDir)) {
    let raw: string;
    try { raw = fs.readFileSync(file, "utf8"); } catch { continue; }
    if (!raw.includes(PI_GOOGLE_AI_ULTRA_PROVIDER)) continue;
    for (const line of raw.split("\n")) {
      if (!line.includes(PI_GOOGLE_AI_ULTRA_PROVIDER)) continue;
      let obj: Record<string, unknown>;
      try { obj = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
      const msg = obj.message as Record<string, unknown> | undefined;
      if (obj.type !== "message" || msg?.role !== "assistant" || msg.provider !== PI_GOOGLE_AI_ULTRA_PROVIDER) continue;
      const usage = (msg.usage ?? {}) as Record<string, unknown>;
      const total = toNonNegInt(usage.input) + toNonNegInt(usage.output) + toNonNegInt(usage.cacheRead) + toNonNegInt(usage.cacheWrite);
      if (total > 0 || toNonNegInt(usage.totalTokens) > 0) return true;
    }
  }
  return false;
}

/** 解析后的单步 Token 用量（含 thinking / response 拆分） */
interface PiParsedUsage {
  inputTokens: number; cacheReadTokens: number; outputTokens: number;
  thinkingTokens: number; responseTokens: number; totalTokens: number;
}

/** 提取 usage 并做非负保护与 thinking/output 拆分，总用量为 0（如超时报错消息）时返回 null 跳过 */
function parsePiUsage(rawUsage: unknown): PiParsedUsage | null {
  const usage = (rawUsage ?? {}) as Record<string, unknown>;
  const rawInput = toNonNegInt(usage.input);
  const rawCacheRead = toNonNegInt(usage.cacheRead);
  const rawCacheWrite = toNonNegInt(usage.cacheWrite);
  const rawOutput = toNonNegInt(usage.output);
  const rawReasoning = toNonNegInt(usage.reasoning);
  const rawTotal = toNonNegInt(usage.totalTokens);
  const inputTokens = rawInput + rawCacheWrite, cacheReadTokens = rawCacheRead;
  let outputTokens: number, thinkingTokens: number, responseTokens: number;
  if (rawReasoning > rawOutput && rawTotal === inputTokens + cacheReadTokens + rawOutput + rawReasoning) {
    outputTokens = rawOutput + rawReasoning; thinkingTokens = rawReasoning; responseTokens = rawOutput;
  } else {
    outputTokens = rawOutput; thinkingTokens = Math.min(rawReasoning, rawOutput); responseTokens = Math.max(0, rawOutput - thinkingTokens);
  }
  const totalTokens = inputTokens + cacheReadTokens + outputTokens;
  if (totalTokens <= 0) return null;
  return { inputTokens, cacheReadTokens, outputTokens, thinkingTokens, responseTokens, totalTokens };
}

/** 从 message.content 提取文本（支持字符串或含 { type: "text", text } 的数组） */
function extractPiText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((item) =>
      item && typeof item === "object" && (item as { type?: unknown }).type === "text" && typeof (item as { text?: unknown }).text === "string"
        ? (item as { text: string }).text : "")
    .filter(Boolean)
    .join("\n");
}

/** 清理宿主注入块与冗余空白并截断为 140 字符预览 */
function cleanPromptPreview(text: string): string {
  return text
    .replace(/<t3_code_instructions>[\s\S]*?<\/t3_code_instructions>/gi, "")
    .replace(/<runtime_info>[\s\S]*?<\/runtime_info>/gi, "")
    .replace(/\s+/g, " ").trim().slice(0, 140);
}

/** 末步 stopReason → 会话状态映射 */
const PI_STATUS_BY_STOP_REASON: Readonly<Record<string, string>> = {
  stop: "done", toolUse: "running", aborted: "aborted", error: "error",
};

/** 单个 Pi JSONL 会话解析结果（含会话详情与 429 限流报错事件） */
interface PiSessionParseResult {
  detail: ConversationDetail | null;
  rateLimit429Events: RateLimit429Event[];
}

/** omp 旧版 /tan 克隆写在复制条目之后的 customType，其前一条才是继承前缀终点 */
const TAN_FORK_BOUNDARY = "tan-fork-boundary";

/**
 * 职责：解析 omp 重置分叉应跳过的继承前缀终点 entry id。
 * 思路：对齐 omp-stats 的 inheritedPrefixEnd。会话头 inheritedThroughEntryId 只有在文件里真有同 id 条目时才生效，否则 fail-open（头字段本身含这段引号文本，不能用整文件 includes 判定）；没有该标记时，回退到最后一条 tan-fork-boundary 之前的条目。
 * 参数：records — 已解析的 JSONL 记录（损坏行以 null 占位）。
 * 返回值：应跳过的最后一条 entry id；无需跳过时返回空串。
 */
function resolveInheritedThroughEntryId(records: Array<Record<string, unknown> | null>): string {
  let marker = "";
  let markerFound = false;
  let previous = "";
  let legacy = "";
  for (const obj of records) {
    if (!obj) continue;
    if (obj.type === "session") {
      if (typeof obj.inheritedThroughEntryId === "string" && obj.inheritedThroughEntryId.trim()) {
        marker = obj.inheritedThroughEntryId.trim();
      }
      continue;
    }
    if (obj.type === "custom" && obj.customType === TAN_FORK_BOUNDARY) {
      legacy = previous;
      continue;
    }
    if (typeof obj.id === "string" && obj.id.trim()) {
      const id = obj.id.trim();
      previous = id;
      if (marker && id === marker) markerFound = true;
    }
  }
  if (!marker) return legacy;
  return markerFound ? marker : "";
}

/**
 * 职责：解析单个 Pi JSONL 会话文件为共享 ConversationDetail 契约及 429 报错事件（逐行解析损坏行静默跳过，仅采集 provider=google-ai-ultra 的 assistant 消息，
 * 用官方费率表重算成本并忽略 Pi 自身全 0 的 usage.cost），汇总会话级指标；无有效步骤时 detail 返回 null，仍保留捕获到的 429 事件。
 */
function parsePiSessionFileWithEvents(
  filePath: string,
  rates: ModelPriceRate[] = DEFAULT_MODEL_PRICING,
  sourceMeta: { id?: string; label?: string } = {},
): PiSessionParseResult {
  let raw: string;
  try { raw = fs.readFileSync(filePath, "utf8"); } catch { return { detail: null, rateLimit429Events: [] }; }
  const sourceId = sourceMeta.id || PI_GOOGLE_AI_ULTRA_SOURCE_ID;
  const sourceLabel = sourceMeta.label || PI_GOOGLE_AI_ULTRA_LABEL;
  const fallbackIso = normalizeIsoTime("", new Date(getFileMtimeMs(filePath) || Date.now()).toISOString());
  let sessionId = "", sessionTimestamp = "", sessionCwd = "", sessionName = "", firstPromptPreview = "", lastModelId = "", lastStopReason = "";
  const records: Array<Record<string, unknown> | null> = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      records.push(parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null);
    } catch {
      records.push(null);
    }
  }
  // omp fork：该 entry id 及之前的 assistant 步骤已由父会话计费。标记对不上任何条目时保持空串，整段新用量照常计入。
  let skipInheritedUntilId = resolveInheritedThroughEntryId(records);
  const steps: StepUsageRecord[] = [];
  const rateLimit429Events: RateLimit429Event[] = [];
  for (const obj of records) {
    if (!obj) continue;
    const entryId = obj.type !== "session" && typeof obj.id === "string" ? obj.id.trim() : "";
    const isInherited = obj.type !== "session" && Boolean(skipInheritedUntilId);
    if (skipInheritedUntilId && entryId === skipInheritedUntilId) skipInheritedUntilId = "";
    if (obj.type === "session") {
      if (typeof obj.id === "string" && obj.id.trim()) sessionId = obj.id.trim();
      sessionTimestamp = normalizeIsoTime(obj.timestamp, "");
      if (typeof obj.cwd === "string" && obj.cwd.trim()) sessionCwd = obj.cwd.trim();
      if (typeof obj.title === "string" && obj.title.trim()) sessionName = obj.title.trim();
    } else if (obj.type === "session_info") {
      if (typeof obj.name === "string" && obj.name.trim()) sessionName = obj.name.trim();
    } else if (obj.type === "title" || obj.type === "title_change") {
      if (typeof obj.title === "string" && obj.title.trim()) sessionName = obj.title.trim();
    } else if (obj.type === "model_change") {
      if (obj.provider === PI_GOOGLE_AI_ULTRA_PROVIDER && typeof obj.modelId === "string" && obj.modelId.trim()) {
        lastModelId = obj.modelId.trim();
      }
    } else if (obj.type === "message") {
      const msg = obj.message as Record<string, unknown> | undefined;
      if (!msg || typeof msg !== "object") continue;
      const ts = normalizeIsoTime(obj.timestamp ?? msg.timestamp, fallbackIso);
      if (msg.role === "user") {
        if (!firstPromptPreview) {
          const text = extractPiText(msg.content);
          if (text) firstPromptPreview = cleanPromptPreview(text);
        }
        continue;
      }
      if (isInherited) continue;
      if (msg.role !== "assistant" || msg.provider !== PI_GOOGLE_AI_ULTRA_PROVIDER) continue;
      const usage = parsePiUsage(msg.usage);
      const rateLimitMsg = detectRateLimit429({
        stopReason: msg.stopReason,
        errorMessage: msg.errorMessage,
        error: msg.error ?? obj.error,
        status: msg.status,
        statusCode: msg.statusCode,
        code: msg.code,
        text: !usage ? extractPiText(msg.content) : undefined,
      });
      if (rateLimitMsg) rateLimit429Events.push({ timestamp: ts, message: rateLimitMsg });
      if (!usage) continue; // 超时报错等 0 token 消息不计入步数与 Token 统计
      const modelId = typeof msg.model === "string" && msg.model.trim() ? msg.model.trim() : lastModelId;
      const modelName = formatPiModelName(modelId, typeof msg.thinkingLevel === "string" ? msg.thinkingLevel : undefined);
      const rate = matchModelRate(modelName, modelId, rates);
      const { estimatedCostUsd, cacheSavedUsd } = calculateStepCost(usage.inputTokens, usage.cacheReadTokens, usage.outputTokens, rate);
      const toolNames: string[] = [];
      if (Array.isArray(msg.content)) {
        for (const item of msg.content) {
          if (item && typeof item === "object" && (item as { type?: unknown }).type === "toolCall" && typeof (item as { name?: unknown }).name === "string") {
            toolNames.push((item as { name: string }).name);
          }
        }
      }
      if (typeof msg.stopReason === "string" && msg.stopReason) lastStopReason = msg.stopReason;
      steps.push({
        callIndex: steps.length, stepIndex: steps.length, timestamp: ts, modelId, modelName,
        inputTokens: usage.inputTokens, cacheReadTokens: usage.cacheReadTokens,
        outputTokens: usage.outputTokens, thinkingTokens: usage.thinkingTokens, responseTokens: usage.responseTokens,
        totalTokens: usage.totalTokens, contextUsed: usage.inputTokens + usage.cacheReadTokens,
        contextLimit: inferPiContextLimit(modelId), latencyMs: toNonNegInt(msg.durationMs), ttftMs: 0,
        toolNames, estimatedCostUsd, cacheSavedUsd, dataSource: "jsonl",
      });
    }
  }

  if (steps.length === 0) return { detail: null, rateLimit429Events };
  if (!sessionId) sessionId = path.basename(filePath, ".jsonl");
  internStepRecords(steps);
  // 将 cwd 包装为单元素 URIs 数组，复用标准工作区归一化链路（git worktree / T3 / 临时目录归并）
  const ws = parseWorkspaceUris(sessionCwd ? JSON.stringify([sessionCwd]) : "");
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
  const promptSum = inputTokens + cacheReadTokens, totalTokens = promptSum + outputTokens;
  const lastStep = steps[steps.length - 1];
  return {
    detail: {
      conversationId: sessionId,
      title: sessionName || firstPromptPreview || `Pi 会话 ${sessionId.slice(0, 8)}`,
      firstPromptPreview,
      workspaceUri: ws.workspaceUri, workspaceName: ws.workspaceName, workspacePath: ws.workspacePath,
      parentConversationId: "", nestingDepth: 0, agentName: "", archived: false,
      status: PI_STATUS_BY_STOP_REASON[lastStopReason] ?? "done",
      createdAt: steps[0].timestamp || sessionTimestamp, lastModifiedAt: lastStep.timestamp,
      models, primaryModel: models[0] || "Unknown Model", callCount: steps.length, stepCount: steps.length,
      inputTokens, cacheReadTokens, outputTokens, thinkingTokens, responseTokens, totalTokens,
      cacheHitRate: promptSum > 0 ? cacheReadTokens / promptSum : 0,
      peakContextUsed, latestContextUsed: lastStep.contextUsed, contextLimit,
      totalLatencyMs, estimatedCostUsd, cacheSavedUsd, subagentCount: 0,
      sourceId, sourceLabel,
      steps, toolUsageCounts,
    },
    rateLimit429Events,
  };
}

/** 解析单个 Pi JSONL 会话文件为共享 ConversationDetail 契约；无有效步骤返回 null */
export function parsePiSessionFile(
  filePath: string,
  rates: ModelPriceRate[] = DEFAULT_MODEL_PRICING,
  sourceMeta: { id?: string; label?: string } = {},
): ConversationDetail | null {
  return parsePiSessionFileWithEvents(filePath, rates, sourceMeta).detail;
}

/** 跨文件同 conversationId 冲突时判定保留方：步数更多或总 Token 更大者胜出 */
function isRicherDetail(candidate: ConversationDetail, current: ConversationDetail): boolean {
  if (candidate.steps.length !== current.steps.length) return candidate.steps.length > current.steps.length;
  return candidate.totalTokens > current.totalTokens;
}

/** 按文件路径键控的 Pi 会话增量缓存项（sig 为 mtimeMs:size:ino 指纹；detail 为 null 表示已确认无 google-ai-ultra 记录，避免重复读取） */
interface PiFileCacheEntry { sig: string; detail: ConversationDetail | null; rateLimit429Events: RateLimit429Event[]; }

/**
 * 职责：创建 Pi Google AI Ultra 只读遥测扫描器（同时兼容 TelemetryAdapter 与 TelemetryScannerInstance）：4s TTL 快照 +
 * 按文件指纹内存增量缓存（null 结果同样缓存）+ 可选持久化磁盘缓存冷启动预热；同 conversationId 跨文件冲突保留步数/总量更 rich 者，已删除文件自动淘汰缓存。
 */
export function createPiTelemetryScanner(
  sessionsDir?: string,
  customRates?: ModelPriceRate[],
  scanCachePath?: string | null,
  sourceMeta: { id?: string; label?: string } = {},
): TelemetryAdapter & TelemetryScannerInstance {
  const sourceId = sourceMeta.id || PI_GOOGLE_AI_ULTRA_SOURCE_ID;
  const sourceLabel = sourceMeta.label || PI_GOOGLE_AI_ULTRA_LABEL;
  const dataDir = sessionsDir || resolveDefaultPiSessionsDir();
  const rates = customRates && customRates.length > 0 ? customRates : DEFAULT_MODEL_PRICING;
  const diskCache = scanCachePath ? createPersistentScanCache(scanCachePath, dataDir, rates) : null;
  const fileCache = new Map<string, PiFileCacheEntry>();
  let diskCacheLoaded = false;
  let hasDiskCacheSeed = false;
  let scanVersion = 0;
  let lastScanAt = 0;
  let lastSnapshot: TelemetryScanSnapshot | null = null;

  return {
    id: sourceId,
    label: sourceLabel,
    kind: "pi" as const,
    peek(maxAgeMs = 15_000): TelemetryScanSnapshot | null {
      return lastSnapshot && Date.now() - lastScanAt < maxAgeMs ? lastSnapshot : null;
    },
    scan(forceRefresh = false): TelemetryScanSnapshot {
      const now = Date.now();
      if (!forceRefresh && lastSnapshot && now - lastScanAt < SCAN_TTL_MS) return lastSnapshot;
      const t0 = performance.now();
      const warnings: string[] = [];
      if (diskCache && !diskCacheLoaded) {
        diskCacheLoaded = true;
        for (const [fileKey, entry] of diskCache.load()) {
          // 跳过状态为 error 的历史缓存项，冷启动时重解析一次以补齐 429 报错事件
          if (entry.detail && entry.detail.status !== "error") {
            fileCache.set(fileKey, { sig: entry.fingerprint, detail: entry.detail, rateLimit429Events: [] });
            hasDiskCacheSeed = true;
          }
        }
      }
      const exists = fs.existsSync(dataDir);
      const files = exists ? listPiSessionFiles(dataDir) : [];
      const conversationsById = new Map<string, ConversationDetail>();
      const rateLimit429Events: RateLimit429Event[] = [];
      const diskEntries = new Map<string, PersistedScanEntry>();
      let transcriptCount = 0, parsedCount = 0, evicted = false;
      for (const file of files) {
        const sig = getFileSig(file);
        const cached = fileCache.get(file);
        let detail: ConversationDetail | null;
        let fileEvents: RateLimit429Event[];
        if (cached && !forceRefresh && cached.sig === sig) {
          detail = cached.detail;
          fileEvents = cached.rateLimit429Events;
        } else {
          const parsed = parsePiSessionFileWithEvents(file, rates, { id: sourceId, label: sourceLabel });
          detail = parsed.detail;
          fileEvents = parsed.rateLimit429Events;
          fileCache.set(file, { sig, detail, rateLimit429Events: fileEvents });
          parsedCount++;
        }
        if (fileEvents.length > 0) rateLimit429Events.push(...fileEvents);
        if (!detail) continue;
        transcriptCount++;
        // 含 429 限流报错的会话不写入磁盘快照，确保服务重启冷启动后必重扫并保留完整 429 触顶记录
        if (diskCache && fileEvents.length === 0) diskEntries.set(file, { fingerprint: sig, detail, readMode: "none" });
        const prev = conversationsById.get(detail.conversationId);
        if (!prev || isRicherDetail(detail, prev)) conversationsById.set(detail.conversationId, detail);
      }
      const fileSet = new Set(files);
      for (const key of fileCache.keys()) {
        if (!fileSet.has(key)) { fileCache.delete(key); evicted = true; }
      }
      const changed = forceRefresh || lastSnapshot === null || parsedCount > 0 || evicted;
      if (changed) scanVersion++;
      if (diskCache && (parsedCount > 0 || evicted)) {
        const immediate = !hasDiskCacheSeed;
        hasDiskCacheSeed = true;
        diskCache.scheduleSave(diskEntries, immediate);
      }
      lastScanAt = Date.now();
      lastSnapshot = {
        conversations: [...conversationsById.values()],
        ...(rateLimit429Events.length > 0 ? { rateLimit429Events } : {}),
        health: {
          dataDir, exists, summaryDbAvailable: false, conversationDbCount: 0, transcriptCount,
          sqliteReadMode: "none", scanDurationMs: Math.round(performance.now() - t0),
          scannedAt: new Date().toISOString(), warnings,
        },
        version: scanVersion,
      };
      return lastSnapshot;
    },
  };
}