/**
 * Input: ../src/types/telemetry 的 ConversationDetail 与 ThirdPartyQuotaStatus 类型，以及 ./adapter 的 RateLimit429Event 类型。
 * Output: 导出 DEFAULT_THIRD_PARTY_CAP_USD、DEFAULT_THIRD_PARTY_WINDOW_DAYS、resolveThirdPartyCapUsd、detectRateLimit429 与 computeThirdPartyQuotaStatus 纯函数。
 * Pos: 服务端第三方 Google AI Ultra 独立池（Pi / omp / OpenCode）$200 额度上限核算与 429 触顶判定模块（server/thirdPartyQuota.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import type { ConversationDetail, ThirdPartyQuotaStatus } from "../src/types/telemetry";
import type { RateLimit429Event } from "./adapter";

export const DEFAULT_THIRD_PARTY_CAP_USD = 200; // 第三方 Google AI Ultra 池默认额度上限（USD）
export const DEFAULT_THIRD_PARTY_WINDOW_DAYS = 30; // 第三方 Google AI Ultra 池滚动统计窗口（天）
const ACTIVE_429_STICKY_MS = 24 * 3_600_000; // 429 触顶后 24 小时内保持触顶告警态（之后若有新成功调用则自动解除）
const CLOCK_SKEW_MS = 5 * 60_000; // 允许微小本机时钟偏移（5 分钟）
const HTTP_429_WORD_RE = /\b429\b/;

/** 解析生效的第三方池美元上限（优先显式参数，其次环境变量 MITOK_THIRD_PARTY_CAP_USD，默认 200 USD） */
export function resolveThirdPartyCapUsd(overrideCapUsd?: number): number {
  if (typeof overrideCapUsd === "number" && Number.isFinite(overrideCapUsd) && overrideCapUsd > 0) {
    return overrideCapUsd;
  }
  const envRaw = Number(process.env.MITOK_THIRD_PARTY_CAP_USD);
  if (Number.isFinite(envRaw) && envRaw > 0) return envRaw;
  return DEFAULT_THIRD_PARTY_CAP_USD;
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
    const fallback = candidates[0] ? cleanErrorSnippet(candidates[0]) : "HTTP 429 Too Many Requests";
    return fallback;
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
 * 职责：计算第三方 Google AI Ultra 独立池（Pi / omp / OpenCode）在 30 天滚动窗口内的 $200 额度消耗、剩余百分比与 429 触顶状态。
 * 思路：1) 累计窗口内该池全部第三方源的等效美元消耗；2) 达到 $200 上限或观测到活跃 429 报错（位于最后成功调用之后或 24h 内）即判定 limitReached=true 且剩余归零。
 */
export function computeThirdPartyQuotaStatus(params: {
  sourceConversations: ConversationDetail[];
  poolConversations?: ConversationDetail[];
  rateLimit429Events?: RateLimit429Event[];
  nowMs?: number;
  capUsd?: number;
  windowDays?: number;
}): ThirdPartyQuotaStatus {
  const nowMs = params.nowMs ?? Date.now();
  const capUsd = resolveThirdPartyCapUsd(params.capUsd);
  const windowDays =
    typeof params.windowDays === "number" && Number.isFinite(params.windowDays) && params.windowDays > 0
      ? Math.floor(params.windowDays)
      : DEFAULT_THIRD_PARTY_WINDOW_DAYS;
  const windowStartMs = nowMs - windowDays * 86_400_000;
  const windowEndMs = nowMs + CLOCK_SKEW_MS;

  const poolConvs = params.poolConversations ?? params.sourceConversations;
  const poolStats = sumWindowCostAndLatestStep(poolConvs, windowStartMs, windowEndMs);
  const sourceStats =
    poolConvs === params.sourceConversations
      ? poolStats
      : sumWindowCostAndLatestStep(params.sourceConversations, windowStartMs, windowEndMs);

  let rateLimit429Count = 0;
  let latest429Ms = 0;
  let latest429Event: RateLimit429Event | null = null;
  for (const ev of params.rateLimit429Events ?? []) {
    const tsMs = Date.parse(ev.timestamp);
    if (!Number.isFinite(tsMs) || tsMs < windowStartMs || tsMs > windowEndMs) continue;
    rateLimit429Count++;
    if (tsMs >= latest429Ms) {
      latest429Ms = tsMs;
      latest429Event = ev;
    }
  }

  const usedUsd = Math.round(poolStats.costUsd * 10000) / 10000;
  const sourceUsedUsd = Math.round(sourceStats.costUsd * 10000) / 10000;
  const capReached = usedUsd >= capUsd;
  const is429Active = Boolean(
    latest429Event &&
      (latest429Ms >= poolStats.latestSuccessMs ||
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
    windowDays,
  };
}
