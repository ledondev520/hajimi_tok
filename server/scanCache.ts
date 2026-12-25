/**
 * Input: node:crypto、node:fs、node:path、node:zlib 与 ../src/types/telemetry 类型契约。
 * Output: 导出 resolveScanCachePath、resolveArchiveHistoryPath、loadArchiveHistory、saveArchiveHistory、computePricingSig、internStepRecords 与 createPersistentScanCache，提供带 schema/费率指纹校验、字符串驻留瘦身、已删会话永久历史归档与流式紧凑 NDJSON 落盘的扫描缓存持久化能力。
 * Pos: 服务端本地扫描索引持久化层，将 150+ 会话库与轨迹解析结果以紧凑元组 NDJSON+gzip 缓存至 ~/.hamiji-sta/scan-cache/*.json.gz，显著压低常驻 RSS 内存并消除大对象序列化主线程抖动。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import type { ConversationDetail, ModelPriceRate, StepUsageRecord } from "../src/types/telemetry";

export interface PersistedScanEntry {
  fingerprint: string; // 多源文件 mtimeMs:size:ino 与元数据组合指纹
  detail: ConversationDetail; // 已构建的会话详情快照
  readMode: "wal-readonly" | "immutable-fallback" | "none"; // 最近一次 SQLite 读取模式
}

interface PersistedNdjsonHeader {
  v: 2;
  codeSig: string;
  pricingSig: string;
  dataDir: string;
  strs: string[];
}

type CompactStepTuple = [
  number, string, number, number,
  number, number, number, number, number,
  number, number, number, number,
  number[], number, number,
  number, number, number,
];

export interface PersistentScanCache {
  load(): Map<string, PersistedScanEntry>;
  scheduleSave(entries: Map<string, PersistedScanEntry>, immediate?: boolean): void;
  flushSync(): void;
}

const SAVE_DEBOUNCE_MS = 8000; // 常驻增量更新防抖延迟（8s），避免 Swarm 高频写入时反复写盘
const PARSER_FILES = [
  "scanner.ts",
  "scannerParsers.ts",
  "piScanner.ts",
  "protobuf.ts",
  "workspaceNormalize.ts",
  "t3Threads.ts",
  "pricing.ts",
  "scanCache.ts",
] as const;

// 跨会话共享低基数字符串（modelId/modelName/dataSource/toolName）与不可变 toolNames 数组，消除数万条 step 重复堆分配
const EMPTY_TOOLS: readonly string[] = Object.freeze([]);
const sharedStrPool = new Map<string, string>();
const sharedToolArrPool = new Map<string, readonly string[]>();

function internStr(value: string): string {
  const s = value || "";
  if (sharedStrPool.size > 4096) return s;
  let hit = sharedStrPool.get(s);
  if (hit === undefined) {
    sharedStrPool.set(s, s);
    hit = s;
  }
  return hit;
}

function internTools(raw: readonly string[] | undefined): string[] {
  if (!Array.isArray(raw) || raw.length === 0) return EMPTY_TOOLS as string[];
  const key = raw.join("\0");
  let hit = sharedToolArrPool.get(key);
  if (!hit) {
    hit = Object.freeze(raw.map(internStr));
    if (sharedToolArrPool.size < 4096) sharedToolArrPool.set(key, hit);
  }
  return hit as string[];
}

/** 原地驻留单会话全部推理步的重复字符串与工具数组，将 8 万+ step 堆占用从 ~114MB 压至 ~25MB（零数据损失） */
export function internStepRecords(steps: StepUsageRecord[]): StepUsageRecord[] {
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    s.modelId = internStr(s.modelId);
    s.modelName = internStr(s.modelName);
    s.dataSource = internStr(s.dataSource) as StepUsageRecord["dataSource"];
    s.toolNames = internTools(s.toolNames);
  }
  return steps;
}

/** 自动汇总解析链路源码指纹，迭代改任何解析逻辑时自动失效旧缓存，零手工维护版本号 */
function computeParserCodeSig(): string {
  const serverDir = path.resolve(import.meta.dirname, "..", "server");
  const parts = PARSER_FILES.map((name) => {
    try {
      const st = fs.statSync(path.join(serverDir, name));
      return `${name}:${st.mtimeMs}:${st.size}`;
    } catch {
      return `${name}:0`;
    }
  });
  return crypto.createHash("sha1").update(parts.join("|")).digest("hex").slice(0, 16);
}

const pendingExitFlushers = new Set<() => void>();
let exitHookRegistered = false;

function registerBeforeExitFlush(flusher: () => void): void {
  pendingExitFlushers.add(flusher);
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.on("beforeExit", () => {
    for (const fn of [...pendingExitFlushers]) {
      try {
        fn();
      } catch {
        /* 退出前缓存落盘失败静默忽略 */
      }
    }
  });
}

/** 计算模型单价表指纹，单价升级时自动失效旧扫描缓存 */
export function computePricingSig(rates: ModelPriceRate[]): string {
  return crypto.createHash("sha1").update(JSON.stringify(rates)).digest("hex").slice(0, 16);
}

/** 根据状态根目录与数据目录生成独立缓存文件路径（.json.gz） */
export function resolveScanCachePath(stateRootDir: string, dataDir: string): string {
  const hash = crypto.createHash("sha1").update(path.resolve(dataDir)).digest("hex").slice(0, 12);
  return path.join(stateRootDir, "scan-cache", `${hash}.json.gz`);
}

/** 伴随扫描缓存的永久已删会话历史账本路径（不受 codeSig/pricingSig 升级失效影响） */
export function resolveArchiveHistoryPath(cachePath: string): string {
  return cachePath.endsWith(".json.gz") ? `${cachePath.slice(0, -8)}.archive.json.gz` : `${cachePath}.archive.json.gz`;
}

/** 读取已删会话的永久紧凑历史账本（缺失或损坏时静默返回空 Map） */
export function loadArchiveHistory(archivePath: string): Map<string, ConversationDetail> {
  const out = new Map<string, ConversationDetail>();
  if (!archivePath || !fs.existsSync(archivePath)) return out;
  try {
    const raw = fs.readFileSync(archivePath);
    const buf = raw[0] === 0x1f && raw[1] === 0x8b ? zlib.gunzipSync(raw) : raw;
    let pos = 0;
    let nl = buf.indexOf(10, pos);
    if (nl < 0) nl = buf.length;
    const header = JSON.parse(buf.toString("utf8", pos, nl)) as { v?: number; strs?: string[] };
    pos = nl + 1;
    if (header.v !== 2 || !Array.isArray(header.strs)) return out;
    const strs = header.strs.map(internStr);
    while (pos < buf.length) {
      nl = buf.indexOf(10, pos);
      if (nl < 0) nl = buf.length;
      if (nl > pos) {
        const tuple = JSON.parse(buf.toString("utf8", pos, nl)) as [string, string, string, Omit<ConversationDetail, "steps">, CompactStepTuple[]];
        if (Array.isArray(tuple) && typeof tuple[0] === "string" && tuple[3] && Array.isArray(tuple[4])) {
          const detail: ConversationDetail = { ...tuple[3], archived: true, steps: internStepRecords(decodeCompactSteps(tuple[4], strs)) };
          out.set(tuple[0], detail);
        }
      }
      pos = nl + 1;
    }
  } catch {
    out.clear();
  }
  return out;
}

/** 将已删会话历史账本以紧凑 NDJSON+gzip 原子落盘（保留历史累计，不受后续磁盘清理影响） */
export function saveArchiveHistory(archivePath: string, dataDir: string, entries: Map<string, ConversationDetail>): void {
  if (!archivePath || entries.size === 0) return;
  try {
    const wrapped = new Map<string, PersistedScanEntry>();
    for (const [id, detail] of entries.entries()) {
      wrapped.set(id, { fingerprint: "archived", readMode: "none", detail });
    }
    writeAtomicSync(archivePath, serializeCompactSync(path.resolve(dataDir), "archive", "archive", wrapped));
  } catch {
    /* 磁盘不可写时静默忽略 */
  }
}

function buildStringTable(entries: Map<string, PersistedScanEntry>): { strs: string[]; idOf: (s: string) => number } {
  const strs: string[] = [];
  const idx = new Map<string, number>();
  const idOf = (raw: string): number => {
    const s = raw || "";
    let i = idx.get(s);
    if (i === undefined) {
      i = strs.length;
      idx.set(s, i);
      strs.push(s);
    }
    return i;
  };
  for (const v of entries.values()) {
    for (const s of v.detail.steps || []) {
      idOf(s.modelId);
      idOf(s.modelName);
      idOf(s.dataSource);
      for (const t of s.toolNames || []) idOf(t);
    }
  }
  return { strs, idOf };
}

function encodeEntryLine(id: string, entry: PersistedScanEntry, idOf: (s: string) => number): string {
  const { steps, ...rest } = entry.detail;
  const compactSteps: CompactStepTuple[] = (steps || []).map((s) => [
    s.stepIndex, s.timestamp, idOf(s.modelId), idOf(s.modelName),
    s.inputTokens, s.cacheReadTokens, s.outputTokens, s.thinkingTokens, s.responseTokens,
    s.contextUsed, s.contextLimit, s.latencyMs, s.ttftMs,
    (s.toolNames || []).map(idOf), idOf(s.dataSource), s.callIndex,
    s.totalTokens, s.estimatedCostUsd, s.cacheSavedUsd,
  ]);
  return `${JSON.stringify([id, entry.fingerprint, entry.readMode, rest, compactSteps])}\n`;
}

function decodeCompactSteps(rawSteps: CompactStepTuple[], strs: string[]): StepUsageRecord[] {
  const out = new Array<StepUsageRecord>(rawSteps.length);
  for (let i = 0; i < rawSteps.length; i++) {
    const t = rawSteps[i];
    const tn = t[13];
    const tools = tn.length === 0 ? (EMPTY_TOOLS as string[]) : internTools(tn.map((x) => strs[x] || ""));
    out[i] = {
      stepIndex: t[0], timestamp: t[1], modelId: strs[t[2]] || "", modelName: strs[t[3]] || "",
      inputTokens: t[4], cacheReadTokens: t[5], outputTokens: t[6], thinkingTokens: t[7], responseTokens: t[8],
      contextUsed: t[9], contextLimit: t[10], latencyMs: t[11], ttftMs: t[12],
      toolNames: tools, dataSource: (strs[t[14]] || "hybrid") as StepUsageRecord["dataSource"], callIndex: t[15],
      totalTokens: t[16], estimatedCostUsd: t[17], cacheSavedUsd: t[18],
    };
  }
  return out;
}

function writeAtomicSync(targetPath: string, buf: Buffer): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, buf, { mode: 0o600 });
    fs.renameSync(tmpPath, targetPath);
  } catch {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
  }
}

function serializeCompactSync(
  resolvedDir: string,
  codeSig: string,
  pricingSig: string,
  entries: Map<string, PersistedScanEntry>
): Buffer {
  const { strs, idOf } = buildStringTable(entries);
  const header: PersistedNdjsonHeader = { v: 2, codeSig, pricingSig, dataDir: resolvedDir, strs };
  const chunks: Buffer[] = [Buffer.from(`${JSON.stringify(header)}\n`, "utf8")];
  for (const [id, entry] of entries.entries()) {
    chunks.push(Buffer.from(encodeEntryLine(id, entry, idOf), "utf8"));
  }
  return zlib.gzipSync(Buffer.concat(chunks), { level: 1 });
}

/** 流式逐条序列化并压缩写入临时文件后原子替换，避免一次性拼接数十 MB 巨型字符串阻塞事件循环与抬高 RSS */
async function writeCompactStreamAsync(
  targetPath: string,
  resolvedDir: string,
  codeSig: string,
  pricingSig: string,
  entries: Map<string, PersistedScanEntry>
): Promise<void> {
  const dir = path.dirname(targetPath);
  await fs.promises.mkdir(dir, { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  const { strs, idOf } = buildStringTable(entries);
  const header: PersistedNdjsonHeader = { v: 2, codeSig, pricingSig, dataDir: resolvedDir, strs };
  const gzip = zlib.createGzip({ level: 1 });
  const fileStream = fs.createWriteStream(tmpPath, { mode: 0o600 });
  const done = new Promise<void>((resolve, reject) => {
    gzip.on("error", reject);
    fileStream.on("error", reject);
    fileStream.on("finish", resolve);
  });
  gzip.pipe(fileStream);
  try {
    gzip.write(`${JSON.stringify(header)}\n`);
    let count = 0;
    for (const [id, entry] of entries.entries()) {
      const ok = gzip.write(encodeEntryLine(id, entry, idOf));
      count++;
      if (!ok) {
        await new Promise<void>((r) => gzip.once("drain", r));
      } else if (count % 40 === 0) {
        await new Promise<void>((r) => setImmediate(r));
      }
    }
    gzip.end();
    await done;
    await fs.promises.rename(tmpPath, targetPath);
  } catch (err) {
    try { gzip.destroy(); fileStream.destroy(); } catch { /* ignore */ }
    try { await fs.promises.unlink(tmpPath); } catch { /* ignore */ }
    throw err;
  }
}

/**
 * 职责：为单个扫描目录创建带 schema/费率校验与原子写入的持久化磁盘扫描缓存。
 * 思路：1) 首次扫描逐行流式解析紧凑 NDJSON+gzip 填充驻留内存指纹缓存；2) 首次建档同步落盘，日常增量走分片流式异步防抖落盘（零巨型字符串、HTTP 零阻塞），CLI 进程在 beforeExit 自动同步落盘。
 */
export function createPersistentScanCache(
  cachePath: string,
  dataDir: string,
  rates: ModelPriceRate[]
): PersistentScanCache {
  const resolvedDir = path.resolve(dataDir);
  const codeSig = computeParserCodeSig();
  const pricingSig = computePricingSig(rates);
  let pendingSnapshot: Map<string, PersistedScanEntry> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let asyncSaving = false;

  const drainAsyncSave = () => {
    if (asyncSaving || !pendingSnapshot) return;
    const snap = pendingSnapshot;
    pendingSnapshot = null;
    pendingExitFlushers.delete(flushSync);
    asyncSaving = true;
    void (async () => {
      try {
        await writeCompactStreamAsync(cachePath, resolvedDir, codeSig, pricingSig, snap);
      } catch {
        /* 后台落盘失败静默忽略，下次增量扫描自动重试 */
      } finally {
        asyncSaving = false;
        if (pendingSnapshot && !timer) {
          timer = setTimeout(() => {
            timer = null;
            drainAsyncSave();
          }, SAVE_DEBOUNCE_MS);
          timer.unref();
        }
      }
    })();
  };

  const flushSync = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (!pendingSnapshot) return;
    const snap = pendingSnapshot;
    pendingSnapshot = null;
    pendingExitFlushers.delete(flushSync);
    try {
      writeAtomicSync(cachePath, serializeCompactSync(resolvedDir, codeSig, pricingSig, snap));
    } catch {
      /* 磁盘不可写时静默降级为纯内存缓存 */
    }
  };

  return {
    load(): Map<string, PersistedScanEntry> {
      const out = new Map<string, PersistedScanEntry>();
      if (process.env.AGY_DISABLE_SCAN_CACHE === "1" || !fs.existsSync(cachePath)) {
        return out;
      }
      try {
        const raw = fs.readFileSync(cachePath);
        const buf = raw[0] === 0x1f && raw[1] === 0x8b ? zlib.gunzipSync(raw) : raw;
        let pos = 0;
        let nl = buf.indexOf(10, pos);
        if (nl < 0) nl = buf.length;
        const headerLine = buf.toString("utf8", pos, nl);
        pos = nl + 1;
        if (!headerLine) return out;
        const header = JSON.parse(headerLine) as Partial<PersistedNdjsonHeader>;
        if (
          header.v !== 2 ||
          header.codeSig !== codeSig ||
          header.pricingSig !== pricingSig ||
          header.dataDir !== resolvedDir ||
          !Array.isArray(header.strs)
        ) {
          return out;
        }
        const strs = header.strs.map(internStr);
        while (pos < buf.length) {
          nl = buf.indexOf(10, pos);
          if (nl < 0) nl = buf.length;
          if (nl > pos) {
            const tuple = JSON.parse(buf.toString("utf8", pos, nl)) as [
              string,
              string,
              PersistedScanEntry["readMode"],
              Omit<ConversationDetail, "steps">,
              CompactStepTuple[],
            ];
            if (Array.isArray(tuple) && typeof tuple[0] === "string" && typeof tuple[1] === "string" && tuple[3] && Array.isArray(tuple[4])) {
              const detail: ConversationDetail = { ...tuple[3], steps: decodeCompactSteps(tuple[4], strs) };
              out.set(tuple[0], { fingerprint: tuple[1], readMode: tuple[2] || "none", detail });
            }
          }
          pos = nl + 1;
        }
      } catch {
        /* 缓存损坏或旧版格式不兼容时静默回退全量扫描并自动重建 v2 缓存 */
        out.clear();
      }
      return out;
    },

    scheduleSave(entries: Map<string, PersistedScanEntry>, immediate = false): void {
      if (process.env.AGY_DISABLE_SCAN_CACHE === "1") return;
      pendingSnapshot = new Map(entries);
      if (immediate) {
        flushSync();
        return;
      }
      registerBeforeExitFlush(flushSync);
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        drainAsyncSave();
      }, SAVE_DEBOUNCE_MS);
      timer.unref();
    },

    flushSync,
  };
}
