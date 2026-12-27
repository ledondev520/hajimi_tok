/**
 * Input: 浏览器原生 fetch、localStorage、标准 Supabase GoTrue/PostgREST HTTP 协议、../lib/models 的 canonicalizeModelName 及 VITE_SUPABASE_* 环境变量。
 * Output: 导出线上竞技台与家庭车共用配置读取、URL 标签定位辅助、本机一键直连协议（encodeConnectArenaHash/decodeConnectArenaHash/buildJoinCommandFromConfig/buildShortJoinCommand）、OAuth/SSO/邮箱会话管理、榜单聚合与私密家庭车读写接口。
 * Pos: 独立线上「Token 竞技台 & 家庭车」前端数据与鉴权核心层（src/arena/arenaApi.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */

import { canonicalizeModelName } from "../lib/models";
export type ArenaTab = "arena" | "family";

export interface ArenaConnectPayload {
  url: string;
  anonKey: string;
  authProvider: string;
  providerLabel: string;
  arenaUrl: string;
}

const CONNECT_ARENA_PREFIX = "#connect_arena=";

function toBase64Url(str: string): string {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(b64: string): string {
  const padded = b64.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((b64.length + 3) % 4);
  const bin = atob(padded);
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

export function encodeConnectArenaUrl(payload: ArenaConnectPayload, localBase = "http://127.0.0.1:4318/"): string {
  const cleanBase = localBase.replace(/#.*$/, "");
  return `${cleanBase}${CONNECT_ARENA_PREFIX}${toBase64Url(JSON.stringify(payload))}`;
}

export function decodeConnectArenaHash(hash: string): ArenaConnectPayload | null {
  if (!hash || !hash.startsWith(CONNECT_ARENA_PREFIX)) return null;
  try {
    const raw = JSON.parse(fromBase64Url(hash.slice(CONNECT_ARENA_PREFIX.length))) as Partial<ArenaConnectPayload>;
    const url = String(raw?.url || "").trim().replace(/\/+$/, "");
    const anonKey = String(raw?.anonKey || "").trim();
    if (!url || anonKey.length < 20) return null;
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost"))) {
      return null;
    }
    return {
      url,
      anonKey,
      authProvider: String(raw?.authProvider || "").trim(),
      providerLabel: String(raw?.providerLabel || "云端账号").trim() || "云端账号",
      arenaUrl: String(raw?.arenaUrl || "").trim(),
    };
  } catch {
    return null;
  }
}

function shSafeDoubleQuote(val: string): string {
  // 禁止单引号与命令替换字符，确保嵌入外层 bash -c '...' 与内层 "..." 均安全可读
  const clean = String(val || "").replace(/['`$"\\;\r\n]/g, "");
  return `"${clean}"`;
}

/** 根据当前线上竞技台配置生成通用公开版 1 行直连命令（优先拉公开 GitHub，免内部私有分支与 SSH Key） */
export function buildJoinCommandFromConfig(
  cfg: Pick<ArenaClientConfig, "url" | "anonKey" | "authProvider" | "providerLabel">,
  arenaPageUrl: string,
  fallbackRepoUrl = ""
): string {
  const pubRepo = "https://github.com/ledondev520/hajimi_tok.git";
  const cloneClause = fallbackRepoUrl
    ? `git clone --depth 1 ${pubRepo} "$D" || git clone --depth 1 ${shSafeDoubleQuote(fallbackRepoUrl)} "$D"`
    : `git clone --depth 1 ${pubRepo} "$D"`;
  const parts = [
    "--bootstrap --join",
    `--url ${shSafeDoubleQuote(cfg.url)}`,
    `--anon-key ${shSafeDoubleQuote(cfg.anonKey)}`,
    ...(cfg.authProvider ? [`--provider ${shSafeDoubleQuote(cfg.authProvider)}`] : []),
    ...(cfg.providerLabel ? [`--label ${shSafeDoubleQuote(cfg.providerLabel)}`] : []),
    ...(arenaPageUrl ? [`--arena-url ${shSafeDoubleQuote(arenaPageUrl)}`] : []),
  ];
  return `bash -c 'set -e; D="$HOME/mitok"; if [ -d "$D/.git" ]; then git -C "$D" pull --ff-only || true; else ${cloneClause}; fi; cd "$D" && node scripts/join-arena.mjs ${parts.join(" ")}'`;
}

/** 生成极短的一键直连托管脚本命令（curl -fsSL <站点>/join.sh | bash），隐藏冗长 Anon Key 与多参数 */
export function buildShortJoinCommand(arenaPageUrl: string): string {
  const trimmed = String(arenaPageUrl || "").trim();
  if (!trimmed) return "";
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "https:" && u.protocol !== "http:") return "";
    const base = u.pathname.endsWith("/") || /\/[^/]+\.[a-z0-9]+$/i.test(u.pathname) ? `${u.origin}${u.pathname}` : `${u.origin}${u.pathname}/`;
    return `curl -fsSL ${new URL("join.sh", base).toString().replace(/['`$"\\;\s]/g, "")} | bash`;
  } catch { return ""; }
}

export function parseArenaTabFromLocation(search: string, hash = ""): ArenaTab {
  const q = new URLSearchParams(search || "").get("tab")?.trim().toLowerCase();
  if (q === "family" || q === "arena") return q;
  const h = String(hash || "").replace(/^#/, "").trim().toLowerCase();
  if (h === "family" || h === "arena") return h;
  return "arena";
}

export function buildArenaTabUrl(baseUrl: string, tab: ArenaTab): string {
  const trimmed = String(baseUrl || "").trim();
  if (!trimmed) return "";
  try {
    const u = new URL(trimmed);
    u.searchParams.set("tab", tab);
    return u.toString();
  } catch {
    const sep = trimmed.includes("?") ? "&" : "?";
    return `${trimmed}${sep}tab=${tab}`;
  }
}

export interface ArenaClientConfig {
  url: string;
  anonKey: string;
  authProvider: string;
  providerLabel: string;
  joinPrompt: string;
  fallbackRepoUrl: string;
}

export interface ArenaSession {
  accessToken: string;
  refreshToken: string;
  expiresAtMs: number;
  userUid: string;
  userLabel: string;
}

export interface ArenaModelStat {
  m: string;
  t: number;
  c: number;
  n: number;
  h: number;
  tps: number;
}

export interface ArenaRawEntry {
  user_uid: string;
  display_name: string;
  is_anonymous: boolean;
  opted_in: boolean;
  today_date: string;
  today_tokens: number;
  today_cost_usd: number;
  week_tokens: number;
  week_cost_usd: number;
  week_call_count: number;
  week_cache_hit_rate: number;
  week_avg_tps: number;
  lifetime_tokens: number;
  lifetime_cache_hit_rate: number;
  lifetime_avg_tps: number;
  today_models?: ArenaModelStat[];
  week_models?: ArenaModelStat[];
  lifetime_models?: ArenaModelStat[];
  synced_at: string;
}

export type ArenaPeriod = "7d" | "today" | "all";
export type ArenaSortKey = "tokens" | "cache" | "tps";

export interface ArenaRankedRow {
  rank: number;
  userUid: string;
  displayName: string;
  isAnonymous: boolean;
  isSelf: boolean;
  tokens: number;
  costUsd: number;
  callCount: number;
  cacheHitRate: number;
  avgTps: number;
  syncedAt: string;
  sharePct: number;
  primaryModel: string;
  primaryModelShare: number;
  modelStats: ArenaModelStat[];
}

export interface ArenaModelOption {
  modelName: string;
  totalTokens: number;
  userCount: number;
}

export interface ArenaBoardModel {
  rows: ArenaRankedRow[];
  selfRow: ArenaRankedRow | null;
  availableModels: ArenaModelOption[];
  activeModel: string;
  benchmarks: {
    totalParticipants: number;
    activeParticipants: number;
    totalTokens: number;
    totalCostUsd: number;
    avgCacheHitRate: number;
    medianCacheHitRate: number;
    avgTps: number;
    medianTps: number;
  };
}

export interface OnlineFamilyGroup {
  id: string;
  name: string;
  invite_code: string;
  seat_count: number;
  owner_uid: string;
  owner_label: string;
}

export interface OnlineFamilyMember {
  id: string;
  label: string;
  isOwner: boolean;
  isSelf: boolean;
  action: "normal" | "warn" | "pause";
  costUsd: number;
  totalTokens: number;
  cacheHitRate: number;
  effectiveSharePct: number;
  usedPoolPct: number | null;
  usedPctOfFairShare: number | null;
  shareOfReportedPct: number;
  status: "ok" | "warn" | "over" | "paused" | "grace";
  offlineHours: number | null;
}

export interface OnlineFamilyDetail {
  group: OnlineFamilyGroup;
  isOwner: boolean;
  officialRemainingPct: number | null;
  officialResetInHours: number | null;
  reportedTotalCostUsd: number;
  estimatedPoolCapUsd: number | null;
  graceActive: boolean;
  members: OnlineFamilyMember[];
}

export interface AdminFamilyMemberSummary {
  user_uid: string;
  display_name: string;
  role: "owner" | "member";
  action: "normal" | "warn" | "pause";
  cost_usd: number;
  total_tokens: number;
  cache_hit_rate: number;
  effective_share_pct: number;
  share_of_reported_pct: number;
  used_pool_pct: number | null;
  last_seen_at: string | null;
}

export interface AdminFamilyGroupSummary {
  id: string;
  name: string;
  seat_count: number;
  owner_uid: string;
  owner_label: string;
  created_at: string;
  member_count: number;
  reported_total_cost_usd: number;
  reported_total_tokens: number;
  official_remaining_pct: number | null;
  estimated_pool_cap_usd: number | null;
  members: AdminFamilyMemberSummary[];
}

export interface AdminFamilyOverview {
  isAdmin: boolean;
  isOwner: boolean;
  groups: AdminFamilyGroupSummary[];
  admins: Array<{ user_uid: string; role: "owner" | "admin"; display_name: string; created_at: string }>;
  knownUsers: Array<{ user_uid: string; display_name: string }>;
}

const SESSION_KEY = "mitok_arena_session_v1";
const CUSTOM_CFG_KEY = "mitok_arena_custom_cfg_v1";
const DEFAULT_JOIN_PROMPT =
  "bash -c 'set -e; D=\"$HOME/mitok\"; if [ -d \"$D/.git\" ]; then git -C \"$D\" pull --ff-only; else git clone --depth 1 https://github.com/ledondev520/hajimi_tok.git \"$D\"; fi; cd \"$D\" && npm install --no-audit --no-fund && npm run build && npm run service:install'";

export function loadArenaConfig(): ArenaClientConfig {
  const envUrl = String(import.meta.env.VITE_SUPABASE_URL || "").trim().replace(/\/+$/, "");
  const envKey = String(import.meta.env.VITE_SUPABASE_ANON_KEY || "").trim();
  const envProvider = String(import.meta.env.VITE_SUPABASE_AUTH_PROVIDER || "").trim();
  const envLabel = String(import.meta.env.VITE_SUPABASE_PROVIDER_LABEL || "云端账号").trim() || "云端账号";
  const envPrompt = String(import.meta.env.VITE_ARENA_JOIN_PROMPT || "").trim();
  const fallbackRepoUrl = String(import.meta.env.VITE_ARENA_FALLBACK_REPO_URL || "").trim();
  const arenaPageUrl = typeof window !== "undefined" ? `${window.location.origin}${window.location.pathname}` : "";
  if (envUrl && envKey) {
    const base = { url: envUrl, anonKey: envKey, authProvider: envProvider, providerLabel: envLabel };
    return { ...base, joinPrompt: envPrompt || buildShortJoinCommand(arenaPageUrl) || buildJoinCommandFromConfig(base, arenaPageUrl, fallbackRepoUrl), fallbackRepoUrl };
  }
  try {
    const saved = JSON.parse(localStorage.getItem(CUSTOM_CFG_KEY) || "null") as Partial<ArenaClientConfig> | null;
    if (saved?.url && saved?.anonKey) {
      const base = {
        url: String(saved.url).trim().replace(/\/+$/, ""),
        anonKey: String(saved.anonKey).trim(),
        authProvider: String(saved.authProvider || "").trim(),
        providerLabel: String(saved.providerLabel || "云端账号").trim() || "云端账号",
      };
      return { ...base, joinPrompt: envPrompt || buildJoinCommandFromConfig(base, arenaPageUrl, fallbackRepoUrl), fallbackRepoUrl };
    }
  } catch { /* ignore */ }
  return { url: "", anonKey: "", authProvider: "", providerLabel: "云端账号", joinPrompt: envPrompt || DEFAULT_JOIN_PROMPT, fallbackRepoUrl };
}

export function saveCustomArenaConfig(cfg: ArenaClientConfig): void {
  localStorage.setItem(CUSTOM_CFG_KEY, JSON.stringify({ ...cfg, url: cfg.url.trim().replace(/\/+$/, "") }));
}

function decodeJwt(token: string): Record<string, unknown> | null {
  try {
    const parts = token.split(".");
    if (parts.length < 2) return null;
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(atob(b64)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function extractUser(user: Record<string, unknown> | null | undefined, token: string): { uid: string; label: string } {
  const jwt = decodeJwt(token);
  const meta = ((user?.user_metadata || jwt?.user_metadata || {}) as Record<string, unknown>);
  const uid = String(user?.id || jwt?.sub || "").trim();
  const email = String(user?.email || jwt?.email || "").trim();
  const prefix = email.includes("@") ? email.split("@")[0] : "";
  const label = String(meta.name || meta.full_name || meta.preferred_username || meta.sso_mis || prefix || uid.slice(0, 8) || "成员").trim().slice(0, 32);
  return { uid, label };
}

export function loadStoredSession(): ArenaSession | null {
  try {
    const raw = JSON.parse(localStorage.getItem(SESSION_KEY) || "null") as ArenaSession | null;
    if (raw?.accessToken && raw?.userUid) return raw;
  } catch { /* ignore */ }
  return null;
}

export function clearStoredSession(): void {
  localStorage.removeItem(SESSION_KEY);
}

function saveSession(s: ArenaSession): ArenaSession {
  localStorage.setItem(SESSION_KEY, JSON.stringify(s));
  return s;
}

export async function consumeOAuthHashIfPresent(cfg: ArenaClientConfig): Promise<ArenaSession | null> {
  if (!cfg.url || !cfg.anonKey || typeof window === "undefined") return null;
  const rawHash = window.location.hash || "";
  if (!rawHash.includes("access_token=")) return null;
  const params = new URLSearchParams(rawHash.replace(/^#/, ""));
  const accessToken = params.get("access_token")?.trim() || "";
  const refreshToken = params.get("refresh_token")?.trim() || "";
  window.history.replaceState(null, "", window.location.pathname + window.location.search);
  if (!accessToken) return null;
  const res = await fetch(`${cfg.url}/auth/v1/user`, {
    headers: { apikey: cfg.anonKey, Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) return null;
  const userObj = (await res.json()) as Record<string, unknown>;
  const u = extractUser(userObj, accessToken);
  const jwt = decodeJwt(accessToken);
  return saveSession({
    accessToken,
    refreshToken,
    expiresAtMs: typeof jwt?.exp === "number" ? jwt.exp * 1000 : Date.now() + 3600_000,
    userUid: u.uid,
    userLabel: u.label,
  });
}

export const ARENA_ENTRIES_QUERY =
  "mitok_arena_entries?select=user_uid,display_name,is_anonymous,opted_in,today_date,today_tokens,today_cost_usd,week_tokens,week_cost_usd,week_call_count,week_cache_hit_rate,week_avg_tps,lifetime_tokens,lifetime_cache_hit_rate,lifetime_avg_tps,today_models,week_models,lifetime_models,synced_at&opted_in=eq.true&order=week_tokens.desc&limit=200";

let inFlightSessionRefresh: Promise<ArenaSession | null> | null = null;

export async function ensureFreshSession(cfg: ArenaClientConfig, session: ArenaSession | null): Promise<ArenaSession | null> {
  if (!session) return null;
  if (!session.expiresAtMs || session.expiresAtMs - Date.now() > 120_000) return session;
  if (!session.refreshToken) { clearStoredSession(); return null; }
  if (inFlightSessionRefresh) return inFlightSessionRefresh;
  inFlightSessionRefresh = (async () => {
    try {
      const res = await fetch(`${cfg.url}/auth/v1/token?grant_type=refresh_token`, {
        method: "POST",
        headers: { apikey: cfg.anonKey, "Content-Type": "application/json" },
        body: JSON.stringify({ refresh_token: session.refreshToken }),
      });
      if (!res.ok) { clearStoredSession(); return null; }
      const data = (await res.json()) as { access_token?: string; refresh_token?: string; expires_in?: number; user?: Record<string, unknown> };
      if (!data.access_token) { clearStoredSession(); return null; }
      const u = extractUser(data.user, data.access_token);
      return saveSession({
        accessToken: data.access_token,
        refreshToken: data.refresh_token || session.refreshToken,
        expiresAtMs: Date.now() + (Number(data.expires_in) || 3600) * 1000,
        userUid: u.uid || session.userUid,
        userLabel: u.label || session.userLabel,
      });
    } catch {
      return null;
    } finally {
      inFlightSessionRefresh = null;
    }
  })();
  return inFlightSessionRefresh;
}

export async function emailPasswordAuth(cfg: ArenaClientConfig, email: string, password: string, signup: boolean): Promise<{ session?: ArenaSession; message?: string }> {
  const endpoint = signup ? `${cfg.url}/auth/v1/signup` : `${cfg.url}/auth/v1/token?grant_type=password`;
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { apikey: cfg.anonKey, "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  const text = await res.text();
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try { const j = JSON.parse(text) as { message?: string; error_description?: string; msg?: string }; msg = j.message || j.error_description || j.msg || msg; } catch { /* ignore */ }
    throw new Error(msg);
  }
  const data = JSON.parse(text) as { access_token?: string; refresh_token?: string; expires_in?: number; user?: Record<string, unknown> };
  if (!data.access_token) return { message: "注册成功，请查收验证邮件后再登录。" };
  const u = extractUser(data.user, data.access_token);
  return {
    session: saveSession({
      accessToken: data.access_token,
      refreshToken: data.refresh_token || "",
      expiresAtMs: Date.now() + (Number(data.expires_in) || 3600) * 1000,
      userUid: u.uid,
      userLabel: u.label,
    }),
  };
}

export async function pgPublicSelect<T = unknown>(cfg: ArenaClientConfig, relPath: string): Promise<T> {
  const res = await fetch(`${cfg.url}/rest/v1/${relPath}`, {
    method: "GET",
    headers: { apikey: cfg.anonKey, Authorization: `Bearer ${cfg.anonKey}`, Accept: "application/json" },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (text.trim() ? JSON.parse(text) : []) as T;
}

export async function pgCall<T = unknown>(
  cfg: ArenaClientConfig,
  session: ArenaSession,
  relPath: string,
  init: { method?: string; body?: unknown; prefer?: string } = {}
): Promise<T> {
  const headers: Record<string, string> = {
    apikey: cfg.anonKey,
    Authorization: `Bearer ${session.accessToken}`,
    Accept: "application/json",
  };
  if (init.body !== undefined) headers["Content-Type"] = "application/json";
  if (init.prefer) headers.Prefer = init.prefer;
  const res = await fetch(`${cfg.url}/rest/v1/${relPath}`, {
    method: init.method || "GET",
    headers,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try { const j = JSON.parse(text) as { message?: string; error?: string }; msg = j.message || j.error || msg; } catch { /* ignore */ }
    throw new Error(msg);
  }
  if (!text.trim()) return null as T;
  return JSON.parse(text) as T;
}

export function localTodayDateKey(now = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

function computeMedian(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function normalizeArenaModels(raw: unknown): ArenaModelStat[] {
  if (!Array.isArray(raw)) return [];
  const merged = new Map<string, { t: number; c: number; n: number; hw: number; tpsW: number; tpsDen: number }>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Partial<ArenaModelStat>;
    const m = canonicalizeModelName(String(obj.m || ""));
    const t = Math.max(0, Number(obj.t) || 0);
    if (!m || t <= 0 || m.toLowerCase() === "orchestrator" || m.toLowerCase() === "unknown model") continue;
    const cur = merged.get(m) || { t: 0, c: 0, n: 0, hw: 0, tpsW: 0, tpsDen: 0 };
    const h = Math.max(0, Math.min(1, Number(obj.h) || 0));
    const tps = Math.max(0, Number(obj.tps) || 0);
    cur.t += t; cur.c += Math.max(0, Number(obj.c) || 0); cur.n += Math.max(0, Number(obj.n) || 0);
    cur.hw += h * t;
    if (tps > 0) { cur.tpsW += tps * t; cur.tpsDen += t; }
    merged.set(m, cur);
  }
  return [...merged.entries()]
    .sort((a, b) => b[1].t - a[1].t)
    .map(([m, v]) => ({
      m, t: Math.round(v.t), c: Math.round(v.c * 10000) / 10000, n: Math.round(v.n),
      h: v.t > 0 ? Math.round((v.hw / v.t) * 10000) / 10000 : 0,
      tps: v.tpsDen > 0 ? Math.round((v.tpsW / v.tpsDen) * 100) / 100 : 0,
    }));
}

/** 计算指定周期与可选模型筛选下的竞技台排行榜与全员基准（按消耗量加权均值 + 按人头中位数） */
export function computeArenaBoard(
  entries: ArenaRawEntry[],
  period: ArenaPeriod,
  sortKey: ArenaSortKey,
  selfUid: string,
  todayDate = localTodayDateKey(),
  modelFilter = ""
): ArenaBoardModel {
  const opted = entries.filter((e) => e.opted_in !== false);
  const activeModel = modelFilter.trim() ? canonicalizeModelName(modelFilter) : "";
  const modelTotals = new Map<string, { totalTokens: number; userCount: number }>();
  const refNowMs = todayDate === localTodayDateKey() ? Date.now() : Date.parse(`${todayDate}T23:59:59.999Z`);

  const prepared = opted.map((e) => {
    const isTodayFresh = e.today_date === todayDate;
    const syncedMs = Date.parse(e.synced_at || "");
    const isWeekFresh = Number.isFinite(syncedMs) && Number.isFinite(refNowMs) && refNowMs - syncedMs <= 7 * 86_400_000;
    const isPeriodFresh = period === "all" || (period === "today" ? isTodayFresh : isWeekFresh);
    const modelStats = normalizeArenaModels(period === "today" ? (isTodayFresh ? e.today_models : []) : period === "all" ? e.lifetime_models : isWeekFresh ? e.week_models : []);
    let modelSumTokens = 0, modelSumCost = 0, modelSumCalls = 0, modelHitNum = 0, modelTpsNum = 0, modelTpsDen = 0;
    for (const ms of modelStats) {
      modelSumTokens += ms.t; modelSumCost += ms.c; modelSumCalls += ms.n; modelHitNum += ms.h * ms.t;
      if (ms.tps > 0) { modelTpsNum += ms.tps * ms.t; modelTpsDen += ms.t; }
      if (ms.m.toLowerCase() === "unknown model") continue;
      const agg = modelTotals.get(ms.m) || { totalTokens: 0, userCount: 0 };
      agg.totalTokens += ms.t; agg.userCount += 1; modelTotals.set(ms.m, agg);
    }
    const baseTokens = period === "today" ? (isTodayFresh ? Number(e.today_tokens) || 0 : 0) : period === "all" ? Number(e.lifetime_tokens) || 0 : isWeekFresh ? Number(e.week_tokens) || 0 : 0;
    const baseCostUsd = period === "today" ? (isTodayFresh ? Number(e.today_cost_usd) || modelSumCost : 0) : period === "all" ? (modelSumCost > 0 ? modelSumCost : Number(e.week_cost_usd) || 0) : isWeekFresh ? Number(e.week_cost_usd) || 0 : 0;
    const baseCacheHitRate = period === "today" ? (isTodayFresh ? (modelSumTokens > 0 ? modelHitNum / modelSumTokens : Number(e.week_cache_hit_rate) || 0) : 0) : period === "all" ? (Number(e.lifetime_cache_hit_rate) || (modelSumTokens > 0 ? modelHitNum / modelSumTokens : 0)) : isWeekFresh ? Number(e.week_cache_hit_rate) || 0 : 0;
    const baseAvgTps = period === "today" ? (isTodayFresh ? (modelTpsDen > 0 ? modelTpsNum / modelTpsDen : Number(e.week_avg_tps) || 0) : 0) : period === "all" ? (Number(e.lifetime_avg_tps) || (modelTpsDen > 0 ? modelTpsNum / modelTpsDen : 0)) : isWeekFresh ? Number(e.week_avg_tps) || 0 : 0;
    const baseCallCount = period === "7d" ? (isWeekFresh ? Number(e.week_call_count) || 0 : 0) : isPeriodFresh ? (modelSumCalls > 0 ? modelSumCalls : Number(e.week_call_count) || 0) : 0;
    const shareBase = Math.max(baseTokens, modelSumTokens);
    return { e, baseTokens, baseCostUsd, baseCacheHitRate, baseAvgTps, baseCallCount, modelStats, shareBase };
  });

  const availableModels: ArenaModelOption[] = [...modelTotals.entries()]
    .map(([modelName, v]) => ({ modelName, totalTokens: v.totalTokens, userCount: v.userCount }))
    .sort((a, b) => b.totalTokens - a.totalTokens);

  const rawRows = prepared.flatMap(({ e, baseTokens, baseCostUsd, baseCacheHitRate, baseAvgTps, baseCallCount, modelStats, shareBase }) => {
    if (activeModel) {
      const hit = modelStats.find((ms) => ms.m === activeModel);
      if (!hit || hit.t <= 0) return [];
      return [{
        userUid: e.user_uid,
        displayName: e.display_name || "匿名极客",
        isAnonymous: Boolean(e.is_anonymous),
        isSelf: e.user_uid === selfUid,
        tokens: hit.t,
        costUsd: hit.c,
        callCount: hit.n,
        cacheHitRate: Math.max(0, Math.min(1, hit.h)),
        avgTps: Math.max(0, hit.tps),
        syncedAt: e.synced_at || "",
        primaryModel: hit.m,
        primaryModelShare: shareBase > 0 ? Math.min(1, hit.t / shareBase) : 1,
        modelStats,
      }];
    }
    const top = modelStats[0];
    return [{
      userUid: e.user_uid,
      displayName: e.display_name || "匿名极客",
      isAnonymous: Boolean(e.is_anonymous),
      isSelf: e.user_uid === selfUid,
      tokens: baseTokens,
      costUsd: baseCostUsd,
      callCount: baseCallCount,
      cacheHitRate: Math.max(0, Math.min(1, baseCacheHitRate)),
      avgTps: Math.max(0, baseAvgTps),
      syncedAt: e.synced_at || "",
      primaryModel: top?.m || "",
      primaryModelShare: top && shareBase > 0 ? Math.min(1, top.t / shareBase) : 0,
      modelStats,
    }];
  });

  const active = rawRows.filter((r) => r.tokens > 0);
  const totalTokens = active.reduce((s, r) => s + r.tokens, 0);
  const totalCostUsd = active.reduce((s, r) => s + r.costUsd, 0);
  const cachePool = active.length > 0 ? active : rawRows;
  const cacheWeightSum = cachePool.reduce((s, r) => s + (r.tokens > 0 ? r.tokens : 1), 0);
  const avgCacheHitRate = cacheWeightSum > 0
    ? cachePool.reduce((s, r) => s + r.cacheHitRate * (r.tokens > 0 ? r.tokens : 1), 0) / cacheWeightSum
    : 0;
  const medianCacheHitRate = computeMedian(cachePool.map((r) => r.cacheHitRate));
  const tpsPool = cachePool.filter((r) => r.avgTps > 0);
  const tpsWeightSum = tpsPool.reduce((s, r) => s + (r.tokens > 0 ? r.tokens : 1), 0);
  const avgTps = tpsWeightSum > 0
    ? tpsPool.reduce((s, r) => s + r.avgTps * (r.tokens > 0 ? r.tokens : 1), 0) / tpsWeightSum
    : 0;
  const medianTps = computeMedian(tpsPool.map((r) => r.avgTps));

  rawRows.sort((a, b) => {
    if (sortKey === "cache") return b.cacheHitRate - a.cacheHitRate || b.tokens - a.tokens;
    if (sortKey === "tps") return b.avgTps - a.avgTps || b.tokens - a.tokens;
    return b.tokens - a.tokens || b.cacheHitRate - a.cacheHitRate;
  });

  const maxTokens = Math.max(1, ...rawRows.map((r) => r.tokens));
  const rows: ArenaRankedRow[] = rawRows.map((r, i) => ({
    ...r,
    rank: i + 1,
    sharePct: Math.round((r.tokens / maxTokens) * 1000) / 10,
  }));

  return {
    rows,
    selfRow: rows.find((r) => r.isSelf) || null,
    availableModels,
    activeModel,
    benchmarks: {
      totalParticipants: activeModel ? rows.length : opted.length,
      activeParticipants: active.length,
      totalTokens,
      totalCostUsd,
      avgCacheHitRate,
      medianCacheHitRate,
      avgTps: Math.round(avgTps * 10) / 10,
      medianTps: Math.round(medianTps * 10) / 10,
    },
  };
}

/** 查询当前用户所在家庭组的实时百分比分摊明细（与本机算法完全一致） */
export async function fetchOnlineFamilyDetail(
  cfg: ArenaClientConfig,
  session: ArenaSession,
  group: OnlineFamilyGroup
): Promise<OnlineFamilyDetail> {
  const [memberRows, usageRows] = await Promise.all([
    pgCall<Array<{ user_uid: string; display_name: string; role: "owner" | "member"; weight: number; action: "normal" | "warn" | "pause" }>>(
      cfg, session, `mitok_family_members?group_id=eq.${encodeURIComponent(group.id)}&select=user_uid,display_name,role,weight,action`
    ),
    pgCall<Array<{ user_uid: string; device_id: string; cost_usd: number; total_tokens: number; cache_hit_rate: number; official_remaining_pct: number | null; official_reset_time: string | null; synced_at: string }>>(
      cfg, session, `mitok_family_usage?group_id=eq.${encodeURIComponent(group.id)}&cycle_key=eq.7d&pool_key=eq.all&select=*`
    ),
  ]);

  const nowMs = Date.now();
  let bestLive: { pct: number; reset: string; ts: number } | null = null;
  const usageByUid = new Map<string, { costUsd: number; totalTokens: number; weightedHit: number; lastSeenMs: number }>();
  for (const u of usageRows || []) {
    const ts = Date.parse(u.synced_at || "") || 0;
    if (u.official_remaining_pct !== null && Number.isFinite(Number(u.official_remaining_pct)) && nowMs - ts < 7 * 86_400_000) {
      if (!bestLive || ts >= bestLive.ts) {
        const prevReset: string = bestLive ? bestLive.reset : "";
        bestLive = { pct: Number(u.official_remaining_pct), reset: String(u.official_reset_time || prevReset), ts };
      }
    }
    const cur = usageByUid.get(u.user_uid) || { costUsd: 0, totalTokens: 0, weightedHit: 0, lastSeenMs: 0 };
    const tok = Number(u.total_tokens) || 0;
    cur.costUsd += Number(u.cost_usd) || 0;
    cur.totalTokens += tok;
    cur.weightedHit += (Number(u.cache_hit_rate) || 0) * Math.max(1, tok);
    if (ts > cur.lastSeenMs) cur.lastSeenMs = ts;
    usageByUid.set(u.user_uid, cur);
  }

  const officialRemainingPct = bestLive ? Math.round(bestLive.pct * 10) / 10 : null;
  const resetMs = Date.parse(bestLive?.reset || "");
  const officialResetInHours = Number.isFinite(resetMs) && resetMs > nowMs ? Math.round(((resetMs - nowMs) / 3600_000) * 10) / 10 : null;
  const officialPoolUsedPct = officialRemainingPct !== null ? Math.max(0, Math.round((100 - officialRemainingPct) * 10) / 10) : null;
  const graceActive = Boolean(officialResetInHours !== null && officialResetInHours > 0 && officialResetInHours <= 24 && officialRemainingPct !== null && officialRemainingPct >= 40);

  const list = memberRows || [];
  const totalWeight = list.reduce((a, m) => a + (Number(m.weight) > 0 ? Number(m.weight) : 1), 0) + Math.max(0, group.seat_count - list.length) || 1;
  const reportedTotalCost = list.reduce((s, m) => s + (usageByUid.get(m.user_uid)?.costUsd || 0), 0);
  const estimatedPoolCapUsd =
    officialPoolUsedPct !== null && officialPoolUsedPct >= 5 && reportedTotalCost > 0
      ? Math.round(reportedTotalCost / (officialPoolUsedPct / 100))
      : null;

  const members: OnlineFamilyMember[] = list.map((m) => {
    const u = usageByUid.get(m.user_uid);
    const costUsd = Math.round((u?.costUsd || 0) * 10000) / 10000;
    const totalTokens = u?.totalTokens || 0;
    const w = Number(m.weight) > 0 ? Number(m.weight) : 1;
    const effectiveSharePct = Math.round((w / totalWeight) * 1000) / 10;
    const shareOfReportedPct = reportedTotalCost > 0 ? Math.round((costUsd / reportedTotalCost) * 1000) / 10 : 0;
    const usedPoolPct = officialPoolUsedPct !== null ? (reportedTotalCost > 0 ? Math.round(officialPoolUsedPct * (costUsd / reportedTotalCost) * 10) / 10 : 0) : null;
    const usedPctOfFairShare = usedPoolPct !== null ? Math.round((usedPoolPct / effectiveSharePct) * 1000) / 10 : null;
    let status: OnlineFamilyMember["status"] = "ok";
    if (m.action === "pause") status = "paused";
    else if (graceActive) status = "grace";
    else if (usedPctOfFairShare !== null && usedPctOfFairShare >= 100) status = "over";
    else if (m.action === "warn" || (usedPctOfFairShare !== null && usedPctOfFairShare >= 80)) status = "warn";
    return {
      id: m.user_uid,
      label: m.display_name,
      isOwner: m.role === "owner",
      isSelf: m.user_uid === session.userUid,
      action: m.action || "normal",
      costUsd,
      totalTokens,
      cacheHitRate: totalTokens > 0 && u ? Math.min(1, u.weightedHit / totalTokens) : 0,
      effectiveSharePct,
      usedPoolPct,
      usedPctOfFairShare,
      shareOfReportedPct,
      status,
      offlineHours: u && u.lastSeenMs > 0 ? Math.max(0, Math.round(((nowMs - u.lastSeenMs) / 3600_000) * 10) / 10) : null,
    };
  });
  members.sort((a, b) => b.costUsd - a.costUsd || a.label.localeCompare(b.label));

  return {
    group,
    isOwner: group.owner_uid === session.userUid,
    officialRemainingPct,
    officialResetInHours,
    reportedTotalCostUsd: Math.round(reportedTotalCost * 10000) / 10000,
    estimatedPoolCapUsd,
    graceActive,
    members,
  };
}

/** 家庭车任意成员主动上报当前总池剩余百分比（独立 device_id="manual-cal"，零成本干扰，全车即时反推满额） */
export async function submitOnlineFamilyCalibration(
  cfg: ArenaClientConfig,
  session: ArenaSession,
  groupId: string,
  remainingPct: number
): Promise<void> {
  const pct = Math.max(0, Math.min(100, Math.round(remainingPct * 10) / 10));
  await pgCall(cfg, session, "mitok_family_usage?on_conflict=group_id,user_uid,device_id,cycle_key,pool_key", {
    method: "POST", prefer: "resolution=merge-duplicates,return=minimal",
    body: {
      group_id: groupId, user_uid: session.userUid, device_id: "manual-cal", cycle_key: "7d", pool_key: "all",
      cost_usd: 0, today_cost_usd: 0, total_tokens: 0, call_count: 0, cache_hit_rate: 0, high_context_calls: 0,
      official_remaining_pct: pct, official_reset_time: null, synced_at: new Date().toISOString(),
    },
  });
}

/** 查询平台管理员全量家庭车总览（非管理员或旧库返回 isAdmin=false，零越权泄露） */
export async function fetchAdminFamilyOverview(cfg: ArenaClientConfig, session: ArenaSession): Promise<AdminFamilyOverview | null> {
  try {
    const raw = await pgCall<{ is_admin?: boolean; is_owner?: boolean; groups?: AdminFamilyGroupSummary[]; admins?: AdminFamilyOverview["admins"]; known_users?: AdminFamilyOverview["knownUsers"] }>(
      cfg, session, "rpc/mitok_admin_family_overview", { method: "POST", body: {} }
    );
    if (!raw?.is_admin) return null;
    return {
      isAdmin: true,
      isOwner: Boolean(raw.is_owner),
      groups: Array.isArray(raw.groups) ? raw.groups : [],
      admins: Array.isArray(raw.admins) ? raw.admins : [],
      knownUsers: Array.isArray(raw.known_users) ? raw.known_users : [],
    };
  } catch {
    return null;
  }
}

/** 仅产品 Owner 可授予或撤销其他用户的全量家庭车查看权限 */
export async function managePlatformAdminRole(
  cfg: ArenaClientConfig,
  session: ArenaSession,
  targetUid: string,
  grant: boolean,
  displayName = ""
): Promise<void> {
  await pgCall(cfg, session, "rpc/mitok_admin_manage_role", {
    method: "POST",
    body: { p_target_uid: targetUid.trim(), p_grant: grant, p_display_name: displayName.trim().slice(0, 32) },
  });
}
