/**
 * Input: node:child_process、node:crypto、node:fs、node:os、node:path、./app 的 LiveQuotaRefreshOutcome 与 ./sources 的日志邮箱探测。
 * Output: 导出 getLatestQuotaFileMtimeMs、createWakeQuotaRefresher、tryAutoInstallStatuslineBridge，以及直连 `agy usage --json`（旧版无 statusLine 时自动无侵入挂载桥接并回退 `agy models`）的解析、原子落盘与执行器。
 * Pos: 服务端官方配额刷新执行与按需唤醒控制器（server/quotaWake.ts），衔接 HTTP /api/summary、/api/quota/refresh 与 agy CLI。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LiveQuotaRefreshOutcome } from "./app";
import { archiveAndMirrorRootLiveQuota } from "./nativeAccountTimeline";
import { detectAccountEmailFromLogs } from "./sources";

const SIMPLE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** 官方周配额池单条解析快照（与 scripts/statusline-bridge.mjs 落盘结构一致） */
export interface ParsedWeeklyQuotaPool {
  remainingPct: number;
  resetTime: string;
  resetInSeconds: number;
  bucketId: string;
}

/** 单个官方配额同步目标（原生钥匙串或 T3 隔离账号） */
export interface AgyQuotaSyncTarget {
  env: NodeJS.ProcessEnv;
  liveQuotaPath: string;
  sourceId?: string;
  bridgeEnabled?: boolean;
  cliDir?: string;
  settingsPath?: string;
  bridgeScriptPath?: string;
  fallbackAccountEmail?: string;
  mirrorOnEmailMatch?: { accountEmail: string; liveQuotaPath: string };
}

/** 单个同步目标的执行结果 */
export interface AgyQuotaExecResult {
  ok: boolean;
  error?: string;
}

/** 可注入的 agy 子进程执行原语（供单测隔离宿主机 CLI） */
export type AgyCommandRunner = (
  agyBin: string,
  args: string[],
  env: NodeJS.ProcessEnv
) => Promise<{ ok: boolean; stdout: string; stderr: string }>;

const defaultAgyCommandRunner: AgyCommandRunner = (agyBin, args, env) =>
  new Promise((resolve) => {
    execFile(
      agyBin,
      args,
      { cwd: os.tmpdir(), env, timeout: 25_000, maxBuffer: 512 * 1024 },
      (err, stdout, stderr) =>
        resolve({
          ok: !err,
          stdout: typeof stdout === "string" ? stdout : "",
          stderr: typeof stderr === "string" ? stderr : "",
        })
    );
  });

/** 从 `agy usage --json` 标准输出中提取各配额池的 7d 周剩余百分比与重置时刻 */
export function parseAgyUsageQuotaJson(
  rawStdout: string,
  nowMs = Date.now()
): Record<string, ParsedWeeklyQuotaPool> | null {
  const trimmed = (rawStdout || "").trim();
  if (!trimmed) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start < 0 || end <= start) return null;
    try {
      parsed = JSON.parse(trimmed.slice(start, end + 1));
    } catch {
      return null;
    }
  }
  const groups = (parsed as { command?: { data?: { groups?: unknown } } })?.command?.data?.groups;
  if (!Array.isArray(groups)) return null;

  const pools: Record<string, ParsedWeeklyQuotaPool> = {};
  for (const group of groups) {
    if (!group || typeof group !== "object") continue;
    const g = group as { name?: unknown; buckets?: unknown };
    const groupName = typeof g.name === "string" ? g.name.toLowerCase() : "";
    if (!Array.isArray(g.buckets)) continue;
    for (const entry of g.buckets) {
      if (!entry || typeof entry !== "object") continue;
      const b = entry as { id?: unknown; window?: unknown; remaining_fraction?: unknown; reset_time?: unknown };
      const bucketId = typeof b.id === "string" ? b.id : "";
      const lowerId = bucketId.toLowerCase();
      const win = typeof b.window === "string" ? b.window.toLowerCase() : "";
      if (win !== "weekly" && !lowerId.includes("week") && !lowerId.includes("7d")) continue;

      let poolKey = "";
      if (lowerId.includes("gemini") || (!lowerId && groupName.includes("gemini"))) {
        poolKey = "pool:gemini";
      } else if (
        /(^|[-_])3p([-_]|$)/.test(lowerId) ||
        lowerId.includes("claude") ||
        lowerId.includes("anthropic") ||
        lowerId.includes("gpt") ||
        (!lowerId && (groupName.includes("claude") || groupName.includes("gpt")))
      ) {
        poolKey = "pool:claude";
      }
      if (!poolKey) continue;

      const rawFrac = b.remaining_fraction;
      if (typeof rawFrac !== "number" || !Number.isFinite(rawFrac) || rawFrac < 0 || rawFrac > 1) continue;
      const remainingPct = Math.round(rawFrac * 1000) / 10;
      const resetTime = typeof b.reset_time === "string" ? b.reset_time : "";
      const resetTs = resetTime ? Date.parse(resetTime) : Number.NaN;
      const resetInSeconds = Number.isFinite(resetTs) ? Math.max(0, Math.round((resetTs - nowMs) / 1000)) : 0;
      pools[poolKey] = { remainingPct, resetTime, resetInSeconds, bucketId };
    }
  }
  return Object.keys(pools).length > 0 ? pools : null;
}

/** 原子合并写入 live-quota.json（换号时自动清空旧账号池数据防串号） */
export function writeLiveQuotaFileAtomic(
  filePath: string,
  incomingPools: Record<string, ParsedWeeklyQuotaPool>,
  accountEmail = "",
  nowIso = new Date().toISOString()
): void {
  let prevPools: Record<string, unknown> = {};
  let prevEmail = "";
  if (fs.existsSync(filePath)) {
    try {
      const prev = JSON.parse(fs.readFileSync(filePath, "utf8")) as {
        accountEmail?: unknown;
        pools?: unknown;
      };
      if (typeof prev?.accountEmail === "string") prevEmail = prev.accountEmail.trim().toLowerCase();
      if (prev?.pools && typeof prev.pools === "object" && !Array.isArray(prev.pools)) {
        prevPools = prev.pools as Record<string, unknown>;
      }
    } catch {
      prevPools = {};
    }
  }
  const cleanEmail = typeof accountEmail === "string" ? accountEmail.trim().toLowerCase() : "";
  const resolvedEmail = SIMPLE_EMAIL_RE.test(cleanEmail) ? cleanEmail : prevEmail;
  const basePools = resolvedEmail && prevEmail && resolvedEmail !== prevEmail ? {} : prevPools;
  const merged: Record<string, unknown> = { ...basePools };
  for (const [k, v] of Object.entries(incomingPools)) {
    merged[k] = { ...v, updatedAt: nowIso };
  }
  const doc = {
    updatedAt: nowIso,
    ...(resolvedEmail ? { accountEmail: resolvedEmail } : {}),
    pools: merged,
  };
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2), "utf8");
  fs.renameSync(tmp, filePath);
  try {
    archiveAndMirrorRootLiveQuota(filePath, prevEmail, prevPools, doc);
  } catch { /* ignore */ }
}

const OWNED_SL_KEYS = new Set(["type", "command", "enabled", "stack_with_default"]);
const SHELL_META_RE = /&&|\|\||[;|`<>\r\n]|\$\(/;
const USAGE_UNSUPPORTED_RE =
  /unexpected argument\s+["']?usage["']?|unknown (?:command|subcommand)\s+["']?usage["']?|unrecognized subcommand\s+["']?usage["']?|no such subcommand\s+["']?usage["']?/i;

function isOwnedBridgeStatusLine(existing: unknown): boolean {
  if (existing === undefined) return true;
  if (!existing || typeof existing !== "object" || Array.isArray(existing)) return false;
  const obj = existing as Record<string, unknown>;
  if (Object.keys(obj).some((k) => !OWNED_SL_KEYS.has(k))) return false;
  if (typeof obj.command !== "string" || SHELL_META_RE.test(obj.command)) return false;
  return obj.command.includes("statusline-bridge.mjs");
}

/** 旧版 agy 不支持 `agy usage` 时，无侵入自动挂载 statusLine 桥接（绝不覆盖自定义 statusLine 或符号链接，尊重 AGY_SKIP_STATUSLINE_INSTALL=1） */
export function tryAutoInstallStatuslineBridge(opts: {
  settingsPath: string;
  bridgeScriptPath: string;
  liveQuotaPath?: string;
  env?: NodeJS.ProcessEnv;
}): { installed: boolean; conflict?: "custom" | "skipped" | "invalid" } {
  if ((opts.env?.AGY_SKIP_STATUSLINE_INSTALL ?? process.env.AGY_SKIP_STATUSLINE_INSTALL) === "1") {
    return { installed: false, conflict: "skipped" };
  }
  if (!opts.settingsPath || !opts.bridgeScriptPath || !fs.existsSync(opts.bridgeScriptPath)) {
    return { installed: false, conflict: "skipped" };
  }
  let settings: Record<string, unknown> = {};
  let origMode = 0o600;
  if (fs.existsSync(opts.settingsPath)) {
    try {
      const lst = fs.lstatSync(opts.settingsPath);
      if (lst.isSymbolicLink()) return { installed: false, conflict: "invalid" };
      origMode = lst.mode & 0o777;
      const parsed: unknown = JSON.parse(fs.readFileSync(opts.settingsPath, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { installed: false, conflict: "invalid" };
      }
      settings = parsed as Record<string, unknown>;
    } catch {
      return { installed: false, conflict: "invalid" };
    }
  }
  if (!isOwnedBridgeStatusLine(settings.statusLine)) {
    return { installed: false, conflict: "custom" };
  }
  const cmd = opts.liveQuotaPath
    ? `"${process.execPath}" "${opts.bridgeScriptPath}" --output "${path.resolve(opts.liveQuotaPath)}"`
    : `"${process.execPath}" "${opts.bridgeScriptPath}"`;
  settings.statusLine = { type: "command", command: cmd, enabled: true, stack_with_default: true };
  const tmp = `${opts.settingsPath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  try {
    fs.mkdirSync(path.dirname(opts.settingsPath), { recursive: true });
    fs.writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`, { encoding: "utf8", mode: origMode });
    fs.chmodSync(tmp, origMode);
    fs.renameSync(tmp, opts.settingsPath);
    return { installed: true };
  } catch {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    return { installed: false, conflict: "invalid" };
  }
}

/**
 * 职责：执行单目标官方周配额刷新——优先直连 `agy usage --json`（无需 statusLine 配置），旧版 CLI 自动无侵入挂载桥接并回退 `agy models`。
 */
export async function executeAgyQuotaTarget(
  agyBin: string,
  target: AgyQuotaSyncTarget,
  runCmd: AgyCommandRunner = defaultAgyCommandRunner
): Promise<AgyQuotaExecResult> {
  const usageRes = await runCmd(agyBin, ["usage", "--json"], target.env);
  if (usageRes.ok) {
    const pools = parseAgyUsageQuotaJson(usageRes.stdout);
    if (pools) {
      const logEmail = target.cliDir ? detectAccountEmailFromLogs([target.cliDir]) : undefined;
      const resolvedEmail = logEmail || target.fallbackAccountEmail || "";
      writeLiveQuotaFileAtomic(target.liveQuotaPath, pools, resolvedEmail);
      if (target.mirrorOnEmailMatch) {
        if (logEmail && logEmail === target.mirrorOnEmailMatch.accountEmail) {
          writeLiveQuotaFileAtomic(target.mirrorOnEmailMatch.liveQuotaPath, pools, logEmail);
          return { ok: true };
        }
        return {
          ok: false,
          error: target.sourceId?.startsWith("native:")
            ? "当前原生 agy 登录账号与该账号不一致，切回该账号后再点刷新即可更新"
            : "当前 agy 登录账号与该 T3 账号不一致，请运行 npm run statusline:login",
        };
      }
      return { ok: true };
    }
  }

  const combinedOut = `${usageRes.stderr}\n${usageRes.stdout}`;
  const usageUnsupported = USAGE_UNSUPPORTED_RE.test(combinedOut);
  let bridgeReady = Boolean(target.bridgeEnabled);
  let installConflict: "custom" | "skipped" | "invalid" | undefined;
  if (!bridgeReady && usageUnsupported && target.settingsPath && target.bridgeScriptPath) {
    const autoRes = tryAutoInstallStatuslineBridge({
      settingsPath: target.settingsPath,
      bridgeScriptPath: target.bridgeScriptPath,
      liveQuotaPath: target.sourceId ? target.liveQuotaPath : undefined,
      env: target.env,
    });
    if (autoRes.installed) bridgeReady = true;
    else installConflict = autoRes.conflict;
  }

  if (bridgeReady) {
    const beforeMtime = getLatestQuotaFileMtimeMs([target.liveQuotaPath]);
    const modelsRes = await runCmd(agyBin, ["models"], target.env);
    if (modelsRes.ok) {
      if (target.mirrorOnEmailMatch) {
        try {
          const afterMtime = getLatestQuotaFileMtimeMs([target.liveQuotaPath]);
          const parsed = JSON.parse(fs.readFileSync(target.liveQuotaPath, "utf8")) as {
            accountEmail?: unknown;
            pools?: Record<string, ParsedWeeklyQuotaPool>;
          };
          const email = typeof parsed.accountEmail === "string" ? parsed.accountEmail.trim().toLowerCase() : "";
          if (afterMtime >= beforeMtime && email === target.mirrorOnEmailMatch.accountEmail && parsed.pools) {
            writeLiveQuotaFileAtomic(target.mirrorOnEmailMatch.liveQuotaPath, parsed.pools, email);
            return { ok: true };
          }
        } catch { /* 邮箱无法核验时拒绝镜像防串号 */ }
        return {
          ok: false,
          error: target.sourceId?.startsWith("native:")
            ? "当前原生 agy 登录账号与该账号不一致，切回该账号后再点刷新即可更新"
            : "当前 agy 登录账号与该 T3 账号不一致，请运行 npm run statusline:login",
        };
      }
      return { ok: true };
    }
  }

  if (usageUnsupported) {
    if (installConflict === "custom") {
      return { ok: false, error: "当前 agy 版本不支持 agy usage，且检测到已有自定义 statusLine 未覆盖，请升级 agy" };
    }
    return { ok: false, error: "当前 agy 版本不支持 agy usage，请升级 agy 或运行 npm run statusline:install" };
  }
  return { ok: false };
}

/** 读取一组 live-quota.json 文件中的最新修改时间戳（毫秒，无有效文件返回 0） */
export function getLatestQuotaFileMtimeMs(paths: string[]): number {
  let latest = 0;
  for (const p of paths) {
    if (!p) continue;
    try {
      const m = fs.statSync(p).mtimeMs;
      if (Number.isFinite(m) && m > latest) latest = m;
    } catch { /* 忽略不存在或瞬态不可读文件 */ }
  }
  return latest;
}

/** 唤醒式配额刷新器依赖注入项 */
export interface WakeQuotaRefresherOptions {
  getLatestQuotaMtimeMs: () => number; // 获取当前 live-quota.json 最新更新时间
  getUsageSig: () => string; // 获取当前消费总量轻量指纹（来自已计算的 summary）
  triggerRefresh: () => Promise<LiveQuotaRefreshOutcome>; // 异步触发官方 agy models 刷新
  usageStaleMs?: number; // 产生新消耗后，距上次刷新超过该时长即立刻补刷（默认 5 分钟）
  browserStaleMs?: number; // 浏览器打开看板时，距上次刷新超过该时长即立刻补刷（默认 30 分钟）
  cooldownMs?: number; // 两次唤醒刷新之间的最小冷却间隔（默认 5 分钟）
  now?: () => number;
}

/** 创建带单飞与冷却保护的非阻塞唤醒配额刷新器（夜间无新消耗且无浏览器访问时零请求） */
export function createWakeQuotaRefresher(opts: WakeQuotaRefresherOptions) {
  const usageStaleMs = opts.usageStaleMs ?? 5 * 60_000;
  const browserStaleMs = opts.browserStaleMs ?? 30 * 60_000;
  const cooldownMs = opts.cooldownMs ?? 5 * 60_000;
  const now = opts.now ?? Date.now;

  let initialized = false;
  let lastUsageSig = "";
  let lastWakeAttemptAt = 0;
  let inFlight = false;

  return {
    /** 在 /api/summary 返回响应后非阻塞检查是否需要后台补刷官方配额，返回是否已触发 */
    maybeWake(ctx: { isBrowser: boolean; usageSig?: string; onRefreshed?: () => void }): boolean {
      const curNow = now();
      const curSig = ctx.usageSig ?? opts.getUsageSig();
      const usageChanged = initialized && Boolean(curSig) && curSig !== lastUsageSig;
      if (!initialized && curSig) {
        initialized = true;
        lastUsageSig = curSig;
      }
      if (inFlight) return false;
      if (lastWakeAttemptAt > 0 && curNow - lastWakeAttemptAt < cooldownMs) return false;

      const latestMtime = opts.getLatestQuotaMtimeMs();
      const quotaAgeMs = latestMtime > 0 ? Math.max(0, curNow - latestMtime) : Number.POSITIVE_INFINITY;
      const shouldWakeByUsage = usageChanged && quotaAgeMs >= usageStaleMs;
      const shouldWakeByBrowser = ctx.isBrowser && quotaAgeMs >= browserStaleMs;
      if (!shouldWakeByUsage && !shouldWakeByBrowser) return false;

      if (curSig) lastUsageSig = curSig;
      lastWakeAttemptAt = curNow;
      inFlight = true;
      void Promise.resolve()
        .then(() => opts.triggerRefresh())
        .then((outcome) => {
          if (outcome?.ok) ctx.onRefreshed?.();
        })
        .catch(() => { /* 静默吞掉后台刷新异常 */ })
        .finally(() => {
          inFlight = false;
        });
      return true;
    },
  };
}
