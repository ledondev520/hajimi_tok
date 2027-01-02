/**
 * Input: node:crypto、node:fs、node:os、node:path、node:sqlite 与可选 ./scanner 只读快照兜底打开器。
 * Output: 导出 T3ThreadLink、T3ThreadIndex、resolveDefaultT3UserdataDir 与 createT3ThreadIndex，提供零拷贝优先、带指纹与短窗缓存的 T3 线程、标题、归档状态及 /btw（sideChat）与委派子线程父级归属索引。
 * Pos: 服务端 T3 Code 线程归并辅助层，将同一 T3 线程多次轮转会话与 T3 /btw 旁路/委派子线程归属到对应主会话，还原正式中文标题并同步归档/删除状态。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface T3ThreadLink {
  t3ThreadId: string; // 脱敏短哈希后的归属主线程分组键（/btw 与委派子线程统一指向根主线程）
  t3ThreadTitle: string; // T3 侧正式线程标题（若有效）
  t3Archived: boolean; // T3 侧是否已归档或删除（archived_at / deleted_at 非空）
  parentConversationId?: string; // 若为 T3 /btw（sideChat）或委派子线程，指向父线程底层 Antigravity 会话 ID
  parentRole?: "btw" | "subagent"; // T3 侧子线程角色标识（sideChat -> "btw"，delegated -> "subagent"）
}

type SqliteOpener = (dbPath: string) => {
  db: { prepare(sql: string): { all(): unknown[] }; close(): void };
  cleanup: () => void;
};

export interface T3ThreadIndex {
  load(forceRefresh?: boolean): Map<string, T3ThreadLink>;
}

const PLACEHOLDER_TITLES = new Set(["deleted thread", "new thread", "untitled"]);
const NATIVE_THREAD_ID_RE = /native-thread:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const PROVIDER_DRIVER_RE = /^provider-thread:provider:([^:]+):/i;
const FORK_RUN_ORDINAL_RE = /:ordinal:(\d+)$/;
const MAX_SNAPSHOT_COPY_BYTES = 32 * 1024 * 1024; // 仅对 <=32MB 的小型无 -shm WAL 库回退临时拷贝，避免复制数百 MB statev2.sqlite 阻塞事件循环
const _envWalDedup = Number(process.env.MITOK_WAL_DEDUP_MS);
const WAL_CHURN_DEDUP_MS = Number.isFinite(_envWalDedup) && _envWalDedup >= 500 ? _envWalDedup : 2500; // 同一次多源扫描突发内复用刚加载的索引（可经 MITOK_WAL_DEDUP_MS 调大）

interface ParsedThreadMeta {
  threadId: string;
  title: string;
  archived: boolean;
  activeProviderThreadId: string;
  parentThreadId: string;
  parentRole?: "btw" | "subagent";
  forkOrdinal: number | null;
}

interface ProviderRunEntry {
  providerThreadId: string;
  nativeId: string;
  firstRunOrdinal: number | null;
  lastRunOrdinal: number | null;
  updatedAt: string;
}

function listTableColumns(
  db: { prepare(sql: string): { all(): unknown[] } },
  tableName: string
): Set<string> {
  const cols = new Set<string>();
  try {
    const colRows = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name?: string | null }>;
    for (const c of colRows) {
      if (typeof c.name === "string" && c.name) cols.add(c.name.toLowerCase());
    }
  } catch {
    /* 忽略旧版库或受限连接上的列探测失败 */
  }
  return cols;
}

function toFiniteOrd(raw: unknown): number | null {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : null;
}

function isAntigravityDriver(driver: string): boolean {
  return !driver || driver.toLowerCase() === "antigravity";
}

/** 为 T3 /btw 或委派子线程解析父线程对应的 Antigravity 底层会话 ID（优先命中 fork 轮次区间，其次最近前序轮次、活跃会话与最新更新时间） */
function pickParentNativeId(
  runs: ProviderRunEntry[] | undefined,
  forkOrdinal: number | null,
  activeProviderThreadId: string
): string {
  if (!runs || runs.length === 0) return "";
  const compareRecent = (a: ProviderRunEntry, b: ProviderRunEntry) => {
    const ordDiff = (b.lastRunOrdinal ?? -1) - (a.lastRunOrdinal ?? -1);
    if (ordDiff !== 0) return ordDiff;
    return b.updatedAt.localeCompare(a.updatedAt);
  };
  if (forkOrdinal !== null) {
    const exact = runs
      .filter(
        (r) =>
          r.firstRunOrdinal !== null &&
          r.lastRunOrdinal !== null &&
          r.firstRunOrdinal <= forkOrdinal &&
          forkOrdinal <= r.lastRunOrdinal
      )
      .sort(compareRecent);
    if (exact.length > 0) return exact[0].nativeId;

    const preceding = runs
      .filter((r) => r.lastRunOrdinal !== null && r.lastRunOrdinal <= forkOrdinal)
      .sort(compareRecent);
    if (preceding.length > 0) return preceding[0].nativeId;
  }
  if (activeProviderThreadId) {
    const active = runs.find((r) => r.providerThreadId === activeProviderThreadId);
    if (active) return active.nativeId;
  }
  return runs.slice().sort(compareRecent)[0]?.nativeId || "";
}

/** 解析默认 T3 Code userdata 目录路径 */
export function resolveDefaultT3UserdataDir(): string {
  return process.env.T3_USERDATA_DIR || path.join(os.homedir(), ".t3", "userdata");
}

function getSig(filePath: string): string {
  try {
    const st = fs.statSync(filePath);
    return `${st.mtimeMs}:${st.size}:${st.ino}`;
  } catch {
    return "0:0:0";
  }
}

function getFileSize(filePath: string): number {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

function toOpaqueThreadKey(rawThreadId: string): string {
  return `t3-${crypto.createHash("sha256").update(rawThreadId).digest("hex").slice(0, 12)}`;
}

function sanitizeTitle(raw: unknown): string {
  const title = typeof raw === "string" ? raw.trim() : "";
  if (!title || PLACEHOLDER_TITLES.has(title.toLowerCase())) return "";
  return title;
}

/**
 * 职责：优先以零拷贝只读模式打开大型 statev2.sqlite（无活跃 WAL 走 immutable=1；有活跃 WAL 且 -shm 已存在时直连 readOnly WAL 读取，不复制数百 MB 文件也不创建新文件）；仅对缺失 -shm 的小型 WAL 库回退临时快照拷贝。
 */
function openStateDbReadOnly(
  dbPath: string,
  fallbackOpenSqlite: SqliteOpener
): ReturnType<SqliteOpener> {
  const walSize = getFileSize(`${dbPath}-wal`);
  const hasShm = fs.existsSync(`${dbPath}-shm`);
  const dbSize = getFileSize(dbPath);
  const noop = () => undefined;

  if (walSize === 0) {
    const db = new DatabaseSync(`file:${dbPath}?immutable=1`, { readOnly: true });
    return { db, cleanup: noop };
  }

  if (hasShm) {
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      db.exec("PRAGMA busy_timeout = 200; PRAGMA query_only = ON;");
      return { db, cleanup: noop };
    } catch {
      try { db?.close(); } catch { /* ignore */ }
      if (dbSize <= MAX_SNAPSHOT_COPY_BYTES) {
        return fallbackOpenSqlite(dbPath);
      }
      const immutableDb = new DatabaseSync(`file:${dbPath}?immutable=1`, { readOnly: true });
      return { db: immutableDb, cleanup: noop };
    }
  }

  if (dbSize <= MAX_SNAPSHOT_COPY_BYTES) {
    return fallbackOpenSqlite(dbPath);
  }
  const db = new DatabaseSync(`file:${dbPath}?immutable=1`, { readOnly: true });
  return { db, cleanup: noop };
}

/**
 * 职责：创建带文件指纹与短窗复用缓存的 T3 statev2.sqlite 只读索引器，按底层 Antigravity conversationId 反查所属 T3 线程与正式标题。
 * 思路：1) 当 t3UserdataDir 为 null 或 statev2.sqlite 不存在时零开销返回空表；2) 指纹未变或刚完成加载时直接 O(1) 返回；3) 需要刷新时优先零拷贝只读查询，彻底消除数百 MB 临时复制卡顿。
 * 参数：openSqlite — 零写入只读快照兜底打开函数；t3UserdataDir — T3 userdata 目录（null 表示禁用，undefined 使用默认路径）。
 * 返回值：暴露 load(forceRefresh) 的 T3ThreadIndex 实例。
 */
export function createT3ThreadIndex(openSqlite: SqliteOpener, t3UserdataDir?: string | null): T3ThreadIndex {
  let lastSig = "";
  let lastLoadedAt = 0;
  let cachedMap = new Map<string, T3ThreadLink>();

  return {
    load(forceRefresh = false): Map<string, T3ThreadLink> {
      if (t3UserdataDir === null) return cachedMap;
      const baseDir = t3UserdataDir || resolveDefaultT3UserdataDir();
      const dbPath = path.join(baseDir, "statev2.sqlite");
      const sig = `${getSig(dbPath)}#${getSig(`${dbPath}-wal`)}`;
      if (sig === "0:0:0#0:0:0") {
        lastSig = "";
        lastLoadedAt = 0;
        cachedMap = new Map();
        return cachedMap;
      }
      const now = Date.now();
      if (!forceRefresh && (sig === lastSig || (lastLoadedAt > 0 && now - lastLoadedAt < WAL_CHURN_DEDUP_MS))) {
        return cachedMap;
      }

      let opened: ReturnType<SqliteOpener> | null = null;
      try {
        opened = openStateDbReadOnly(dbPath, openSqlite);
        const schedTitleByThread = new Map<string, string>();
        try {
          const schedRows = opened.db
            .prepare("SELECT thread_id, title FROM scheduled_tasks WHERE thread_id IS NOT NULL")
            .all() as Array<{ thread_id: string | null; title: string | null }>;
          for (const r of schedRows) {
            const title = sanitizeTitle(r.title);
            if (r.thread_id && title) schedTitleByThread.set(r.thread_id, title);
          }
        } catch {
          /* 旧版库无 scheduled_tasks 表时忽略 */
        }

        const threadCols = listTableColumns(opened.db, "orchestration_v2_projection_threads");
        const ptCols = listTableColumns(opened.db, "orchestration_v2_projection_provider_threads");

        const archivedExpr = threadCols.has("archived_at") ? "archived_at" : "NULL AS archived_at";
        const deletedExpr = threadCols.has("deleted_at") ? "deleted_at" : "NULL AS deleted_at";
        const activePtExpr = threadCols.has("active_provider_thread_id")
          ? "active_provider_thread_id"
          : "NULL AS active_provider_thread_id";
        const threadPayloadExpr = threadCols.has("payload_json") ? "payload_json" : "NULL AS payload_json";

        const threadMetaMap = new Map<string, ParsedThreadMeta>();
        try {
          const tRows = opened.db
            .prepare(`
              SELECT thread_id, title, ${archivedExpr}, ${deletedExpr}, ${activePtExpr}, ${threadPayloadExpr}
              FROM orchestration_v2_projection_threads
            `)
            .all() as Array<{
            thread_id: string | null;
            title: string | null;
            archived_at: string | null;
            deleted_at: string | null;
            active_provider_thread_id: string | null;
            payload_json: string | null;
          }>;
          for (const tr of tRows) {
            if (!tr.thread_id) continue;
            let parentThreadId = "";
            let parentRole: "btw" | "subagent" | undefined;
            let forkOrdinal: number | null = null;
            if (tr.payload_json) {
              try {
                const parsed = JSON.parse(tr.payload_json) as {
                  lineage?: { parentThreadId?: unknown; relationshipToParent?: unknown; sideChat?: unknown };
                  forkedFrom?: { type?: unknown; runId?: unknown };
                };
                const lineage = parsed?.lineage;
                if (lineage && typeof lineage.parentThreadId === "string" && lineage.parentThreadId.trim()) {
                  parentThreadId = lineage.parentThreadId.trim();
                  if (lineage.sideChat === true) {
                    parentRole = "btw";
                  } else if (lineage.relationshipToParent === "subagent") {
                    parentRole = "subagent";
                  }
                }
                if (parsed?.forkedFrom?.type === "run" && typeof parsed.forkedFrom.runId === "string") {
                  const fm = parsed.forkedFrom.runId.match(FORK_RUN_ORDINAL_RE);
                  if (fm) forkOrdinal = Number.parseInt(fm[1], 10);
                }
              } catch {
                /* 忽略异常线程 JSON */
              }
            }
            threadMetaMap.set(tr.thread_id, {
              threadId: tr.thread_id,
              title: sanitizeTitle(tr.title) || schedTitleByThread.get(tr.thread_id) || "",
              archived: Boolean(
                (typeof tr.archived_at === "string" && tr.archived_at.trim()) ||
                  (typeof tr.deleted_at === "string" && tr.deleted_at.trim())
              ),
              activeProviderThreadId: typeof tr.active_provider_thread_id === "string" ? tr.active_provider_thread_id : "",
              parentThreadId,
              parentRole,
              forkOrdinal,
            });
          }
        } catch {
          /* 无线程投影表时退化为空表 */
        }

        const ptDriverExpr = ptCols.has("driver") ? "driver" : "NULL AS driver";
        const ptFirstExpr = ptCols.has("first_run_ordinal") ? "first_run_ordinal" : "NULL AS first_run_ordinal";
        const ptLastExpr = ptCols.has("last_run_ordinal") ? "last_run_ordinal" : "NULL AS last_run_ordinal";
        const ptUpdatedExpr = ptCols.has("updated_at") ? "updated_at" : "NULL AS updated_at";
        const ptRows = opened.db
          .prepare(`
            SELECT provider_thread_id, thread_id, payload_json, ${ptDriverExpr}, ${ptFirstExpr}, ${ptLastExpr}, ${ptUpdatedExpr}
            FROM orchestration_v2_projection_provider_threads
          `)
          .all() as Array<{
          provider_thread_id: string | null;
          thread_id: string | null;
          payload_json: string | null;
          driver: string | null;
          first_run_ordinal: number | null;
          last_run_ordinal: number | null;
          updated_at: string | null;
        }>;

        const agyRunsByThread = new Map<string, ProviderRunEntry[]>();
        const parsedPts: Array<{ threadId: string; nativeId: string; isAgy: boolean }> = [];
        for (const r of ptRows) {
          if (!r.thread_id) continue;
          let nativeId = "";
          let driver = typeof r.driver === "string" ? r.driver.trim() : "";
          if (r.payload_json) {
            try {
              const parsed = JSON.parse(r.payload_json) as {
                driver?: unknown;
                nativeThreadRef?: { driver?: unknown; nativeId?: unknown };
              };
              if (typeof parsed?.nativeThreadRef?.nativeId === "string") {
                nativeId = parsed.nativeThreadRef.nativeId.trim();
              }
              if (!driver && typeof parsed?.driver === "string") driver = parsed.driver.trim();
              if (!driver && typeof parsed?.nativeThreadRef?.driver === "string") {
                driver = parsed.nativeThreadRef.driver.trim();
              }
            } catch {
              /* 忽略异常 JSON */
            }
          }
          if (!driver && r.provider_thread_id) {
            const dm = r.provider_thread_id.match(PROVIDER_DRIVER_RE);
            if (dm && dm[1]) driver = dm[1];
          }
          if (!nativeId && r.provider_thread_id) {
            const m = r.provider_thread_id.match(NATIVE_THREAD_ID_RE);
            if (m && m[1]) nativeId = m[1];
          }
          if (!nativeId) continue;
          const isAgy = isAntigravityDriver(driver);
          parsedPts.push({ threadId: r.thread_id, nativeId, isAgy });
          if (isAgy) {
            const list = agyRunsByThread.get(r.thread_id) ?? [];
            list.push({
              providerThreadId: r.provider_thread_id || "",
              nativeId,
              firstRunOrdinal: toFiniteOrd(r.first_run_ordinal),
              lastRunOrdinal: toFiniteOrd(r.last_run_ordinal),
              updatedAt: typeof r.updated_at === "string" ? r.updated_at : "",
            });
            agyRunsByThread.set(r.thread_id, list);
          }
        }

        const resolveLineageLink = (
          threadId: string,
          selfNativeId: string
        ): { rootThreadId: string; parentConversationId?: string; parentRole?: "btw" | "subagent"; ancestorArchived: boolean } => {
          const meta = threadMetaMap.get(threadId);
          if (!meta?.parentRole || !meta.parentThreadId) {
            return { rootThreadId: threadId, ancestorArchived: false };
          }
          let parentConversationId = "";
          let rootThreadId = threadId;
          let ancestorArchived = false;
          let curId = meta.parentThreadId;
          let curForkOrd = meta.forkOrdinal;
          const seen = new Set<string>([threadId]);
          while (curId && !seen.has(curId)) {
            seen.add(curId);
            const anc = threadMetaMap.get(curId);
            if (anc?.archived) ancestorArchived = true;
            if (!parentConversationId) {
              const cand = pickParentNativeId(agyRunsByThread.get(curId), curForkOrd, anc?.activeProviderThreadId || "");
              if (cand && cand.toLowerCase() !== selfNativeId.toLowerCase()) {
                parentConversationId = cand;
              }
            }
            rootThreadId = curId;
            if (!anc?.parentRole || !anc.parentThreadId) break;
            curId = anc.parentThreadId;
            curForkOrd = anc.forkOrdinal;
          }
          if (!parentConversationId) {
            // 父线程非 Antigravity（例如 Codex 委派）或无原生会话映射时保持独立，避免悬空父指针
            return { rootThreadId: threadId, ancestorArchived: false };
          }
          return { rootThreadId, parentConversationId, parentRole: meta.parentRole, ancestorArchived };
        };

        const nextMap = new Map<string, T3ThreadLink>();
        for (const { threadId, nativeId } of parsedPts) {
          const meta = threadMetaMap.get(threadId);
          const t3ThreadTitle = meta?.title || schedTitleByThread.get(threadId) || "";
          const lin = resolveLineageLink(threadId, nativeId);
          const t3Archived = Boolean(meta?.archived || lin.ancestorArchived);
          const key = nativeId.toLowerCase();
          const prev = nextMap.get(key);
          if (!prev) {
            nextMap.set(key, {
              t3ThreadId: toOpaqueThreadKey(lin.rootThreadId),
              t3ThreadTitle,
              t3Archived,
              ...(lin.parentConversationId ? { parentConversationId: lin.parentConversationId } : {}),
              ...(lin.parentRole ? { parentRole: lin.parentRole } : {}),
            });
          } else {
            nextMap.set(key, {
              t3ThreadId: prev.t3ThreadId,
              t3ThreadTitle: prev.t3ThreadTitle || t3ThreadTitle,
              t3Archived: prev.t3Archived || t3Archived,
              ...(prev.parentConversationId || lin.parentConversationId
                ? { parentConversationId: prev.parentConversationId || lin.parentConversationId }
                : {}),
              ...(prev.parentRole || lin.parentRole
                ? { parentRole: prev.parentRole || lin.parentRole }
                : {}),
            });
          }
        }
        lastSig = sig;
        lastLoadedAt = Date.now();
        cachedMap = nextMap;
        return cachedMap;
      } catch {
        // statev2.sqlite 并发写冲突或表结构不兼容时静默退化，绝不影响主遥测扫描
        return cachedMap;
      } finally {
        try {
          opened?.db.close();
        } catch {
          /* ignore */
        }
        opened?.cleanup();
      }
    },
  };
}
