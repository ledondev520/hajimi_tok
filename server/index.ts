/**
 * Input: node:child_process、node:fs、node:http、node:os、node:path、node:url、./multiSource、./app、./resetStore 与 ./sources。
 * Output: 启动本地只读 HTTP API 与生产态静态页面常驻托管服务，并导出可单测的按需配额刷新策略、单/多账号信号采集、失败重试状态机与符号链接安全的入口判定函数。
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
import { createTelemetryHttpServer } from "./app";
import { createMultiSourceTelemetryService } from "./multiSource";
import { readLiveQuotaSnapshots } from "./resetStore";
import { discoverLocalDataSources } from "./sources";

const PORT = Number(process.env.PORT || 4318); // 主 HTTP 监听端口
const HOST = process.env.HOST || "127.0.0.1"; // 默认绑定本地回环保障隐私安全
const REPO_ROOT = path.resolve(import.meta.dirname, ".."); // 仓库根目录
const STATIC_DIR = path.resolve(REPO_ROOT, "dist"); // 生产构建前端产物目录
const UPDATE_SCRIPT = path.join(REPO_ROOT, "scripts", "update.mjs"); // 后台静默自更新脚本路径
const SERVICE_SCRIPT = path.join(REPO_ROOT, "scripts", "service.mjs"); // 常驻重启脚本路径
const AGY_SETTINGS_PATH = path.join(os.homedir(), ".gemini", "antigravity-cli", "settings.json");
const DEFAULT_QUOTA_SYNC_INTERVAL_MS = 30 * 60_000; // 默认每 30 分钟按需检查一次（仅在有新消耗或跨越重置时刻时执行 agy models）
const MIN_QUOTA_SYNC_INTERVAL_MS = 10 * 60_000;
const MAX_QUOTA_SYNC_INTERVAL_MS = 24 * 60 * 60_000;
const QUOTA_SYNC_JITTER_RATIO = 0.15; // ±15% 随机抖动，避免机械整点心跳
const rawAutoUpdateMs = Number(process.env.AGY_AUTO_UPDATE_INTERVAL_MS);
const AUTO_UPDATE_INTERVAL_MS =
  Number.isFinite(rawAutoUpdateMs) && rawAutoUpdateMs >= 60_000 && rawAutoUpdateMs <= 86_400_000
    ? Math.floor(rawAutoUpdateMs)
    : 10 * 60_000; // 每 10 分钟静默检查远端更新（支持环境变量自定义）
const IS_CANONICAL_PROD_INSTANCE = HOST === "127.0.0.1" && PORT === 4318;
const AUTO_UPDATE_ENABLED = IS_CANONICAL_PROD_INSTANCE && process.env.AGY_DISABLE_AUTO_UPDATE !== "1";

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

/** 收集全部已启用 statusline-bridge 的同步目标（原生钥匙串 + 隔离 CLI 登录的 T3 账号）。 */
function resolveAgyQuotaSyncTargets(): Array<{ env: NodeJS.ProcessEnv; liveQuotaPath: string }> {
  const targets: Array<{ env: NodeJS.ProcessEnv; liveQuotaPath: string }> = [];
  const rootLiveQuotaPath =
    process.env.AGY_LIVE_QUOTA_FILE?.trim() || path.join(os.homedir(), ".hamiji-sta", "live-quota.json");
  if (isAgyBridgeEnabled(AGY_SETTINGS_PATH)) {
    const env: NodeJS.ProcessEnv = { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
    delete env.GEMINI_HOME;
    delete env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE;
    delete env.AGY_ACP_FORCE_FILE_STORAGE;
    targets.push({ env, liveQuotaPath: rootLiveQuotaPath });
  }
  for (const src of discoverLocalDataSources({ customDataDir: process.env.AGY_DATA_DIR })) {
    if (src.kind !== "t3" || !src.profileDir || !src.stateDir) continue;
    if (!isAgyBridgeEnabled(path.join(src.profileDir, "antigravity-cli", "settings.json"))) continue;
    let isolatedHome: string;
    try { isolatedHome = ensureIsolatedAgyHome(src.stateDir, src.profileDir); } catch { continue; }
    const liveQuotaPath = path.join(src.stateDir, "live-quota.json");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: isolatedHome,
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      AGY_LIVE_QUOTA_FILE: liveQuotaPath,
    };
    delete env.GEMINI_HOME;
    delete env.SSH_CONNECTION;
    delete env.AGY_ACP_FORCE_FILE_STORAGE;
    targets.push({ env, liveQuotaPath });
  }
  return targets;
}

/** 按需且带随机抖动地串行运行 `agy models` 触发官方 statusLine 刷新周剩配额（空闲/夜间零请求，零 Token 消耗）。 */
function startAgyQuotaSyncLoop(provider: TelemetryProvider): () => void {
  const intervalMs = resolveQuotaSyncIntervalMs();
  if (!IS_CANONICAL_PROD_INSTANCE || intervalMs <= 0) return () => undefined;
  let running = false;
  let disposed = false;
  let syncState: QuotaSyncLoopState = {
    hasSyncedOnce: false,
    lastSyncedAtMs: 0,
    lastUsageSig: "",
    consecutiveFailures: 0,
  };
  let timer: ReturnType<typeof setTimeout> | null = null;

  const scheduleNext = (delayMs: number) => {
    if (disposed) return;
    timer = setTimeout(runOnce, delayMs);
    timer.unref();
  };

  const runOnce = () => {
    if (disposed || running) return;
    let agyBin: string | null = null;
    let targets: Array<{ env: NodeJS.ProcessEnv; liveQuotaPath: string }> = [];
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
      signal = collectQuotaSyncSignal(
        provider,
        targets.map((t) => t.liveQuotaPath),
        startedAtMs
      );
    } catch {
      // 防止瞬时扫盘/文件系统竞态异常从 setTimeout 冒泡导致常驻进程退出或调度停摆
      scheduleNext(computeJitteredDelayMs(intervalMs));
      return;
    }
    if (
      !shouldRunQuotaSync({
        hasSyncedOnce: syncState.hasSyncedOnce,
        lastSyncedAtMs: syncState.lastSyncedAtMs,
        lastUsageSig: syncState.lastUsageSig,
        currentUsageSig: signal.usageSig,
        resetTimestampsMs: signal.resetTimestampsMs,
        nowMs: startedAtMs,
      })
    ) {
      scheduleNext(computeJitteredDelayMs(intervalMs));
      return;
    }
    running = true;
    let succeededCount = 0;
    const step = (idx: number) => {
      if (disposed) {
        running = false;
        return;
      }
      if (idx >= targets.length) {
        running = false;
        syncState = advanceQuotaSyncState(syncState, {
          succeededCount,
          usageSig: signal.usageSig,
          nowMs: startedAtMs,
        });
        scheduleNext(computeJitteredDelayMs(intervalMs));
        return;
      }
      execFile(
        agyBin,
        ["models"],
        { cwd: os.tmpdir(), env: targets[idx].env, timeout: 25_000, maxBuffer: 512 * 1024 },
        (err) => {
          if (!err) succeededCount += 1;
          step(idx + 1);
        }
      );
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

/** 生产常驻启动时幂等补装 400K 压缩提醒 Hook（尊重用户卸载退订与 AGY_SKIP_COMPACT_HOOK=1） */
function ensureCompactReminderHookOnBoot(): void {
  if (!IS_CANONICAL_PROD_INSTANCE || process.env.AGY_SKIP_COMPACT_HOOK === "1") return;
  const hookScript = path.join(REPO_ROOT, "scripts", "compact-reminder-hook.mjs");
  if (!fs.existsSync(hookScript) || !fs.existsSync(path.join(os.homedir(), ".gemini"))) return;
  execFile(process.execPath, [hookScript, "--auto-install"], { timeout: 5000 }, () => undefined);
}

/** 生产常驻启动后 10 秒检查可选仓库外后置同步钩子（仅当 dist 指纹变化时才会由钩子自行触发远程部署）。 */
function scheduleBootPostUpdateHook(): () => void {
  if (!IS_CANONICAL_PROD_INSTANCE || process.env.MITOK_SKIP_POST_UPDATE === "1") {
    return () => undefined;
  }
  const hookPath = (process.env.MITOK_POST_UPDATE_HOOK || path.join(os.homedir(), ".config", "mitok", "post-update.sh")).trim();
  if (!hookPath || !fs.existsSync(hookPath)) return () => undefined;
  const timer = setTimeout(() => {
    try {
      const child = spawn("/bin/sh", [hookPath, REPO_ROOT], {
        cwd: REPO_ROOT,
        detached: true,
        stdio: "ignore",
        env: { ...process.env, MITOK_REPO_ROOT: REPO_ROOT, MITOK_UPDATE_REASON: "boot" },
      });
      child.unref();
    } catch {
      /* 忽略可选钩子启动异常 */
    }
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

function bootstrapServer(): void {
  const provider = createMultiSourceTelemetryService(process.env.AGY_DATA_DIR);
  const makeServer = () => createTelemetryHttpServer(provider, { staticDir: STATIC_DIR });
  const servers: Server[] = [];

  const primary = makeServer();
  servers.push(primary);
  primary.listen(PORT, HOST, () => {
    const health = provider.getHealth();
    const sources = provider.getSources?.() ?? [];
    console.log(`[MiTok] Local server listening at http://${HOST}:${PORT} (and http://localhost:${PORT})`);
    console.log(`[MiTok] Data source: ${health.dataDir} (convs=${health.conversationDbCount}, transcripts=${health.transcriptCount})`);
    if (sources.length > 1) {
      console.log(`[MiTok] Sources: ${sources.map((s) => `${s.label}(${s.id})`).join(", ")}`);
    }
  });

  if (HOST === "127.0.0.1") {
    servers.push(listenOptionalMirror(makeServer, PORT, "::1"));
  }

  const shutdown = () => {
    stopQuotaSync();
    stopAutoUpdate();
    stopBootHook();
    for (const s of servers) { try { s.close(); } catch { /* ignore */ } }
    process.exit(0);
  };

  ensureCompactReminderHookOnBoot();
  const stopQuotaSync = startAgyQuotaSyncLoop(provider);
  const stopAutoUpdate = startSilentAutoUpdateLoop(shutdown);
  const stopBootHook = scheduleBootPostUpdateHook();
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, shutdown);
  }
}

if (isDirectEntryModule(process.argv[1], import.meta.url)) {
  bootstrapServer();
}
