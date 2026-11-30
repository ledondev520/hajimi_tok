/**
 * Input: StepUsageRecord 列表、StepCacheTtlAnnotation 标注数组、@/lib/format 与 @/lib/cacheTtl 格式化工具、@/lib/models 模型精简函数及 @/components/ui 基础组件。
 * Output: 导出 ConversationStepList 响应式单步明细列表组件（移动端零横滑紧凑卡片流、桌面端零横滑精简表格、支持全部/TTL失效/含工具快筛与分页加载）及 formatShortToolName 工具短名函数。
 * Pos: 会话单步明细弹窗的核心步骤清单视图，解决长会话 600+ 轮全量渲染卡顿与 390px 11 列横向溢出问题（src/components/ConversationStepList.tsx）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { memo, useEffect, useMemo, useState } from "react";
import type { StepUsageRecord } from "@/types/telemetry";
import {
  formatDateTime,
  formatDurationMs,
  formatPercent,
  formatTokens,
  formatUsd,
} from "@/lib/format";
import { formatCompactGap, type StepCacheTtlAnnotation } from "@/lib/cacheTtl";
import { formatCompactModelName, stripModelBrandPrefix } from "@/lib/models";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

const STEP_PAGE_SIZE = 50; // 默认首屏仅渲染最新 50 轮，避免 600+ 轮长会话阻塞渲染

type StepFilterMode = "all" | "expired" | "tools";

/** 精简冗长的 MCP 工具前缀（如 mcp_t3-code_html_preview -> html_preview），完整名保留在 title */
export function formatShortToolName(name: string): string {
  const trimmed = name.replace(/^mcp_[^_]+_/, "").replace(/^t3_/, "");
  return trimmed || name;
}

/** 归并单步内重复调用的工具频次 */
function summarizeStepTools(toolNames: string[]): Array<[string, number]> {
  if (toolNames.length === 0) return [];
  const counts = new Map<string, number>();
  for (const t of toolNames) {
    counts.set(t, (counts.get(t) ?? 0) + 1);
  }
  return [...counts.entries()];
}

/** 构造单步时间间隙/状态标签样式与文案 */
function resolveStepBadge(ann?: StepCacheTtlAnnotation): {
  text: string;
  className: string;
} | null {
  if (!ann || ann.gapMs === null) return null;
  if (ann.status !== "expired" && ann.status !== "compacted" && ann.status !== "model-switch" && ann.gapMs < 60_000) {
    return null;
  }
  if (ann.status === "expired") {
    return {
      text: `失效 +${formatCompactGap(ann.gapMs)}`,
      className: "bg-rose-500/12 text-rose-600 dark:bg-rose-500/20 dark:text-rose-300",
    };
  }
  if (ann.status === "compacted") {
    return {
      text: `压缩 +${formatCompactGap(ann.gapMs)}`,
      className: "bg-violet-500/12 text-violet-600 dark:bg-violet-500/20 dark:text-violet-300",
    };
  }
  if (ann.status === "model-switch") {
    return {
      text: `切模 +${formatCompactGap(ann.gapMs)}`,
      className: "bg-amber-500/12 text-amber-700 dark:bg-amber-500/20 dark:text-amber-300",
    };
  }
  if (ann.status === "kept") {
    return {
      text: `+${formatCompactGap(ann.gapMs)}`,
      className: "bg-emerald-500/12 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300",
    };
  }
  return {
    text: `+${formatCompactGap(ann.gapMs)}`,
    className: "bg-[var(--theme-surface-elevated)] text-[var(--theme-text-muted)]",
  };
}

/** ConversationStepList 入参 */
export interface ConversationStepListProps {
  steps: StepUsageRecord[];
  annotations: StepCacheTtlAnnotation[];
  focusedCallIndex: number | null;
  onClearFocus?: () => void;
}

/**
 * 职责：响应式渲染单会话逐轮推理明细（移动端零横滑紧凑卡片流、桌面端零横滑精简列），提供快筛与分页防卡顿。
 * 思路：1) 按倒序组织步骤，支持「全部 / 失效 / 含工具」一键快筛；2) 单模型会话桌面端自动隐藏重复模型列，合并思考/回复为输出列以彻底消除横溢；
 *      3) 折线图点选某轮次时自动切回全部并滚动高亮该轮次。
 * 参数：props — steps、TTL 标注及当前图点聚焦轮次索引。
 * 返回值：带快筛与分页的步骤明细视图节点。
 */
export const ConversationStepList = memo(function ConversationStepList({
  steps,
  annotations,
  focusedCallIndex,
  onClearFocus,
}: ConversationStepListProps) {
  const [filter, setFilter] = useState<StepFilterMode>("all");
  const [visibleLimit, setVisibleLimit] = useState(STEP_PAGE_SIZE);

  // 0. 切换会话或聚焦指定轮次时重置筛选并确保目标轮次在可见范围内
  const reversedItems = useMemo(() => {
    return steps
      .map((step, idx) => ({ step, ann: annotations[idx] }))
      .reverse();
  }, [steps, annotations]);

  const { expiredCount, toolStepCount, hasMultipleModels } = useMemo(() => {
    let expired = 0;
    let withTools = 0;
    const models = new Set<string>();
    for (let i = 0; i < steps.length; i++) {
      if (annotations[i]?.status === "expired") expired += 1;
      if (steps[i].toolNames.length > 0) withTools += 1;
      if (steps[i].modelName) models.add(steps[i].modelName);
    }
    return {
      expiredCount: expired,
      toolStepCount: withTools,
      hasMultipleModels: models.size > 1,
    };
  }, [steps, annotations]);

  useEffect(() => {
    if (focusedCallIndex === null) return;
    setFilter("all");
    const pos = reversedItems.findIndex((it) => it.step.callIndex === focusedCallIndex);
    if (pos >= 0) {
      setVisibleLimit((prev) => (pos >= prev ? pos + 20 : prev));
    }
    const timer = window.setTimeout(() => {
      const el = Array.from(
        document.querySelectorAll(`[data-step-call="${focusedCallIndex}"]`)
      ).find((n) => (n as HTMLElement).offsetParent !== null);
      el?.scrollIntoView({ behavior: "smooth", block: "center" });
    }, 40);
    return () => window.clearTimeout(timer);
  }, [focusedCallIndex, reversedItems]);

  const filteredItems = useMemo(() => {
    if (filter === "expired") {
      return reversedItems.filter((it) => it.ann?.status === "expired");
    }
    if (filter === "tools") {
      return reversedItems.filter((it) => it.step.toolNames.length > 0);
    }
    return reversedItems;
  }, [reversedItems, filter]);

  const visibleItems = filteredItems.slice(0, visibleLimit);
  const remainingCount = Math.max(0, filteredItems.length - visibleItems.length);

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-1.5">
      {/* 极简快筛条（全部 / TTL 失效 / 含工具） */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 text-[11px]">
        <div className="flex flex-wrap items-center gap-1">
          {(
            [
              { key: "all" as const, label: "全部", count: steps.length, show: true },
              { key: "expired" as const, label: "TTL 失效", count: expiredCount, show: expiredCount > 0 },
              { key: "tools" as const, label: "含工具", count: toolStepCount, show: toolStepCount > 0 },
            ] as const
          )
            .filter((item) => item.show)
            .map((item) => {
              const active = filter === item.key;
              return (
                <button
                  key={item.key}
                  type="button"
                  onClick={() => {
                    setFilter(item.key);
                    setVisibleLimit(STEP_PAGE_SIZE);
                    onClearFocus?.();
                  }}
                  aria-pressed={active}
                  className={`inline-flex h-6 cursor-pointer items-center gap-1 rounded-md border px-2 font-mono text-[10.5px] tabular-nums transition-colors ${
                    active
                      ? item.key === "expired"
                        ? "border-rose-500/40 bg-rose-500/12 font-semibold text-rose-600 dark:text-rose-300"
                        : "theme-accent-pill font-semibold"
                      : "border-[var(--theme-border)] bg-[var(--theme-surface-solid)] text-[var(--theme-text-muted)] hover:border-[var(--theme-border-strong)] hover:text-[var(--theme-text)]"
                  }`}
                >
                  <span className="font-sans">{item.label}</span>
                  <span>{item.count}</span>
                </button>
              );
            })}
        </div>
        <span className="font-mono text-[10px] text-[var(--theme-text-muted)] tabular-nums">
          显示 {visibleItems.length} / {filteredItems.length}
        </span>
      </div>

      {/* 移动端（<768px）：零横滑单步卡片流 */}
      <div className="min-h-[260px] flex-1 overflow-y-auto rounded-lg border border-[var(--theme-border)] bg-[var(--theme-surface-solid)] md:hidden">
        {visibleItems.length === 0 ? (
          <div className="py-10 text-center text-xs text-[var(--theme-text-muted)]">
            暂无匹配步骤
          </div>
        ) : (
          <div className="divide-y divide-[var(--theme-border)]">
            {visibleItems.map(({ step, ann }) => {
              const badge = resolveStepBadge(ann);
              const isFocused = focusedCallIndex === step.callIndex;
              const promptSum = step.inputTokens + step.cacheReadTokens;
              const stepHitRate = promptSum > 0 ? step.cacheReadTokens / promptSum : 0;
              const tools = summarizeStepTools(step.toolNames);
              const tps =
                step.latencyMs > 0 && step.outputTokens > 0
                  ? `${(step.outputTokens / (step.latencyMs / 1000)).toFixed(0)}/s`
                  : "";

              return (
                <div
                  key={`${step.callIndex}-${step.stepIndex}`}
                  data-step-call={step.callIndex}
                  className={`px-3 py-2 text-[11px] transition-colors ${
                    isFocused
                      ? "bg-[var(--theme-accent-soft)]"
                      : ann?.status === "expired"
                        ? "bg-rose-500/[0.03]"
                        : ""
                  }`}
                >
                  {/* 第 1 行：轮次 + 时间 + TTL 标 | 金额深色加粗 + 耗时 */}
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5 font-mono tabular-nums">
                      <span className="font-semibold text-[var(--theme-text)]">
                        #{step.callIndex + 1}
                      </span>
                      <span className="text-[10.5px] text-[var(--theme-text-muted)]">
                        {formatDateTime(step.timestamp)}
                      </span>
                      {badge && (
                        <span
                          className={`shrink-0 rounded px-1 py-0.2 text-[9.5px] font-medium ${badge.className}`}
                        >
                          {badge.text}
                        </span>
                      )}
                    </div>
                    <div className="flex shrink-0 items-baseline gap-1.5 font-mono tabular-nums">
                      <span className="text-[12px] font-semibold text-[var(--theme-text)]">
                        {formatUsd(step.estimatedCostUsd)}
                      </span>
                      <span className="text-[10px] text-[var(--theme-text-muted)]">
                        {formatDurationMs(step.latencyMs)}
                        {tps ? ` · ${tps}` : ""}
                      </span>
                    </div>
                  </div>

                  {/* 第 2 行：新增输入 · 缓存读(率) · 思考/回复 · 上下文水位 */}
                  <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[10.5px] tabular-nums">
                    <span className="text-indigo-600 dark:text-indigo-400">
                      新 {formatTokens(step.inputTokens)}
                    </span>
                    <span
                      className={
                        step.cacheReadTokens > 0
                          ? "text-emerald-600 dark:text-emerald-400"
                          : "text-[var(--theme-text-muted)]"
                      }
                    >
                      缓 {formatTokens(step.cacheReadTokens)}
                      {promptSum > 0 ? ` (${formatPercent(stepHitRate)})` : ""}
                    </span>
                    <span className="text-[var(--theme-text-muted)]">
                      出{" "}
                      <span className="text-violet-600 dark:text-violet-400">
                        {formatTokens(step.thinkingTokens)}
                      </span>
                      /
                      <span className="text-amber-600 dark:text-amber-400">
                        {formatTokens(step.responseTokens)}
                      </span>
                    </span>
                    <span className="ml-auto text-[10px] text-[var(--theme-text-muted)]">
                      ctx {formatTokens(step.contextUsed)}
                    </span>
                  </div>

                  {/* 第 3 行（按需）：切模标 + 精简工具短名 */}
                  {(tools.length > 0 || (hasMultipleModels && step.modelName)) && (
                    <div className="mt-1 flex flex-wrap items-center gap-1">
                      {hasMultipleModels && step.modelName && (
                        <Badge
                          variant="outline"
                          className="h-4 rounded px-1 font-mono text-[9.5px] text-[var(--theme-text-secondary)]"
                        >
                          {formatCompactModelName(step.modelName)}
                        </Badge>
                      )}
                      {tools.slice(0, 4).map(([name, cnt]) => (
                        <Badge
                          key={name}
                          variant="secondary"
                          title={name}
                          className="h-4 max-w-36 truncate rounded px-1 font-mono text-[9.5px] tabular-nums"
                        >
                          {formatShortToolName(name)}
                          {cnt > 1 ? `×${cnt}` : ""}
                        </Badge>
                      ))}
                      {tools.length > 4 && (
                        <span className="font-mono text-[9.5px] text-[var(--theme-text-muted)]">
                          +{tools.length - 4}
                        </span>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {remainingCount > 0 && (
          <div className="flex items-center justify-center gap-2 border-t border-[var(--theme-border)] py-2">
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => setVisibleLimit((n) => n + STEP_PAGE_SIZE)}
              className="h-7 rounded-md px-2.5 text-[11px]"
            >
              加载更多（剩 {remainingCount} 轮）
            </Button>
            {remainingCount > STEP_PAGE_SIZE && (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => setVisibleLimit(filteredItems.length)}
                className="h-7 rounded-md px-2 text-[11px] text-[var(--theme-text-muted)]"
              >
                全部
              </Button>
            )}
          </div>
        )}
      </div>

      {/* 桌面端（>=768px）：零横滑精简表格（单模型自动省去重复模型列，合并思考/回复列） */}
      <div className="hidden min-h-0 flex-1 overflow-auto rounded-lg border border-[var(--theme-border)] bg-[var(--theme-surface-solid)] md:block [&_[data-slot=table-container]]:overflow-visible">
        <Table className="text-xs">
          <TableHeader className="sticky top-0 z-10 bg-[var(--theme-surface-elevated)]">
            <TableRow className="border-[var(--theme-border)] bg-[var(--theme-surface-elevated)] hover:bg-[var(--theme-surface-elevated)]">
              <TableHead className="h-8 text-[11px]">轮次 ↓</TableHead>
              <TableHead className="h-8 text-[11px]">时间</TableHead>
              {hasMultipleModels && <TableHead className="h-8 text-[11px]">模型</TableHead>}
              <TableHead className="h-8 text-right text-[11px]">新增</TableHead>
              <TableHead className="h-8 text-right text-[11px]">缓存</TableHead>
              <TableHead className="h-8 text-right text-[11px]">输出(思/回)</TableHead>
              <TableHead className="h-8 text-right text-[11px]">上下文</TableHead>
              <TableHead className="h-8 text-right text-[11px]">耗时 / TPS</TableHead>
              <TableHead className="h-8 text-right text-[11px]">成本</TableHead>
              <TableHead className="h-8 text-[11px]">工具</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {visibleItems.map(({ step, ann }) => {
              const badge = resolveStepBadge(ann);
              const isFocused = focusedCallIndex === step.callIndex;
              const tools = summarizeStepTools(step.toolNames);
              return (
                <TableRow
                  key={`${step.callIndex}-${step.stepIndex}`}
                  data-step-call={step.callIndex}
                  className={`border-[var(--theme-border)]/70 text-[11.5px] ${
                    isFocused
                      ? "bg-[var(--theme-accent-soft)]"
                      : ann?.status === "expired"
                        ? "bg-rose-500/[0.03]"
                        : ""
                  }`}
                >
                  <TableCell
                    title={step.stepIndex > 0 ? `底层轨迹步号 S${step.stepIndex}` : undefined}
                    className="py-1.5 font-mono font-medium tabular-nums"
                  >
                    #{step.callIndex + 1}
                  </TableCell>
                  <TableCell className="py-1.5 font-mono text-[11px] text-[var(--theme-text-muted)] tabular-nums">
                    <div className="flex items-center gap-1.5 whitespace-nowrap">
                      <span>{formatDateTime(step.timestamp)}</span>
                      {badge && (
                        <span
                          className={`rounded px-1 py-0.2 text-[10px] font-medium ${badge.className}`}
                        >
                          {badge.text}
                        </span>
                      )}
                    </div>
                  </TableCell>
                  {hasMultipleModels && (
                    <TableCell
                      title={step.modelName}
                      className="max-w-28 truncate py-1.5 text-[11px] font-medium text-[var(--theme-text-secondary)]"
                    >
                      {stripModelBrandPrefix(step.modelName)}
                    </TableCell>
                  )}
                  <TableCell className="py-1.5 text-right font-mono text-indigo-600 tabular-nums dark:text-indigo-400">
                    {formatTokens(step.inputTokens)}
                  </TableCell>
                  <TableCell className="py-1.5 text-right font-mono text-emerald-600 tabular-nums dark:text-emerald-400">
                    {formatTokens(step.cacheReadTokens)}
                  </TableCell>
                  <TableCell className="py-1.5 text-right font-mono tabular-nums">
                    <span className="text-violet-600 dark:text-violet-400">
                      {formatTokens(step.thinkingTokens)}
                    </span>
                    <span className="mx-0.5 text-[var(--theme-text-muted)]">/</span>
                    <span className="text-amber-600 dark:text-amber-400">
                      {formatTokens(step.responseTokens)}
                    </span>
                  </TableCell>
                  <TableCell className="py-1.5 text-right font-mono text-[var(--theme-text-muted)] tabular-nums">
                    {formatTokens(step.contextUsed)}
                    {step.contextLimit > 0 ? ` / ${formatTokens(step.contextLimit)}` : ""}
                  </TableCell>
                  <TableCell
                    className="py-1.5 text-right font-mono text-[var(--theme-text-muted)] tabular-nums"
                    title={
                      step.latencyMs > 0
                        ? `首包 TTFT ${formatDurationMs(step.ttftMs)} + 流式 ${formatDurationMs(
                            Math.max(0, step.latencyMs - step.ttftMs)
                          )}`
                        : undefined
                    }
                  >
                    {formatDurationMs(step.latencyMs)}
                    {step.latencyMs > 0 && step.outputTokens > 0
                      ? ` · ${(step.outputTokens / (step.latencyMs / 1000)).toFixed(1)}/s`
                      : ""}
                  </TableCell>
                  <TableCell className="py-1.5 text-right font-mono font-semibold text-[var(--theme-text)] tabular-nums">
                    {formatUsd(step.estimatedCostUsd)}
                  </TableCell>
                  <TableCell className="max-w-[210px] py-1.5 whitespace-normal">
                    {tools.length === 0 ? (
                      <span className="text-[var(--theme-text-muted)]">-</span>
                    ) : (
                      <div className="flex flex-wrap gap-1">
                        {tools.slice(0, 3).map(([t, cnt]) => (
                          <Badge
                            key={t}
                            variant="secondary"
                            title={t}
                            className="h-4 max-w-[140px] truncate px-1 font-mono text-[10px] tabular-nums"
                          >
                            {formatShortToolName(t)}
                            {cnt > 1 ? ` ×${cnt}` : ""}
                          </Badge>
                        ))}
                        {tools.length > 3 && (
                          <span
                            title={tools.map(([t, c]) => `${t}×${c}`).join(", ")}
                            className="font-mono text-[10px] text-[var(--theme-text-muted)]"
                          >
                            +{tools.length - 3}
                          </span>
                        )}
                      </div>
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>

        {remainingCount > 0 && (
          <div className="flex items-center justify-center gap-2 border-t border-[var(--theme-border)] py-2">
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => setVisibleLimit((n) => n + STEP_PAGE_SIZE)}
              className="h-7 rounded-md px-3 text-xs"
            >
              加载更多（剩 {remainingCount} 轮）
            </Button>
            {remainingCount > STEP_PAGE_SIZE && (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => setVisibleLimit(filteredItems.length)}
                className="h-7 rounded-md px-2 text-xs text-[var(--theme-text-muted)]"
              >
                全部加载
              </Button>
            )}
          </div>
        )}
      </div>
    </div>
  );
});
