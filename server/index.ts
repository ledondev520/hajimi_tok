/**
 * Input: node:child_process、node:fs、node:http、node:os、node:path、node:url、./multiSource、./app、./resetStore 与 ./sources。
 * Output: 启动本地只读 HTTP API 与生产态静态页面常驻托管服务，并导出可单测的按需配额刷新策略、手动按需刷新器、单/多账号信号采集、失败重试状态机与符号链接安全的入口判定函数。
 * Pos: 服务端主进程启动入口（launchd 常驻服务 / npm start / npm run dev 后端子进程）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { DataSourceInfo, TelemetryProvider } from "../src/types/telemetry";
import { createCompactHookController, createTelemetryHttpServer, type LiveQuotaRefreshOutcome } from "./app";
import { createLocalFamilyController } from "./familyLocal";
import { createMultiSourceTelemetryService } from "./multiSource";
import { startQuotaAlertLoop } from "./quotaAlert";
import {
  createWakeQuotaRefresher,
  executeAgyQuotaTarget,
  getLatestQuotaFileMtimeMs,
  type AgyQuotaExecResult,
  type AgyQuotaSyncTarget,
} from "./quotaWake";
import { fetchAndCacheRemoteSharedResets, readLiveQuotaSnapshots } from "./resetStore";
import { fetchCrowdSharedResets, reportOfficialResetsToSupabase } from "./sharedResetSync";
import { detectAccountEmailFromLogs, discoverLocalDataSources, sanitizeSourceSlug } from "./sources";

const PORT = Number(process.env.PORT || 4318); // 主 HTTP 监听端口
const HOST = process.env.HOST || "127.0.0.1"; // 默认绑定本地回环保障隐私安全
const REPO_ROOT = path.resolve(import.meta.dirname, ".."); // 仓库根目录
const STATIC_DIR = path.resolve(REPO_ROOT, "dist"); // 生产构建前端产物目录
const UPDATE_SCRIPT = path.join(REPO_ROOT, "scripts", "update.mjs"); // 后台静默自更新脚本路径
const SERVICE_SCRIPT = path.join(REPO_ROOT, "scripts", "service.mjs"); // 常驻重启脚本路径
const DEFAULT_STATUSLINE_BRIDGE_SCRIPT = path.join(REPO_ROOT, "scripts", "statusline-bridge.mjs");
const OWNED_STATUSLINE_KEYS = new Set(["type", "command", "enabled", "stack_with_default"]);
const SHELL_META_RE = /&&|\|\||[;|`<>\r\n]|\$\(/;
const AGY_SETTINGS_PATH = path.join(os.homedir(), ".gemini", "antigravity-cli", "settings.json");
const DEFAULT_QUOTA_SYNC_INTERVAL_MS = 10 * 60_000; // 默认每 10 分钟按需检查一次（仅在有新消耗或跨越重置时刻时执行 agy models）
const MIN_QUOTA_SYNC_INTERVAL_MS = 10 * 60_000;
const MAX_QUOTA_SYNC_INTERVAL_MS = 24 * 60 * 60_000;
const QUOTA_SYNC_JITTER_RATIO = 0.15; // ±15% 随机抖动，避免机械整点心跳
const MANUAL_QUOTA_REFRESH_COOLDOWN_MS = 15_000; // 手动刷新成功后 15 秒短冷却，避免连点高频请求官方接口
const rawAutoUpdateMs = Number(process.env.AGY_AUTO_UPDATE_INTERVAL_MS);
const AUTO_UPDATE_INTERVAL_MS =
  Number.isFinite(rawAutoUpdateMs) && rawAutoUpdateMs >= 60_000 && rawAutoUpdateMs <= 86_400_000
    ? Math.floor(rawAutoUpdateMs)
    : 10 * 60_000; // 每 10 分钟静默检查远端更新（支持环境变量自定义）
const IS_CANONICAL_PROD_INSTANCE = HOST === "127.0.0.1" && PORT === 4318;
const AUTO_UPDATE_ENABLED = IS_CANONICAL_PROD_INSTANCE && process.env.AGY_DISABLE_AUTO_UPDATE !== "1";
const REMOTE_RESETS_INTERVAL_MS = 30 * 60_000; // 每 30 分钟 ETag 静默拉取远端 shared-resets.json

/** 解析后台官方配额同步基础间隔（返回 0 表示已通过环境变量禁用）。 */
export function resolveQuotaSyncIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  if (env.MITOK_DISABLE_QUOTA_POLL === "1" || env.AGY_DISABLE_QUOTA_SYNC === "1") {
    return 0;
  }
  const raw = Number(env.AGY_QUOTA_SYNC_INTERVAL_MS);
  if (Number.isFinite(raw) && raw >= MIN_QUOTA_SYNC_INTERVAL_MS && raw <= MAX_QUOTA_SYNC_INTERVAL_MS) {
    return Math.floor(raw);
  }
  return DEFAULT_QUOTA_SYNC_INTERVAL_MS;
}

/** 为基础间隔叠加 ±15% 随机抖动，消除固定整点机械轮询特征。 */
export function computeJitteredDelayMs(baseMs: number, randomValue = Math.random()): number {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(randomValue) ? randomValue : 0.5));
  const factor = 1 + (clamped * 2 - 1) * QUOTA_SYNC_JITTER_RATIO;
  return Math.max(60_000, Math.round(baseMs * factor));
}

/** 提取本机各账号消费指纹与全部已知配额重置时间戳，用于按需门控。 */
export function extractQuotaSyncSignal(sources: DataSourceInfo[]): {
  usageSig: string;
  resetTimestampsMs: number[];
} {
  const usageSig = sources
    .map((s) => `${s.id}:${s.callCount}:${s.totalTokens}`)
    .sort()
    .join("|");
  const resetTimestampsMs: number[] = [];
  for (const s of sources) {
    for (const badge of [s.weeklyQuota?.gemini, s.weeklyQuota?.claude]) {
      const ts = badge?.resetTime ? Date.parse(badge.resetTime) : Number.NaN;
      if (Number.isFinite(ts)) resetTimestampsMs.push(ts);
    }
  }
  return { usageSig, resetTimestampsMs };
}

/** 后台按需配额同步游标状态 */
export interface QuotaSyncLoopState {
  hasSyncedOnce: boolean;
  lastSyncedAtMs: number;
  lastUsageSig: string;
  consecutiveFailures: number;
}

export const MAX_CONSECUTIVE_QUOTA_SYNC_FAILURES = 2; // 全目标失败时最多在后续 2 个抖动周期重试，避免断网丢刷新或未登录死循环

/** 收集单账号或多账号消费指纹与全部已知配额重置时间戳（兼顾单源降级路径与跨重置时刻的原始 live-quota.json）。 */
export function collectQuotaSyncSignal(
  provider: TelemetryProvider,
  liveQuotaPaths: string[] = [],
  nowMs = Date.now()
): { usageSig: string; resetTimestampsMs: number[] } {
  const resetSet = new Set<number>();
  let usageSig = "";

  if (provider.getSources) {
    const base = extractQuotaSyncSignal(provider.getSources());
    usageSig = base.usageSig;
    for (const ts of base.resetTimestampsMs) resetSet.add(ts);
  } else {
    const summary = provider.getSummary({ cycle: "all", nodeLimit: 0 });
    usageSig = `single:${summary.totals.callCount}:${summary.totals.totalTokens}`;
    for (const snap of Object.values(summary.liveQuota ?? {})) {
      const ts = snap?.resetTime ? Date.parse(snap.resetTime) : Number.NaN;
      if (Number.isFinite(ts)) resetSet.add(ts);
    }
  }

  const resetLookupNowMs = Math.max(0, nowMs - 86_400_000); // 放宽 1 天宽限期，确保空闲满 7 天刚跨过 resetTime 时仍能读到原快照中的重置时刻
  for (const filePath of liveQuotaPaths) {
    if (!filePath) continue;
    for (const snap of Object.values(readLiveQuotaSnapshots(filePath, resetLookupNowMs))) {
      const ts = snap.resetTime ? Date.parse(snap.resetTime) : Number.NaN;
      if (Number.isFinite(ts)) resetSet.add(ts);
    }
  }

  return { usageSig, resetTimestampsMs: [...resetSet] };
}

/**
 * 职责：判定当前是否需要触发一次 `agy models` 官方配额刷新。
 * 规则：启动后首次允许同步一次；此后仅当本地消费指纹变化（实际产生了新调用）或跨越了上次同步之后的重置时刻时才执行，空闲/夜间零请求。
 */
export function shouldRunQuotaSync(state: {
  hasSyncedOnce: boolean;
  lastSyncedAtMs: number;
  lastUsageSig: string;
  currentUsageSig: string;
  resetTimestampsMs: number[];
  nowMs: number;
}): boolean {
  if (!state.hasSyncedOnce) return true;
  if (state.currentUsageSig && state.currentUsageSig !== state.lastUsageSig) return true;
  return state.resetTimestampsMs.some((ts) => ts > state.lastSyncedAtMs && state.nowMs >= ts);
}

/**
 * 职责：根据本次串行同步的成功目标数推进状态机。
 * 规则：至少 1 个目标成功即提交游标；全目标失败时保留旧游标最多重试 MAX_CONSECUTIVE_QUOTA_SYNC_FAILURES 个抖动周期，超限后提交游标转为空闲静默。
 */
export function advanceQuotaSyncState(
  prev: QuotaSyncLoopState,
  outcome: { succeededCount: number; usageSig: string; nowMs: number }
): QuotaSyncLoopState {
  if (outcome.succeededCount > 0) {
    return {
      hasSyncedOnce: true,
      lastSyncedAtMs: outcome.nowMs,
      lastUsageSig: outcome.usageSig,
      consecutiveFailures: 0,
    };
  }
  const nextFailures = prev.consecutiveFailures + 1;
  if (nextFailures <= MAX_CONSECUTIVE_QUOTA_SYNC_FAILURES) {
    return { ...prev, consecutiveFailures: nextFailures };
  }
  return {
    hasSyncedOnce: true,
    lastSyncedAtMs: outcome.nowMs,
    lastUsageSig: outcome.usageSig,
    consecutiveFailures: 0,
  };
}

/** 归一化真实物理路径（兼容符号链接目录如 macOS /tmp -> /private/tmp）。 */
function normalizeRealPath(filePath: string): string {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

/** 判定当前模块是否为直接执行的入口文件（安全兼容 tsx 与符号链接路径）。 */
export function isDirectEntryModule(argvEntry: string | undefined, metaUrl: string): boolean {
  if (typeof argvEntry !== "string" || !argvEntry.trim()) return false;
  return normalizeRealPath(argvEntry) === normalizeRealPath(fileURLToPath(metaUrl));
}

/** 查找本机可用的官方 agy CLI 路径（优先 ~/.local/bin/agy，再扫 PATH）。 */
function findAgyBinary(): string | null {
  const binName = process.platform === "win32" ? "agy.exe" : "agy";
  const candidates = [
    path.join(os.homedir(), ".local", "bin", binName),
    ...(process.env.PATH || "").split(path.delimiter).filter(Boolean).map((d) => path.join(d, binName)),
  ];
  for (const bin of candidates) {
    try {
      fs.accessSync(bin, fs.constants.X_OK);
      if (fs.statSync(bin).isFile()) return bin;
    } catch { /* ignore */ }
  }
  return null;
}

/** 确认指定 settings.json 已启用本项目的 statusline-bridge 桥接配置。 */
function isAgyBridgeEnabled(settingsPath = AGY_SETTINGS_PATH): boolean {
  try {
    const sl = (JSON.parse(fs.readFileSync(settingsPath, "utf8")) as { statusLine?: { enabled?: boolean; command?: unknown } })?.statusLine;
    return Boolean(sl && typeof sl === "object" && sl.enabled !== false && typeof sl.command === "string" && sl.command.includes("statusline-bridge.mjs"));
  } catch {
    return false;
  }
}

/** 为隔离账号准备轻量虚拟 HOME（.gemini -> T3 profileDir），让 `agy models` 读取独立登录态。 */
function ensureIsolatedAgyHome(stateDir: string, profileDir: string): string {
  const virtualHome = path.join(stateDir, "agy-home");
  const geminiLink = path.join(virtualHome, ".gemini");
  fs.mkdirSync(virtualHome, { recursive: true });
  try {
    if (fs.lstatSync(geminiLink).isSymbolicLink() && fs.readlinkSync(geminiLink) === profileDir) return virtualHome;
    fs.rmSync(geminiLink, { recursive: true, force: true });
  } catch { /* 链接尚未创建 */ }
  fs.symlinkSync(profileDir, geminiLink, "dir");
  return virtualHome;
}

/** 按空白拆分简单命令行（支持单/双引号包裹路径，未闭合引号返回 null）。 */
function splitSimpleCommand(cmd: string): string[] | null {
  const tokens: string[] = [];
  let cur = "";
  let quote = "";
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (quote) {
      if (ch === quote) quote = "";
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (quote) return null;
  if (cur) tokens.push(cur);
  return tokens;
}

/** 沿最近存在的祖先目录解析符号链接，确保尚未创建的路径也能与真实路径稳定比对。 */
function canonicalPath(p: string): string {
  const abs = path.resolve(p);
  const parts: string[] = [];
  let cur = abs;
  while (true) {
    try {
      const real = fs.realpathSync(cur);
      return parts.length > 0 ? path.join(real, ...parts.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      parts.push(path.basename(cur));
      cur = parent;
    }
  }
}

/** 严格解析由本项目托管的纯 statusline-bridge.mjs 调用；非本仓脚本、含 Shell 元字符或额外参数一律返回 null。 */
function parseOwnedBridgeCommand(cmd: string, expectedBridgeScriptPath: string): { outputPath: string | null } | null {
  if (!cmd || SHELL_META_RE.test(cmd)) return null;
  const tokens = splitSimpleCommand(cmd);
  if (!tokens || tokens.length < 2) return null;
  const binName = path.basename(tokens[0].replaceAll("\\", "/"));
  if (!/^node(\.exe)?$/i.test(binName)) return null;
  if (canonicalPath(tokens[1]) !== canonicalPath(expectedBridgeScriptPath)) return null;
  const rest = tokens.slice(2);
  if (rest.length === 0) return { outputPath: null };
  if (rest.length === 1 && rest[0].startsWith("--output=") && rest[0].length > "--output=".length) {
    return { outputPath: rest[0].slice("--output=".length) };
  }
  if (rest.length === 2 && rest[0] === "--output" && Boolean(rest[1])) {
    return { outputPath: rest[1] };
  }
  return null;
}

/** 若 T3 隔离账号的 statusLine 严格为本项目托管且 --output 为该账号已知旧路径或缺失，原子刷新并保留原文件权限；绝不触碰外部脚本或自定义输出。 */
export function syncOwnedT3StatuslineCommand(
  settingsPath: string,
  liveQuotaPath: string,
  bridgeScriptPath = DEFAULT_STATUSLINE_BRIDGE_SCRIPT,
  knownLegacyOutputPaths?: string[]
): boolean {
  let settings: Record<string, unknown>;
  let origMode = 0o600;
  try {
    origMode = fs.statSync(settingsPath).mode & 0o777;
    const parsed: unknown = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    settings = parsed as Record<string, unknown>;
  } catch {
    return false;
  }
  const sl = settings.statusLine;
  if (!sl || typeof sl !== "object" || Array.isArray(sl)) return false;
  const slObj = sl as Record<string, unknown>;
  if (Object.keys(slObj).some((k) => !OWNED_STATUSLINE_KEYS.has(k))) return false;
  if (slObj.enabled === false || (slObj.type !== undefined && slObj.type !== "command")) return false;
  if (typeof slObj.command !== "string") return false;
  const parsedCmd = parseOwnedBridgeCommand(slObj.command.trim(), bridgeScriptPath);
  if (!parsedCmd) return false;

  const targetOutput = path.resolve(liveQuotaPath);
  const canonicalTarget = canonicalPath(targetOutput);
  const explicitEnvOut = process.env.AGY_LIVE_QUOTA_FILE?.trim();
  if (parsedCmd.outputPath) {
    const canonicalOut = canonicalPath(parsedCmd.outputPath);
    if (canonicalOut === canonicalTarget) return false;
    if (explicitEnvOut && canonicalOut === canonicalPath(explicitEnvOut)) return false;
    const allowedLegacy = new Set((knownLegacyOutputPaths ?? []).map((p) => canonicalPath(p)));
    if (!allowedLegacy.has(canonicalOut)) return false;
  } else if (explicitEnvOut && canonicalPath(explicitEnvOut) === canonicalTarget) {
    // 旧命令无 --output 且目标本身就是 AGY_LIVE_QUOTA_FILE，无需改写命令硬编码路径
    return false;
  }

  settings.statusLine = {
    ...slObj,
    command: `"${process.execPath}" "${bridgeScriptPath}" --output "${targetOutput}"`,
  };
  const tmpPath = `${settingsPath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(settings, null, 2)}\n`, { encoding: "utf8", mode: origMode });
    fs.chmodSync(tmpPath, origMode);
    fs.renameSync(tmpPath, settingsPath);
    return true;
  } catch {
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    return false;
  }
}

/** resolveAgyQuotaSyncTargets 可选路径覆盖项（供单测隔离沙箱与单账号精确刷新）。 */
export interface ResolveAgyQuotaSyncTargetsOptions {
  homeDir?: string;
  customDataDir?: string;
  t3UserdataDir?: string;
  stateRootDir?: string;
  agySettingsPath?: string;
  bridgeScriptPath?: string;
  sourceId?: string;
}

function readLiveQuotaEmailFast(filePath: string): string | undefined {
  try {
    const email = (JSON.parse(fs.readFileSync(filePath, "utf8")) as { accountEmail?: unknown })?.accountEmail;
    return typeof email === "string" && email.trim() ? email.trim().toLowerCase() : undefined;
  } catch { return undefined; }
}

/** 收集全部官方配额同步目标（原生钥匙串 + 隔离 CLI 登录的 T3 账号，支持无 statusLine 直连 agy usage --json），支持按 sourceId 精准过滤。 */
export function resolveAgyQuotaSyncTargets(
  options: ResolveAgyQuotaSyncTargetsOptions = {}
): AgyQuotaSyncTarget[] {
  const targets: AgyQuotaSyncTarget[] = [];
  const homeDir = options.homeDir ?? os.homedir();
  const nativeCliDir = options.agySettingsPath
    ? path.dirname(options.agySettingsPath)
    : path.join(homeDir, ".gemini", "antigravity-cli");
  const agySettingsPath = options.agySettingsPath ?? path.join(nativeCliDir, "settings.json");
  const rootLiveQuotaPath =
    process.env.AGY_LIVE_QUOTA_FILE?.trim() ||
    path.join(options.stateRootDir ?? path.join(homeDir, ".hamiji-sta"), "live-quota.json");
  const discoveredSources = discoverLocalDataSources({
    customDataDir: options.customDataDir ?? process.env.AGY_DATA_DIR,
    homeDir: options.homeDir,
    t3UserdataDir: options.t3UserdataDir,
    stateRootDir: options.stateRootDir,
  });
  const nativeBridgeEnabled = isAgyBridgeEnabled(agySettingsPath);
  const hasNativeOrCustom = discoveredSources.some(
    (s) => s.kind === "native" || s.kind === "custom" || Boolean(s.mergedKinds?.includes("native"))
  );
  if (nativeBridgeEnabled || hasNativeOrCustom || fs.existsSync(nativeCliDir)) {
    const env: NodeJS.ProcessEnv = { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
    delete env.GEMINI_HOME;
    delete env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE;
    delete env.AGY_ACP_FORCE_FILE_STORAGE;
    targets.push({ env, liveQuotaPath: rootLiveQuotaPath, bridgeEnabled: nativeBridgeEnabled, cliDir: nativeCliDir, settingsPath: agySettingsPath, bridgeScriptPath: options.bridgeScriptPath ?? DEFAULT_STATUSLINE_BRIDGE_SCRIPT });
  }
  const explicitEnvLiveQuota = process.env.AGY_LIVE_QUOTA_FILE?.trim()
    ? path.resolve(process.env.AGY_LIVE_QUOTA_FILE.trim())
    : "";
  for (const src of discoveredSources) {
    if (src.kind !== "t3" || !src.profileDir || !src.stateDir) continue;
    const t3CliDir = path.join(src.profileDir, "antigravity-cli");
    const cliSettingsPath = path.join(t3CliDir, "settings.json");
    const t3BridgeEnabled = isAgyBridgeEnabled(cliSettingsPath);
    if (!t3BridgeEnabled && !detectAccountEmailFromLogs([t3CliDir])) continue;
    // 与 server/multiSource.ts 单 T3 读端保持一致：单账号且显式配置 AGY_LIVE_QUOTA_FILE 时复用同一路径
    const liveQuotaPath =
      discoveredSources.length === 1 && explicitEnvLiveQuota
        ? explicitEnvLiveQuota
        : path.join(src.stateDir, "live-quota.json");
    if (t3BridgeEnabled) {
      const rawSlug = sanitizeSourceSlug(src.id);
      const activeStateRoot = path.dirname(path.dirname(src.stateDir));
      const homeStateRoot = path.join(homeDir, ".hamiji-sta");
      const knownLegacyOutputs = [
        ...(src.legacyStateDir ? [path.join(src.legacyStateDir, "live-quota.json")] : []),
        path.join(src.stateDir, "live-quota.json"),
        path.join(activeStateRoot, "sources", rawSlug, "live-quota.json"),
        path.join(homeStateRoot, "sources", rawSlug, "live-quota.json"),
      ];
      syncOwnedT3StatuslineCommand(cliSettingsPath, liveQuotaPath, options.bridgeScriptPath, knownLegacyOutputs);
    }
    let isolatedHome: string;
    try { isolatedHome = ensureIsolatedAgyHome(src.stateDir, src.profileDir); } catch { continue; }
    const env: NodeJS.ProcessEnv = {
      ...process.env, HOME: isolatedHome, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
      AGY_CLI_DISABLE_AUTO_UPDATE: "true", AGY_LIVE_QUOTA_FILE: liveQuotaPath,
    };
    delete env.GEMINI_HOME; delete env.SSH_CONNECTION; delete env.AGY_ACP_FORCE_FILE_STORAGE;
    targets.push({ env, liveQuotaPath, sourceId: src.id, bridgeEnabled: t3BridgeEnabled, cliDir: t3CliDir, settingsPath: cliSettingsPath, bridgeScriptPath: options.bridgeScriptPath ?? DEFAULT_STATUSLINE_BRIDGE_SCRIPT, fallbackAccountEmail: src.accountEmail });
  }
  if (options.sourceId && options.sourceId !== "all") {
    const matchedSource = discoveredSources.find((s) => s.id === options.sourceId);
    if (matchedSource?.kind === "pi") return [];
    const wantedQuotaPath = matchedSource?.liveQuotaPath
      ? canonicalPath(matchedSource.liveQuotaPath)
      : matchedSource?.kind === "native" || matchedSource?.kind === "custom"
        ? canonicalPath(rootLiveQuotaPath)
        : "";
    const direct = targets.filter(
      (t) =>
        t.sourceId === options.sourceId ||
        (Boolean(wantedQuotaPath) && canonicalPath(t.liveQuotaPath) === wantedQuotaPath)
    );
    if (direct.length > 0) return direct;
    const nativeTarget = targets.find((t) => !t.sourceId);
    if (matchedSource?.kind === "native" && matchedSource.id.startsWith("native:") && matchedSource.accountEmail && matchedSource.stateDir && nativeTarget) {
      return [{ ...nativeTarget, sourceId: matchedSource.id, mirrorOnEmailMatch: { accountEmail: matchedSource.accountEmail, liveQuotaPath: path.join(matchedSource.stateDir, "live-quota.json") } }];
    }
    // 破局：T3 账号尚未建立 root live-quota 绑定且原生 agy 邮箱未知或同号时，先探测原生并在邮箱严格匹配后镜像
    if (matchedSource?.kind === "t3" && matchedSource.accountEmail) {
      const knownNativeEmail = readLiveQuotaEmailFast(rootLiveQuotaPath) || detectAccountEmailFromLogs([nativeCliDir]);
      if (nativeTarget && (!knownNativeEmail || knownNativeEmail === matchedSource.accountEmail)) {
        return [{ ...nativeTarget, ...(matchedSource.stateDir ? { mirrorOnEmailMatch: { accountEmail: matchedSource.accountEmail, liveQuotaPath: path.join(matchedSource.stateDir, "live-quota.json") } } : {}) }];
      }
    }
    return [];
  }
  return targets;
}

/** 创建带单飞防重与短冷却节流的手动官方配额刷新器，供 POST /api/quota/refresh 调用。 */
export function createManualQuotaRefresher(deps?: {
  findAgyBin?: () => string | null;
  resolveTargets?: (sourceId?: string) => AgyQuotaSyncTarget[];
  execTarget?: (agyBin: string, env: NodeJS.ProcessEnv, target?: AgyQuotaSyncTarget) => Promise<boolean | AgyQuotaExecResult>;
  cooldownMs?: number;
  now?: () => number;
}): (sourceId?: string) => Promise<LiveQuotaRefreshOutcome> {
  const findBin = deps?.findAgyBin ?? findAgyBinary;
  const getTargets = deps?.resolveTargets ?? ((sourceId?: string) => resolveAgyQuotaSyncTargets({ sourceId }));
  const runTarget = async (agyBin: string, target: AgyQuotaSyncTarget): Promise<AgyQuotaExecResult> => {
    if (deps?.execTarget) {
      const res = await deps.execTarget(agyBin, target.env, target);
      return typeof res === "boolean" ? { ok: res } : res;
    }
    return executeAgyQuotaTarget(agyBin, target);
  };
  const cooldownMs = deps?.cooldownMs ?? MANUAL_QUOTA_REFRESH_COOLDOWN_MS;
  const now = deps?.now ?? Date.now;
  const inFlight = new Map<string, Promise<LiveQuotaRefreshOutcome>>();
  const lastSuccessAt = new Map<string, number>();

  return (sourceId?: string): Promise<LiveQuotaRefreshOutcome> => {
    const scope = sourceId && sourceId !== "all" ? sourceId : "all";
    const pending = inFlight.get(scope);
    if (pending) return pending;

    const lastOk = lastSuccessAt.get(scope) ?? 0;
    const elapsed = now() - lastOk;
    if (lastOk > 0 && elapsed < cooldownMs) {
      const retryAfterSec = Math.max(1, Math.ceil((cooldownMs - elapsed) / 1000));
      return Promise.resolve({ ok: false, throttled: true, retryAfterSec, error: `刷新过于频繁，请 ${retryAfterSec}s 后重试` });
    }

    const task = (async (): Promise<LiveQuotaRefreshOutcome> => {
      const agyBin = findBin();
      if (!agyBin) return { ok: false, error: "未检测到 agy CLI，无法刷新官方周剩" };
      const targets = getTargets(sourceId);
      if (targets.length === 0) {
        const error = sourceId?.startsWith("pi:")
          ? "第三方 Ultra 池不支持官方 agy 周剩刷新"
          : sourceId?.startsWith("t3:")
            ? "该 T3 账号未接入独立 agy 登录，请运行 npm run statusline:login"
            : "当前账号未接入 agy 配额同步，请先执行 agy login 或 npm run statusline:install";
        return { ok: false, error };
      }
      let refreshed = 0;
      let lastError = "";
      for (const target of targets) {
        const res = await runTarget(agyBin, target);
        if (res.ok) refreshed += 1;
        else if (res.error) lastError = res.error;
      }
      if (refreshed === 0) {
        return { ok: false, refreshed: 0, total: targets.length, error: lastError || "刷新失败，请检查 agy 登录与网络" };
      }
      lastSuccessAt.set(scope, now());
      return { ok: true, refreshed, total: targets.length };
    })().finally(() => { inFlight.delete(scope); });

    inFlight.set(scope, task);
    return task;
  };
}

/** 按需且带随机抖动地串行刷新官方周剩配额（优先 agy usage --json，旧版回退 agy models，空闲/夜间零请求）。 */
function startAgyQuotaSyncLoop(provider: TelemetryProvider): () => void {
  const intervalMs = resolveQuotaSyncIntervalMs();
  if (!IS_CANONICAL_PROD_INSTANCE || intervalMs <= 0) return () => undefined;
  let running = false;
  let disposed = false;
  let syncState: QuotaSyncLoopState = { hasSyncedOnce: false, lastSyncedAtMs: 0, lastUsageSig: "", consecutiveFailures: 0 };
  let timer: ReturnType<typeof setTimeout> | null = null;

  const scheduleNext = (delayMs: number) => {
    if (disposed) return;
    timer = setTimeout(runOnce, delayMs);
    timer.unref();
  };

  const runOnce = () => {
    if (disposed || running) return;
    let agyBin: string | null = null;
    let targets: AgyQuotaSyncTarget[] = [];
    let startedAtMs = Date.now();
    let signal: { usageSig: string; resetTimestampsMs: number[] };
    try {
      agyBin = findAgyBinary();
      targets = agyBin ? resolveAgyQuotaSyncTargets() : [];
      if (!agyBin || targets.length === 0) {
        scheduleNext(computeJitteredDelayMs(intervalMs));
        return;
      }
      startedAtMs = Date.now();
      signal = collectQuotaSyncSignal(provider, targets.map((t) => t.liveQuotaPath), startedAtMs);
    } catch {
      scheduleNext(computeJitteredDelayMs(intervalMs));
      return;
    }
    if (!shouldRunQuotaSync({ ...syncState, currentUsageSig: signal.usageSig, resetTimestampsMs: signal.resetTimestampsMs, nowMs: startedAtMs })) {
      scheduleNext(computeJitteredDelayMs(intervalMs));
      return;
    }
    running = true;
    let succeededCount = 0;
    const step = (idx: number) => {
      if (disposed) { running = false; return; }
      if (idx >= targets.length) {
        running = false;
        syncState = advanceQuotaSyncState(syncState, { succeededCount, usageSig: signal.usageSig, nowMs: startedAtMs });
        if (succeededCount > 0) void reportOfficialResetsToSupabase();
        scheduleNext(computeJitteredDelayMs(intervalMs));
        return;
      }
      void executeAgyQuotaTarget(agyBin!, targets[idx]).then((res) => {
        if (res.ok) succeededCount += 1;
        step(idx + 1);
      });
    };
    step(0);
  };

  scheduleNext(20_000);
  return () => {
    disposed = true;
    if (timer) clearTimeout(timer);
  };
}

/** 判断当前进程是否由 systemd / pm2 / 显式守护环境变量托管（非 macOS 场景更新后退出以触发自动拉起）。 */
function isSupervisedNonMacProcess(): boolean {
  return Boolean(
    process.env.INVOCATION_ID ||
    process.env.pm_id !== undefined ||
    process.env.MITOK_EXIT_ON_UPDATE === "1"
  );
}

/** 每 10 分钟静默检查远端更新：仅在工作区干净时 --ff-only 拉取构建，macOS 重启 launchd，Linux/Windows 托管进程自动退出由守护拉起。 */
function startSilentAutoUpdateLoop(onSupervisorRestart: () => void): () => void {
  if (!AUTO_UPDATE_ENABLED || !fs.existsSync(UPDATE_SCRIPT) || !fs.existsSync(path.join(REPO_ROOT, ".git"))) {
    return () => undefined;
  }
  let running = false;
  const runOnce = () => {
    if (running) return;
    running = true;
    execFile(
      process.execPath,
      [UPDATE_SCRIPT, "--silent", "--no-restart", "--json"],
      { cwd: REPO_ROOT, timeout: 300_000, maxBuffer: 2 * 1024 * 1024 },
      (_err, stdout) => {
        running = false;
        const text = (stdout || "").trim();
        if (!text) return;
        try {
          const res = JSON.parse(text) as {
            ok?: boolean;
            updated?: boolean;
            before?: string;
            after?: string;
            needsRestart?: boolean;
          };
          if (res.ok && res.updated) {
            console.log(`[MiTok] Auto-update applied: ${res.before ?? ""} -> ${res.after ?? ""}`);
            if (res.needsRestart && fs.existsSync(SERVICE_SCRIPT)) {
              const child = spawn(process.execPath, [SERVICE_SCRIPT, "restart"], {
                cwd: REPO_ROOT,
                detached: true,
                stdio: "ignore",
              });
              child.unref();
            } else if (!res.needsRestart && isSupervisedNonMacProcess()) {
              console.log("[MiTok] Supervised process exiting for automatic restart with updated backend...");
              onSupervisorRestart();
            }
          }
        } catch {
          /* 静默忽略非 JSON 输出 */
        }
      }
    );
  };
  const initTimer = setTimeout(runOnce, 15_000);
  const pollTimer = setInterval(runOnce, AUTO_UPDATE_INTERVAL_MS);
  initTimer.unref();
  pollTimer.unref();
  return () => {
    clearTimeout(initTimer);
    clearInterval(pollTimer);
  };
}

/** 生产常驻启动及每 30 分钟幂等自愈 400K 压缩提醒 Hook（覆盖原生 ~/.gemini 与 T3 Code，尊重退订标记与 AGY_SKIP_COMPACT_HOOK=1） */
function startCompactHookSelfHealLoop(): () => void {
  if (!IS_CANONICAL_PROD_INSTANCE || process.env.AGY_SKIP_COMPACT_HOOK === "1") return () => undefined;
  const hookScript = path.join(REPO_ROOT, "scripts", "compact-reminder-hook.mjs");
  const runOnce = () => {
    const t3Dir = path.join(process.env.T3_USERDATA_DIR?.trim() || path.join(os.homedir(), ".t3", "userdata"), "providers", "antigravity");
    if (!fs.existsSync(hookScript) || (!fs.existsSync(path.join(os.homedir(), ".gemini")) && !fs.existsSync(t3Dir))) return;
    execFile(process.execPath, [hookScript, "--auto-install"], { timeout: 5000 }, () => undefined);
  };
  runOnce();
  const timer = setInterval(runOnce, REMOTE_RESETS_INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}

/** 生产常驻启动后 10 秒检查可选仓库外后置同步钩子（仅当 dist 指纹变化时才会由钩子自行触发远程部署）。 */
function scheduleBootPostUpdateHook(): () => void {
  if (!IS_CANONICAL_PROD_INSTANCE || process.env.MITOK_SKIP_POST_UPDATE === "1") return () => undefined;
  const hookPath = (process.env.MITOK_POST_UPDATE_HOOK || path.join(os.homedir(), ".config", "mitok", "post-update.sh")).trim();
  if (!hookPath || !fs.existsSync(hookPath)) return () => undefined;
  const timer = setTimeout(() => {
    try {
      spawn("/bin/sh", [hookPath, REPO_ROOT], {
        cwd: REPO_ROOT, detached: true, stdio: "ignore",
        env: { ...process.env, MITOK_REPO_ROOT: REPO_ROOT, MITOK_UPDATE_REASON: "boot" },
      }).unref();
    } catch { /* ignore */ }
  }, 10_000);
  timer.unref();
  return () => clearTimeout(timer);
}

function listenOptionalMirror(factory: () => Server, port: number, host: string): Server {
  const mirror = factory();
  mirror.on("error", () => { /* 无 IPv6 或被占用时静默忽略 */ });
  mirror.listen(port, host);
  return mirror;
}

/** 后台每 30 分钟按 ETag 静默拉取公共 shared-resets.json 缓存到本地，让未装 agy 的开源用户自动同步全员重置日历。 */
function startRemoteSharedResetsSyncLoop(): () => void {
  if (process.env.MITOK_REMOTE_RESETS_ENABLED === "0") return () => undefined;
  let disposed = false, running = false, etag = "";
  const runOnce = () => {
    if (disposed || running) return;
    running = true;
    void (async () => {
      try {
        const extraEntries = await fetchCrowdSharedResets();
        const res = await fetchAndCacheRemoteSharedResets({ etag, extraEntries });
        etag = res.etag;
        if (res.updated) console.log(`[MiTok] Synced remote shared-resets (${res.count} entries, crowd=${extraEntries.length})`);
        await reportOfficialResetsToSupabase();
      } finally { running = false; }
    })();
  };
  const initTimer = setTimeout(runOnce, 8_000);
  const pollTimer = setInterval(runOnce, REMOTE_RESETS_INTERVAL_MS);
  initTimer.unref(); pollTimer.unref();
  return () => { disposed = true; clearTimeout(initTimer); clearInterval(pollTimer); };
}

function bootstrapServer(): void {
  const provider = createMultiSourceTelemetryService(process.env.AGY_DATA_DIR);
  const refreshLiveQuota = createManualQuotaRefresher();
  let cachedQuotaPaths: { at: number; paths: string[] } | null = null;
  const getCachedQuotaPaths = (): string[] => {
    const now = Date.now();
    if (!cachedQuotaPaths || now - cachedQuotaPaths.at > 5 * 60_000) {
      cachedQuotaPaths = { at: now, paths: resolveAgyQuotaSyncTargets().map((t) => t.liveQuotaPath) };
    }
    return cachedQuotaPaths.paths;
  };
  const wakeQuota = IS_CANONICAL_PROD_INSTANCE && resolveQuotaSyncIntervalMs() > 0
    ? createWakeQuotaRefresher({
        getLatestQuotaMtimeMs: () => getLatestQuotaFileMtimeMs(getCachedQuotaPaths()),
        getUsageSig: () => "",
        triggerRefresh: () => refreshLiveQuota(),
      })
    : null;
  const compactHook = createCompactHookController(REPO_ROOT);
  const familyController = createLocalFamilyController(provider);
  const sharedSwrCache = new Map<string, { payload: unknown; fetchedAt: number }>();
  const makeServer = () =>
    createTelemetryHttpServer(provider, {
      staticDir: STATIC_DIR, refreshLiveQuota, ...compactHook, familyController,
      enableSwr: true, sharedSwrCache,
      ...(wakeQuota ? { onSummaryAccess: (ctx) => { wakeQuota.maybeWake(ctx); } } : {}),
    });
  const servers: Server[] = [];

  const primary = makeServer();
  servers.push(primary);
  primary.listen(PORT, HOST, () => {
    const sources = provider.getSourceMetas?.() ?? [];
    console.log(`[MiTok] Local server listening at http://${HOST}:${PORT} (and http://localhost:${PORT})`);
    if (sources.length > 1) console.log(`[MiTok] Sources: ${sources.map((s) => `${s.label}(${s.id})`).join(", ")}`);
    setImmediate(() => {
      try {
        const s = provider.getSummary({ source: "all", cycle: "7d", nodeLimit: 60 });
        console.log(`[MiTok] Data source: ${s.health.dataDir} (convs=${s.health.conversationDbCount}, transcripts=${s.health.transcriptCount})`);
      } catch { /* ignore */ }
    });
  });
  if (HOST === "127.0.0.1") servers.push(listenOptionalMirror(makeServer, PORT, "::1"));

  let bgSyncRunning = false;
  const runBgSync = () => {
    if (bgSyncRunning) return;
    bgSyncRunning = true;
    void familyController.backgroundSync().then(() => reportOfficialResetsToSupabase()).catch(() => {}).finally(() => { bgSyncRunning = false; });
  };
  const bgSyncInit = setTimeout(runBgSync, 20_000);
  const bgSyncTimer = setInterval(runBgSync, 3 * 60_000);
  bgSyncInit.unref(); bgSyncTimer.unref();

  const stopCompactSelfHeal = startCompactHookSelfHealLoop();
  const stopQuotaSync = startAgyQuotaSyncLoop(provider);
  const stopQuotaAlert = startQuotaAlertLoop(provider);
  const stopRemoteResets = startRemoteSharedResetsSyncLoop();
  const stopBootHook = scheduleBootPostUpdateHook();
  const shutdown = () => {
    clearTimeout(bgSyncInit); clearInterval(bgSyncTimer);
    stopCompactSelfHeal(); stopQuotaSync(); stopQuotaAlert(); stopRemoteResets(); stopAutoUpdate(); stopBootHook();
    for (const s of servers) { try { s.close(); } catch { /* ignore */ } }
    process.exit(0);
  };
  const stopAutoUpdate = startSilentAutoUpdateLoop(shutdown);
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, shutdown);
}

if (isDirectEntryModule(process.argv[1], import.meta.url)) {
  bootstrapServer();
}
