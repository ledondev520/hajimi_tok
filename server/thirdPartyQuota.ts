/**
 * Input: ../src/types/telemetry 的 ConversationDetail 与 ThirdPartyQuotaStatus 类型，以及 ./adapter 的 RateLimit429Event 类型。
 * Output: 导出 DEFAULT_THIRD_PARTY_CAP_USD、THIRD_PARTY_CAP_5X_USD、DEFAULT_THIRD_PARTY_20X_WEEKLY_THRESHOLD_USD、DEFAULT_THIRD_PARTY_WINDOW_START/END、resolveThirdPartyCapUsd、resolveThirdPartyCapFromWeeklyProjection、resolveThirdPartyWindow、detectRateLimit429 与 computeThirdPartyQuotaStatus 纯函数。
 * Pos: 服务端第三方 Google AI Ultra 独立池（Pi / omp / OpenCode）固定周期（默认 12/10~01/09）额度上限核算（结合官方周满额反算直判 20x/5x）与 429 触顶判定模块（server/thirdPartyQuota.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import type { ConversationDetail, ThirdPartyQuotaStatus } from "../src/types/telemetry";
import type { RateLimit429Event } from "./adapter";

export const DEFAULT_THIRD_PARTY_CAP_USD = 200; // 第三方 Google AI Ultra 池默认 20x 档位上限（USD）
export const THIRD_PARTY_CAP_5X_USD = 60; // 第三方 Google AI Ultra 池 5x 档位上限（USD）
export const DEFAULT_THIRD_PARTY_20X_WEEKLY_THRESHOLD_USD = 600; // 官方 7d 周满额反算判定 20x vs 5x 的阈值（>= $600 判 20x，< $600 判 5x）
export const DEFAULT_THIRD_PARTY_WINDOW_DAYS = 30; // 默认固定周期天数（2026-12-10 ~ 2027-01-09）
export const DEFAULT_THIRD_PARTY_WINDOW_START = "2026-12-10T00:00:00.000Z"; // 独立固定周期起点（不影响 Antigravity 正常池）
export const DEFAULT_THIRD_PARTY_WINDOW_END = "2027-01-09T23:59:59.999Z"; // 独立固定周期终点
const ACTIVE_429_STICKY_MS = 24 * 3_600_000; // 429 触顶后 24 小时内保持触顶告警态（之后若有新成功调用则自动解除）
const HTTP_429_WORD_RE = /\b429\b/;
const MONTHLY_ALLOWANCE_429_RE = /\bmonthly\b[^.\n]*(?:\ballowance\b|\blimit\b|\bquota\b)/i;

/** 解析生效的第三方池美元上限（优先显式参数，其次环境变量 MITOK_THIRD_PARTY_CAP_USD，默认 20x 200 USD） */
export function resolveThirdPartyCapUsd(overrideCapUsd?: number): number {
  if (typeof overrideCapUsd === "number" && Number.isFinite(overrideCapUsd) && overrideCapUsd > 0) {
    return overrideCapUsd;
  }
  const envRaw = Number(process.env.MITOK_THIRD_PARTY_CAP_USD);
  if (Number.isFinite(envRaw) && envRaw > 0) return envRaw;
  return DEFAULT_THIRD_PARTY_CAP_USD;
}

/** 根据官方 7d 周满额反算值直接判定第三方池档位与上限（优先显式参数/环境变量，其次 >= $600 判 20x $200、< $600 判 5x $60，无基线默认 20x $200） */
export function resolveThirdPartyCapFromWeeklyProjection(
  weeklyFullCostUsd?: number,
  overrideCapUsd?: number
): { capUsd: number; tier: "20x" | "5x"; weeklyFullCostUsd?: number } {
  if (typeof overrideCapUsd === "number" && Number.isFinite(overrideCapUsd) && overrideCapUsd > 0) {
    return { capUsd: overrideCapUsd, tier: overrideCapUsd <= 100 ? "5x" : "20x" };
  }
  const envRaw = Number(process.env.MITOK_THIRD_PARTY_CAP_USD);
  if (Number.isFinite(envRaw) && envRaw > 0) {
    return { capUsd: envRaw, tier: envRaw <= 100 ? "5x" : "20x" };
  }
  if (typeof weeklyFullCostUsd === "number" && Number.isFinite(weeklyFullCostUsd) && weeklyFullCostUsd > 0) {
    const envThreshold = Number(process.env.MITOK_THIRD_PARTY_20X_THRESHOLD_USD);
    const threshold = Number.isFinite(envThreshold) && envThreshold > 0 ? envThreshold : DEFAULT_THIRD_PARTY_20X_WEEKLY_THRESHOLD_USD;
    const tier: "20x" | "5x" = weeklyFullCostUsd >= threshold ? "20x" : "5x";
    return {
      capUsd: tier === "20x" ? DEFAULT_THIRD_PARTY_CAP_USD : THIRD_PARTY_CAP_5X_USD,
      tier,
      weeklyFullCostUsd: Math.round(weeklyFullCostUsd * 100) / 100,
    };
  }
  return { capUsd: DEFAULT_THIRD_PARTY_CAP_USD, tier: "20x" };
}

/** 解析第三方 Ultra 独立池固定周期起止（默认 2026-12-10 ~ 2027-01-09，支持环境变量 MITOK_THIRD_PARTY_START / END 覆写） */
export function resolveThirdPartyWindow(
  overrideStartIso?: string,
  overrideEndIso?: string
): { startMs: number; endMs: number; windowStart: string; windowEnd: string; windowDays: number } {
  const rawStart = overrideStartIso?.trim() || process.env.MITOK_THIRD_PARTY_START?.trim() || DEFAULT_THIRD_PARTY_WINDOW_START;
  const rawEnd = overrideEndIso?.trim() || process.env.MITOK_THIRD_PARTY_END?.trim() || DEFAULT_THIRD_PARTY_WINDOW_END;
  const parsedStart = Date.parse(rawStart);
  const parsedEnd = Date.parse(rawEnd);
  const startMs = Number.isFinite(parsedStart) ? parsedStart : Date.parse(DEFAULT_THIRD_PARTY_WINDOW_START);
  const endMs = Number.isFinite(parsedEnd) && parsedEnd > startMs ? parsedEnd : Date.parse(DEFAULT_THIRD_PARTY_WINDOW_END);
  const windowDays = Math.max(1, Math.round((endMs - startMs) / 86_400_000));
  return {
    startMs,
    endMs,
    windowStart: new Date(startMs).toISOString(),
    windowEnd: new Date(endMs).toISOString(),
    windowDays,
  };
}

/** 清理并截断报错摘要为单行文本 */
function cleanErrorSnippet(raw: string): string {
  return raw.replace(/\s+/g, " ").trim().slice(0, 160);
}

/** 从任意错误字段提取文本表达 */
function stringifyErrorPayload(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (!raw || typeof raw !== "object") return "";
  const obj = raw as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of ["message", "error", "name", "status", "statusCode", "code"]) {
    const val = obj[key];
    if (typeof val === "string" || typeof val === "number") parts.push(String(val));
  }
  if (obj.data && typeof obj.data === "object") {
    const nested = stringifyErrorPayload(obj.data);
    if (nested) parts.push(nested);
  }
  if (parts.length > 0) return parts.join(" ");
  try {
    return JSON.stringify(raw);
  } catch {
    return "";
  }
}

/** 检查对象或其嵌套 data/error 中是否携带数值型 429 状态码 */
function hasNumeric429(raw: unknown, depth = 0): boolean {
  if (depth > 2) return false;
  if (raw === 429 || raw === "429") return true;
  if (!raw || typeof raw !== "object") return false;
  const obj = raw as Record<string, unknown>;
  if (obj.status === 429 || obj.statusCode === 429 || obj.code === 429) return true;
  if (obj.status === "429" || obj.statusCode === "429" || obj.code === "429") return true;
  return hasNumeric429(obj.error, depth + 1) || hasNumeric429(obj.data, depth + 1);
}

/**
 * 职责：从单条 assistant 报错消息中识别是否包含 429 限流/配额耗尽信号。
 * 思路：仅在存在明确错误语义（stopReason="error"、含 error/errorMessage 字段或状态码字段）时触发，避免误匹配正常回复正文里的数字 429。
 * 返回值：命中时返回清洗后的单行报错摘要，未命中返回 null。
 */
export function detectRateLimit429(payload: {
  status?: unknown;
  statusCode?: unknown;
  code?: unknown;
  error?: unknown;
  errorMessage?: unknown;
  stopReason?: unknown;
  text?: string;
}): string | null {
  const isErrorContext = Boolean(
    payload.stopReason === "error" ||
    payload.error !== undefined ||
    (typeof payload.errorMessage === "string" && payload.errorMessage.trim()) ||
    payload.status !== undefined ||
    payload.statusCode !== undefined ||
    payload.code !== undefined
  );
  if (!isErrorContext) return null;

  const numericHit =
    hasNumeric429(payload.status) ||
    hasNumeric429(payload.statusCode) ||
    hasNumeric429(payload.code) ||
    hasNumeric429(payload.error);

  const candidates = [
    typeof payload.errorMessage === "string" ? payload.errorMessage : "",
    stringifyErrorPayload(payload.error),
    typeof payload.text === "string" ? payload.text : "",
  ].filter(Boolean);

  for (const text of candidates) {
    if (HTTP_429_WORD_RE.test(text)) {
      return cleanErrorSnippet(text);
    }
  }
  if (numericHit) {
    return candidates[0] ? cleanErrorSnippet(candidates[0]) : "HTTP 429 Too Many Requests";
  }
  return null;
}

/** 汇总指定会话集合在 [windowStartMs, windowEndMs] 内的等效美元消耗与最新成功调用时间戳 */
function sumWindowCostAndLatestStep(
  conversations: ConversationDetail[],
  windowStartMs: number,
  windowEndMs: number
): { costUsd: number; latestSuccessMs: number } {
  let costUsd = 0;
  let latestSuccessMs = 0;
  for (const conv of conversations) {
    for (const step of conv.steps) {
      const tsMs = Date.parse(step.timestamp);
      if (!Number.isFinite(tsMs) || tsMs < windowStartMs || tsMs > windowEndMs) continue;
      costUsd += step.estimatedCostUsd;
      if (step.totalTokens > 0 && tsMs > latestSuccessMs) {
        latestSuccessMs = tsMs;
      }
    }
  }
  return { costUsd, latestSuccessMs };
}

/**
 * 职责：计算第三方 Google AI Ultra 独立池（Pi / omp / OpenCode）在固定周期（默认 2026-12-10 ~ 2027-01-09）内的额度消耗、剩余百分比与 429 触顶状态。
 * 思路：1) 严格仅统计固定起止区间内该池全部第三方源的等效美元消耗，不影响其他正常配额池；2) 达到上限或观测到活跃 429 报错即判定 limitReached=true 且剩余归零。
 */
export function computeThirdPartyQuotaStatus(params: {
  sourceConversations: ConversationDetail[];
  poolConversations?: ConversationDetail[];
  rateLimit429Events?: RateLimit429Event[];
  nowMs?: number;
  capUsd?: number;
  weeklyFullCostUsd?: number;
  windowStartIso?: string;
  windowEndIso?: string;
}): ThirdPartyQuotaStatus {
  const nowMs = params.nowMs ?? Date.now();
  const resolved = resolveThirdPartyCapFromWeeklyProjection(params.weeklyFullCostUsd, params.capUsd);
  const capUsd = resolved.capUsd;
  const win = resolveThirdPartyWindow(params.windowStartIso, params.windowEndIso);

  const poolConvs = params.poolConversations ?? params.sourceConversations;
  const poolStats = sumWindowCostAndLatestStep(poolConvs, win.startMs, win.endMs);
  const sourceStats =
    poolConvs === params.sourceConversations
      ? poolStats
      : sumWindowCostAndLatestStep(params.sourceConversations, win.startMs, win.endMs);

  let rateLimit429Count = 0;
  let latest429Ms = 0;
  let latest429Event: RateLimit429Event | null = null;
  for (const ev of params.rateLimit429Events ?? []) {
    const tsMs = Date.parse(ev.timestamp);
    if (!Number.isFinite(tsMs) || tsMs < win.startMs || tsMs > win.endMs) continue;
    rateLimit429Count++;
    if (tsMs >= latest429Ms) {
      latest429Ms = tsMs;
      latest429Event = ev;
    }
  }

  const usedUsd = Math.round(poolStats.costUsd * 10000) / 10000;
  const sourceUsedUsd = Math.round(sourceStats.costUsd * 10000) / 10000;
  const capReached = usedUsd >= capUsd;
  const isMonthlyAllowance429 = Boolean(
    latest429Event?.message &&
      MONTHLY_ALLOWANCE_429_RE.test(latest429Event.message) &&
      poolStats.latestSuccessMs <= latest429Ms + ACTIVE_429_STICKY_MS
  );
  const is429Active = Boolean(
    latest429Event &&
      (latest429Ms >= poolStats.latestSuccessMs ||
        isMonthlyAllowance429 ||
        (nowMs >= latest429Ms && nowMs - latest429Ms <= ACTIVE_429_STICKY_MS))
  );
  const limitReached = capReached || is429Active;
  const limitReason: ThirdPartyQuotaStatus["limitReason"] =
    capReached && is429Active ? "both" : is429Active ? "429" : capReached ? "cap" : undefined;

  const rawUsedPct = capUsd > 0 ? Math.min(100, (usedUsd / capUsd) * 100) : 100;
  const usedPct = limitReached ? 100 : Math.round(rawUsedPct * 10) / 10;
  const remainingPct = limitReached ? 0 : Math.max(0, Math.round((100 - rawUsedPct) * 10) / 10);
  const remainingUsd = limitReached ? 0 : Math.max(0, Math.round((capUsd - usedUsd) * 10000) / 10000);

  return {
    capUsd,
    tier: resolved.tier,
    ...(resolved.weeklyFullCostUsd !== undefined ? { weeklyFullCostUsd: resolved.weeklyFullCostUsd } : {}),
    usedUsd,
    sourceUsedUsd,
    remainingUsd,
    usedPct,
    remainingPct,
    limitReached,
    ...(limitReason ? { limitReason } : {}),
    rateLimit429Count,
    ...(latest429Event ? { lastRateLimit429At: latest429Event.timestamp } : {}),
    ...(latest429Event?.message ? { lastRateLimit429Message: latest429Event.message } : {}),
    windowDays: win.windowDays,
    windowStart: win.windowStart,
    windowEnd: win.windowEnd,
  };
}
