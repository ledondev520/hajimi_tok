/**
 * Input: node:crypto、node:fs、node:os、node:path、node:http、../src/types/telemetry 与标准 Supabase/PostgREST HTTP 接口。
 * Output: 导出 createSupabaseFamilyBridge，提供标准 GoTrue OAuth/邮箱登录、Token 自动续期、安全 RPC 建组/凭邀请码入组/换码/车主停手、本机脱敏用量定时上报（优先主配额池 Gemini，仅纯 Claude 账号回退）及 7d 纯总池百分比平分视图。
 * Pos: 零依赖通用 Supabase/PostgREST 家庭拼车云同步引擎（server/supabaseFamily.ts），可直连公域 Supabase 或任意兼容 BaaS 实例。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import type { FamilyCloudState, FamilyDashboardPayload, FamilyMemberAction, FamilyMemberSummary, ModelUsageBreakdown, QuotaCycleMode, TelemetryProvider } from "../src/types/telemetry";
import { canonicalizeModelName, isClaudeOnlyUsage, pickPrimaryPoolQuota, resolveModelPool } from "../src/lib/models";

export interface SupabaseFamilyLocalConfig {
  url: string;
  anonKey: string;
  authProvider: string;
  providerLabel: string;
  accessToken?: string;
  refreshToken?: string;
  expiresAtMs?: number;
  userUid?: string;
  userLabel?: string;
  activeGroupId?: string;
  deviceId?: string;
  arenaOptIn?: boolean;
  arenaRowCreated?: boolean;
  arenaAlias?: string;
  arenaAnonymous?: boolean;
  arenaUrl?: string;
  familySourceId?: string;
  familySourceIds?: string[];
}
export interface SupabaseFamilyBridgeOptions {
  configDir?: string;
  fetchImpl?: typeof fetch;
}
const SYNC_THROTTLE_MS = 45_000;
const HIGH_CONTEXT_THRESHOLD = 400_000;

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

export function isValidSupabaseUrl(raw: string): boolean {
  const text = String(raw || "").trim();
  if (!text) return false;
  try {
    const u = new URL(text);
    return u.protocol === "https:" || (u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost"));
  } catch { return false; }
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const parts = String(token || "").split(".");
    if (parts.length < 2) return null;
    return JSON.parse(Buffer.from(parts[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8")) as Record<string, unknown>;
  } catch { return null; }
}

function normalizeSourceIds(raw: unknown): string[] {
  const arr = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : [];
  return [...new Set(arr.map((x) => String(x || "").trim()).filter((x) => x && x !== "all"))];
}
function getFamilySourceIds(cfg: SupabaseFamilyLocalConfig): string[] {
  return normalizeSourceIds(cfg.familySourceIds?.length ? cfg.familySourceIds : cfg.familySourceId);
}

function extractUserFromAuthObj(user: Record<string, unknown> | null | undefined, token: string): { uid: string; label: string } {
  const jwt = decodeJwtPayload(token);
  const meta = ((user?.user_metadata || jwt?.user_metadata || {}) as Record<string, unknown>);
  const uid = String(user?.id || jwt?.sub || "").trim();
  const email = String(user?.email || jwt?.email || "").trim();
  const emailPrefix = email.includes("@") ? email.split("@")[0] : "";
  const label = String(meta.name || meta.full_name || meta.preferred_username || meta.sso_mis || emailPrefix || uid.slice(0, 8) || "成员").trim().slice(0, 32);
  return { uid, label };
}

function sanitizeDeviceId(): string {
  const raw = os.hostname().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24);
  return raw || "device";
}

function formatErr(status: number, bodyText: string): string {
  try {
    const j = JSON.parse(bodyText) as { message?: string; msg?: string; error_description?: string; error?: string };
    return j.message || j.msg || j.error_description || j.error || `HTTP ${status}`;
  } catch { return bodyText.slice(0, 140) || `HTTP ${status}`; }
}

/** 创建零依赖通用 Supabase/PostgREST 家庭车桥接器 */
export function createSupabaseFamilyBridge(
  provider: TelemetryProvider,
  options: SupabaseFamilyBridgeOptions = {}
) {
  const configDir = options.configDir || path.join(os.homedir(), ".config", "mitok");
  const configPath = path.join(configDir, "supabase-family.json");
  const budgetPath = path.join(configDir, "family-budget.json");
  const fetchFn = options.fetchImpl || fetch;
  let lastSyncedAtMs = 0, lastUsageSig = "", lastBudgetSig = "", lastBudgetWriteAt = 0, lastEmptyGroupsAt = 0;
  let lastArenaSyncedAtMs = 0, lastArenaSig = "", lastArenaError = "";
  let cachedDash: { at: number; key: string; res: { active: boolean; payload?: FamilyDashboardPayload; cloud: FamilyCloudState } } | null = null;
  let inFlightRefresh: Promise<SupabaseFamilyLocalConfig | null> | null = null;
  const clearDashCache = () => { cachedDash = null; };

  function loadCfg(): SupabaseFamilyLocalConfig | null {
    try {
      if (!fs.existsSync(configPath)) return null;
      const parsed = JSON.parse(fs.readFileSync(configPath, "utf8")) as SupabaseFamilyLocalConfig;
      if (!parsed || typeof parsed !== "object" || !isValidSupabaseUrl(parsed.url) || !parsed.anonKey) return null;
      return {
        ...parsed, url: parsed.url.replace(/\/+$/, ""), authProvider: String(parsed.authProvider || "").trim(),
        providerLabel: String(parsed.providerLabel || "云端账号").trim(), deviceId: parsed.deviceId || sanitizeDeviceId(),
      };
    } catch { return null; }
  }

  function saveCfg(next: SupabaseFamilyLocalConfig): void {
    writeJsonAtomic(configPath, { ...next, url: next.url.replace(/\/+$/, ""), deviceId: next.deviceId || sanitizeDeviceId() });
  }

  async function ensureAccessToken(cfg: SupabaseFamilyLocalConfig, forceRefresh = false): Promise<SupabaseFamilyLocalConfig | null> {
    if (!cfg.accessToken) return null;
    const now = Date.now(), jwt = decodeJwtPayload(cfg.accessToken);
    const expMs = cfg.expiresAtMs || (typeof jwt?.exp === "number" ? jwt.exp * 1000 : 0);
    if (!forceRefresh && (!expMs || expMs - now > 120_000)) return cfg;
    if (!cfg.refreshToken) return null;
    if (inFlightRefresh) return inFlightRefresh;
    inFlightRefresh = (async () => {
      try {
        const res = await fetchFn(`${cfg.url}/auth/v1/token?grant_type=refresh_token`, {
          method: "POST", headers: { apikey: cfg.anonKey, "Content-Type": "application/json" },
          body: JSON.stringify({ refresh_token: cfg.refreshToken }), signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) return null;
        const data = (await res.json()) as { access_token?: string; refresh_token?: string; expires_in?: number; user?: Record<string, unknown> };
        if (!data.access_token) return null;
        const u = extractUserFromAuthObj(data.user, data.access_token);
        const updated: SupabaseFamilyLocalConfig = {
          ...cfg, accessToken: data.access_token, refreshToken: data.refresh_token || cfg.refreshToken,
          expiresAtMs: Date.now() + (Number(data.expires_in) || 3600) * 1000, userUid: u.uid || cfg.userUid, userLabel: u.label || cfg.userLabel,
        };
        saveCfg(updated);
        return updated;
      } catch { return null; } finally { inFlightRefresh = null; }
    })();
    return inFlightRefresh;
  }

  async function pgFetch(
    cfg: SupabaseFamilyLocalConfig,
    relPath: string,
    init: { method?: string; body?: unknown; prefer?: string } = {},
    allowRetry401 = true
  ): Promise<{ ok: boolean; status: number; data: unknown; error?: string }> {
    const headers: Record<string, string> = {
      apikey: cfg.anonKey,
      Authorization: `Bearer ${cfg.accessToken}`,
      Accept: "application/json",
    };
    if (init.body !== undefined) headers["Content-Type"] = "application/json";
    if (init.prefer) headers.Prefer = init.prefer;
    let res: Response;
    try {
      res = await fetchFn(`${cfg.url}/rest/v1/${relPath}`, {
        method: init.method || "GET",
        headers,
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        signal: AbortSignal.timeout(10_000),
      });
    } catch (err) {
      return { ok: false, status: 0, data: null, error: err instanceof Error ? err.message : "网络请求失败" };
    }
    if (res.status === 401 && allowRetry401 && cfg.refreshToken) {
      const refreshed = await ensureAccessToken(cfg, true);
      if (refreshed?.accessToken && refreshed.accessToken !== cfg.accessToken) {
        return pgFetch(refreshed, relPath, init, false);
      }
    }
    const text = await res.text();
    if (!res.ok) return { ok: false, status: res.status, data: null, error: formatErr(res.status, text) };
    if (!text.trim()) return { ok: true, status: res.status, data: null };
    try { return { ok: true, status: res.status, data: JSON.parse(text) }; } catch { return { ok: true, status: res.status, data: text }; }
  }

  async function syncSelfUsage(cfg: SupabaseFamilyLocalConfig, groupId: string, force = false): Promise<void> {
    if (!cfg.userUid || (!force && Date.now() - lastSyncedAtMs < SYNC_THROTTLE_MS)) return;
    const selectedIds = getFamilySourceIds(cfg), queryIds = selectedIds.length ? selectedIds : ["all"];
    let costSum = 0, todaySum = 0, tokSum = 0, callSum = 0, hitWeighted = 0;
    const highCtxIds = new Set<string>(), allModels: ModelUsageBreakdown[] = [];
    const lqByPool: Record<string, { remainingPct: number; resetTime?: string; updMs: number }> = {};
    for (let i = 0; i < queryIds.length; i++) {
      const s = provider.getSummary({ source: queryIds[i], cycle: "7d" as QuotaCycleMode, nodeLimit: 0 });
      const tok = Number(s.totals.totalTokens) || 0;
      costSum += Number(s.totals.estimatedCostUsd) || 0; todaySum += Number(s.totals.todayEstimatedCostUsd) || 0;
      tokSum += tok; callSum += Number(s.totals.callCount) || 0;
      hitWeighted += Math.max(0, Math.min(1, Number(s.totals.cacheHitRate) || 0)) * tok;
      if (s.byModel?.length) allModels.push(...s.byModel);
      for (const c of s.conversations || []) if ((Number(c.peakContextUsed) || 0) >= HIGH_CONTEXT_THRESHOLD) highCtxIds.add(c.conversationId || `${i}:${highCtxIds.size}`);
      for (const [pk, q] of Object.entries(s.liveQuota || {})) {
        if (!q || !Number.isFinite(q.remainingPct)) continue;
        const updMs = Date.parse(q.updatedAt || "") || 0, prev = lqByPool[pk];
        if (!prev || updMs > prev.updMs || (updMs === prev.updMs && q.remainingPct < prev.remainingPct)) lqByPool[pk] = { remainingPct: q.remainingPct, resetTime: q.resetTime, updMs };
      }
    }
    const claudeOnly = isClaudeOnlyUsage(allModels), live = pickPrimaryPoolQuota(lqByPool, claudeOnly)?.item;
    // 无 agy 实时快照时，兜底读取所选源近 7 天内手工校准的剩余百分比（优先当前活跃池），让全车自动推演总池额度
    const calPref = claudeOnly ? "pool:claude" : "pool:gemini";
    const calEntries = !live ? queryIds.flatMap((src) => Object.entries(provider.getCalibrations?.(src === "all" ? undefined : src) || {}))
      .filter(([, c]) => c && Number.isFinite(c.remainingPct) && Date.now() - Date.parse(c.calibratedAt || "") < 7 * 86_400_000)
      .sort(([ka, a], [kb, b]) => Number(kb.toLowerCase().startsWith(calPref)) - Number(ka.toLowerCase().startsWith(calPref)) || Date.parse(b.calibratedAt || "") - Date.parse(a.calibratedAt || "")) : [];
    const livePct = live ? Math.round(live.remainingPct * 10) / 10 : calEntries[0] ? Math.round(calEntries[0][1].remainingPct * 10) / 10 : null;
    const row = {
      group_id: groupId, user_uid: cfg.userUid, device_id: cfg.deviceId || sanitizeDeviceId(), cycle_key: "7d", pool_key: "all",
      cost_usd: Math.round(costSum * 10000) / 10000, today_cost_usd: Math.round(todaySum * 10000) / 10000,
      total_tokens: Math.round(tokSum), call_count: Math.round(callSum),
      cache_hit_rate: Math.round((tokSum > 0 ? hitWeighted / tokSum : 0) * 10000) / 10000, high_context_calls: highCtxIds.size,
      official_remaining_pct: livePct, official_reset_time: live?.resetTime || null, synced_at: new Date().toISOString(),
    };
    const sig = `${groupId}|${queryIds.join(",")}|${row.cost_usd}|${row.today_cost_usd}|${row.total_tokens}|${row.call_count}|${row.cache_hit_rate}|${row.high_context_calls}|${row.official_remaining_pct}|${row.official_reset_time}`;
    if (!force && sig === lastUsageSig) { lastSyncedAtMs = Date.now(); return; }
    const r = await pgFetch(cfg, "mitok_family_usage?on_conflict=group_id,user_uid,device_id,cycle_key,pool_key", {
      method: "POST", prefer: "resolution=merge-duplicates,return=minimal", body: row,
    });
    if (r.ok) { lastSyncedAtMs = Date.now(); lastUsageSig = sig; }
  }

  function resolveArenaDisplayName(cfg: SupabaseFamilyLocalConfig): string {
    const alias = String(cfg.arenaAlias || "").trim().slice(0, 32);
    if (alias) return alias;
    if (cfg.arenaAnonymous !== false) return `匿名极客 #${(cfg.userUid || "0000").replace(/-/g, "").slice(0, 4).toUpperCase()}`;
    return String(cfg.userLabel || "极客").trim().slice(0, 32) || "极客";
  }

  function localDateKey(): string {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  const clampNum = (v: unknown, max: number, dec = 0): number => {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return 0;
    const clamped = Math.min(max, n);
    return dec > 0 ? Math.round(clamped * 10 ** dec) / 10 ** dec : Math.round(clamped);
  };
  /** 将 byModel 按去推理档位后缀的基础模型名归并（缓存率与 TPS 按 Token 量加权），取 Top 8 供竞技台按模型筛选 */
  function compactArenaModelStats(byModel?: ModelUsageBreakdown[], maxTok = 60_000_000_000, maxCost = 25_000) {
    const map = new Map<string, { t: number; c: number; n: number; hw: number; tpsW: number; tpsDen: number }>();
    for (const row of byModel || []) {
      const t = Math.round(Number(row.totalTokens) || 0);
      const m = canonicalizeModelName(String(row.modelName || "")).slice(0, 64);
      if (!m || t <= 0 || m.toLowerCase() === "orchestrator") continue;
      const cur = map.get(m) || { t: 0, c: 0, n: 0, hw: 0, tpsW: 0, tpsDen: 0 };
      const tps = clampNum(row.avgOutputTps, 1000, 2);
      cur.t += t; cur.c += Math.max(0, Number(row.estimatedCostUsd) || 0); cur.n += Math.max(0, Math.round(Number(row.callCount) || 0));
      cur.hw += Math.max(0, Math.min(1, Number(row.cacheHitRate) || 0)) * t;
      if (tps > 0) { cur.tpsW += tps * t; cur.tpsDen += t; }
      map.set(m, cur);
    }
    return [...map.entries()].sort((a, b) => b[1].t - a[1].t).slice(0, 8).map(([m, v]) => ({
      m, t: clampNum(v.t, maxTok), c: clampNum(v.c, maxCost, 4), n: clampNum(v.n, 5_000_000),
      h: clampNum(v.hw / v.t, 1, 4), tps: v.tpsDen > 0 ? clampNum(v.tpsW / v.tpsDen, 1000, 2) : 0,
    }));
  }

  async function syncArenaEntry(cfg: SupabaseFamilyLocalConfig, force = false, mode: "auto" | "upsert" = "auto"): Promise<boolean> {
    if (!cfg.userUid || !cfg.arenaOptIn) return false;
    if (!force && Date.now() - lastArenaSyncedAtMs < SYNC_THROTTLE_MS) return true;
    lastArenaError = "";
    const sumToday = provider.getSummary({ source: "all", cycle: "today" as QuotaCycleMode, nodeLimit: 0 });
    const sum7d = provider.getSummary({ source: "all", cycle: "7d" as QuotaCycleMode, nodeLimit: 0 });
    const sumAll = provider.getSummary({ source: "all", cycle: "all" as QuotaCycleMode, nodeLimit: 0 });
    const nowIso = new Date().toISOString();
    // 本周按 Claude / Gemini 各自独立的官方 7d 周期分池取数再合并：合并单窗口会把另一池周期前段的消耗（如先烧完的 Opus）挤出本周
    const weekPools = (["pool:claude", "pool:gemini"] as const).map((model) =>
      provider.getSummary({ source: "all", cycle: "7d" as QuotaCycleMode, model, nodeLimit: 0 }));
    const otherRows = (sum7d.byModel || []).filter((r) => resolveModelPool(`${r.modelName} ${r.modelId}`) === "other");
    const weekParts = [
      ...weekPools.map((s) => ({ t: s.totals.totalTokens, c: s.totals.estimatedCostUsd, n: s.totals.callCount, h: s.totals.cacheHitRate, tps: s.totals.avgOutputTps })),
      ...otherRows.map((r) => ({ t: r.totalTokens, c: r.estimatedCostUsd, n: r.callCount, h: r.cacheHitRate, tps: r.avgOutputTps })),
    ].map((p) => ({ t: Number(p.t) || 0, c: Number(p.c) || 0, n: Number(p.n) || 0, h: Number(p.h) || 0, tps: Number(p.tps) || 0 }));
    const weekRawTok = weekParts.reduce((s, p) => s + p.t, 0);
    const weekTpsDen = weekParts.reduce((s, p) => s + (p.tps > 0 ? p.t : 0), 0);
    const todayModels = compactArenaModelStats(sumToday.byModel, 15_000_000_000, 5_000);
    const weekModels = compactArenaModelStats([...weekPools.flatMap((s) => s.byModel || []), ...otherRows], 60_000_000_000, 25_000);
    const lifetimeModels = compactArenaModelStats(sumAll.byModel, 500_000_000_000, 250_000);
    // 今日指标优先取 sumAll，避免当天恰好跨 7 天重置点时漏算重置前消耗；并按库表 CHECK 上限安全钳位防异常步 TPS/单次倍率卡死上榜
    const weekTok = clampNum(weekRawTok, 60_000_000_000);
    const weekCalls = Math.min(500_000, Math.max(clampNum(weekParts.reduce((s, p) => s + p.n, 0), 500_000), weekTok > 0 ? Math.ceil(weekTok / 2_000_000) : 0));
    const metrics = {
      today_date: localDateKey(),
      today_tokens: clampNum(sumAll.totals.todayTotalTokens ?? sum7d.totals.todayTotalTokens, 15_000_000_000),
      today_cost_usd: clampNum(sumAll.totals.todayEstimatedCostUsd ?? sum7d.totals.todayEstimatedCostUsd, 5_000, 4),
      week_tokens: weekTok, week_cost_usd: clampNum(weekParts.reduce((s, p) => s + p.c, 0), 25_000, 4), week_call_count: weekCalls,
      week_cache_hit_rate: weekRawTok > 0 ? clampNum(weekParts.reduce((s, p) => s + p.h * p.t, 0) / weekRawTok, 1, 4) : 0,
      week_avg_tps: weekTpsDen > 0 ? clampNum(weekParts.reduce((s, p) => s + (p.tps > 0 ? p.tps * p.t : 0), 0) / weekTpsDen, 1000, 2) : 0,
      lifetime_tokens: clampNum(sum7d.lifetimeTotalTokens ?? sumAll.totals.totalTokens, 500_000_000_000),
      lifetime_cache_hit_rate: clampNum(sumAll.totals.cacheHitRate, 1, 4), lifetime_avg_tps: clampNum(sumAll.totals.avgOutputTps, 1000, 2),
      synced_at: nowIso, updated_at: nowIso,
    };
    const metricSig = `${metrics.today_date}|${metrics.today_tokens}|${metrics.week_tokens}|${metrics.week_call_count}|${metrics.week_cache_hit_rate}|${metrics.week_avg_tps}|${metrics.lifetime_tokens}|${weekModels[0]?.m ?? ""}:${weekModels[0]?.t ?? 0}:${weekModels.length}:${todayModels.length}`;
    const fullSig = mode === "upsert" ? `${metricSig}|${resolveArenaDisplayName(cfg)}|${cfg.arenaAnonymous !== false}` : metricSig;
    if (!force && fullSig === lastArenaSig) { lastArenaSyncedAtMs = Date.now(); return true; }

    const applyCloudProfile = (row: { display_name?: string; is_anonymous?: boolean }) => {
      const nextAlias = typeof row.display_name === "string" ? row.display_name : cfg.arenaAlias;
      const nextAnon = typeof row.is_anonymous === "boolean" ? row.is_anonymous : cfg.arenaAnonymous;
      if (!cfg.arenaRowCreated || nextAlias !== cfg.arenaAlias || nextAnon !== cfg.arenaAnonymous) {
        cfg.arenaRowCreated = true; cfg.arenaAlias = nextAlias; cfg.arenaAnonymous = nextAnon; saveCfg(cfg);
      }
      lastArenaSyncedAtMs = Date.now(); lastArenaSig = fullSig;
    };
    const handleOptedOut = () => {
      cfg.arenaOptIn = false; cfg.arenaRowCreated = false; saveCfg(cfg); lastArenaSyncedAtMs = 0; lastArenaSig = "";
    };
    // 优先走多机原子汇总 RPC（含分模型明细合并、保留云端花名/匿名且不复活已退榜用户）；旧库未加列时自动降级为无模型参数调用
    const rpcCall = (upsertEntry: boolean, withModels = true) => pgFetch(cfg, "rpc/mitok_sync_arena_device", {
      method: "POST",
      body: {
        p_device_id: cfg.deviceId || sanitizeDeviceId(), p_today_date: metrics.today_date,
        p_today_tokens: metrics.today_tokens, p_today_cost_usd: metrics.today_cost_usd,
        p_week_tokens: metrics.week_tokens, p_week_cost_usd: metrics.week_cost_usd, p_week_call_count: metrics.week_call_count,
        p_week_cache_hit_rate: metrics.week_cache_hit_rate, p_week_avg_tps: metrics.week_avg_tps,
        p_lifetime_tokens: metrics.lifetime_tokens, p_lifetime_cache_hit_rate: metrics.lifetime_cache_hit_rate, p_lifetime_avg_tps: metrics.lifetime_avg_tps,
        p_upsert_entry: upsertEntry,
        p_display_name: upsertEntry ? resolveArenaDisplayName(cfg) : null,
        p_is_anonymous: upsertEntry ? cfg.arenaAnonymous !== false : null,
        ...(withModels ? { p_today_models: todayModels, p_week_models: weekModels, p_lifetime_models: lifetimeModels } : {}),
      },
    });
    let withModels = true;
    let rpcRes = await rpcCall(mode === "upsert", true);
    if (!rpcRes.ok && (rpcRes.status === 400 || rpcRes.status === 404)) { withModels = false; rpcRes = await rpcCall(mode === "upsert", false); }
    if (rpcRes.ok && rpcRes.data && typeof rpcRes.data === "object" && !Array.isArray(rpcRes.data) && "exists" in rpcRes.data) {
      const d = rpcRes.data as { exists?: boolean; display_name?: string; is_anonymous?: boolean };
      if (d.exists) { applyCloudProfile(d); return true; }
      if (cfg.arenaRowCreated) { handleOptedOut(); return false; }
      const initRes = await rpcCall(true, withModels);
      if (initRes.ok && initRes.data && typeof initRes.data === "object" && !Array.isArray(initRes.data)) {
        applyCloudProfile(initRes.data as { display_name?: string; is_anonymous?: boolean }); return true;
      }
      lastArenaError = initRes.error || `HTTP ${initRes.status}`; return false;
    }
    if (!rpcRes.ok && rpcRes.status !== 404) { lastArenaError = rpcRes.error || `HTTP ${rpcRes.status}`; return false; }

    // 兼容未升级多机 RPC 的旧版 Supabase：自动同步走 PATCH 仅更新指标，显式加入走 POST upsert
    if (mode === "auto") {
      const pRes = await pgFetch(cfg, `mitok_arena_entries?user_uid=eq.${encodeURIComponent(cfg.userUid)}&select=display_name,is_anonymous,opted_in`, {
        method: "PATCH", prefer: "return=representation", body: metrics,
      });
      if (pRes.ok && Array.isArray(pRes.data)) {
        const updatedRow = pRes.data[0] as { display_name?: string; is_anonymous?: boolean } | undefined;
        if (updatedRow) { applyCloudProfile(updatedRow); return true; }
        if (cfg.arenaRowCreated) { handleOptedOut(); return false; }
      } else if (!pRes.ok) { return false; }
    }
    const r = await pgFetch(cfg, "mitok_arena_entries?on_conflict=user_uid", {
      method: "POST", prefer: "resolution=merge-duplicates,return=minimal",
      body: { user_uid: cfg.userUid, display_name: resolveArenaDisplayName(cfg), is_anonymous: cfg.arenaAnonymous !== false, opted_in: true, ...metrics },
    });
    if (r.ok) {
      if (!cfg.arenaRowCreated) { cfg.arenaRowCreated = true; saveCfg(cfg); }
      lastArenaSyncedAtMs = Date.now(); lastArenaSig = fullSig;
    } else { lastArenaError = r.error || `HTTP ${r.status}`; }
    return r.ok;
  }

  function clearCloudBudgetSnapshot(): void {
    try {
      if (!fs.existsSync(budgetPath)) return;
      const cur = JSON.parse(fs.readFileSync(budgetPath, "utf8")) as { source?: string };
      if (cur?.source === "supabase-cloud") fs.rmSync(budgetPath, { force: true });
    } catch { /* ignore */ }
  }

  function buildCloudMeta(cfg: SupabaseFamilyLocalConfig | null, extras: Partial<FamilyCloudState> = {}): FamilyCloudState {
    if (!cfg) {
      return { configured: false, loggedIn: false, url: "", authProvider: "", providerLabel: "云端账号", groups: [] };
    }
    const availableSources = (provider.getSourceMetas?.() || []).map((s) => ({ id: s.id, label: s.label, ...(s.accountEmail ? { accountEmail: s.accountEmail } : {}) }));
    const familySourceIds = getFamilySourceIds(cfg);
    return {
      configured: true, loggedIn: Boolean(cfg.accessToken && cfg.userUid), url: cfg.url, authProvider: cfg.authProvider,
      providerLabel: cfg.providerLabel, userUid: cfg.userUid, userLabel: cfg.userLabel, activeGroupId: cfg.activeGroupId,
      arenaOptIn: Boolean(cfg.arenaOptIn), arenaAlias: cfg.arenaAlias || "", arenaAnonymous: cfg.arenaAnonymous !== false,
      arenaUrl: cfg.arenaUrl || "", familySourceId: familySourceIds.length ? familySourceIds.join(",") : "all", familySourceIds, availableSources, groups: [], ...extras,
    };
  }

  async function getDashboard(opts: { forceSync?: boolean; cycle?: string; model?: string } = {}): Promise<{ active: boolean; payload?: FamilyDashboardPayload; cloud: FamilyCloudState }> {
    const rawCfg = loadCfg();
    if (!rawCfg) return { active: false, cloud: buildCloudMeta(null) };
    const dashKey = `${rawCfg.url}|${rawCfg.userUid || ""}|${rawCfg.activeGroupId || ""}|${getFamilySourceIds(rawCfg).join(",") || "all"}|${rawCfg.arenaOptIn ? 1 : 0}|${rawCfg.arenaAlias || ""}|${rawCfg.arenaAnonymous !== false ? 1 : 0}`;
    if (!opts.forceSync && cachedDash && cachedDash.key === dashKey && Date.now() - cachedDash.at < 30_000) {
      return cachedDash.res;
    }

    const cfg = await ensureAccessToken(rawCfg);
    if (!cfg || !cfg.userUid) {
      return { active: false, cloud: buildCloudMeta({ ...rawCfg, accessToken: undefined, userUid: undefined }) };
    }
    if (cfg.arenaOptIn) {
      await syncArenaEntry(cfg, Boolean(opts.forceSync), "auto");
    }
    // 仅开启榜单且无活跃家庭组时，5 分钟内免重复查空家庭组表
    if (!opts.forceSync && !cfg.activeGroupId && lastEmptyGroupsAt > 0 && Date.now() - lastEmptyGroupsAt < 5 * 60_000) {
      const res = { active: false, cloud: buildCloudMeta(cfg, { groups: [] }) };
      cachedDash = { at: Date.now(), key: dashKey, res };
      return res;
    }
    const gRes = await pgFetch(cfg, "mitok_family_groups?select=id,name,invite_code,seat_count,owner_uid,owner_label,created_at&order=created_at.desc");
    if (!gRes.ok) {
      return { active: false, cloud: buildCloudMeta(cfg, { error: gRes.error }) };
    }
    const groups = (Array.isArray(gRes.data) ? gRes.data : []) as Array<{
      id: string; name: string; invite_code: string; seat_count: number; owner_uid: string; owner_label: string;
    }>;
    const groupRefs = groups.map((g) => ({
      id: g.id, name: g.name, seatCount: g.seat_count, inviteCode: g.invite_code, isOwner: g.owner_uid === cfg.userUid,
    }));
    const activeGroup = groups.find((g) => g.id === cfg.activeGroupId) || groups[0] || null;
    if (!activeGroup) {
      lastEmptyGroupsAt = Date.now();
      return { active: false, cloud: buildCloudMeta(cfg, { groups: groupRefs }) };
    }
    lastEmptyGroupsAt = 0;
    if (cfg.activeGroupId !== activeGroup.id) { cfg.activeGroupId = activeGroup.id; saveCfg(cfg); }

    await syncSelfUsage(cfg, activeGroup.id, Boolean(opts.forceSync));

    const [mRes, uRes] = await Promise.all([
      pgFetch(cfg, `mitok_family_members?group_id=eq.${encodeURIComponent(activeGroup.id)}&select=user_uid,display_name,role,weight,action,joined_at`),
      pgFetch(cfg, `mitok_family_usage?group_id=eq.${encodeURIComponent(activeGroup.id)}&cycle_key=eq.7d&pool_key=eq.all&select=*`),
    ]);
    if (!mRes.ok || !uRes.ok) {
      const err = (!mRes.ok ? mRes.error : uRes.error) || "同步家庭车数据失败";
      if (cachedDash && cachedDash.key === dashKey && cachedDash.res.active && cachedDash.res.payload) return { ...cachedDash.res, cloud: { ...cachedDash.res.cloud, error: err } };
      return { active: false, cloud: buildCloudMeta(cfg, { activeGroupId: activeGroup.id, activeGroupName: activeGroup.name, groups: groupRefs, error: err }) };
    }
    const memberRows = (Array.isArray(mRes.data) ? mRes.data : []) as Array<{
      user_uid: string; display_name: string; role: "owner" | "member"; weight: number; action: FamilyMemberAction; joined_at: string;
    }>;
    const usageRows = (Array.isArray(uRes.data) ? uRes.data : []) as Array<{
      user_uid: string; device_id: string; cost_usd: number; today_cost_usd: number; total_tokens: number; call_count: number;
      cache_hit_rate: number; high_context_calls: number; official_remaining_pct: number | null; official_reset_time: string | null; synced_at: string;
    }>;

    const nowMs = Date.now();
    let bestLive: { pct: number; reset: string; ts: number } | null = null;
    const usageByUid = new Map<string, {
      costUsd: number; todayCostUsd: number; totalTokens: number; callCount: number; weightedHit: number; highCtx: number; devices: Set<string>; lastSeenMs: number;
    }>();
    for (const u of usageRows) {
      const ts = Date.parse(u.synced_at || "") || 0;
      if (u.official_remaining_pct !== null && Number.isFinite(Number(u.official_remaining_pct)) && nowMs - ts < 7 * 86_400_000) {
        if (!bestLive || ts >= bestLive.ts) {
          const prevReset: string = bestLive ? bestLive.reset : "";
          bestLive = { pct: Number(u.official_remaining_pct), reset: String(u.official_reset_time || prevReset), ts };
        }
      }
      const cur = usageByUid.get(u.user_uid) || { costUsd: 0, todayCostUsd: 0, totalTokens: 0, callCount: 0, weightedHit: 0, highCtx: 0, devices: new Set<string>(), lastSeenMs: 0 };
      const tok = Number(u.total_tokens) || 0;
      cur.costUsd += Number(u.cost_usd) || 0;
      cur.todayCostUsd += Number(u.today_cost_usd) || 0;
      cur.totalTokens += tok;
      cur.callCount += Number(u.call_count) || 0;
      cur.weightedHit += (Number(u.cache_hit_rate) || 0) * Math.max(1, tok);
      cur.highCtx += Number(u.high_context_calls) || 0;
      cur.devices.add(u.device_id || "device");
      if (ts > cur.lastSeenMs) cur.lastSeenMs = ts;
      usageByUid.set(u.user_uid, cur);
    }

    const officialRemainingPct = bestLive ? Math.round(bestLive.pct * 10) / 10 : null;
    const officialResetTime = bestLive?.reset || "";
    const resetMs = Date.parse(officialResetTime || "");
    const officialResetInHours = Number.isFinite(resetMs) && resetMs > nowMs ? Math.round(((resetMs - nowMs) / 3600_000) * 10) / 10 : null;
    const officialPoolUsedPct = officialRemainingPct !== null ? Math.max(0, Math.round((100 - officialRemainingPct) * 10) / 10) : null;
    const graceActive = Boolean(officialResetInHours !== null && officialResetInHours > 0 && officialResetInHours <= 24 && officialRemainingPct !== null && officialRemainingPct >= 40);

    // 席位基准：按总权重与预设席位数两者取较大值，避免刚开 5 人车仅 2 人入组时被误算为每人 50%
    const sumJoinedWeight = memberRows.reduce((a, m) => a + (Number(m.weight) > 0 ? Number(m.weight) : 1), 0);
    const missingSeats = Math.max(0, activeGroup.seat_count - memberRows.length);
    const totalWeight = sumJoinedWeight + missingSeats || 1;

    let reportedTotalCostUsd = 0;
    let reportedTotalTokens = 0;
    let reportedCallCount = 0;
    for (const m of memberRows) {
      const u = usageByUid.get(m.user_uid);
      if (!u) continue;
      reportedTotalCostUsd += u.costUsd;
      reportedTotalTokens += u.totalTokens;
      reportedCallCount += u.callCount;
    }

    const isOwner = activeGroup.owner_uid === cfg.userUid;
    const members: FamilyMemberSummary[] = memberRows.map((m) => {
      const u = usageByUid.get(m.user_uid);
      const costUsd = Math.round((u?.costUsd || 0) * 10000) / 10000;
      const totalTokens = u?.totalTokens || 0;
      const w = Number(m.weight) > 0 ? Number(m.weight) : 1;
      const baseSharePct = Math.round((w / totalWeight) * 1000) / 10;
      const shareOfReportedPct = reportedTotalCostUsd > 0 ? Math.round((costUsd / reportedTotalCostUsd) * 1000) / 10 : 0;
      const usedPoolPct = officialPoolUsedPct !== null
        ? reportedTotalCostUsd > 0 ? Math.round(officialPoolUsedPct * (costUsd / reportedTotalCostUsd) * 10) / 10 : 0
        : null;
      const usedPctOfFairShare = usedPoolPct !== null ? Math.round((usedPoolPct / baseSharePct) * 1000) / 10 : null;
      const action: FamilyMemberAction = m.action === "pause" || m.action === "warn" ? m.action : "normal";
      let status: FamilyMemberSummary["status"] = "ok";
      if (action === "pause") status = "paused";
      else if (graceActive) status = "grace";
      else if (usedPctOfFairShare !== null && usedPctOfFairShare >= 100) status = "over";
      else if (action === "warn" || (usedPctOfFairShare !== null && usedPctOfFairShare >= 80)) status = "warn";

      return {
        id: m.user_uid, label: m.display_name, ...(m.role === "owner" ? { isOwner: true } : {}),
        weight: w, bonusPct: 0, baseSharePct, effectiveSharePct: baseSharePct, action,
        costUsd, todayCostUsd: Math.round((u?.todayCostUsd || 0) * 10000) / 10000,
        totalTokens, callCount: u?.callCount || 0,
        cacheHitRate: totalTokens > 0 && u ? Math.min(1, u.weightedHit / totalTokens) : 0,
        highContextCalls: u?.highCtx || 0, shareOfReportedPct, usedPoolPct, usedPctOfFairShare,
        budgetUsd: null, status, deviceCount: u?.devices.size || 0,
        lastSeenAt: u && u.lastSeenMs > 0 ? new Date(u.lastSeenMs).toISOString() : "",
        offlineHours: u && u.lastSeenMs > 0 ? Math.max(0, Math.round(((nowMs - u.lastSeenMs) / 3600_000) * 10) / 10) : null,
      };
    });
    members.sort((a, b) => b.costUsd - a.costUsd || a.label.localeCompare(b.label));

    const selfRow = members.find((m) => m.id === cfg.userUid);
    if (selfRow) {
      const budgetBase = {
        poolName: activeGroup.name, memberId: selfRow.id, memberLabel: selfRow.label, cycle: "7d",
        usedCostUsd: selfRow.costUsd, usedPoolPct: selfRow.usedPoolPct, fairSharePct: selfRow.effectiveSharePct,
        usedPctOfShare: selfRow.usedPctOfFairShare, shareOfReportedPct: selfRow.shareOfReportedPct,
        poolRemainingPct: officialRemainingPct, resetTime: officialResetTime, resetInHours: officialResetInHours,
        warnPct: 80, limitPct: 100, graceActive, ownerAction: selfRow.action, bonusPct: 0, status: selfRow.status,
        source: "supabase-cloud",
      };
      const bSig = JSON.stringify(budgetBase);
      if (bSig !== lastBudgetSig || nowMs - lastBudgetWriteAt > 15 * 60_000 || !fs.existsSync(budgetPath)) {
        try { writeJsonAtomic(budgetPath, { ...budgetBase, updatedAt: new Date(nowMs).toISOString() }); lastBudgetSig = bSig; lastBudgetWriteAt = nowMs; } catch { /* ignore */ }
      }
    }
    const cloud = buildCloudMeta(cfg, { activeGroupId: activeGroup.id, activeGroupName: activeGroup.name, inviteCode: activeGroup.invite_code, seatCount: activeGroup.seat_count, isGroupOwner: isOwner, groups: groupRefs });
    let latestUsageMs = 0;
    for (const u of usageByUid.values()) if (u.lastSeenMs > latestUsageMs) latestUsageMs = u.lastSeenMs;
    const poolSyncedAt = latestUsageMs > 0 ? new Date(latestUsageMs).toISOString() : "";
    const estimatedPoolCapUsd = officialPoolUsedPct !== null && officialPoolUsedPct >= 5 && reportedTotalCostUsd > 0 ? Math.round(reportedTotalCostUsd / (officialPoolUsedPct / 100)) : null;
    const payload: FamilyDashboardPayload = {
      mode: "local", configured: true, canManage: isOwner, cloud,
      config: {
        enabled: true,
        rules: { poolName: activeGroup.name, warnPct: 80, limitPct: 100, graceHoursBeforeReset: 24, graceMinPoolRemainingPct: 40 },
        members: memberRows.map((m) => ({
          id: m.user_uid, label: m.display_name, weight: Number(m.weight) || 1, bonusPct: 0, action: m.action, ...(m.role === "owner" ? { isOwner: true } : {}),
        })),
      },
      pool: {
        cycle: "7d", model: opts.model || "",
        reportedTotalCostUsd: Math.round(reportedTotalCostUsd * 10000) / 10000, reportedTotalTokens, reportedCallCount,
        officialRemainingPct, officialResetTime, officialResetInHours,
        estimatedPoolCapUsd, capSource: estimatedPoolCapUsd !== null ? "official" : "none",
        impliedPoolUsedUsd: estimatedPoolCapUsd !== null && officialPoolUsedPct !== null ? Math.round(estimatedPoolCapUsd * (officialPoolUsedPct / 100)) : null,
        unattributedCostUsd: null, unattributedPct: null,
        graceActive, memberCount: activeGroup.seat_count, activeMemberCount: members.length, syncedAt: poolSyncedAt,
      },
      members,
    };
    const out = { active: true, payload, cloud };
    cachedDash = { at: Date.now(), key: `${cfg.url}|${cfg.userUid || ""}|${cfg.activeGroupId || ""}|${getFamilySourceIds(cfg).join(",") || "all"}|${cfg.arenaOptIn ? 1 : 0}|${cfg.arenaAlias || ""}|${cfg.arenaAnonymous !== false ? 1 : 0}`, res: out };
    return out;
  }

  async function handleCloudHttpRoute(
    req: http.IncomingMessage,
    url: URL,
    readJsonBody: (req: http.IncomingMessage, maxBytes?: number) => Promise<Record<string, unknown>>,
    replyJson: (statusCode: number, payload: unknown) => void
  ): Promise<boolean> {
    const { pathname } = url;
    if (!pathname.startsWith("/api/family/cloud")) return false;
    clearDashCache();

    if (pathname === "/api/family/cloud/config" && (req.method === "PUT" || req.method === "POST")) {
      const body = await readJsonBody(req, 16 * 1024);
      const rawUrl = String(body.url || "").trim().replace(/\/+$/, ""), anonKey = String(body.anonKey || "").trim();
      if (!rawUrl && !anonKey) {
        if (fs.existsSync(configPath)) fs.rmSync(configPath, { force: true });
        clearCloudBudgetSnapshot();
        replyJson(200, { ok: true, cloud: buildCloudMeta(null) });
        return true;
      }
      if (!isValidSupabaseUrl(rawUrl) || anonKey.length < 20) { replyJson(400, { error: "请填入合法的 Supabase/BaaS 地址与 Anon Key" }); return true; }
      const prev = loadCfg();
      const nextCfg: SupabaseFamilyLocalConfig = {
        ...(prev && prev.url === rawUrl ? prev : {}), url: rawUrl, anonKey,
        authProvider: String(body.authProvider ?? prev?.authProvider ?? "").trim(),
        providerLabel: String(body.providerLabel ?? prev?.providerLabel ?? "云端账号").trim() || "云端账号",
        arenaUrl: String(body.arenaUrl ?? prev?.arenaUrl ?? "").trim(),
        ...(typeof body.arenaOptIn === "boolean" ? { arenaOptIn: body.arenaOptIn, ...(body.arenaOptIn ? { arenaRowCreated: false } : {}) } : {}),
      };
      saveCfg(nextCfg);
      if (body.arenaOptIn === true && nextCfg.accessToken && nextCfg.userUid) {
        const refreshed = await ensureAccessToken(nextCfg);
        if (refreshed) await syncArenaEntry(refreshed, true, "upsert");
      }
      const state = await getDashboard({ forceSync: Boolean(body.arenaOptIn) });
      replyJson(200, { ok: true, cloud: state.cloud });
      return true;
    }

    if (pathname === "/api/family/cloud/session" && req.method === "POST") {
      const cfg = loadCfg();
      if (!cfg) { replyJson(400, { error: "尚未配置云同步地址" }); return true; }
      const body = await readJsonBody(req, 16 * 1024);
      const accessToken = String(body.accessToken || "").trim();
      const refreshToken = String(body.refreshToken || "").trim();
      if (!accessToken) { replyJson(400, { error: "缺少 accessToken" }); return true; }
      const userRes = await fetchFn(`${cfg.url}/auth/v1/user`, {
        headers: { apikey: cfg.anonKey, Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (!userRes.ok) { replyJson(401, { error: "云端会话验票失败，请重新登录" }); return true; }
      const userObj = (await userRes.json()) as Record<string, unknown>;
      const u = extractUserFromAuthObj(userObj, accessToken);
      const jwt = decodeJwtPayload(accessToken);
      saveCfg({
        ...cfg, accessToken, refreshToken: refreshToken || cfg.refreshToken,
        expiresAtMs: typeof jwt?.exp === "number" ? jwt.exp * 1000 : Date.now() + 3600_000,
        userUid: u.uid, userLabel: u.label,
      });
      const state = await getDashboard({ forceSync: true });
      replyJson(200, { ok: true, cloud: state.cloud, dashboard: state.payload || null });
      return true;
    }

    if (pathname === "/api/family/cloud/login" && req.method === "POST") {
      const cfg = loadCfg();
      if (!cfg) { replyJson(400, { error: "尚未配置云同步地址" }); return true; }
      const body = await readJsonBody(req, 8192);
      const email = String(body.email || "").trim(), password = String(body.password || "");
      if (!email || password.length < 6) { replyJson(400, { error: "请输入邮箱及至少 6 位密码" }); return true; }
      const endpoint = body.signup ? `${cfg.url}/auth/v1/signup` : `${cfg.url}/auth/v1/token?grant_type=password`;
      const res = await fetchFn(endpoint, {
        method: "POST", headers: { apikey: cfg.anonKey, "Content-Type": "application/json" },
        body: JSON.stringify({ email, password }), signal: AbortSignal.timeout(10_000),
      });
      const text = await res.text();
      if (!res.ok) { replyJson(res.status, { error: formatErr(res.status, text) }); return true; }
      const data = JSON.parse(text) as { access_token?: string; refresh_token?: string; expires_in?: number; user?: Record<string, unknown> };
      if (!data.access_token) { replyJson(200, { ok: true, needsConfirm: true, message: "请查收验证邮件后再登录" }); return true; }
      const u = extractUserFromAuthObj(data.user, data.access_token);
      saveCfg({
        ...cfg, accessToken: data.access_token, refreshToken: data.refresh_token,
        expiresAtMs: Date.now() + (Number(data.expires_in) || 3600) * 1000, userUid: u.uid, userLabel: u.label,
      });
      const state = await getDashboard({ forceSync: true });
      replyJson(200, { ok: true, cloud: state.cloud, dashboard: state.payload || null });
      return true;
    }

    if (pathname === "/api/family/cloud/logout" && req.method === "POST") {
      const cfg = loadCfg();
      if (cfg) {
        saveCfg({ url: cfg.url, anonKey: cfg.anonKey, authProvider: cfg.authProvider, providerLabel: cfg.providerLabel, deviceId: cfg.deviceId, arenaUrl: cfg.arenaUrl });
      }
      clearCloudBudgetSnapshot();
      lastSyncedAtMs = 0; lastUsageSig = ""; lastArenaSyncedAtMs = 0; lastArenaSig = ""; lastBudgetSig = ""; lastEmptyGroupsAt = 0;
      replyJson(200, { ok: true });
      return true;
    }
    const rawCfg = loadCfg();
    const cfg = rawCfg ? await ensureAccessToken(rawCfg) : null;
    if (!cfg || !cfg.userUid) { replyJson(401, { error: "请先登录云端账号" }); return true; }

    const safeStatus = (s: number) => (s >= 100 && s <= 599 ? s : 502);
    const replyDash = async (forceSync = false) => {
      const state = await getDashboard({ forceSync });
      replyJson(200, state.payload || { ok: true, cloud: state.cloud });
      return true;
    };

    if (pathname === "/api/family/cloud/arena" && req.method === "POST") {
      const body = await readJsonBody(req, 4096);
      const optIn = Boolean(body.optIn), anonymous = body.anonymous !== false, alias = String(body.alias ?? "").trim().slice(0, 32);
      const updated: SupabaseFamilyLocalConfig = { ...cfg, arenaOptIn: optIn, arenaAnonymous: anonymous, arenaAlias: alias };
      if (optIn) {
        const ok = await syncArenaEntry(updated, true, "upsert");
        if (!ok) { replyJson(502, { error: `同步竞技台失败：${lastArenaError || "请确认云端配置与网络"}` }); return true; }
        saveCfg(updated);
      } else {
        const r = await pgFetch(updated, `mitok_arena_entries?user_uid=eq.${encodeURIComponent(updated.userUid || "")}`, { method: "DELETE" });
        if (!r.ok) { replyJson(safeStatus(r.status), { error: r.error || "退出竞技台失败" }); return true; }
        saveCfg({ ...updated, arenaRowCreated: false });
        lastArenaSyncedAtMs = 0; lastArenaSig = "";
      }
      return replyDash();
    }
    if (pathname === "/api/family/cloud/groups" && req.method === "POST") {
      const body = await readJsonBody(req, 8192);
      const seatCount = Math.max(2, Math.min(32, Math.round(Number(body.seatCount) || 5)));
      const name = String(body.name || "家庭拼车").trim().slice(0, 48) || "家庭拼车";
      const ownerName = String(body.displayName || cfg.userLabel || "车主").trim().slice(0, 32);
      const r = await pgFetch(cfg, "rpc/mitok_create_family_group", { method: "POST", body: { p_name: name, p_seat_count: seatCount, p_owner_name: ownerName } });
      if (!r.ok) { replyJson(safeStatus(r.status), { error: r.error || "创建失败" }); return true; }
      const created = r.data as { id?: string }; if (created?.id) { cfg.activeGroupId = created.id; saveCfg(cfg); }
      return replyDash(true);
    }
    if (pathname === "/api/family/cloud/join" && req.method === "POST") {
      const body = await readJsonBody(req, 8192), inviteCode = String(body.inviteCode || "").trim().toUpperCase();
      if (!inviteCode) { replyJson(400, { error: "请输入 8 位邀请码" }); return true; }
      const r = await pgFetch(cfg, "rpc/mitok_join_family_group", { method: "POST", body: { p_invite_code: inviteCode, p_display_name: String(body.displayName || cfg.userLabel || "成员").trim().slice(0, 32) } });
      if (!r.ok) { replyJson(safeStatus(r.status), { error: r.error || "加入失败" }); return true; }
      const joined = r.data as { id?: string }; if (joined?.id) { cfg.activeGroupId = joined.id; saveCfg(cfg); }
      return replyDash(true);
    }
    if (pathname === "/api/family/cloud/select" && req.method === "POST") {
      const body = await readJsonBody(req, 4096); cfg.activeGroupId = String(body.groupId || "").trim() || undefined;
      saveCfg(cfg); return replyDash(true);
    }
    if (pathname === "/api/family/cloud/source" && req.method === "POST") {
      const body = await readJsonBody(req, 4096);
      const nextIds = normalizeSourceIds(Array.isArray(body.sourceIds) ? body.sourceIds : body.sourceId);
      cfg.familySourceIds = nextIds.length ? nextIds : undefined;
      cfg.familySourceId = nextIds.length ? nextIds.join(",") : undefined;
      saveCfg(cfg); lastUsageSig = ""; lastSyncedAtMs = 0; return replyDash(true);
    }
    if (pathname === "/api/family/cloud/calibrate" && req.method === "POST") {
      if (!cfg.activeGroupId) { replyJson(400, { error: "未选中家庭组" }); return true; }
      const pct = Number((await readJsonBody(req, 4096)).remainingPct);
      if (!Number.isFinite(pct) || pct < 0 || pct > 100) { replyJson(400, { error: "剩余百分比需在 0 ~ 100 之间" }); return true; }
      const r = await pgFetch(cfg, "mitok_family_usage?on_conflict=group_id,user_uid,device_id,cycle_key,pool_key", {
        method: "POST", prefer: "resolution=merge-duplicates,return=minimal",
        body: { group_id: cfg.activeGroupId, user_uid: cfg.userUid, device_id: "manual-cal", cycle_key: "7d", pool_key: "all", cost_usd: 0, today_cost_usd: 0, total_tokens: 0, call_count: 0, cache_hit_rate: 0, high_context_calls: 0, official_remaining_pct: Math.round(pct * 10) / 10, official_reset_time: null, synced_at: new Date().toISOString() },
      });
      if (!r.ok) { replyJson(safeStatus(r.status), { error: r.error || "上报余量失败" }); return true; }
      return replyDash(false);
    }
    if (pathname === "/api/family/cloud/rotate-invite" && req.method === "POST") {
      if (!cfg.activeGroupId) { replyJson(400, { error: "未选中家庭组" }); return true; }
      const r = await pgFetch(cfg, "rpc/mitok_rotate_invite_code", { method: "POST", body: { p_group_id: cfg.activeGroupId } });
      if (!r.ok) { replyJson(safeStatus(r.status), { error: r.error || "重置失败" }); return true; }
      return replyDash();
    }
    if (pathname === "/api/family/cloud/seats" && req.method === "POST") {
      if (!cfg.activeGroupId) { replyJson(400, { error: "未选中家庭组" }); return true; }
      const seatCount = Math.max(2, Math.min(32, Math.round(Number((await readJsonBody(req, 4096)).seatCount) || 5)));
      const r = await pgFetch(cfg, `mitok_family_groups?id=eq.${encodeURIComponent(cfg.activeGroupId)}`, { method: "PATCH", prefer: "return=minimal", body: { seat_count: seatCount, updated_at: new Date().toISOString() } });
      if (!r.ok) { replyJson(safeStatus(r.status), { error: r.error || "更新人数失败" }); return true; }
      return replyDash();
    }
    if (pathname === "/api/family/cloud/leave" && req.method === "POST") {
      if (!cfg.activeGroupId) { replyJson(400, { error: "未选中家庭组" }); return true; }
      const del = Boolean((await readJsonBody(req, 4096)).deleteGroup);
      const r = await pgFetch(cfg, del ? `mitok_family_groups?id=eq.${encodeURIComponent(cfg.activeGroupId)}` : `mitok_family_members?group_id=eq.${encodeURIComponent(cfg.activeGroupId)}&user_uid=eq.${encodeURIComponent(cfg.userUid)}`, { method: "DELETE" });
      if (!r.ok) { replyJson(safeStatus(r.status), { error: r.error || "操作失败" }); return true; }
      cfg.activeGroupId = undefined; saveCfg(cfg); clearCloudBudgetSnapshot();
      lastSyncedAtMs = 0; lastUsageSig = ""; lastBudgetSig = ""; lastEmptyGroupsAt = 0; return replyDash();
    }
    const mAct = pathname.match(/^\/api\/family\/cloud\/members\/([^/]+)\/action$/);
    if (mAct && req.method === "POST") {
      if (!cfg.activeGroupId) { replyJson(400, { error: "未选中家庭组" }); return true; }
      const body = await readJsonBody(req, 4096), patch: Record<string, unknown> = {};
      if (body.action === "pause" || body.action === "warn" || body.action === "normal") patch.action = body.action;
      if (body.weight !== undefined && Number(body.weight) > 0) patch.weight = Math.round(Number(body.weight) * 100) / 100;
      if (Object.keys(patch).length === 0) { replyJson(400, { error: "无有效更新字段" }); return true; }
      const r = await pgFetch(cfg, `mitok_family_members?group_id=eq.${encodeURIComponent(cfg.activeGroupId)}&user_uid=eq.${encodeURIComponent(decodeURIComponent(mAct[1]))}`, { method: "PATCH", prefer: "return=minimal", body: patch });
      if (!r.ok) { replyJson(safeStatus(r.status), { error: r.error || "更新失败" }); return true; }
      return replyDash();
    }
    replyJson(404, { error: "Cloud family endpoint not found" }); return true;
  }

  /** 守护进程后台自主低频同步（未开浏览器也能保持榜单/家庭车与 Hook 预算新鲜，无变化时零网络请求） */
  async function backgroundSync(): Promise<void> {
    const rawCfg = loadCfg();
    if (!rawCfg || !rawCfg.accessToken || !rawCfg.userUid || (!rawCfg.arenaOptIn && !rawCfg.activeGroupId)) return;
    const cfg = await ensureAccessToken(rawCfg);
    if (!cfg || !cfg.userUid) return;
    if (cfg.arenaOptIn) await syncArenaEntry(cfg, false, "auto");
    if (cfg.activeGroupId) await syncSelfUsage(cfg, cfg.activeGroupId, false);
  }
  return { getDashboard, backgroundSync, handleCloudHttpRoute };
}
