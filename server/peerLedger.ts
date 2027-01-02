/**
 * Input: node:crypto、node:fs、node:os、node:path、node:zlib 与 ../src/types/telemetry 领域类型契约（含 DataSourceKind 与 ClaudeAccountQuotaSnapshot）。
 * Output: 导出 hashAccountEmail、sanitizePeerId、isPiPeerAccount、isClaudePeerAccount、sanitizeConversationForPeer、resolvePeersDir、writePeerLedgersToDir、getPeerFilesSignature、readPeerLiveQuotaSnapshots、readPeerLifetimeExtraTokens、collectActiveDeviceStats、readPeerSyncStatuses、buildLifetimeSummaryPatch 与 createPeerLedgerScanner，支撑多机脱敏账本 gzip 读写、单次解析共享缓存、同步健康状态、本机/副机消耗统计与成就累计拆解（Pi 与独立 Claude 订阅副机账号严格隔离，绝不混入 Antigravity 源与全部汇总）。
 * Pos: 服务端跨机同步脱敏账本层（server/peerLedger.ts），按匿名邮箱单向哈希归并副机（如公司 Mac）的纯统计会话明细，零正文、零本地路径、零明文邮箱泄露。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import type {
  ClaudeAccountQuotaSnapshot,
  ConversationDetail,
  DataSourceHealth,
  DataSourceInfo,
  DataSourceKind,
  HostDeviceSummary,
  LifetimeTokenBreakdown,
  LivePoolQuotaSnapshot,
  PeerSyncStatus,
} from "../src/types/telemetry";

/** 单台副机下单个逻辑账号的脱敏账本载荷 */
export interface PeerLedgerAccount {
  sourceId: string; // 副机侧源 ID（如 native / t3:antigravity / pi:google-ai-ultra / claude:pool）
  label: string; // 副机侧账号名称
  kind?: DataSourceKind; // 副机侧数据源分类（pi / claude 等独立池严格拆源隔离用，可选兼容旧账本）
  accountKey?: string; // 小写邮箱单向 SHA-256 前 16 位（跨机自动匹配同 Google 账号）
  targetSourceId?: string; // 可选显式绑定的主机源 ID（未检测到邮箱时兜底）
  lifetimeTotalTokens?: number; // 副机侧该账号全历史累计 Token（不受 14 天明细窗截断，供全机成就解锁）
  weeklyQuota?: DataSourceInfo["weeklyQuota"]; // 副机侧可选官方周剩快照
  liveQuota?: Record<string, LivePoolQuotaSnapshot>; // 副机侧可选详细 liveQuota
  claudeQuota?: ClaudeAccountQuotaSnapshot; // 独立 Claude 订阅池可选 5h + 7d 官方限额快照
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

const roundUsd6 = (n: number) => (Number.isFinite(n) ? Math.round(n * 1e6) / 1e6 : 0);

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
    estimatedCostUsd: roundUsd6(conv.estimatedCostUsd),
    cacheSavedUsd: roundUsd6(conv.cacheSavedUsd),
    steps: (conv.steps || []).map((s) => ({
      ...s,
      estimatedCostUsd: roundUsd6(s.estimatedCostUsd),
      cacheSavedUsd: roundUsd6(s.cacheSavedUsd),
      toolNames: anon ? [] : s.toolNames || [],
    })),
    toolUsageCounts: anon ? {} : conv.toolUsageCounts || {},
  };
}

function isPeerFileName(name: string): boolean {
  return name.endsWith(".json.gz") || name.endsWith(".json");
}

function peerFileStem(name: string): string {
  return name.endsWith(".json.gz") ? name.slice(0, -8) : name.endsWith(".json") ? name.slice(0, -5) : name;
}

function parsePeerFileBuffer(buf: Buffer): PeerLedgerPayload | null {
  const raw = buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b ? zlib.gunzipSync(buf) : buf;
  const parsed = JSON.parse(raw.toString("utf8")) as PeerLedgerPayload;
  return parsed && Array.isArray(parsed.accounts) ? parsed : null;
}

const parsedPeerFileCache = new Map<string, { sig: string; payload: PeerLedgerPayload }>();

function readPeerFileCached(filePath: string, fileSig?: string): PeerLedgerPayload | null {
  try {
    let sig = fileSig;
    if (!sig) {
      const st = fs.statSync(filePath);
      if (!st.isFile()) return null;
      sig = `${st.mtimeMs}:${st.size}`;
    }
    const hit = parsedPeerFileCache.get(filePath);
    if (hit && hit.sig === sig) return hit.payload;
    const payload = parsePeerFileBuffer(fs.readFileSync(filePath));
    if (!payload) return null;
    if (parsedPeerFileCache.size >= 16 && !parsedPeerFileCache.has(filePath)) {
      const oldest = parsedPeerFileCache.keys().next().value;
      if (oldest !== undefined) parsedPeerFileCache.delete(oldest);
    }
    parsedPeerFileCache.set(filePath, { sig, payload });
    return payload;
  } catch {
    return null;
  }
}

/** 将云端拉回的全部副机账本以 gzip 原子落盘到本机 peersDir，仅在 revision 变化时写入，并清理旧明文副本与已下线副机 */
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
    const gzName = `${peerId}.json.gz`;
    const legacyName = `${peerId}.json`;
    validFiles.add(gzName);
    const gzAbs = path.join(peersDir, gzName);
    const legacyAbs = path.join(peersDir, legacyName);

    let prevRev = "";
    const existingPath = fs.existsSync(gzAbs) ? gzAbs : fs.existsSync(legacyAbs) ? legacyAbs : "";
    if (existingPath) {
      prevRev = readPeerFileCached(existingPath)?.revision ?? "";
    }
    if (prevRev && ledger.revision && prevRev === ledger.revision && existingPath === gzAbs) {
      if (fs.existsSync(legacyAbs)) {
        try { fs.rmSync(legacyAbs, { force: true }); } catch { /* ignore */ }
      }
      continue;
    }

    const tmp = `${gzAbs}.tmp.${process.pid}.${Date.now()}`;
    const gzBuf = zlib.gzipSync(JSON.stringify({ ...ledger, peerId }), { level: 1 });
    fs.writeFileSync(tmp, gzBuf, { mode: 0o600 });
    fs.renameSync(tmp, gzAbs);
    parsedPeerFileCache.delete(gzAbs);
    if (fs.existsSync(legacyAbs)) {
      try { fs.rmSync(legacyAbs, { force: true }); parsedPeerFileCache.delete(legacyAbs); } catch { /* ignore */ }
    }
    updated += 1;
  }

  try {
    for (const name of fs.readdirSync(peersDir)) {
      if (!isPeerFileName(name) || validFiles.has(name)) continue;
      const full = path.join(peersDir, name);
      fs.rmSync(full, { force: true });
      parsedPeerFileCache.delete(full);
      removed += 1;
    }
  } catch {
    /* 忽略目录清理异常 */
  }
  return { updated, removed };
}

function listPeerFilesSignature(peersDir: string): { sig: string; files: Array<{ path: string; sig: string }> } {
  if (!peersDir || !fs.existsSync(peersDir)) return { sig: "", files: [] };
  try {
    const rawNames = fs.readdirSync(peersDir).filter(isPeerFileName).sort();
    const chosenByStem = new Map<string, string>();
    for (const name of rawNames) {
      const stem = peerFileStem(name);
      const prev = chosenByStem.get(stem);
      if (!prev || (name.endsWith(".json.gz") && !prev.endsWith(".json.gz"))) {
        chosenByStem.set(stem, name);
      }
    }
    const parts: string[] = [];
    const files: Array<{ path: string; sig: string }> = [];
    for (const name of [...chosenByStem.values()].sort()) {
      const full = path.join(peersDir, name);
      try {
        const st = fs.statSync(full);
        if (!st.isFile()) continue;
        const fileSig = `${st.mtimeMs}:${st.size}`;
        files.push({ path: full, sig: fileSig });
        parts.push(`${name}:${fileSig}`);
      } catch {
        /* 忽略瞬态文件 */
      }
    }
    return { sig: parts.join("|"), files };
  } catch {
    return { sig: "", files: [] };
  }
}

/** 副机账号匹配条件（优先 accountKey，其次 targetSourceId/sourceId，matchAll=true 匹配全部；excludePi=true 时排除 Pi 副机账号） */
export interface PeerAccountMatch {
  accountKey?: string;
  sourceId?: string;
  matchAll?: boolean;
  excludePi?: boolean; // 排除 Pi 副机账号（防止 Pi 源被按 accountKey/targetSourceId 误归并进 Antigravity 源）
}

/** 判定副机账号是否属于 Pi Google AI Ultra 源（kind 显式为 pi，或 sourceId 为 pi: 前缀的旧账本兼容） */
export function isPiPeerAccount(acc: { kind?: DataSourceKind; sourceId?: string }): boolean {
  return acc.kind === "pi" || (typeof acc.sourceId === "string" && acc.sourceId.startsWith("pi:"));
}

/** 判定副机账号是否属于独立 Claude 订阅池（严格隔离于 Antigravity / Gemini 池及全部汇总） */
export function isClaudePeerAccount(acc: { kind?: DataSourceKind; sourceId?: string }): boolean {
  return acc.kind === "claude" || (typeof acc.sourceId === "string" && acc.sourceId.startsWith("claude:"));
}

function matchesPeerAccount(
  acc: Pick<PeerLedgerAccount, "kind" | "accountKey" | "sourceId" | "targetSourceId">,
  match: PeerAccountMatch
): boolean {
  if (isClaudePeerAccount(acc)) {
    return !match.matchAll && Boolean(match.sourceId && isClaudePeerAccount({ sourceId: match.sourceId }));
  }
  if (match.excludePi && isPiPeerAccount(acc)) return false;
  if (match.matchAll) return true;
  // Pi 副机账号只允许按 sourceId 精确匹配，绝不按 accountKey 或 targetSourceId 合并到 Antigravity 源
  if (isPiPeerAccount(acc)) {
    return Boolean(match.sourceId && acc.sourceId === match.sourceId);
  }
  const accKey = typeof acc.accountKey === "string" ? acc.accountKey.trim() : "";
  const matchKey = typeof match.accountKey === "string" ? match.accountKey.trim() : "";
  if (accKey) return Boolean(matchKey) && accKey === matchKey;
  return Boolean(
    match.sourceId &&
      (acc.targetSourceId ? acc.targetSourceId === match.sourceId : acc.sourceId === match.sourceId)
  );
}

/** 返回 peersDir 内全部副机账本文件的轻量指纹，供缓存失效与配额同步检测复用 */
export function getPeerFilesSignature(peersDir: string): string {
  return listPeerFilesSignature(peersDir).sig;
}

type CachedPeerAccMeta = Pick<PeerLedgerAccount, "kind" | "accountKey" | "sourceId" | "targetSourceId" | "liveQuota"> & {
  extraLifetimeTokens: number;
};
const peerMetaCache = new Map<string, { sig: string; accounts: CachedPeerAccMeta[] }>();

function loadCachedPeerAccounts(peersDir: string): CachedPeerAccMeta[] {
  const { sig, files } = listPeerFilesSignature(peersDir);
  if (files.length === 0) {
    peerMetaCache.delete(peersDir);
    return [];
  }
  const cached = peerMetaCache.get(peersDir);
  if (cached && cached.sig === sig) return cached.accounts;
  const accounts: CachedPeerAccMeta[] = [];
  for (const file of files) {
    const parsed = readPeerFileCached(file.path, file.sig);
    if (!parsed) continue;
    if (parsed.accounts.length > 0 && parsed.accounts.every((acc) => isClaudePeerAccount(acc))) continue;
    for (const acc of parsed.accounts) {
      if (!acc || typeof acc !== "object") continue;
      const winSum = Array.isArray(acc.conversations)
        ? acc.conversations.reduce((s, c) => s + (Number(c?.totalTokens) || 0), 0)
        : 0;
      const lt = Number(acc.lifetimeTotalTokens);
      const extraLifetimeTokens = Number.isFinite(lt) && lt > winSum ? Math.round(lt - winSum) : 0;
      if (!acc.liveQuota && extraLifetimeTokens <= 0) continue;
      accounts.push({
        kind: acc.kind,
        accountKey: acc.accountKey,
        sourceId: acc.sourceId,
        targetSourceId: acc.targetSourceId,
        liveQuota: acc.liveQuota && typeof acc.liveQuota === "object" ? acc.liveQuota : undefined,
        extraLifetimeTokens,
      });
    }
  }
  if (peerMetaCache.size >= 16 && !peerMetaCache.has(peersDir)) {
    const oldest = peerMetaCache.keys().next().value;
    if (oldest !== undefined) peerMetaCache.delete(oldest);
  }
  peerMetaCache.set(peersDir, { sig, accounts });
  return accounts;
}

/** 只读提取 peersDir 中匹配指定账号的副机 liveQuota 实时配额快照（按文件指纹缓存免重复解析大账本、按 updatedAt 择新、过滤超 7 天过期项） */
export function readPeerLiveQuotaSnapshots(
  peersDir: string,
  match: PeerAccountMatch,
  nowMs = Date.now()
): Record<string, LivePoolQuotaSnapshot> {
  const accounts = loadCachedPeerAccounts(peersDir);
  const out: Record<string, LivePoolQuotaSnapshot> = {};
  const cutoffMs = nowMs - 7 * 86_400_000;
  for (const acc of accounts) {
    // 防御性跳过 Pi 与独立 Claude 订阅池记录：绝不污染 Antigravity 实时配额
    if (!acc.liveQuota || isPiPeerAccount(acc) || isClaudePeerAccount(acc)) continue;
    if (!matchesPeerAccount(acc, match)) continue;
    for (const [poolKey, item] of Object.entries(acc.liveQuota)) {
      if (!item || typeof item !== "object") continue;
      const pct = Number(item.remainingPct);
      const updMs = Date.parse(typeof item.updatedAt === "string" ? item.updatedAt : "");
      if (!Number.isFinite(pct) || pct < 0 || pct > 100 || !Number.isFinite(updMs) || updMs < cutoffMs) continue;
      const prevMs = out[poolKey] ? Date.parse(out[poolKey].updatedAt) : -1;
      if (!out[poolKey] || updMs > prevMs) {
        out[poolKey] = {
          remainingPct: pct,
          resetTime: typeof item.resetTime === "string" ? item.resetTime : "",
          updatedAt: new Date(updMs).toISOString(),
        };
      }
    }
  }
  return out;
}

/** 读取副机账本中超出 14 天明细窗的额外全历史 Token 差额（按文件指纹缓存，零重复解析） */
export function readPeerLifetimeExtraTokens(peersDir: string | null, match: PeerAccountMatch): number {
  if (!peersDir) return 0;
  let extra = 0;
  for (const acc of loadCachedPeerAccounts(peersDir)) {
    if (acc.extraLifetimeTokens > 0 && matchesPeerAccount(acc, match)) {
      extra += acc.extraLifetimeTokens;
    }
  }
  return extra;
}

const PEER_ONLINE_MAX_AGE_MS = 30 * 60_000; // <=30 分钟视为在线
const PEER_STALE_MAX_AGE_MS = 6 * 3_600_000; // <=6 小时视为同步滞后，超过视为离线

/** 单个副机在当前筛选视图下的会话数、总 Token 与等效成本聚合 */
export interface ActivePeerViewStats {
  count: number;
  totalTokens: number;
  estimatedCostUsd: number;
}

/** 统计当前视图下各副机与本机（宿主主机）的在窗会话数、总 Token 与等效成本（用于隐藏空副机徽标并拆显本机/副机消耗） */
export function collectActiveDeviceStats(
  conversations: Array<{ peerId?: string; totalTokens?: number; callCount?: number; estimatedCostUsd?: number }>
): { peerStats: Map<string, ActivePeerViewStats>; hostDevice: HostDeviceSummary } {
  const peerStats = new Map<string, ActivePeerViewStats>();
  let hostCount = 0;
  let hostTokens = 0;
  let hostCost = 0;
  for (const c of conversations) {
    const tok = Number(c.totalTokens) || 0;
    const calls = Number(c.callCount) || 0;
    if (tok <= 0 && calls <= 0) continue;
    const cost = Number(c.estimatedCostUsd) || 0;
    if (!c.peerId) {
      hostCount += 1;
      hostTokens += tok;
      hostCost += cost;
      continue;
    }
    const cur = peerStats.get(c.peerId) ?? { count: 0, totalTokens: 0, estimatedCostUsd: 0 };
    cur.count += 1;
    cur.totalTokens += tok;
    cur.estimatedCostUsd += cost;
    peerStats.set(c.peerId, cur);
  }
  return {
    peerStats,
    hostDevice: {
      conversationCount: hostCount,
      totalTokens: hostTokens,
      estimatedCostUsd: Math.round(hostCost * 10000) / 10000,
    },
  };
}

/** 读取 peersDir 中全部副机的同步状态摘要（复用共享文件解析缓存，零额外 IO；传入 activePeerStats 时仅保留当前筛选视图下有数据的副机并透出成本/Token） */
export function readPeerSyncStatuses(
  peersDir: string | null,
  nowMs = Date.now(),
  activePeerStats?: ReadonlyMap<string, number | ActivePeerViewStats>
): PeerSyncStatus[] {
  if (!peersDir) return [];
  const { files } = listPeerFilesSignature(peersDir);
  if (files.length === 0) return [];
  const out: PeerSyncStatus[] = [];
  for (const file of files) {
    const parsed = readPeerFileCached(file.path, file.sig);
    if (!parsed) continue;
    if (parsed.accounts.length > 0 && parsed.accounts.every((acc) => isClaudePeerAccount(acc))) continue;
    const peerId = sanitizePeerId(parsed.peerId || peerFileStem(path.basename(file.path)));
    const rawStat = activePeerStats?.get(peerId);
    const activeCount = typeof rawStat === "number" ? rawStat : rawStat?.count ?? 0;
    if (activePeerStats && activeCount <= 0) continue;
    const syncedAt = typeof parsed.syncedAt === "string" ? parsed.syncedAt : "";
    const syncedMs = Date.parse(syncedAt);
    const ageMs = Number.isFinite(syncedMs) ? Math.max(0, nowMs - syncedMs) : Number.MAX_SAFE_INTEGER;
    const status: PeerSyncStatus["status"] =
      ageMs <= PEER_ONLINE_MAX_AGE_MS ? "online" : ageMs <= PEER_STALE_MAX_AGE_MS ? "stale" : "offline";
    let conversationCount = 0;
    let hasLifetimeBaseline = false;
    for (const acc of parsed.accounts) {
      if (Array.isArray(acc?.conversations)) conversationCount += acc.conversations.length;
      if (Number.isFinite(Number(acc?.lifetimeTotalTokens)) && Number(acc?.lifetimeTotalTokens) > 0) {
        hasLifetimeBaseline = true;
      }
    }
    if (activePeerStats) conversationCount = activeCount;
    const statObj = rawStat && typeof rawStat === "object" ? rawStat : null;
    out.push({
      peerId,
      label: (typeof parsed.label === "string" && parsed.label.trim()) || peerId,
      syncedAt,
      ageMs: Number.isFinite(syncedMs) ? ageMs : -1,
      status,
      conversationCount,
      hasLifetimeBaseline,
      ...(statObj
        ? {
            totalTokens: statObj.totalTokens,
            estimatedCostUsd: Math.round(statObj.estimatedCostUsd * 10000) / 10000,
          }
        : {}),
    });
  }
  return out.sort((a, b) => a.peerId.localeCompare(b.peerId));
}

/** 汇总活跃会话、副机窗外全历史差额与本机已停用历史目录，输出权威全机成就累计与来源拆解 */
export function buildLifetimeSummaryPatch(
  activeConvs: ConversationDetail[],
  archivedConvs: ConversationDetail[],
  peerExtraTokens = 0
): { lifetimeTotalTokens: number; lifetimeBreakdown: LifetimeTokenBreakdown } {
  let localTokens = 0;
  let windowPeerTokens = 0;
  const activeIds = new Set<string>();
  for (const c of activeConvs) {
    activeIds.add(c.conversationId);
    if (c.peerId) windowPeerTokens += c.totalTokens;
    else localTokens += c.totalTokens;
  }
  let archivedTokens = 0;
  for (const c of archivedConvs) {
    if (!activeIds.has(c.conversationId)) archivedTokens += c.totalTokens;
  }
  const peerTokens = windowPeerTokens + Math.max(0, peerExtraTokens);
  const lifetimeBreakdown: LifetimeTokenBreakdown = {
    localTokens,
    peerTokens,
    ...(archivedTokens > 0 ? { archivedTokens } : {}),
  };
  return {
    lifetimeTotalTokens: localTokens + peerTokens + archivedTokens,
    lifetimeBreakdown,
  };
}

/**
 * 职责：将本机 peersDir 中属于指定账号的副机脱敏账本包装为标准只读扫描器，供 multiSource.ts 直接并入 combineScanners。
 * 参数：peersDir — 副机账本目录；match — 目标账号匹配条件（优先 accountKey，其次 targetSourceId/sourceId，matchAll=true 时合入全部）。
 */
export function createPeerLedgerScanner(
  peersDir: string,
  match: PeerAccountMatch
) {
  let lastSig = "__init__";
  let version = 0;
  let lastSnap: { conversations: ConversationDetail[]; health: DataSourceHealth; version: number } | null = null;

  return {
    peek() {
      return lastSnap;
    },
    scan(forceRefresh = false) {
      const { sig, files } = listPeerFilesSignature(peersDir);
      if (lastSnap && !forceRefresh && sig === lastSig) {
        return lastSnap;
      }
      lastSig = sig;
      version += 1;

      const conversations: ConversationDetail[] = [];
      for (const file of files) {
        const parsed = readPeerFileCached(file.path, file.sig);
        if (!parsed) continue;
        const resolvedPeerId = sanitizePeerId(parsed.peerId || peerFileStem(path.basename(file.path)));
        for (const acc of parsed.accounts) {
          if (!acc || !Array.isArray(acc.conversations)) continue;
          if (!matchesPeerAccount(acc, match)) continue;
          for (const c of acc.conversations) {
            if (!c || typeof c.conversationId !== "string" || !Array.isArray(c.steps)) continue;
            conversations.push(c.peerId ? c : { ...c, peerId: resolvedPeerId });
          }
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
