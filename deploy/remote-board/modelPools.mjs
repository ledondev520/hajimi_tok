/**
 * Input: 原始模型名称、模型 ID 与模型/配额池过滤查询字符串。
 * Output: 导出 CLAUDE_TOKENS、GEMINI_TOKENS、resolveModelPool、isClaudeModel、isGeminiModel、matchesModelQuery、isClaudeOnlyUsage 与 pickPrimaryPoolQuota。
 * Pos: 本地 TS 服务端、Vite 前端与远程零依赖 MJS 合并引擎共用的配额池分类唯一真源（deploy/remote-board/modelPools.mjs）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */

export const CLAUDE_TOKENS = ["claude", "anthropic", "opus", "sonnet", "haiku", "fable"];
export const GEMINI_TOKENS = ["gemini", "argon", "carbon", "neon", "hydrogen", "lithium", "pro", "flash", "orchestrator"];

/** 判定模型文本所属配额池（claude / gemini / other） */
export function resolveModelPool(text) {
  const lower = String(text || "").toLowerCase();
  if (CLAUDE_TOKENS.some((t) => lower.includes(t))) return "claude";
  if (GEMINI_TOKENS.some((t) => lower.includes(t))) return "gemini";
  return "other";
}

/** 判断模型名称或模型 ID 是否属于 Claude 配额池 */
export function isClaudeModel(name, id = "") {
  return resolveModelPool(`${name || ""} ${id || ""}`) === "claude";
}

/** 判断模型名称或模型 ID 是否属于 Gemini 配额池 */
export function isGeminiModel(name, id = "") {
  return resolveModelPool(`${name || ""} ${id || ""}`) === "gemini";
}

/** 判断模型名称或模型 ID 是否命中配额池（pool:claude / pool:gemini）或关键字过滤 */
export function matchesModelQuery(modelName, modelId, query) {
  const needle = String(query || "").trim().toLowerCase();
  if (!needle) return true;
  const hay = `${modelName || ""} ${modelId || ""}`.toLowerCase();
  if (needle === "pool:claude") return resolveModelPool(hay) === "claude";
  if (needle === "pool:gemini") return resolveModelPool(hay) === "gemini";
  return hay.includes(needle);
}

/** 判定模型消耗明细是否仅落在 Claude 池（Gemini 零消耗且 Claude 有正消耗） */
export function isClaudeOnlyUsage(byModel) {
  let geminiCost = 0;
  let claudeCost = 0;
  for (const m of byModel || []) {
    const cost = Math.max(0, Number(m?.estimatedCostUsd) || 0);
    const pool = resolveModelPool(`${m?.modelName || ""} ${m?.modelId || ""}`);
    if (pool === "gemini") geminiCost += cost;
    else if (pool === "claude") claudeCost += cost;
  }
  return geminiCost <= 0 && claudeCost > 0;
}

/** 为共享总池选定主配额池快照：Gemini 未满血时统一优先 Gemini，仅纯 Claude 账号且 Gemini 缺失或满血未使用时回退 Claude */
export function pickPrimaryPoolQuota(byPool, claudeOnly = false) {
  if (!byPool || typeof byPool !== "object") return null;
  const g = byPool["pool:gemini"] || null;
  const c = byPool["pool:claude"] || null;
  if (g && !(Number(g.remainingPct) >= 100 && c && Number(c.remainingPct) < 100 && claudeOnly)) {
    return { poolKey: "pool:gemini", item: g };
  }
  if (c) return { poolKey: "pool:claude", item: c };
  if (g) return { poolKey: "pool:gemini", item: g };
  for (const [poolKey, item] of Object.entries(byPool)) {
    if (item) return { poolKey, item };
  }
  return null;
}
