/**
 * Input: 原始模型名称、模型 ID 与 deploy/remote-board/modelPools.mjs 单一模型池真源。
 * Output: 导出统一模型池判定（resolveModelPool / matchesModelQuery / isClaudeOnlyUsage / pickPrimaryPoolQuota），并导出模型名归并（canonicalizeModelName）、紧凑短名、顶栏配额池快捷项生成器 buildModelShortcuts 与顶栏优先切池时的源联动函数 resolveSourceAfterModelChange。
 * Pos: 前后端共用的模型家族与配额池适配层（src/lib/models.ts），复用 deploy/remote-board/modelPools.mjs 消除本地与云端漂移风险。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */

import {
  resolveModelPool,
  matchesModelQuery,
  isClaudeOnlyUsage,
  pickPrimaryPoolQuota,
  type ModelPoolKind,
} from "../../deploy/remote-board/modelPools.mjs";

export { resolveModelPool, matchesModelQuery, isClaudeOnlyUsage, pickPrimaryPoolQuota, type ModelPoolKind };

/** 顶栏配额池快捷切换项结构 */
export interface ModelShortcutItem {
  tabValue: string; // Tabs 唯一值
  modelQuery: string; // 传给 /api/summary?model= 的配额池标识（如 pool:claude / pool:gemini）
  label: string; // 顶栏紧凑展示名称（如 全部 / Claude / Gemini）
  tooltip: string; // 悬停说明当前池涵盖的具体模型列表
  hotkey: string; // 数字快捷键（1~9）
}

/** 剥离模型名称末尾的推理档位括号后缀（如 "(High)"、"(Medium)"） */
export function stripModelReasoningSuffix(modelName: string): string {
  return (modelName || "Unknown").replace(/\s*\([^)]*\)\s*$/g, "").trim();
}

/** 将同一 Gemini 元素系的不同代际/前缀写法归并到统一规范名（如 Gemini 4 Neon / Gemini Neon -> Gemini Neon） */
export function canonicalizeModelName(modelName: string): string {
  const base = stripModelReasoningSuffix(modelName).replace(/^group\/auto-/i, "").trim();
  const match = base.match(
    /^(?:gemini[\s-]+(?:\d+(?:\.\d+)?[\s-]+)?)?(neon|helium|carbon|hydrogen|argon|lithium)(?:[\s_-]+(.+))?$/i
  );
  if (!match) return base;
  const element = match[1][0].toUpperCase() + match[1].slice(1).toLowerCase();
  const suffix = (match[2] || "").replace(/[-_]+/g, " ").trim();
  if (!suffix || /^(?:x?high|medium|low)$/i.test(suffix)) return `Gemini ${element}`;
  return `Gemini ${element} ${suffix.replace(/\b([a-z])/g, (c) => c.toUpperCase())}`;
}

/** 剥离模型前缀（如 "Claude " / "Gemini 4 " / "Gemini "），保留档位后缀供紧凑表格/明细展示 */
export function stripModelBrandPrefix(modelName: string): string {
  return (modelName || "Unknown").replace(/^Claude\s+|^Gemini\s+(?:\d+(?:\.\d+)?\s+)?/i, "").trim() || "Unknown";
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
          .replace(/^(?:group\/auto-)?gemini[\s-]+(?:\d+(?:\.\d+)?[\s-]+)?/i, "")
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
export function buildModelShortcuts(
  availableModels: string[],
  opts?: { claudeOnly?: boolean }
): ModelShortcutItem[] {
  if (opts?.claudeOnly) {
    const items: ModelShortcutItem[] = [
      { tabValue: "all", modelQuery: "", label: "全部", tooltip: "汇总独立 Claude 池全部模型消耗", hotkey: "1" },
    ];
    const seen = new Map<string, string>();
    for (const raw of availableModels) {
      const base = stripModelReasoningSuffix(raw);
      const lower = base.toLowerCase();
      if (!base || lower === "unknown model" || resolveModelPool(lower) !== "claude") continue;
      const compact = formatCompactModelName(base);
      const key = compact.toLowerCase();
      if (!seen.has(key)) seen.set(key, compact);
    }
    let nextKey = 2;
    for (const [query, label] of seen.entries()) {
      items.push({
        tabValue: query,
        modelQuery: query,
        label,
        tooltip: `独立 Claude 池 · 仅看 ${label}`,
        hotkey: nextKey <= 9 ? String(nextKey) : "",
      });
      nextKey += 1;
    }
    return items;
  }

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
    { tabValue: "pool:claude", modelQuery: "pool:claude", label: "Claude", tooltip: claudeDesc, hotkey: "2" },
    { tabValue: "pool:gemini", modelQuery: "pool:gemini", label: "Gemini", tooltip: geminiDesc, hotkey: "3" },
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

/** 顶栏配额池（全部/Claude/Gemini）拥有更高优先级：切到不兼容当前单源的池时自动回切至“全部” */
export function resolveSourceAfterModelChange(
  nextModel: string,
  currentSource: string,
  sources?: ReadonlyArray<{ id: string; kind?: string }>
): string {
  if (!currentSource || currentSource === "all" || !nextModel) return currentSource;
  const meta = sources?.find((s) => s.id === currentSource);
  const isPi = meta?.kind === "pi" || currentSource.startsWith("pi:") || currentSource.includes(":pi:");
  const isClaude = meta?.kind === "claude" || currentSource.startsWith("claude:");
  if (nextModel === "pool:claude" && isPi) return "all";
  if (nextModel === "pool:gemini" && isClaude) return "all";
  return currentSource;
}
