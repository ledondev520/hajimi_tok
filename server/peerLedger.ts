/**
 * Input: node:crypto、node:fs、node:os、node:path 与 ../src/types/telemetry 领域类型契约。
 * Output: 导出 hashAccountEmail、sanitizePeerId、sanitizeConversationForPeer、resolvePeersDir、writePeerLedgersToDir 与 createPeerLedgerScanner，支撑多机脱敏账本读写与本机合并扫描。
 * Pos: 服务端跨机同步脱敏账本层（server/peerLedger.ts），按匿名邮箱单向哈希归并副机（如公司 Mac）的纯统计会话明细，零正文、零本地路径、零明文邮箱泄露。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  ConversationDetail,
  DataSourceHealth,
  DataSourceInfo,
  LivePoolQuotaSnapshot,
} from "../src/types/telemetry";

/** 单台副机下单个逻辑账号的脱敏账本载荷 */
export interface PeerLedgerAccount {
  sourceId: string; // 副机侧源 ID（如 native / t3:antigravity）
  label: string; // 副机侧账号名称
  accountKey?: string; // 小写邮箱单向 SHA-256 前 16 位（跨机自动匹配同 Google 账号）
  targetSourceId?: string; // 可选显式绑定的主机源 ID（未检测到邮箱时兜底）
  weeklyQuota?: DataSourceInfo["weeklyQuota"]; // 副机侧可选官方周剩快照
  liveQuota?: Record<string, LivePoolQuotaSnapshot>; // 副机侧可选详细 liveQuota
  conversations: ConversationDetail[]; // 脱敏后的完整会话与步级统计明细
}

/** 单台副机上报至云端中转与主机的完整账本契约 */
export interface PeerLedgerPayload {
  schemaVersion: 1;
  peerId: string; // 安全清洗后的副机唯一标识（如 office-mac）
  label: string; // 副机可读标签（如 公司 Mac）
  revision: string; // 内容指纹版本号
  syncedAt: string; // 生成时刻 ISO-8601
  accounts: PeerLedgerAccount[];
}

/** 将邮箱地址转为不可逆 16 位匿名账号匹配键（零明文外传） */
export function hashAccountEmail(email?: string | null): string | undefined {
  if (typeof email !== "string") return undefined;
  const normalized = email.trim().toLowerCase();
  if (!normalized || !normalized.includes("@")) return undefined;
  return crypto.createHash("sha256").update(`mitok-acct-v1:${normalized}`).digest("hex").slice(0, 16);
}

/** 清洗副机 ID 为仅含字母、数字、下划线与连字符的安全标识符 */
export function sanitizePeerId(raw?: string | null): string {
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || "peer";
}

/** 解析本机存放远端副机账本文件的默认目录（~/.hamiji-sta/peers） */
export function resolvePeersDir(stateRootDir?: string): string {
  const root =
    stateRootDir ||
    process.env.AGY_STATE_DIR?.trim() ||
    path.join(os.homedir(), ".hamiji-sta");
  return path.join(root, "peers");
}

/** 剥离会话中的提示词正文与本机绝对路径；默认开启完全匿名（稳定短 ID 命名，零标题/项目名/工具名出网，且不破坏增量指纹） */
export function sanitizeConversationForPeer(
  conv: ConversationDetail,
  opts: { peerLabel: string; anonymize?: boolean; index?: number }
): ConversationDetail {
  const anon = opts.anonymize !== false;
  const tag = opts.peerLabel || "副机";
  const shortId = String(conv.conversationId || "").slice(0, 6) || String((opts.index ?? 0) + 1);
  return {
    ...conv,
    title: anon ? `${tag} ${conv.parentConversationId ? "子代理" : "会话"} (${shortId})` : conv.title,
    runTitle: anon ? undefined : conv.runTitle,
    agentName: anon ? "" : conv.agentName,
    firstPromptPreview: "",
    workspaceUri: "",
    workspacePath: "",
    workspaceName: anon ? tag : conv.workspaceName || tag,
    steps: (conv.steps || []).map((s) => ({
      ...s,
      toolNames: anon ? [] : s.toolNames || [],
    })),
    toolUsageCounts: anon ? {} : conv.toolUsageCounts || {},
  };
}

/** 将云端拉回的全部副机账本原子落盘到本机 peersDir，仅在 revision 变化时写入，并清理已下线副机 */
export function writePeerLedgersToDir(
  peersDir: string,
  peers: Record<string, PeerLedgerPayload>
): { updated: number; removed: number } {
  fs.mkdirSync(peersDir, { recursive: true, mode: 0o700 });
  const validFiles = new Set<string>();
  let updated = 0;
  let removed = 0;

  for (const [rawId, ledger] of Object.entries(peers || {})) {
    if (!ledger || !Array.isArray(ledger.accounts)) continue;
    const peerId = sanitizePeerId(ledger.peerId || rawId);
    const fileName = `${peerId}.json`;
    validFiles.add(fileName);
    const abs = path.join(peersDir, fileName);

    let prevRev = "";
    if (fs.existsSync(abs)) {
      try {
        const prev = JSON.parse(fs.readFileSync(abs, "utf8")) as { revision?: string };
        prevRev = typeof prev?.revision === "string" ? prev.revision : "";
      } catch {
        /* 损坏文件覆盖重写 */
      }
    }
    if (prevRev && ledger.revision && prevRev === ledger.revision) continue;

    const tmp = `${abs}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify({ ...ledger, peerId }), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, abs);
    updated += 1;
  }

  try {
    for (const name of fs.readdirSync(peersDir)) {
      if (!name.endsWith(".json") || validFiles.has(name)) continue;
      fs.rmSync(path.join(peersDir, name), { force: true });
      removed += 1;
    }
  } catch {
    /* 忽略目录清理异常 */
  }
  return { updated, removed };
}

function listPeerFilesSignature(peersDir: string): { sig: string; files: string[] } {
  if (!peersDir || !fs.existsSync(peersDir)) return { sig: "", files: [] };
  try {
    const names = fs
      .readdirSync(peersDir)
      .filter((n) => n.endsWith(".json"))
      .sort();
    const parts: string[] = [];
    const files: string[] = [];
    for (const name of names) {
      const full = path.join(peersDir, name);
      try {
        const st = fs.statSync(full);
        if (!st.isFile()) continue;
        files.push(full);
        parts.push(`${name}:${st.mtimeMs}:${st.size}`);
      } catch {
        /* 忽略瞬态文件 */
      }
    }
    return { sig: parts.join("|"), files };
  } catch {
    return { sig: "", files: [] };
  }
}

/**
 * 职责：将本机 peersDir 中属于指定账号的副机脱敏账本包装为标准只读扫描器，供 multiSource.ts 直接并入 combineScanners。
 * 参数：peersDir — 副机账本目录；match — 目标账号匹配条件（优先 accountKey，其次 targetSourceId/sourceId，matchAll=true 时合入全部）。
 */
export function createPeerLedgerScanner(
  peersDir: string,
  match: { accountKey?: string; sourceId?: string; matchAll?: boolean }
) {
  let lastSig = "__init__";
  let version = 0;
  let lastSnap: { conversations: ConversationDetail[]; health: DataSourceHealth; version: number } | null = null;

  return {
    scan(forceRefresh = false) {
      const { sig, files } = listPeerFilesSignature(peersDir);
      if (lastSnap && !forceRefresh && sig === lastSig) {
        return lastSnap;
      }
      lastSig = sig;
      version += 1;

      const conversations: ConversationDetail[] = [];
      for (const file of files) {
        try {
          const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as PeerLedgerPayload;
          if (!parsed || !Array.isArray(parsed.accounts)) continue;
          for (const acc of parsed.accounts) {
            if (!acc || !Array.isArray(acc.conversations)) continue;
            const hasAccKey = Boolean(acc.accountKey);
            const hasMatchKey = Boolean(match.accountKey);
            const matched =
              Boolean(match.matchAll) ||
              (hasAccKey && hasMatchKey
                ? acc.accountKey === match.accountKey
                : Boolean(match.sourceId && acc.targetSourceId && acc.targetSourceId === match.sourceId) ||
                  Boolean(!hasAccKey && match.sourceId && acc.sourceId === match.sourceId));
            if (!matched) continue;
            for (const c of acc.conversations) {
              if (!c || typeof c.conversationId !== "string" || !Array.isArray(c.steps)) continue;
              conversations.push(c);
            }
          }
        } catch {
          /* 单个损坏副机文件静默跳过，绝不中断主遥测扫描 */
        }
      }

      lastSnap = {
        conversations,
        health: {
          dataDir: peersDir,
          exists: conversations.length > 0,
          summaryDbAvailable: false,
          conversationDbCount: conversations.length,
          transcriptCount: 0,
          sqliteReadMode: "none",
          scanDurationMs: 0,
          scannedAt: new Date().toISOString(),
          warnings: [],
        },
        version,
      };
      return lastSnap;
    },
  };
}
