/**
 * Input: node:crypto、node:fs、node:os、node:path、../src/types/telemetry、./adapter 与 ./aggregatorHelpers。
 * Output: 导出原生 Antigravity 多账号切号时间线读写、app_storage.json 与 cli-*.log 嗅探、历史切号二分回填、按步时间戳切片归属、配额耗尽事件隔离、root live-quota 归档镜像与脱敏展示名工具。
 * Pos: 原生 Antigravity 单目录多账号自动分账的单一事实源层（server/nativeAccountTimeline.ts），零凭证读取、零原始邮箱外泄。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ConversationDetail } from "../src/types/telemetry";
import type { PoolQuotaExhaustedEvent } from "./adapter";
import { projectConversationSteps } from "./aggregatorHelpers";

export const SIMPLE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const NATIVE_TIMELINE_FILE = "native-account-timeline.json";
const AUTH_EMAIL_RE = /applyAuthResult:\s*email=([^\s,]+@[^\s,]+)/i;
const CLI_LOG_NAME_RE = /^cli-(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2}).*\.log$/;
const LOG_FAST_READ_BYTES = 16 * 1024;
const LOG_HEAD_READ_BYTES = 32 * 1024;
const COLD_FULL_SCAN_LIMIT = 120;
const COLD_SAMPLE_DAYS = 60;

export type NativeSwitchSource = "cli-log" | "app-storage" | "live-quota" | "hook";

/** 单条原生 Antigravity 账号切换记录 */
export interface NativeAccountSwitch {
  email: string;
  at: string;
  source: NativeSwitchSource;
}

/** 落盘在 <stateRoot>/native-account-timeline.json 的原生切号时间线文档 */
export interface NativeAccountTimelineDoc {
  version: 1;
  legacyStateOwnerEmail?: string;
  lastCliLogName?: string;
  switches: NativeAccountSwitch[];
}

/** syncNativeAccountTimeline() 可选路径覆盖项 */
export interface NativeAccountSyncOptions {
  stateRoot: string;
  homeDir?: string;
  cliLogDir?: string;
  appStoragePath?: string;
  rootLiveQuotaPath?: string;
  platform?: NodeJS.Platform;
  persist?: boolean;
}

/** syncNativeAccountTimeline() 返回结果 */
export interface NativeAccountSyncResult {
  timeline: NativeAccountTimelineDoc;
  distinctEmails: string[];
  currentEmail?: string;
  changed: boolean;
}

/** 归一化合法小写邮箱 */
export function normalizeAccountEmail(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.trim().toLowerCase();
  return SIMPLE_EMAIL_RE.test(cleaned) ? cleaned : undefined;
}

/** 生成 12 位稳定小写邮箱 SHA-256 哈希（用于源 ID 与状态目录命名，避免原始邮箱外泄） */
export function nativeAccountHash(email: string): string {
  return crypto.createHash("sha256").update(email.trim().toLowerCase()).digest("hex").slice(0, 12);
}

export function nativeAccountSourceId(email: string): string {
  return `native:${nativeAccountHash(email)}`;
}

export function nativeAccountStateDir(stateRoot: string, email: string): string {
  return path.join(stateRoot, "sources", `native_${nativeAccountHash(email)}`);
}

export function isNativeSplitSourceId(id?: string): boolean {
  return typeof id === "string" && id.startsWith("native:");
}

function maskPrefixBase(local: string): string {
  const keep = local.length <= 2 ? 1 : 2;
  return `${local.slice(0, keep)}***`;
}

/** 生成不含原始邮箱 PII 的脱敏展示标签，并在前缀碰撞时自动消歧（最长 24 字符） */
export function formatNativeSplitLabel(email: string, allEmails: readonly string[]): string {
  const norm = email.trim().toLowerCase();
  const at = norm.indexOf("@");
  const local = at > 0 ? norm.slice(0, at) : norm;
  const domain = at > 0 ? norm.slice(at + 1) : "";
  const baseTag = maskPrefixBase(local);

  const normalizedAll = [...new Set(allEmails.map((e) => e.trim().toLowerCase()))];
  const baseCollisions = normalizedAll.filter((e) => {
    const i = e.indexOf("@");
    return maskPrefixBase(i > 0 ? e.slice(0, i) : e) === baseTag;
  });
  if (baseCollisions.length <= 1) return `原生 (${baseTag})`.slice(0, 24);

  const suffix = local.length > 2 ? local.slice(-2) : local;
  const sufTag = `${baseTag}${suffix}`;
  const sufCollisions = baseCollisions.filter((e) => {
    const i = e.indexOf("@");
    const l = i > 0 ? e.slice(0, i) : e;
    const s = l.length > 2 ? l.slice(-2) : l;
    return `${maskPrefixBase(l)}${s}` === sufTag;
  });
  if (sufCollisions.length <= 1) return `原生 (${sufTag})`.slice(0, 24);

  const domShort = domain.split(".")[0]?.slice(0, 6) || domain.slice(0, 6);
  const fullTag = domShort ? `${sufTag}@${domShort}` : `${sufTag}#${nativeAccountHash(norm).slice(0, 3)}`;
  return `原生 (${fullTag})`.slice(0, 24);
}

/** 解析各平台原生 Antigravity 桌面端 app_storage.json 路径（测试传入 homeDir 时严格隔离到测试目录） */
export function resolveAntigravityAppStoragePath(
  homeDir?: string,
  explicitPath?: string,
  platform?: NodeJS.Platform
): string {
  if (explicitPath?.trim()) return path.resolve(explicitPath.trim());
  const baseHome = homeDir ?? os.homedir();
  const plat = platform ?? process.platform;
  if (plat === "darwin") {
    return path.join(baseHome, "Library", "Application Support", "Antigravity", "app_storage.json");
  }
  if (plat === "win32") {
    const appData = homeDir
      ? path.join(baseHome, "AppData", "Roaming")
      : process.env.APPDATA?.trim() || path.join(baseHome, "AppData", "Roaming");
    return path.join(appData, "Antigravity", "app_storage.json");
  }
  const xdgConfig = homeDir
    ? path.join(baseHome, ".config")
    : process.env.XDG_CONFIG_HOME?.trim() || path.join(baseHome, ".config");
  return path.join(xdgConfig, "Antigravity", "app_storage.json");
}

/** 只读提取 app_storage.json 中的非凭证登录邮箱 agy.onboarding.lastLoginUsername 与文件更新时间 */
export function readAppStorageAccountInfo(
  appStoragePath: string
): { email: string; mtimeMs: number } | null {
  if (!appStoragePath || !fs.existsSync(appStoragePath)) return null;
  try {
    const st = fs.statSync(appStoragePath);
    if (!st.isFile()) return null;
    const parsed = JSON.parse(fs.readFileSync(appStoragePath, "utf8")) as Record<string, unknown>;
    const email = normalizeAccountEmail(parsed?.["agy.onboarding.lastLoginUsername"]);
    if (!email) return null;
    return { email, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}

/** 解析 cli-YYYYMMDD_HHMMSS.log 文件名时间为本地毫秒时间戳，异常时回退文件 mtimeMs */
export function parseCliLogTimestampMs(fileName: string, filePath?: string): number {
  const m = CLI_LOG_NAME_RE.exec(fileName);
  if (m) {
    const dt = new Date(
      Number(m[1]), Number(m[2]) - 1, Number(m[3]),
      Number(m[4]), Number(m[5]), Number(m[6])
    );
    const ms = dt.getTime();
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  if (filePath) {
    try {
      const mtime = fs.statSync(filePath).mtimeMs;
      if (Number.isFinite(mtime) && mtime > 0) return mtime;
    } catch { /* ignore */ }
  }
  return 0;
}

function readCliLogEmail(filePath: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(LOG_HEAD_READ_BYTES);
    let total = fs.readSync(fd, buf, 0, LOG_FAST_READ_BYTES, 0);
    if (total <= 0) return undefined;
    let text = buf.subarray(0, total).toString("utf8");
    let m = text.match(AUTH_EMAIL_RE);
    if (!m && total === LOG_FAST_READ_BYTES) {
      const more = fs.readSync(fd, buf, total, LOG_HEAD_READ_BYTES - total, total);
      if (more > 0) {
        total += more;
        text = buf.subarray(0, total).toString("utf8");
        m = text.match(AUTH_EMAIL_RE);
      }
    }
    return m ? normalizeAccountEmail(m[1]) : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function getCliLogDayKey(fileName: string, filePath: string): string {
  const m = CLI_LOG_NAME_RE.exec(fileName);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  const ts = parseCliLogTimestampMs(fileName, filePath);
  if (ts <= 0) return "unknown";
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** 扫描 antigravity-cli/log/cli-*.log 嗅探切号时间点（支持增量游标与 >120 份日志的按日采样+二分回填） */
export function scanCliLogAccountTransitions(
  cliLogDir: string,
  sinceLogName?: string
): { transitions: NativeAccountSwitch[]; latestLogName?: string; latestEmail?: string; latestAtMs?: number } {
  if (!cliLogDir || !fs.existsSync(cliLogDir)) return { transitions: [] };
  let allFiles: string[];
  try {
    allFiles = fs
      .readdirSync(cliLogDir)
      .filter((n) => n.startsWith("cli-") && n.endsWith(".log"))
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return { transitions: [] };
  }
  if (allFiles.length === 0) return { transitions: [] };

  const files = sinceLogName ? allFiles.filter((n) => n > sinceLogName) : allFiles;
  const latestLogName = allFiles[allFiles.length - 1];
  if (files.length === 0) return { transitions: [], latestLogName };

  const emailCache = new Map<number, string | undefined>();
  const probe = (idx: number): string | undefined => {
    if (emailCache.has(idx)) return emailCache.get(idx);
    const val = readCliLogEmail(path.join(cliLogDir, files[idx]));
    emailCache.set(idx, val);
    return val;
  };

  const foundPoints = new Map<number, string>();
  if (sinceLogName || files.length <= COLD_FULL_SCAN_LIMIT) {
    let prevEmail = "";
    for (let i = 0; i < files.length; i += 1) {
      const email = probe(i);
      if (!email || email === prevEmail) continue;
      foundPoints.set(i, email);
      prevEmail = email;
    }
  } else {
    const sampleIdxSet = new Set<number>([0, files.length - 1]);
    const dayBounds = new Map<string, { first: number; last: number }>();
    for (let i = 0; i < files.length; i += 1) {
      const day = getCliLogDayKey(files[i], path.join(cliLogDir, files[i]));
      const cur = dayBounds.get(day);
      if (!cur) dayBounds.set(day, { first: i, last: i });
      else cur.last = i;
    }
    const recentDays = [...dayBounds.keys()].sort((a, b) => a.localeCompare(b)).slice(-COLD_SAMPLE_DAYS);
    for (const d of recentDays) {
      const b = dayBounds.get(d)!;
      sampleIdxSet.add(b.first);
      sampleIdxSet.add(b.last);
    }
    const sampleIndices = [...sampleIdxSet].sort((a, b) => a - b);
    const probedSamples: Array<{ idx: number; email: string }> = [];
    for (const idx of sampleIndices) {
      const email = probe(idx);
      if (email) probedSamples.push({ idx, email });
    }
    const resolveGap = (loIdx: number, loEmail: string, hiIdx: number, hiEmail: string): void => {
      if (loEmail === hiEmail) return;
      if (hiIdx - loIdx <= 1) {
        foundPoints.set(hiIdx, hiEmail);
        return;
      }
      const mid = Math.floor((loIdx + hiIdx) / 2);
      let midIdx = mid;
      let midEmail = probe(mid);
      if (!midEmail) {
        midIdx = -1;
        for (let step = 1; mid - step > loIdx || mid + step < hiIdx; step += 1) {
          if (mid + step < hiIdx) {
            const e = probe(mid + step);
            if (e) { midIdx = mid + step; midEmail = e; break; }
          }
          if (mid - step > loIdx) {
            const e = probe(mid - step);
            if (e) { midIdx = mid - step; midEmail = e; break; }
          }
        }
        if (midIdx < 0 || !midEmail) {
          foundPoints.set(hiIdx, hiEmail);
          return;
        }
      }
      if (midEmail === loEmail) resolveGap(midIdx, midEmail, hiIdx, hiEmail);
      else if (midEmail === hiEmail) resolveGap(loIdx, loEmail, midIdx, midEmail);
      else {
        resolveGap(loIdx, loEmail, midIdx, midEmail);
        resolveGap(midIdx, midEmail, hiIdx, hiEmail);
      }
    };
    if (probedSamples.length > 0) {
      foundPoints.set(probedSamples[0].idx, probedSamples[0].email);
      for (let i = 1; i < probedSamples.length; i += 1) {
        resolveGap(probedSamples[i - 1].idx, probedSamples[i - 1].email, probedSamples[i].idx, probedSamples[i].email);
      }
    }
  }

  const transitions = normalizeNativeTimelineSwitches(
    [...foundPoints.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([idx, email]) => {
        const name = files[idx];
        const ts = parseCliLogTimestampMs(name, path.join(cliLogDir, name));
        return { email, at: new Date(ts > 0 ? ts : Date.now()).toISOString(), source: "cli-log" as const };
      })
  );

  let latestEmail: string | undefined;
  let latestAtMs: number | undefined;
  for (let i = files.length - 1; i >= Math.max(0, files.length - 10); i -= 1) {
    const email = probe(i);
    if (email) {
      latestEmail = email;
      latestAtMs = parseCliLogTimestampMs(files[i], path.join(cliLogDir, files[i]));
      break;
    }
  }
  return { transitions, latestLogName, latestEmail, latestAtMs };
}

/** 归一化切号时间线：过滤非法项、按时间升序排列，并合并相邻同邮箱记录（保留该段最早起点） */
export function normalizeNativeTimelineSwitches(
  switches: readonly NativeAccountSwitch[]
): NativeAccountSwitch[] {
  const valid: Array<NativeAccountSwitch & { ms: number }> = [];
  for (const item of switches) {
    const email = normalizeAccountEmail(item?.email);
    const ms = typeof item?.at === "string" ? Date.parse(item.at) : Number.NaN;
    if (!email || !Number.isFinite(ms) || ms <= 0) continue;
    const source: NativeSwitchSource =
      item.source === "cli-log" || item.source === "app-storage" || item.source === "live-quota" || item.source === "hook"
        ? item.source
        : "hook";
    valid.push({ email, at: new Date(ms).toISOString(), source, ms });
  }
  valid.sort((a, b) => a.ms - b.ms || a.email.localeCompare(b.email));
  const out: NativeAccountSwitch[] = [];
  for (const entry of valid) {
    if (out.length > 0 && out[out.length - 1].email === entry.email) continue;
    out.push({ email: entry.email, at: entry.at, source: entry.source });
  }
  return out;
}

/** 安全读取原生切号时间线（缺失或损坏时 fail-open 返回空结构） */
export function readNativeAccountTimeline(timelinePath: string): NativeAccountTimelineDoc {
  if (!timelinePath || !fs.existsSync(timelinePath)) return { version: 1, switches: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(timelinePath, "utf8")) as Partial<NativeAccountTimelineDoc>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { version: 1, switches: [] };
    const owner = normalizeAccountEmail(parsed.legacyStateOwnerEmail);
    const lastCli = typeof parsed.lastCliLogName === "string" && parsed.lastCliLogName.trim() ? parsed.lastCliLogName.trim() : undefined;
    return {
      version: 1,
      ...(owner ? { legacyStateOwnerEmail: owner } : {}),
      ...(lastCli ? { lastCliLogName: lastCli } : {}),
      switches: normalizeNativeTimelineSwitches(Array.isArray(parsed.switches) ? parsed.switches : []),
    };
  } catch {
    return { version: 1, switches: [] };
  }
}

/** 原子写入切号时间线（独占临时文件 wx + 0600 权限 + 拒绝符号链接/目录目标） */
export function writeNativeAccountTimelineAtomic(timelinePath: string, doc: NativeAccountTimelineDoc): boolean {
  try {
    if (fs.existsSync(timelinePath)) {
      const lst = fs.lstatSync(timelinePath);
      if (lst.isSymbolicLink() || lst.isDirectory()) return false;
    }
    const dir = path.dirname(timelinePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `.${path.basename(timelinePath)}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString("hex")}.tmp`);
    try {
      fs.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
      fs.renameSync(tmp, timelinePath);
      return true;
    } catch {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      return false;
    }
  } catch {
    return false;
  }
}

function readLiveQuotaMeta(filePath: string): { email?: string; updatedAtMs: number; updatedAt?: string } | null {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as { accountEmail?: unknown; updatedAt?: unknown };
    const email = normalizeAccountEmail(parsed?.accountEmail);
    const ms = typeof parsed?.updatedAt === "string" ? Date.parse(parsed.updatedAt) : Number.NaN;
    const updatedAtMs = Number.isFinite(ms) && ms > 0 ? ms : fs.statSync(filePath).mtimeMs;
    return { email, updatedAtMs, updatedAt: updatedAtMs > 0 ? new Date(updatedAtMs).toISOString() : undefined };
  } catch {
    return null;
  }
}

/** 记录单次原生账号切换（仅在邮箱变化或首次记录时落盘，并一次性锁定 legacyStateOwnerEmail） */
export function recordNativeAccountSwitch(
  timelinePath: string,
  email: string,
  atIso: string,
  source: NativeSwitchSource,
  legacyHintEmail?: string
): boolean {
  const normEmail = normalizeAccountEmail(email);
  if (!normEmail) return false;
  const cur = readNativeAccountTimeline(timelinePath);
  const last = cur.switches[cur.switches.length - 1];
  const owner = cur.legacyStateOwnerEmail ?? normalizeAccountEmail(legacyHintEmail) ?? last?.email ?? normEmail;
  if (last && last.email === normEmail && cur.legacyStateOwnerEmail) return false;
  const atMs = Date.parse(atIso);
  const safeIso = Number.isFinite(atMs) && atMs > 0 ? new Date(atMs).toISOString() : new Date().toISOString();
  const nextDoc: NativeAccountTimelineDoc = {
    version: 1,
    legacyStateOwnerEmail: owner,
    ...(cur.lastCliLogName ? { lastCliLogName: cur.lastCliLogName } : {}),
    switches: last?.email === normEmail ? cur.switches : normalizeNativeTimelineSwitches([...cur.switches, { email: normEmail, at: safeIso, source }]),
  };
  return writeNativeAccountTimelineAtomic(timelinePath, nextDoc);
}

/** 融合已落盘时间线、CLI 日志（增量/二分回填）、app_storage.json 与 root live-quota.json */
export function syncNativeAccountTimeline(opts: NativeAccountSyncOptions): NativeAccountSyncResult {
  const homeDir = opts.homeDir ?? os.homedir();
  const timelinePath = path.join(opts.stateRoot, NATIVE_TIMELINE_FILE);
  const cliLogDir = opts.cliLogDir ?? path.join(homeDir, ".gemini", "antigravity-cli", "log");
  const appStoragePath = resolveAntigravityAppStoragePath(opts.homeDir, opts.appStoragePath, opts.platform);
  const rootLiveQuotaPath = opts.rootLiveQuotaPath ?? path.join(opts.stateRoot, "live-quota.json");

  const prev = readNativeAccountTimeline(timelinePath);
  const cliScan = scanCliLogAccountTransitions(cliLogDir, prev.lastCliLogName);
  const appInfo = readAppStorageAccountInfo(appStoragePath);
  const liveMeta = readLiveQuotaMeta(rootLiveQuotaPath);

  let mergedSwitches = normalizeNativeTimelineSwitches([...prev.switches, ...cliScan.transitions]);
  const candidates: Array<{ email: string; atMs: number; source: NativeSwitchSource }> = [];
  if (appInfo) candidates.push({ email: appInfo.email, atMs: appInfo.mtimeMs, source: "app-storage" });
  if (liveMeta?.email && liveMeta.updatedAtMs > 0) candidates.push({ email: liveMeta.email, atMs: liveMeta.updatedAtMs, source: "live-quota" });
  if (cliScan.latestEmail && cliScan.latestAtMs && cliScan.latestAtMs > 0) candidates.push({ email: cliScan.latestEmail, atMs: cliScan.latestAtMs, source: "cli-log" });
  candidates.sort((a, b) => a.atMs - b.atMs);

  const freshest = candidates.length > 0 ? candidates[candidates.length - 1] : undefined;
  if (freshest) {
    const last = mergedSwitches[mergedSwitches.length - 1];
    const lastMs = last ? Date.parse(last.at) : 0;
    if (!last || (freshest.email !== last.email && freshest.atMs > lastMs)) {
      mergedSwitches = normalizeNativeTimelineSwitches([
        ...mergedSwitches,
        { email: freshest.email, at: new Date(freshest.atMs).toISOString(), source: freshest.source },
      ]);
    }
  }

  const owner =
    prev.legacyStateOwnerEmail ??
    liveMeta?.email ??
    mergedSwitches[mergedSwitches.length - 1]?.email;
  const nextLastCli = cliScan.latestLogName && (!prev.lastCliLogName || cliScan.latestLogName > prev.lastCliLogName)
    ? cliScan.latestLogName
    : prev.lastCliLogName;

  const nextDoc: NativeAccountTimelineDoc = {
    version: 1,
    ...(owner ? { legacyStateOwnerEmail: owner } : {}),
    ...(nextLastCli ? { lastCliLogName: nextLastCli } : {}),
    switches: mergedSwitches,
  };
  const changed =
    nextDoc.legacyStateOwnerEmail !== prev.legacyStateOwnerEmail ||
    nextDoc.lastCliLogName !== prev.lastCliLogName ||
    JSON.stringify(nextDoc.switches) !== JSON.stringify(prev.switches);

  if (changed && opts.persist !== false && (nextDoc.switches.length > 0 || nextDoc.lastCliLogName)) {
    writeNativeAccountTimelineAtomic(timelinePath, nextDoc);
  }
  const distinctEmails = [...new Set(mergedSwitches.map((s) => s.email))].sort();
  return {
    timeline: nextDoc,
    distinctEmails,
    currentEmail: mergedSwitches[mergedSwitches.length - 1]?.email ?? freshest?.email,
    changed,
  };
}

function isInsideSourcesSubdir(filePath: string): boolean {
  return /(?:^|[\\/])sources[\\/][^\\/]+[\\/]/i.test(path.resolve(filePath));
}

function writeQuotaSnapshotIfNewer(targetPath: string, doc: { updatedAt: string; accountEmail?: string; pools: Record<string, unknown> }): void {
  const incomingMs = Date.parse(doc.updatedAt);
  if (fs.existsSync(targetPath)) {
    const existing = readLiveQuotaMeta(targetPath);
    if (existing && Number.isFinite(incomingMs) && existing.updatedAtMs >= incomingMs) return;
  }
  writeNativeAccountTimelineAtomic(targetPath, doc as unknown as NativeAccountTimelineDoc);
}

/** 在根 live-quota.json 被覆盖前归档旧账号快照、镜像新账号快照并记录切号时间线（sources/<slug>/ 下直接跳过） */
export function archiveAndMirrorRootLiveQuota(
  rootFilePath: string,
  prevEmail: string,
  prevPools: Record<string, unknown>,
  newDoc: { updatedAt: string; accountEmail?: string; pools: Record<string, unknown> }
): void {
  if (!rootFilePath || isInsideSourcesSubdir(rootFilePath)) return;
  const stateRoot = path.dirname(path.resolve(rootFilePath));
  const normPrev = normalizeAccountEmail(prevEmail);
  const normNew = normalizeAccountEmail(newDoc.accountEmail);
  const switched = Boolean(normPrev && normNew && normPrev !== normNew);

  if (switched && prevPools && Object.keys(prevPools).length > 0) {
    const prevDir = nativeAccountStateDir(stateRoot, normPrev!);
    const prevTimes = Object.values(prevPools)
      .map((p) => Date.parse(String((p as { updatedAt?: unknown })?.updatedAt || "")))
      .filter((t) => Number.isFinite(t) && t > 0);
    const prevUpdatedAt = prevTimes.length > 0 ? new Date(Math.max(...prevTimes)).toISOString() : newDoc.updatedAt;
    writeQuotaSnapshotIfNewer(path.join(prevDir, "live-quota.json"), {
      updatedAt: prevUpdatedAt,
      accountEmail: normPrev,
      pools: prevPools,
    });
  }

  if (normNew) {
    const timelinePath = path.join(stateRoot, NATIVE_TIMELINE_FILE);
    recordNativeAccountSwitch(timelinePath, normNew, newDoc.updatedAt, "live-quota", normPrev || normNew);
    const timeline = readNativeAccountTimeline(timelinePath);
    const targetPath = path.join(nativeAccountStateDir(stateRoot, normNew), "live-quota.json");
    const emailCount = new Set(timeline.switches.map((s) => s.email)).size;
    if (switched || emailCount >= 2 || fs.existsSync(path.dirname(targetPath))) {
      writeQuotaSnapshotIfNewer(targetPath, { ...newDoc, accountEmail: normNew });
    }
  }
}

/** 拆源时若 root live-quota.json 匹配指定邮箱且目标分账快照缺失或更旧，则无损镜像过去 */
export function mirrorRootLiveQuotaToSplitAccountIfNewer(
  rootLiveQuotaPath: string,
  stateRoot: string,
  email: string
): void {
  const normEmail = normalizeAccountEmail(email);
  if (!normEmail || !rootLiveQuotaPath || !fs.existsSync(rootLiveQuotaPath)) return;
  try {
    const parsed = JSON.parse(fs.readFileSync(rootLiveQuotaPath, "utf8")) as {
      updatedAt?: unknown;
      accountEmail?: unknown;
      pools?: Record<string, unknown>;
    };
    if (normalizeAccountEmail(parsed?.accountEmail) !== normEmail || !parsed.pools || typeof parsed.pools !== "object") return;
    const updatedAt = typeof parsed.updatedAt === "string" && Number.isFinite(Date.parse(parsed.updatedAt))
      ? parsed.updatedAt
      : new Date(fs.statSync(rootLiveQuotaPath).mtimeMs).toISOString();
    writeQuotaSnapshotIfNewer(path.join(nativeAccountStateDir(stateRoot, normEmail), "live-quota.json"), {
      updatedAt,
      accountEmail: normEmail,
      pools: parsed.pools,
    });
  } catch { /* 忽略瞬态损坏 */ }
}

/** 按时间线判定任意时间戳归属哪个邮箱（早于首个切号点时归属首个邮箱，保证 100% 无损划分） */
export function resolveAccountForTimestamp(switches: readonly NativeAccountSwitch[], tsMs: number): string {
  if (switches.length === 0) return "";
  if (!Number.isFinite(tsMs) || tsMs <= 0) return switches[0].email;
  let owner = switches[0].email;
  for (let i = 0; i < switches.length; i += 1) {
    const swMs = Date.parse(switches[i].at);
    if (Number.isFinite(swMs) && swMs <= tsMs) owner = switches[i].email;
    else break;
  }
  return owner;
}

/** 按原生切号时间线将全量会话列表精准裁剪到指定邮箱切片（支持同会话中途换号） */
export function filterConversationsByNativeAccount(
  conversations: readonly ConversationDetail[],
  switches: readonly NativeAccountSwitch[],
  email: string
): ConversationDetail[] {
  const normEmail = normalizeAccountEmail(email);
  if (!normEmail || switches.length <= 1) return [...conversations];
  const matcher = (_m: string, _id: string, tsMs: number) => resolveAccountForTimestamp(switches, tsMs) === normEmail;
  const out: ConversationDetail[] = [];
  for (const conv of conversations) {
    const sliced = projectConversationSteps(conv, "", matcher, false);
    if (sliced) out.push(sliced);
  }
  return out;
}

/** 按原生切号时间线过滤配额耗尽事件，避免旧号触顶误将新号归零 */
export function filterQuotaExhaustedByNativeAccount(
  events: readonly PoolQuotaExhaustedEvent[] | undefined,
  switches: readonly NativeAccountSwitch[],
  email: string
): PoolQuotaExhaustedEvent[] | undefined {
  if (!events || events.length === 0) return undefined;
  const normEmail = normalizeAccountEmail(email);
  if (!normEmail || switches.length <= 1) return [...events];
  const filtered = events.filter((ev) => resolveAccountForTimestamp(switches, Date.parse(ev.timestamp)) === normEmail);
  return filtered.length > 0 ? filtered : undefined;
}
