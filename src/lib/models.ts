/**
 * Input: 原始模型名称与模型 ID 字符串。
 * Output: 导出统一的模型池判定（Claude / Gemini / 其他）、模型过滤匹配、紧凑短名与顶栏配额池快捷项生成器 buildModelShortcuts。
 * Pos: 前后端共用的模型家族与配额池唯一真源（src/lib/models.ts），消除服务端与前端多处重复正则与漂移风险。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */

export type ModelPoolKind = "claude" | "gemini" | "other";

/** 顶栏配额池快捷切换项结构 */
export interface ModelShortcutItem {
  tabValue: string; // Tabs 唯一值
  modelQuery: string; // 传给 /api/summary?model= 的配额池标识（如 pool:claude / pool:gemini）
  label: string; // 顶栏紧凑展示名称（如 Claude 池 / Gemini 池）
  tooltip: string; // 悬停说明当前池涵盖的具体模型列表
  hotkey: string; // 数字快捷键（1~9）
}

const CLAUDE_TOKENS = ["claude", "anthropic", "opus", "sonnet", "haiku", "fable"];
const GEMINI_TOKENS = ["gemini", "argon", "carbon", "neon", "hydrogen", "lithium", "pro", "flash"];

/** 剥离模型名称末尾的推理档位括号后缀（如 "(High)"、"(Medium)"） */
export function stripModelReasoningSuffix(modelName: string): string {
  return (modelName || "Unknown").replace(/\s*\([^)]*\)\s*$/g, "").trim();
}

/** 剥离模型前缀（如 "Claude " / "Gemini 4 "），保留档位后缀供紧凑表格/明细展示 */
export function stripModelBrandPrefix(modelName: string): string {
  return (modelName || "Unknown").replace(/^Claude\s+|^Gemini\s+\d+(?:\.\d+)?\s+/i, "").trim() || "Unknown";
}

/** 判定模型文本所属配额池（claude / gemini / other） */
export function resolveModelPool(text: string): ModelPoolKind {
  const lower = (text || "").toLowerCase();
  if (CLAUDE_TOKENS.some((t) => lower.includes(t))) return "claude";
  if (GEMINI_TOKENS.some((t) => lower.includes(t))) return "gemini";
  return "other";
}

/** 判断模型名称或模型 ID 是否命中配额池（pool:claude / pool:gemini）或关键字过滤 */
export function matchesModelQuery(modelName: string, modelId: string, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const hay = `${modelName} ${modelId}`.toLowerCase();
  if (needle === "pool:claude") return resolveModelPool(hay) === "claude";
  if (needle === "pool:gemini") return resolveModelPool(hay) === "gemini";
  return hay.includes(needle);
}

/** 提取紧凑模型短名（去代际前缀与推理档位后缀，连字符 ID 与展示名对齐） */
export function formatCompactModelName(modelName: string): string {
  const base = stripModelReasoningSuffix(modelName);
  const lower = base.toLowerCase();
  if (
    lower.includes("opus") ||
    lower.includes("sonnet") ||
    lower.includes("haiku") ||
    lower.includes("fable")
  ) {
    return base.replace(/^claude[\s-]+/i, "").trim();
  }
  if (resolveModelPool(lower) === "gemini") {
    return lower.includes("flash")
      ? "Flash"
      : base
          .replace(/^gemini[\s-]+\d+(?:\.\d+)?[\s-]+/i, "")
          .replace(/[-_]+/g, " ")
          .replace(/\b([a-z])/g, (m) => m.toUpperCase())
          .trim() || base;
  }
  return base || "Unknown";
}

/**
 * 职责：按 AntiGravity 配额池规则生成顶栏快捷切换项，将 Opus / Sonnet / Fable 等归入同一「Claude 池」，Gemini 全系归入独立「Gemini 池」。
 * 参数：availableModels — 服务端扫描出的本机全部已出现模型名称数组。
 * 返回值：配额池快捷切换项数组。
 */
export function buildModelShortcuts(availableModels: string[]): ModelShortcutItem[] {
  const claudeModels = new Set<string>();
  const geminiModels = new Set<string>();
  const otherFamilies = new Map<string, string>();

  for (const raw of availableModels) {
    const base = stripModelReasoningSuffix(raw);
    const lower = base.toLowerCase();
    if (!base || lower === "unknown model" || lower.includes("gpt-oss")) continue;

    const pool = resolveModelPool(lower);
    if (pool === "claude") {
      claudeModels.add(base.replace(/^claude\s+/i, "").trim());
    } else if (pool === "gemini") {
      geminiModels.add(base);
    } else if (!otherFamilies.has(lower)) {
      otherFamilies.set(lower, base);
    }
  }

  const claudeDesc =
    claudeModels.size > 0
      ? `同池共享配额（当前已含：${[...claudeModels].join("、")}；新增 Sonnet / Opus 自动归入本页）`
      : "Claude 系列共享配额池（Opus 5.5 / Sonnet 5.5 等自动归入本页）";
  const geminiDesc =
    geminiModels.size > 0
      ? `Gemini 系列独立配额池（当前已含：${[...geminiModels].join("、")}）`
      : "Gemini 全系列独立配额池";

  const items: ModelShortcutItem[] = [
    { tabValue: "all", modelQuery: "", label: "全部", tooltip: "汇总全部配额池的总体消耗", hotkey: "1" },
    { tabValue: "pool:claude", modelQuery: "pool:claude", label: "Claude 池", tooltip: claudeDesc, hotkey: "2" },
    { tabValue: "pool:gemini", modelQuery: "pool:gemini", label: "Gemini 池", tooltip: geminiDesc, hotkey: "3" },
  ];

  let nextKey = 4;
  for (const [query, label] of otherFamilies.entries()) {
    items.push({
      tabValue: query,
      modelQuery: query,
      label,
      tooltip: `${label} 独立模型统计`,
      hotkey: nextKey <= 9 ? String(nextKey) : "",
    });
    nextKey += 1;
  }

  return items;
}
