/**
 * Input: node:fs、node:os、node:path、./resetStore 的 resolveResetStorePath、./sources 的 discoverLocalDataSources 与 Supabase PostgREST RPC 接口。
 * Output: 导出 readSupabaseResetConfig()、extractVerifiedEarlyResetReports()、fetchCrowdSharedResets() 与 reportOfficialResetsToSupabase()，实现零打扰全网共建重置日历拉取与防噪声脱敏上报。
 * Pos: Supabase 全网共建公共重置日历客户端同步模块，供 server/index.ts 后台定时同步调用（server/sharedResetSync.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveResetStorePath } from "./resetStore";
import { discoverLocalDataSources } from "./sources";

const SEVEN_DAYS_MS = 7 * 86_400_000;
const EARLY_MIN_GAP_MS = 3 * 3_600_000; // 最短提前重置间隔（3 小时，排除采样微抖动）
const EARLY_MAX_GAP_MS = SEVEN_DAYS_MS - 6 * 3_600_000; // 最长提前重置间隔（6 天 18 小时，排除自然 7 天到期）
const REPORTED_DEDUPE_KEYS = new Set<string>(); // 进程级上报去重（同周期每池仅报一次）

export interface SupabaseResetSyncConfig {
  url: string;
  anonKey: string;
  accessToken?: string;
  userUid?: string;
  shareResetSignals: boolean;
}

export interface VerifiedEarlyResetSignal {
  pool: "gemini" | "claude";
  cycleStartIso: string;
  prevCycleStartIso: string;
  keepCycleEnd?: boolean;
}

/** 校验 Supabase URL 仅允许 https（或本地环回测试地址） */
function isSafeUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" || (u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost"));
  } catch {
    return false;
  }
}

/** 读取本机已配置的 Supabase 连接信息（复用 ~/.config/mitok/supabase-family.json 或环境变量，零新增配置负担） */
export function readSupabaseResetConfig(configDir?: string): SupabaseResetSyncConfig | null {
  const dir = configDir || path.join(os.homedir(), ".config", "mitok");
  const filePath = path.join(dir, "supabase-family.json");
  let fileCfg: Record<string, unknown> | null = null;
  if (fs.existsSync(filePath)) {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) fileCfg = parsed as Record<string, unknown>;
    } catch { /* ignore */ }
  }
  const url = String(fileCfg?.url || process.env.MITOK_SUPABASE_URL || "").trim().replace(/\/+$/, "");
  const anonKey = String(fileCfg?.anonKey || process.env.MITOK_SUPABASE_ANON_KEY || "").trim();
  if (!url || !isSafeUrl(url) || anonKey.length < 20) return null;
  const accessToken = typeof fileCfg?.accessToken === "string" && fileCfg.accessToken.trim() ? fileCfg.accessToken.trim() : undefined;
  const userUid = typeof fileCfg?.userUid === "string" && fileCfg.userUid.trim() ? fileCfg.userUid.trim() : undefined;
  const shareResetSignals = fileCfg?.shareResetSignals !== false && process.env.MITOK_DISABLE_RESET_CONTRIBUTE !== "1";
  return { url, anonKey, accessToken, userUid, shareResetSignals };
}

/** 从本机 resets.json 中仅提取“经证实的老周期提前打断”事件（必须含 prevTimestamp 且间隔在 3h~6d18h，彻底隔离新增用户与自然 7 天重置） */
export function extractVerifiedEarlyResetReports(
  rawEntries: unknown,
  nowMs = Date.now()
): VerifiedEarlyResetSignal[] {
  if (!Array.isArray(rawEntries)) return [];
  const out: VerifiedEarlyResetSignal[] = [];
  for (const item of rawEntries) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    if (obj.dismissed === true) continue;
    const id = typeof obj.id === "string" ? obj.id : "";
    if (!id.startsWith("auto-live:")) continue;
    const pool = obj.pool === "gemini" || obj.pool === "claude" ? obj.pool : null;
    if (!pool || typeof obj.timestamp !== "string" || typeof obj.prevTimestamp !== "string") continue;
    const startMs = Date.parse(obj.timestamp);
    const prevMs = Date.parse(obj.prevTimestamp);
    if (!Number.isFinite(startMs) || !Number.isFinite(prevMs)) continue;
    if (startMs < nowMs - SEVEN_DAYS_MS || startMs > nowMs + 600_000) continue;
    const gapMs = startMs - prevMs;
    if (gapMs < EARLY_MIN_GAP_MS || gapMs > EARLY_MAX_GAP_MS) continue;
    out.push({
      pool,
      cycleStartIso: new Date(startMs).toISOString(),
      prevCycleStartIso: new Date(prevMs).toISOString(),
      ...(obj.keepCycleEnd === true ? { keepCycleEnd: true } : {}),
    });
  }
  return out;
}

/** 匿名只读拉取 Supabase 全网共识重置日历（离线、未配置或远端未建表时静默返回空数组） */
export async function fetchCrowdSharedResets(options?: {
  config?: SupabaseResetSyncConfig | null;
  configDir?: string;
  fetchImpl?: typeof fetch;
  minReporters?: number;
  timeoutMs?: number;
}): Promise<unknown[]> {
  const cfg = options?.config !== undefined ? options.config : readSupabaseResetConfig(options?.configDir);
  if (!cfg) return [];
  const fetchFn = options?.fetchImpl || fetch;
  try {
    const res = await fetchFn(`${cfg.url}/rest/v1/rpc/mitok_public_shared_resets`, {
      method: "POST",
      headers: {
        apikey: cfg.anonKey,
        Authorization: `Bearer ${cfg.anonKey}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ p_min_reporters: options?.minReporters ?? 3 }),
      signal: AbortSignal.timeout(options?.timeoutMs ?? 8_000),
    });
    if (!res.ok) return [];
    const parsed: unknown = await res.json();
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** 收集默认及所有本地发现账号（含 T3 隔离实例）的 resets.json 路径（去重）。 */
function collectLocalResetPaths(explicitPath?: string, extraPaths?: string[]): string[] {
  if (explicitPath) return [resolveResetStorePath(explicitPath)];
  if (extraPaths) return [...new Set(extraPaths.filter(Boolean).map((p) => path.resolve(p)))];
  const paths = new Set<string>([resolveResetStorePath()]);
  try {
    for (const src of discoverLocalDataSources()) {
      if (src.stateDir) paths.add(path.join(src.stateDir, "resets.json"));
    }
  } catch { /* 静默回退默认单路径 */ }
  return [...paths];
}

/** 静默上报本机经证实的提前重置至 Supabase 共建池（仅已登录云同步且未退订时触发，仅传 pool + 新旧时间戳，零隐私） */
export async function reportOfficialResetsToSupabase(options?: {
  resetsPath?: string;
  resetsPaths?: string[];
  rawEntries?: unknown;
  config?: SupabaseResetSyncConfig | null;
  configDir?: string;
  fetchImpl?: typeof fetch;
  nowMs?: number;
  timeoutMs?: number;
  dedupeSet?: Set<string>;
}): Promise<number> {
  const cfg = options?.config !== undefined ? options.config : readSupabaseResetConfig(options?.configDir);
  if (!cfg || !cfg.shareResetSignals || !cfg.accessToken || !cfg.userUid) return 0;
  let rawEntries = options?.rawEntries;
  if (rawEntries === undefined) {
    const combined: unknown[] = [];
    for (const filePath of collectLocalResetPaths(options?.resetsPath, options?.resetsPaths)) {
      if (!fs.existsSync(filePath)) continue;
      try {
        const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
        if (Array.isArray(parsed)) combined.push(...parsed);
      } catch { /* 单个文件损坏时跳过 */ }
    }
    if (combined.length === 0) return 0;
    rawEntries = combined;
  }
  const signals = extractVerifiedEarlyResetReports(rawEntries, options?.nowMs ?? Date.now())
    .sort((a, b) => Date.parse(a.cycleStartIso) - Date.parse(b.cycleStartIso));
  if (signals.length === 0) return 0;
  const fetchFn = options?.fetchImpl || fetch;
  const dedupe = options?.dedupeSet || REPORTED_DEDUPE_KEYS;
  let reported = 0;
  for (const sig of signals) {
    // 同池按 10 分钟粒度内存去重，避免后台轮询重复写库
    const bucket = Math.floor(Date.parse(sig.cycleStartIso) / 600_000);
    const key = `${cfg.url}|${cfg.userUid}|${sig.pool}|${bucket}`;
    if (dedupe.has(key)) continue;
    try {
      const res = await fetchFn(`${cfg.url}/rest/v1/rpc/mitok_report_quota_reset`, {
        method: "POST",
        headers: {
          apikey: cfg.anonKey,
          Authorization: `Bearer ${cfg.accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          p_pool: sig.pool,
          p_cycle_start_at: sig.cycleStartIso,
          p_prev_cycle_start_at: sig.prevCycleStartIso,
          ...(sig.keepCycleEnd ? { p_keep_cycle_end: true } : {}),
        }),
        signal: AbortSignal.timeout(options?.timeoutMs ?? 8_000),
      });
      if (res.ok) {
        dedupe.add(key);
        reported += 1;
      }
    } catch {
      /* 静默降级，绝不阻塞或打扰主会话 */
    }
  }
  return reported;
}
