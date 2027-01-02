/**
 * Input: 周配额校准/官方剩余百分比、独立 Claude 5h/7d 窗口消耗、反算周满额与当前 7d 窗口起止时间。
 * Output: 导出 QuotaBurnForecast / ClaudeWindowQuotaProjection 类型、computeQuotaBurnForecast 燃尽速率预测函数、computeClaudeWindowProjection 独立 Claude 窗口满额反算函数、formatRunwayShort 时长格式化与 formatDeltaText 环比文本格式化。
 * Pos: 前端配额燃尽预测与周期环比纯计算层（src/lib/quotaForecast.ts），零 DOM 依赖，便于单测与 KpiCards 复用。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */

/** 周配额燃尽预测结果 */
export interface QuotaBurnForecast {
  status: "safe" | "tight" | "risk"; // safe 余裕 / tight 偏紧 / risk 预计提前触顶
  canLastUntilReset: boolean; // 按当前速率是否可撑至重置时刻
  burnPctPerDay: number; // 日均消耗百分比（%/天）
  runwayMs: number; // 按当前速率预计剩余可用毫秒数
  remainingMs: number; // 距离下次重置剩余毫秒数
  remainingTokensEst: number; // 预计剩余可用 Token 量
  dailyBudgetTokens: number; // 剩余周期内日均可用 Token 预算
  dailyBudgetCostUsd: number; // 剩余周期内日均可用等效成本预算（USD）
}

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** 基于当前 7d 已过时长与已用百分比，推算按当前速率是否可撑到重置日及日均可用预算 */
export function computeQuotaBurnForecast(input: {
  remainingPct: number;
  fullTokens: number;
  fullCostUsd: number;
  windowStart?: string;
  windowEnd?: string;
  nowMs?: number;
}): QuotaBurnForecast | null {
  const { remainingPct, fullTokens, fullCostUsd, windowStart, windowEnd } = input;
  const nowMs = input.nowMs ?? Date.now();
  if (!Number.isFinite(remainingPct) || remainingPct < 0 || remainingPct >= 100) return null;
  const startMs = windowStart ? Date.parse(windowStart) : NaN;
  const endMs = windowEnd ? Date.parse(windowEnd) : NaN;
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return null;

  const remainingMs = Math.max(0, endMs - nowMs);
  if (remainingMs <= 0) return null;
  const elapsedMs = nowMs - startMs;
  const usedPct = Math.max(0, 100 - remainingPct);
  // 周期刚启动不足 3 小时或已用不足 3% 时样本过短且 0.1% 量化抖动极大，暂不输出易误报预测
  if (elapsedMs < 3 * HOUR_MS || usedPct < 3) return null;

  const burnPctPerHour = usedPct / (elapsedMs / HOUR_MS);
  const burnPctPerDay = burnPctPerHour * 24;
  const runwayMs = burnPctPerHour > 0 ? (remainingPct / burnPctPerHour) * HOUR_MS : Number.POSITIVE_INFINITY;
  const canLastUntilReset = runwayMs >= remainingMs;
  const remainingTokensEst = fullTokens > 0 ? Math.max(0, fullTokens * (remainingPct / 100)) : 0;
  const remainingCostEstUsd = fullCostUsd > 0 ? Math.max(0, fullCostUsd * (remainingPct / 100)) : 0;
  const remDays = Math.max(0.25, remainingMs / DAY_MS);
  const dailyBudgetTokens = remainingTokensEst / remDays;
  const dailyBudgetCostUsd = remainingCostEstUsd / remDays;

  let status: QuotaBurnForecast["status"] = "safe";
  if (remainingPct < 15 || runwayMs < remainingMs * 0.75) {
    status = "risk";
  } else if (!canLastUntilReset || runwayMs < remainingMs * 1.15 || remainingPct < 25) {
    status = "tight";
  }

  return {
    status,
    canLastUntilReset,
    burnPctPerDay: Math.round(burnPctPerDay * 10) / 10,
    runwayMs,
    remainingMs,
    remainingTokensEst,
    dailyBudgetTokens,
    dailyBudgetCostUsd,
  };
}

/** 将剩余可用毫秒格式化为紧凑中文时长（如 3.2天 / 14h / 45m） */
export function formatRunwayShort(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0m";
  if (ms >= DAY_MS) return `${(ms / DAY_MS).toFixed(1).replace(/\.0$/, "")}天`;
  if (ms >= HOUR_MS) return `${Math.max(1, Math.round(ms / HOUR_MS))}h`;
  return `${Math.max(1, Math.round(ms / 60_000))}m`;
}

/** 将同步滞后毫秒格式化为紧凑相对时间（如 刚刚 / 5m前 / 3h前 / 2d前） */
export function formatPeerAgeShort(ageMs: number): string {
  if (!Number.isFinite(ageMs) || ageMs < 0) return "未知";
  if (ageMs < 60_000) return "刚刚";
  if (ageMs < HOUR_MS) return `${Math.floor(ageMs / 60_000)}m前`;
  if (ageMs < DAY_MS) return `${Math.floor(ageMs / HOUR_MS)}h前`;
  return `${Math.floor(ageMs / DAY_MS)}d前`;
}

/** 将环比增减格式化为带正负号的紧凑字符串（超 999% 封顶显示） */
export function formatDeltaText(value: number | null | undefined, suffix: "%" | "pp"): string | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  if (Math.abs(value) < 0.05) return `0${suffix}`;
  const clamped = Math.max(-999, Math.min(999, value));
  const abs = Math.abs(clamped);
  const numStr = suffix === "%" && abs >= 10 ? String(Math.round(abs)) : abs.toFixed(1).replace(/\.0$/, "");
  const cap = Math.abs(value) > 999 ? "+" : "";
  return `${clamped > 0 ? "+" : "-"}${numStr}${cap}${suffix}`;
}

/** 独立 Claude 5h / 7d 单窗口满额反算结果 */
export interface ClaudeWindowQuotaProjection {
  usedPct: number; // 已用百分比（0 < usedPct <= 100）
  remainingPct: number; // 剩余百分比（0 <= remainingPct < 100）
  windowCostUsd: number; // 当前窗口累计等效成本（USD）
  windowTokens: number; // 当前窗口累计总 Token
  fullCostUsd: number; // 反算 100% 窗口满额等效成本（USD）
  fullTokens: number; // 反算 100% 窗口满额总 Token
  remainingCostUsd: number; // 预计当前窗口剩余等效成本（USD）
  remainingTokens: number; // 预计当前窗口剩余总 Token
  lowSample: boolean; // 已用比例 < 5% 时提示受整数百分比取整影响估值波动较大
}

/** 基于独立 Claude 官方 5h/7d 剩余百分比与对应窗口累计消耗反算 100% 窗口预计满额 */
export function computeClaudeWindowProjection(
  remainingPct: number | null | undefined,
  windowCostUsd: number | null | undefined,
  windowTokens: number | null | undefined = 0
): ClaudeWindowQuotaProjection | null {
  if (remainingPct === null || remainingPct === undefined || !Number.isFinite(remainingPct)) return null;
  if (remainingPct < 0 || remainingPct >= 100) return null;
  const cost =
    typeof windowCostUsd === "number" && Number.isFinite(windowCostUsd) && windowCostUsd > 0
      ? windowCostUsd
      : 0;
  const tokens =
    typeof windowTokens === "number" && Number.isFinite(windowTokens) && windowTokens > 0
      ? windowTokens
      : 0;
  if (cost <= 0 && tokens <= 0) return null;

  const usedPct = Math.round((100 - remainingPct) * 10) / 10;
  const usedRatio = usedPct / 100;
  if (usedRatio <= 0) return null;

  const fullCostUsd = cost > 0 ? cost / usedRatio : 0;
  const fullTokens = tokens > 0 ? tokens / usedRatio : 0;
  return {
    usedPct,
    remainingPct: Math.round(remainingPct * 10) / 10,
    windowCostUsd: cost,
    windowTokens: tokens,
    fullCostUsd,
    fullTokens,
    remainingCostUsd: Math.max(0, fullCostUsd - cost),
    remainingTokens: Math.max(0, fullTokens - tokens),
    lowSample: usedPct < 5,
  };
}
