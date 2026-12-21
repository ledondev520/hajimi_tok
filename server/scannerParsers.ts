/**
 * Input: node:fs、node:os、node:path、node:sqlite，以及 ./pricing、./protobuf 与 src/types/telemetry.ts。
 * Output: 导出 JsonlStepItem、JsonlTailState、detectAntigravityQuotaExhaustion、openSqliteSafe、getFileMtimeMs、getFileSig、normalizeIsoTime、parsePbtxtAnnotation、parseTranscriptJsonl、parseTranscriptJsonlIncremental 与 mergeHybridSteps。
 * Pos: 服务端遥测采集底层解析模块，负责零拷贝优先 SQLite 只读访问、pbtxt 标注解码、transcript.jsonl 增量尾部快扫（含配额耗尽报错捕获）与双源步骤配对融合（server/scannerParsers.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ModelPriceRate, StepUsageRecord } from "../src/types/telemetry";
import { calculateStepCost, matchModelRate } from "./pricing";
import type { ParsedGenMetadata } from "./protobuf";

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false }); // pbtxt 八进制转义解码器
const SQLITE_RETRY_BUF = new Int32Array(new SharedArrayBuffer(4)); // 快照拷贝冲突短重试等待缓冲

/** transcript.jsonl 中单条 PLANNER_RESPONSE 解析结构 */
export interface JsonlStepItem {
  stepIndex: number;
  timestamp: string;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  hasInputTokens: boolean;
  hasCacheReadTokens: boolean;
  hasOutputTokens: boolean;
  inferredModelName: string;
  toolNames: string[];
}

/** 读取文件代际签名（mtimeMs:size:ino），缺失返回空串 */
function getSnapshotGenSig(filePath: string): string {
  try {
    const st = fs.statSync(filePath);
    return `${st.mtimeMs}:${st.size}:${st.ino}`;
  } catch {
    return "";
  }
}

/**
 * 职责：零拷贝优先只读打开 SQLite（无活跃 WAL 走 immutable=1；有活跃 WAL 且 -shm 存在时直连 readOnly WAL，彻底消除 1GB+ 会话库反复临时拷贝），仅对缺失 -shm 或直读受阻的活跃 WAL 回退一致临时快照，保证源目录零新增/零写入且不漏读活跃 WAL 已提交行。
 * 参数：dbPath — SQLite 文件绝对路径。
 * 返回值：包含 DatabaseSync 实例、读取模式与 cleanup 回收函数的对象。
 */
export function openSqliteSafe(
  dbPath: string,
): { db: DatabaseSync; mode: "wal-readonly" | "immutable-fallback"; cleanup: () => void } {
  const walSrc = `${dbPath}-wal`;
  const shmSrc = `${dbPath}-shm`;
  const noop = () => undefined;

  if (!fs.existsSync(dbPath)) {
    throw new Error(`SQLite 源文件不存在: ${dbPath}`);
  }

  let walSize = 0;
  try {
    walSize = fs.statSync(walSrc).size;
  } catch {
    walSize = 0;
  }

  // 0. 零拷贝快速路径 A：无活跃 WAL 时直开 immutable=1 只读（零文件创建、零磁盘拷贝）
  if (walSize === 0) {
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(`file:${dbPath}?immutable=1`, { readOnly: true });
      db.prepare("SELECT count(*) FROM sqlite_master").get();
      return { db, mode: "wal-readonly", cleanup: noop };
    } catch {
      try { db?.close(); } catch { /* ignore */ }
    }
  }

  // 0.1. 零拷贝快速路径 B：存在活跃 WAL 且 -shm 已存在时直连 readOnly WAL 读取（不创建旁文件、不拷贝数十 MB 会话库）
  if (walSize > 0 && fs.existsSync(shmSrc)) {
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      db.exec("PRAGMA busy_timeout = 1000; PRAGMA query_only = ON;");
      db.prepare("SELECT count(*) FROM sqlite_master").get();
      return { db, mode: "wal-readonly", cleanup: noop };
    } catch {
      try { db?.close(); } catch { /* ignore */ }
    }
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hamiji-ro-"));
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* 忽略临时目录清理异常 */ }
  };

  const snapDb = path.join(tmpDir, path.basename(dbPath));
  const snapWal = `${snapDb}-wal`;
  let hasWal = false;
  let consistent = false;

  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      hasWal = false;
      try { fs.unlinkSync(snapWal); } catch { /* ignore */ }
      try { fs.unlinkSync(snapDb); } catch { /* ignore */ }

      const beforeDb = getSnapshotGenSig(dbPath);
      const beforeWal = getSnapshotGenSig(walSrc);
      if (!beforeDb) throw new Error(`SQLite 源文件不存在: ${dbPath}`);

      if (beforeWal) {
        const walSt = fs.statSync(walSrc);
        if (walSt.size > 0) {
          fs.copyFileSync(walSrc, snapWal);
          try { fs.chmodSync(snapWal, 0o600); } catch { /* 忽略权限调整异常 */ }
          hasWal = true;
        }
      }
      fs.copyFileSync(dbPath, snapDb);
      try { fs.chmodSync(snapDb, 0o600); } catch { /* 忽略权限调整异常 */ }

      const afterDb = getSnapshotGenSig(dbPath);
      const afterWal = getSnapshotGenSig(walSrc);
      if (afterDb === beforeDb && afterWal === beforeWal) {
        consistent = true;
        break;
      }
      if (attempt < 2) Atomics.wait(SQLITE_RETRY_BUF, 0, 0, 15);
    }
    if (!consistent) {
      throw new Error(`SQLite 快照拷贝期间发生并发写入或 checkpoint，放弃不一致副本: ${path.basename(dbPath)}`);
    }
  } catch (err) {
    cleanup();
    throw err;
  }

  const wrapClose = (db: DatabaseSync): DatabaseSync => {
    const origClose = db.close.bind(db);
    try {
      db.close = () => {
        try { origClose(); } finally { cleanup(); }
      };
    } catch { /* 宿主若冻结实例方法则由调用方 cleanup 兜底 */ }
    return db;
  };

  // 1. 有活跃 WAL 时严格在隔离临时副本中重放 WAL，失败时直接抛错绝不降级为忽略 WAL 的 immutable=1
  let primaryDb: DatabaseSync | null = null;
  try {
    primaryDb = hasWal ? new DatabaseSync(snapDb) : new DatabaseSync(`file:${snapDb}?immutable=1`, { readOnly: true });
    primaryDb.prepare("SELECT 1").get();
    return { db: wrapClose(primaryDb), mode: "wal-readonly", cleanup };
  } catch (err) {
    try { primaryDb?.close(); } catch { /* 忽略半开句柄关闭异常 */ }
    if (hasWal) {
      cleanup();
      throw err;
    }
    try {
      const fallbackDb = new DatabaseSync(`file:${snapDb}?immutable=1`, { readOnly: true });
      fallbackDb.prepare("SELECT 1").get();
      return { db: wrapClose(fallbackDb), mode: "immutable-fallback", cleanup };
    } catch (fallbackErr) {
      cleanup();
      throw fallbackErr;
    }
  }
}

/** 安全获取文件修改时间戳，文件瞬态缺失或不可读时返回 0。 */
export function getFileMtimeMs(filePath: string): number {
  try { return fs.statSync(filePath).mtimeMs; } catch { return 0; }
}

/** 读取文件 mtimeMs、字节大小与 inode 生成指纹，供增量缓存比对。 */
export function getFileSig(filePath: string): string {
  try { const st = fs.statSync(filePath); return `${st.mtimeMs}:${st.size}:${st.ino}`; } catch { return "0:0:0"; }
}

/** 将原始时间字段归一化为 ISO-8601 字符串。 */
export function normalizeIsoTime(raw: unknown, fallbackIso: string): string {
  const safeFromMs = (ms: number): string =>
    Number.isFinite(ms) && ms > 0 && ms <= 8.64e15 ? new Date(ms).toISOString() : fallbackIso;
  if (raw === null || raw === undefined || raw === "") return fallbackIso;
  if (typeof raw === "number" || typeof raw === "bigint") {
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? safeFromMs(n < 1e11 ? n * 1000 : n) : fallbackIso;
  }
  if (typeof raw === "string" && raw.trim()) {
    const s = raw.trim();
    if (/^0001-01-01(?:\b|T|\s)/.test(s)) return fallbackIso;
    if (/^\d+(\.\d+)?$/.test(s)) {
      const n = Number(s);
      return Number.isFinite(n) && n > 0 ? safeFromMs(n < 1e11 ? n * 1000 : n) : fallbackIso;
    }
    const ms = Date.parse(s);
    if (!Number.isNaN(ms)) return safeFromMs(ms);
  }
  return fallbackIso;
}

function decodePbtxtString(raw: string): string {
  return raw.replace(/(?:\\[0-7]{1,3})+/g, (seq) => UTF8_DECODER.decode(Uint8Array.from(seq.slice(1).split("\\").map((o) => Number.parseInt(o, 8)))))
    .replace(/\\"/g, '"').replace(/\\\\/g, "\\").replace(/\\n/g, " ").trim();
}

/** 职责：解析 annotations/<id>.pbtxt 获取备用标题、归档/编排标记与父会话内嵌 /btw 旁路标题表。 */
export function parsePbtxtAnnotation(pbtxtPath: string): { title: string; archived: boolean; planExecute: boolean; sideQuestionTitles: Record<string, string> } {
  const sideQuestionTitles: Record<string, string> = {};
  if (!fs.existsSync(pbtxtPath)) return { title: "", archived: false, planExecute: false, sideQuestionTitles };
  try {
    const raw = fs.readFileSync(pbtxtPath, "utf8"), archived = /\barchived\s*:\s*true\b/i.test(raw), planExecute = /\bplan_execute\s*:\s*true\b/i.test(raw);
    for (const sm of raw.matchAll(/\bside_question_titles\s*:\s*\{\s*key\s*:\s*"([^"]+)"\s+value\s*:\s*"((?:[^"\\]|\\.)*)"\s*\}/g)) {
      const t = decodePbtxtString(sm[2]);
      if (sm[1] && t) sideQuestionTitles[sm[1]] = t;
    }
    const m = raw.match(/\btitle\s*:\s*"((?:[^"\\]|\\.)*)"/);
    return { title: m ? decodePbtxtString(m[1]) : "", archived, planExecute, sideQuestionTitles };
  } catch { return { title: "", archived: false, planExecute: false, sideQuestionTitles }; }
}

/** transcript.jsonl 中捕获的单条 Antigravity 配额耗尽报错记录 */
export interface JsonlQuotaExhaustedItem {
  timestamp: string;
  modelHint: string;
  resetTime?: string;
  message: string;
}

/** transcript.jsonl 解析结果 */
export interface ParsedTranscriptJsonl {
  steps: JsonlStepItem[];
  firstPromptPreview: string;
  activeModelFromSettings: string;
  maxStepIndex: number;
  earliestAt: string;
  latestAt: string;
  quotaExhausted?: JsonlQuotaExhaustedItem[];
}

/** transcript.jsonl 增量尾部读取游标状态（仅按完整换行行推进，支持追加秒读与原地覆写/截断自动回退全量） */
export interface JsonlTailState extends ParsedTranscriptJsonl {
  ino: number;
  mtimeMs: number;
  fileSize: number;
  byteOffset: number;
  tailEdge: Buffer;
  lineIndex: number;
}

const STEP_IDX_RE = /"(?:step_index|stepIndex)"\s*:\s*(\d+)/;
const CREATED_AT_RE = /"(?:created_at|timestamp)"\s*:\s*"([^"]+)"/;
const QUOTA_EXHAUSTED_RE = /individual quota reached|baseline quota will refresh on|enable ai credit overages/i;
const QUOTA_REFRESH_TIME_RE = /baseline quota will refresh on\s+(\d{4}[/-]\d{1,2}[/-]\d{1,2}[T\s]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)/i;

/** 从报错文本中识别 Antigravity 官方配额耗尽信号，并尽量提取官方刷新时刻 ISO */
export function detectAntigravityQuotaExhaustion(text: string): { resetTime?: string; message: string } | null {
  if (!text || !QUOTA_EXHAUSTED_RE.test(text)) return null;
  let resetTime: string | undefined;
  const tm = text.match(QUOTA_REFRESH_TIME_RE);
  if (tm && tm[1]) {
    const raw = tm[1].trim();
    if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw)) {
      const ms = Date.parse(raw);
      if (Number.isFinite(ms) && ms > 0) resetTime = new Date(ms).toISOString();
    } else {
      const parts = raw.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})[T\s](\d{1,2}):(\d{2})(?::(\d{2}))?$/);
      if (parts) {
        const d = new Date(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3]), Number(parts[4]), Number(parts[5]), Number(parts[6] ?? 0));
        if (!Number.isNaN(d.getTime())) resetTime = d.toISOString();
      }
    }
  }
  return { ...(resetTime ? { resetTime } : {}), message: text.replace(/\s+/g, " ").trim().slice(0, 160) };
}

function extractErrorTextFromJsonlObj(obj: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const key of ["error_message", "errorMessage", "status_message", "statusMessage"]) {
    if (typeof obj[key] === "string" && obj[key]) parts.push(obj[key] as string);
  }
  if (typeof obj.error === "string" && obj.error) parts.push(obj.error);
  else if (obj.error && typeof obj.error === "object") {
    const e = obj.error as Record<string, unknown>;
    for (const k of ["message", "details", "detail", "error", "reason"]) {
      if (typeof e[k] === "string" && e[k]) parts.push(e[k] as string);
    }
  }
  if (parts.length === 0 && typeof obj.type === "string" && /error|fail|quota|limit/i.test(obj.type)) {
    for (const k of ["message", "content", "text"]) {
      if (typeof obj[k] === "string" && obj[k]) parts.push(obj[k] as string);
    }
  }
  return parts.join(" ");
}

/** 逐行增量解析 transcript.jsonl 文本片段并累加至目标状态对象 */
function consumeJsonlChunk(
  text: string,
  fallbackIso: string,
  state: ParsedTranscriptJsonl,
  startLineIndex: number,
): number {
  const lines = text.split("\n");
  for (let idx = 0; idx < lines.length; idx++) {
    const i = startLineIndex + idx;
    const line = lines[idx].trim();
    if (!line) continue;
    if (
      line.length > 1024 &&
      !line.includes('"PLANNER_RESPONSE"') &&
      !line.includes('"USER_INPUT"') &&
      !QUOTA_EXHAUSTED_RE.test(line)
    ) {
      const head = line.slice(0, 512);
      const sm = head.match(STEP_IDX_RE) ?? line.slice(-256).match(STEP_IDX_RE);
      const stepIndex = sm ? Number(sm[1]) : i;
      if (stepIndex > state.maxStepIndex) state.maxStepIndex = stepIndex;
      const tm = head.match(CREATED_AT_RE) ?? line.slice(-256).match(CREATED_AT_RE);
      if (tm) {
        const ts = normalizeIsoTime(tm[1], "");
        if (ts && (!state.earliestAt || ts < state.earliestAt)) state.earliestAt = ts;
        if (ts && (!state.latestAt || ts > state.latestAt)) state.latestAt = ts;
      }
      continue;
    }
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      const stepIndex = typeof obj.step_index === "number" ? obj.step_index : typeof obj.stepIndex === "number" ? obj.stepIndex : i;
      if (stepIndex > state.maxStepIndex) state.maxStepIndex = stepIndex;
      const ts = normalizeIsoTime(obj.created_at ?? obj.timestamp, "");
      if (ts && (!state.earliestAt || ts < state.earliestAt)) state.earliestAt = ts;
      if (ts && (!state.latestAt || ts > state.latestAt)) state.latestAt = ts;

      if (obj.type === "USER_INPUT") {
        const content = typeof obj.content === "string" ? obj.content : "";
        const sm = content.match(/changed setting `Model Selection` from .*? to ([^\n<>]+?)(?:\.\s|\.$|<|\n|$)/);
        if (sm) state.activeModelFromSettings = sm[1].trim().replace(/\.+$/, "").trim();
        if (!state.firstPromptPreview && content) {
          const innerReq = content.match(/<user_request>([\s\S]*?)<\/user_request>/);
          const outerReq = !innerReq ? content.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i) : null;
          const cleaned = (innerReq ? innerReq[1] : outerReq ? outerReq[1] : content)
            .replace(/<t3_code_instructions>[\s\S]*?<\/t3_code_instructions>/gi, "")
            .replace(/<runtime_info>[\s\S]*?<\/runtime_info>/gi, "");
          const preview = cleaned.replace(/\s+/g, " ").trim();
          if (preview) state.firstPromptPreview = preview.slice(0, 140);
        }
      } else {
        if (obj.type === "PLANNER_RESPONSE") {
          const calls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
          const toolNames = calls.map((t) => (t && typeof (t as { name?: unknown }).name === "string" ? (t as { name: string }).name : "")).filter(Boolean);
          const hasInputTokens = obj.input_tokens !== undefined && obj.input_tokens !== null;
          const hasCacheReadTokens = obj.cache_read_tokens !== undefined && obj.cache_read_tokens !== null;
          const hasOutputTokens = obj.output_tokens !== undefined && obj.output_tokens !== null;
          state.steps.push({
            stepIndex, timestamp: ts || fallbackIso,
            inputTokens: Math.max(0, Number(obj.input_tokens ?? 0)),
            cacheReadTokens: Math.max(0, Number(obj.cache_read_tokens ?? 0)),
            outputTokens: Math.max(0, Number(obj.output_tokens ?? 0)),
            hasInputTokens, hasCacheReadTokens, hasOutputTokens,
            inferredModelName: state.activeModelFromSettings, toolNames,
          });
        }
        const errText = extractErrorTextFromJsonlObj(obj);
        const exhausted = errText ? detectAntigravityQuotaExhaustion(errText) : null;
        if (exhausted) {
          if (!state.quotaExhausted) state.quotaExhausted = [];
          state.quotaExhausted.push({
            timestamp: ts || fallbackIso,
            modelHint: typeof obj.model === "string" && obj.model ? obj.model : state.activeModelFromSettings,
            ...(exhausted.resetTime ? { resetTime: exhausted.resetTime } : {}),
            message: exhausted.message,
          });
        }
      }
    } catch { /* 忽略损坏行 */ }
  }
  return startLineIndex + lines.length;
}

/** 增量解析 transcript.jsonl：同 inode 追加写仅读新增字节，文件截断或替换自动回退全量解析。 */
export function parseTranscriptJsonlIncremental(
  jsonlPath: string,
  fallbackIso: string,
  prevTail?: JsonlTailState | null,
): { result: ParsedTranscriptJsonl; tail: JsonlTailState | null } {
  let st: fs.Stats;
  try {
    st = fs.statSync(jsonlPath);
  } catch {
    return {
      result: { steps: [], firstPromptPreview: "", activeModelFromSettings: "", maxStepIndex: -1, earliestAt: "", latestAt: "" },
      tail: null,
    };
  }
  if (prevTail && prevTail.ino === st.ino && prevTail.fileSize === st.size && prevTail.mtimeMs === st.mtimeMs && st.size === prevTail.byteOffset) {
    return { result: prevTail, tail: prevTail };
  }

  let canAppend = Boolean(
    prevTail &&
    prevTail.ino === st.ino &&
    st.size >= prevTail.fileSize &&
    st.size >= prevTail.byteOffset &&
    prevTail.byteOffset > 0,
  );
  const fd = fs.openSync(jsonlPath, "r");
  try {
    if (canAppend && prevTail && prevTail.tailEdge.length > 0) {
      const checkBuf = Buffer.allocUnsafe(prevTail.tailEdge.length);
      const n = fs.readSync(fd, checkBuf, 0, checkBuf.length, prevTail.byteOffset - checkBuf.length);
      if (n !== checkBuf.length || !checkBuf.equals(prevTail.tailEdge)) {
        canAppend = false;
      }
    }

    const startOffset = canAppend && prevTail ? prevTail.byteOffset : 0;
    const tail: JsonlTailState = canAppend && prevTail
      ? {
          ino: st.ino,
          mtimeMs: st.mtimeMs,
          fileSize: st.size,
          byteOffset: prevTail.byteOffset,
          tailEdge: prevTail.tailEdge,
          lineIndex: prevTail.lineIndex,
          steps: prevTail.steps,
          firstPromptPreview: prevTail.firstPromptPreview,
          activeModelFromSettings: prevTail.activeModelFromSettings,
          maxStepIndex: prevTail.maxStepIndex,
          earliestAt: prevTail.earliestAt,
          latestAt: prevTail.latestAt,
          ...(prevTail.quotaExhausted ? { quotaExhausted: prevTail.quotaExhausted } : {}),
        }
      : {
          ino: st.ino,
          mtimeMs: st.mtimeMs,
          fileSize: st.size,
          byteOffset: 0,
          tailEdge: Buffer.alloc(0),
          lineIndex: 0,
          steps: [],
          firstPromptPreview: "",
          activeModelFromSettings: "",
          maxStepIndex: -1,
          earliestAt: "",
          latestAt: "",
        };

    const deltaBytes = st.size - startOffset;
    if (deltaBytes <= 0) return { result: tail, tail };

    const buf = Buffer.allocUnsafe(deltaBytes);
    let bytesRead = 0;
    while (bytesRead < deltaBytes) {
      const n = fs.readSync(fd, buf, bytesRead, deltaBytes - bytesRead, startOffset + bytesRead);
      if (n <= 0) break;
      bytesRead += n;
    }
    if (bytesRead === 0) return { result: tail, tail };

    const chunk = buf.subarray(0, bytesRead);
    const lastNl = chunk.lastIndexOf(0x0a);
    if (lastNl >= 0) {
      const completeText = chunk.subarray(0, lastNl).toString("utf8");
      tail.lineIndex = consumeJsonlChunk(completeText, fallbackIso, tail, tail.lineIndex);
      tail.byteOffset = startOffset + lastNl + 1;
      const edgeLen = Math.min(64, tail.byteOffset);
      if (lastNl + 1 >= edgeLen) {
        tail.tailEdge = Buffer.from(chunk.subarray(lastNl + 1 - edgeLen, lastNl + 1));
      } else {
        const edgeBuf = Buffer.allocUnsafe(edgeLen);
        const en = fs.readSync(fd, edgeBuf, 0, edgeLen, tail.byteOffset - edgeLen);
        tail.tailEdge = en === edgeLen ? edgeBuf : Buffer.alloc(0);
      }
    }
    if (lastNl + 1 < bytesRead) {
      // 末尾无换行符的未封口行仅合并进当前快照，不推进 tail.byteOffset，待下次写满换行后再固化
      const trailingText = chunk.subarray(lastNl + 1).toString("utf8");
      const snap: ParsedTranscriptJsonl = {
        steps: [...tail.steps],
        firstPromptPreview: tail.firstPromptPreview,
        activeModelFromSettings: tail.activeModelFromSettings,
        maxStepIndex: tail.maxStepIndex,
        earliestAt: tail.earliestAt,
        latestAt: tail.latestAt,
        ...(tail.quotaExhausted ? { quotaExhausted: [...tail.quotaExhausted] } : {}),
      };
      consumeJsonlChunk(trailingText, fallbackIso, snap, tail.lineIndex);
      return { result: snap, tail };
    }
    return { result: tail, tail };
  } finally {
    fs.closeSync(fd);
  }
}

/** 解析 transcript.jsonl 实时流日志，提取提示词摘要、模型切换记录与单步响应。 */
export function parseTranscriptJsonl(jsonlPath: string, fallbackIso: string): ParsedTranscriptJsonl {
  return parseTranscriptJsonlIncremental(jsonlPath, fallbackIso, null).result;
}

function buildStepRecord(
  partial: Omit<StepUsageRecord, "callIndex" | "totalTokens" | "estimatedCostUsd" | "cacheSavedUsd">,
  rates: ModelPriceRate[],
): StepUsageRecord {
  const promptTokens = partial.inputTokens + partial.cacheReadTokens, totalTokens = promptTokens + partial.outputTokens;
  const rate = matchModelRate(partial.modelName, partial.modelId, rates);
  const { estimatedCostUsd, cacheSavedUsd } = calculateStepCost(partial.inputTokens, partial.cacheReadTokens, partial.outputTokens, rate);
  return { ...partial, callIndex: 0, totalTokens, contextUsed: promptTokens > 0 ? promptTokens : partial.contextUsed > 0 ? partial.contextUsed : totalTokens, estimatedCostUsd, cacheSavedUsd };
}

/** 零重复融合 gen_metadata 与 transcript.jsonl 步骤记录。 */
export function mergeHybridSteps(dbMetas: ParsedGenMetadata[], jsonlSteps: JsonlStepItem[], fallbackTime: string, rates: ModelPriceRate[]): StepUsageRecord[] {
  const activeDbMetas = dbMetas.filter((m) => m.inputTokens + m.cacheReadTokens + m.outputTokens > 0);
  const usedDb = new Set<number>();
  const jsonlToDb = new Map<number, number>();
  const dbIdxByStep = new Map<number, number[]>();
  for (let d = 0; d < activeDbMetas.length; d++) {
    const lsi = activeDbMetas[d].lastStepIndex;
    if (lsi !== null) {
      const key = lsi + 1;
      const bucket = dbIdxByStep.get(key);
      if (bucket) bucket.push(d);
      else dbIdxByStep.set(key, [d]);
    }
  }
  for (let j = 0; j < jsonlSteps.length; j++) {
    const bucket = dbIdxByStep.get(jsonlSteps[j].stepIndex);
    if (!bucket) continue;
    for (const d of bucket) {
      if (!usedDb.has(d)) {
        usedDb.add(d);
        jsonlToDb.set(j, d);
        break;
      }
    }
  }
  let cursor = 0;
  for (let j = 0; j < jsonlSteps.length; j++) {
    if (jsonlToDb.has(j)) continue;
    if (j < activeDbMetas.length && !usedDb.has(j) && activeDbMetas[j].lastStepIndex === null) {
      usedDb.add(j); jsonlToDb.set(j, j); continue;
    }
    while (cursor < activeDbMetas.length && (usedDb.has(cursor) || activeDbMetas[cursor].lastStepIndex !== null)) cursor++;
    if (cursor < activeDbMetas.length) { usedDb.add(cursor); jsonlToDb.set(j, cursor++); }
  }

  const steps: StepUsageRecord[] = [];
  let lastModelName = "", lastModelId = "";
  for (let j = 0; j < jsonlSteps.length; j++) {
    const js = jsonlSteps[j], dbIdx = jsonlToDb.get(j);
    if (dbIdx !== undefined) {
      const dm = activeDbMetas[dbIdx];
      const modelId = dm.modelId || lastModelId || "unknown";
      const modelName = dm.modelName || js.inferredModelName || dm.modelId || lastModelName || "Unknown Model";
      if (modelName !== "Unknown Model") lastModelName = modelName;
      if (dm.modelId) lastModelId = dm.modelId;
      const inputTokens = js.hasInputTokens ? js.inputTokens : dm.inputTokens;
      const cacheReadTokens = js.hasCacheReadTokens ? js.cacheReadTokens : dm.cacheReadTokens;
      const outputTokens = js.hasOutputTokens ? js.outputTokens : dm.outputTokens;
      const responseTokens = dm.responseTokens > 0 || dm.thinkingTokens > 0 ? dm.responseTokens : outputTokens;
      steps.push(buildStepRecord({
        stepIndex: js.stepIndex, timestamp: js.timestamp || fallbackTime, modelId, modelName,
        inputTokens, cacheReadTokens,
        outputTokens, thinkingTokens: dm.thinkingTokens, responseTokens, contextUsed: dm.contextUsed,
        contextLimit: dm.contextLimit, latencyMs: dm.latencyMs, ttftMs: dm.ttftMs, toolNames: js.toolNames, dataSource: "hybrid",
      }, rates));
    } else {
      const modelName = js.inferredModelName || lastModelName || "Unknown Model";
      if (modelName !== "Unknown Model") lastModelName = modelName;
      const modelId = js.inferredModelName ? "unknown" : lastModelId || "unknown";
      steps.push(buildStepRecord({
        stepIndex: js.stepIndex, timestamp: js.timestamp || fallbackTime, modelId, modelName,
        inputTokens: js.inputTokens, cacheReadTokens: js.cacheReadTokens, outputTokens: js.outputTokens,
        thinkingTokens: 0, responseTokens: js.outputTokens, contextUsed: 0, contextLimit: 0,
        latencyMs: 0, ttftMs: 0, toolNames: js.toolNames, dataSource: "jsonl",
      }, rates));
    }
  }

  for (let d = 0; d < activeDbMetas.length; d++) {
    if (usedDb.has(d)) continue;
    const dm = activeDbMetas[d];
    steps.push(buildStepRecord({
      stepIndex: dm.lastStepIndex !== null ? dm.lastStepIndex + 1 : d, timestamp: fallbackTime,
      modelId: dm.modelId || "unknown", modelName: dm.modelName || dm.modelId || "Unknown Model",
      inputTokens: dm.inputTokens, cacheReadTokens: dm.cacheReadTokens, outputTokens: dm.outputTokens,
      thinkingTokens: dm.thinkingTokens, responseTokens: dm.responseTokens, contextUsed: dm.contextUsed,
      contextLimit: dm.contextLimit, latencyMs: dm.latencyMs, ttftMs: dm.ttftMs, toolNames: [], dataSource: "db",
    }, rates));
  }
  steps.sort((a, b) => a.stepIndex - b.stepIndex);
  steps.forEach((s, idx) => { s.callIndex = idx; });
  return steps;
}
