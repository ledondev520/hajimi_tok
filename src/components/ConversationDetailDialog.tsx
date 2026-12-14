/**
 * Input: React 钩子、ConversationDetail 类型、@/lib/format、@/lib/cacheTtl、@/lib/conversationGroups、ConversationCacheRateChart、ConversationMobileList 编排徽章、ConversationStepList 与 @/components/ui 组件。
 * Output: 导出 ConversationDetailDialog 单会话逐轮 LLM 推理时间线弹窗（移动端 76svh 底部安全抽屉 + 固定顶栏关闭、桌面端居中弹窗）并透传导出 ConversationCacheRateChart。
 * Pos: 会话级单步 Token、缓存命中率变化曲线、上下文窗口、耗时与数据源溯源详情弹窗（src/components/ConversationDetailDialog.tsx）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, Bot, Check, ChevronLeft, ChevronRight, Copy, CornerDownRight, Loader2, RefreshCw, Wrench } from "lucide-react";
import type { ConversationDetail } from "@/types/telemetry";
import {
  formatDateTime,
  formatDurationMs,
  formatExactNumber,
  formatPercent,
  formatTokens,
  formatUsd,
  resolveContextHealth,
} from "@/lib/format";
import { analyzeStepCacheTtl } from "@/lib/cacheTtl";
import { buildCombinedConversationView, resolveGroupMemberLabel } from "@/lib/conversationGroups";
import { stripModelBrandPrefix } from "@/lib/models";
import { ConversationCacheRateChart } from "@/components/ConversationCacheRateChart";
import { OrchestratorBadge, SwarmBadge } from "@/components/ConversationMobileList";
import { ConversationStepList, formatShortToolName } from "@/components/ConversationStepList";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

export { ConversationCacheRateChart };

const TOP_TOOLS_COLLAPSED = 6;

/** ConversationDetailDialog 组件入参属性 */
export interface ConversationDetailDialogProps {
  conversationId: string | null; // 待钻取查询的会话 UUID（null 时关闭）
  open: boolean; // 受控打开状态
  onOpenChange: (open: boolean) => void; // 模态框状态变更回调
  sourceId?: string; // 可选数据源 ID（多账号场景下透传至详情接口）
  navIds?: string[]; // 可选：当前筛选列表有序主会话 ID，供弹窗内一键上下切换
  onSelectConversationId?: (id: string) => void; // 可选：切换到相邻会话回调
}

export function ConversationDetailDialog({
  conversationId,
  open,
  onOpenChange,
  sourceId = "",
  navIds,
  onSelectConversationId,
}: ConversationDetailDialogProps) {
  const [detail, setDetail] = useState<ConversationDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [showAllTools, setShowAllTools] = useState(false);
  const [focusedCallIndex, setFocusedCallIndex] = useState<number | null>(null);
  const clearFocus = useCallback(() => setFocusedCallIndex(null), []);
  const [activeMemberId, setActiveMemberId] = useState<string>("all");
  const [copiedId, setCopiedId] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    setCopiedId(false);
    return () => { if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current); };
  }, [conversationId]);

  const navIdx = conversationId && navIds?.length ? navIds.indexOf(conversationId) : -1;
  const prevConvId = navIdx > 0 ? navIds![navIdx - 1] : null;
  const nextConvId = navIdx >= 0 && navIdx < navIds!.length - 1 ? navIds![navIdx + 1] : null;

  useEffect(() => {
    if (!open || !onSelectConversationId || (!prevConvId && !nextConvId)) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
      const el = e.target as HTMLElement | null;
      if (el && el.closest('input, textarea, select, [role="slider"], [contenteditable="true"]')) return;
      if (e.key === "ArrowLeft" && prevConvId) { e.preventDefault(); onSelectConversationId(prevConvId); }
      else if (e.key === "ArrowRight" && nextConvId) { e.preventDefault(); onSelectConversationId(nextConvId); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onSelectConversationId, prevConvId, nextConvId]);

  const handleCopyId = useCallback(() => {
    if (!conversationId) return;
    navigator.clipboard?.writeText(conversationId).then(() => {
      setCopiedId(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopiedId(false), 1500);
    }).catch(() => { /* 受限剪贴板环境静默忽略 */ });
  }, [conversationId]);

  useEffect(() => {
    if (!open || !conversationId) return;
    let cancelled = false;
    setLoading(true);
    setErrorMsg(null);
    setShowAllTools(false);
    setFocusedCallIndex(null);
    setActiveMemberId("all");

    const params = new URLSearchParams({ includeGroup: "1" });
    if (sourceId && sourceId !== "all") params.set("source", sourceId);
    fetch(`/api/conversations/${encodeURIComponent(conversationId)}?${params.toString()}`)
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = (await res.json()) as Record<string, unknown>;
        const payload = ("conversationId" in json ? json : json.data ?? json.conversation) as
          | ConversationDetail
          | undefined;
        if (!payload) throw new Error("未找到会话详情数据");
        if (!cancelled) setDetail(payload);
      })
      .catch((err: unknown) => {
        if (!cancelled) setErrorMsg(err instanceof Error ? err.message : "会话详情拉取失败");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => { cancelled = true; };
  }, [open, conversationId, sourceId, reloadTick]);

  const groupMembers = detail?.groupMembers && detail.groupMembers.length > 1 ? detail.groupMembers : null;
  const combinedView = useMemo(
    () => (detail && groupMembers ? buildCombinedConversationView(detail, groupMembers) : null),
    [detail, groupMembers]
  );

  const activeView = useMemo(() => {
    if (!detail) return null;
    if (combinedView && activeMemberId === "all") return combinedView;
    const target = (groupMembers && groupMembers.find((m) => m.conversationId === activeMemberId)) || detail;
    const analysis = analyzeStepCacheTtl(target.steps, false);
    return { detail: target, annotations: analysis.annotations, ttlSummary: analysis.summary, memberLabels: undefined };
  }, [detail, groupMembers, combinedView, activeMemberId]);

  const viewDetail = activeView?.detail ?? null;
  const sortedTools = useMemo(
    () => (viewDetail ? Object.entries(viewDetail.toolUsageCounts).sort((a, b) => b[1] - a[1]) : []),
    [viewDetail]
  );

  const modelCostSplit = useMemo(() => {
    if (!viewDetail) return [];
    const map = new Map<string, number>();
    for (const s of viewDetail.steps) {
      const k = s.modelName || viewDetail.primaryModel || "Unknown";
      map.set(k, (map.get(k) ?? 0) + s.estimatedCostUsd);
    }
    return [...map.entries()].sort((a, b) => b[1] - a[1]);
  }, [viewDetail]);

  const visibleTools = showAllTools ? sortedTools : sortedTools.slice(0, TOP_TOOLS_COLLAPSED);
  const hiddenToolCount = Math.max(0, sortedTools.length - visibleTools.length);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[76svh] flex-col gap-2 overflow-hidden p-3 pb-[calc(env(safe-area-inset-bottom)+0.75rem)] sm:max-h-[88dvh] sm:w-[calc(100vw-2rem)] sm:max-w-6xl sm:p-4 sm:pb-4">
        <DialogHeader className="min-w-0 shrink-0 space-y-0.5 border-b border-[var(--theme-border)]/70 pr-10 pb-2 text-left">
          <div className="flex flex-wrap items-center gap-1.5">
            <DialogTitle className="truncate text-sm font-semibold sm:text-base">
              {detail?.title || "会话明细"}
            </DialogTitle>
            {detail?.swarm && <SwarmBadge memberCount={detail.subagentCount} />}
            {detail?.orchestrator && <OrchestratorBadge models={detail.models} />}
            {detail?.sourceLabel && (
              <Badge variant="outline" className="h-4 border-indigo-400/40 bg-indigo-500/8 px-1.5 text-[10px] text-indigo-700 dark:text-indigo-300">
                {detail.sourceLabel}
              </Badge>
            )}
            {detail && (detail.nestingDepth > 0 || Boolean(detail.parentConversationId)) && (
              <Badge className={`h-4 px-1.5 text-[10px] text-white ${detail.agentName === "btw" ? "bg-amber-600 dark:bg-amber-500" : "bg-violet-600 dark:bg-violet-500"}`}>
                {detail.agentName === "btw" ? <CornerDownRight className="size-3" /> : <Bot className="size-3" />}
                {detail.agentName === "btw" ? "/btw" : detail.agentName || `L${detail.nestingDepth}`}
              </Badge>
            )}
            {detail?.archived && <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">归档</Badge>}
            <DialogDescription className="flex flex-wrap items-center gap-x-1.5 font-mono text-[11px] text-[var(--theme-text-muted)]">
              {detail?.workspaceName && <span>{detail.workspaceName}</span>}
              {detail && detail.models.length > 1 ? (
                <span>· {detail.models.map(stripModelBrandPrefix).join(" + ")}</span>
              ) : (
                detail?.primaryModel && <span>· {stripModelBrandPrefix(detail.primaryModel)}</span>
              )}
              <span>·</span>
              {conversationId ? (
                <button
                  type="button"
                  onClick={handleCopyId}
                  title={copiedId ? "已复制完整会话 ID" : `点击复制完整 ID: ${conversationId}`}
                  aria-label="复制完整会话 ID"
                  className="inline-flex cursor-pointer items-center gap-1 rounded px-1 py-0.5 transition-colors hover:bg-[var(--theme-surface-elevated)] hover:text-[var(--theme-text)]"
                >
                  <span>{conversationId.slice(0, 8)}</span>
                  {copiedId ? <Check className="size-2.5 text-emerald-500" /> : <Copy className="size-2.5 opacity-70" />}
                </button>
              ) : (
                <span>-</span>
              )}
            </DialogDescription>
            {navIdx >= 0 && navIds && navIds.length > 1 && onSelectConversationId && (
              <div className="ml-auto inline-flex shrink-0 items-center gap-0.5 font-mono text-[10.5px] tabular-nums text-[var(--theme-text-muted)]">
                <button
                  type="button"
                  disabled={!prevConvId}
                  onClick={() => prevConvId && onSelectConversationId(prevConvId)}
                  title="上一条会话 (←)"
                  aria-label="上一条会话"
                  className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md border border-[var(--theme-border)] bg-[var(--theme-surface-solid)] transition-colors hover:border-[var(--theme-border-strong)] hover:text-[var(--theme-text)] disabled:cursor-not-allowed disabled:opacity-35"
                >
                  <ChevronLeft className="size-3.5" />
                </button>
                <span className="px-1">{navIdx + 1}/{navIds.length}</span>
                <button
                  type="button"
                  disabled={!nextConvId}
                  onClick={() => nextConvId && onSelectConversationId(nextConvId)}
                  title="下一条会话 (→)"
                  aria-label="下一条会话"
                  className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md border border-[var(--theme-border)] bg-[var(--theme-surface-solid)] transition-colors hover:border-[var(--theme-border-strong)] hover:text-[var(--theme-text)] disabled:cursor-not-allowed disabled:opacity-35"
                >
                  <ChevronRight className="size-3.5" />
                </button>
              </div>
            )}
          </div>
        </DialogHeader>

        {loading ? (
          <div className="flex h-48 flex-col items-center justify-center gap-2 text-[var(--theme-text-muted)]">
            <Loader2 className="size-5 animate-spin text-[var(--theme-accent)]" />
            <span className="text-xs">加载中...</span>
          </div>
        ) : errorMsg ? (
          <div className="flex h-48 flex-col items-center justify-center gap-3 rounded-lg border border-red-500/30 bg-red-500/5 p-4 text-center">
            <AlertCircle className="size-6 text-red-500" />
            <p className="text-sm text-red-600 dark:text-red-400">{errorMsg}</p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setReloadTick((n) => n + 1)}
            >
              <RefreshCw className="size-3.5" />
              重试
            </Button>
          </div>
        ) : viewDetail && activeView ? (
          <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2 overflow-y-auto overscroll-contain pb-12 md:overflow-hidden md:pb-0">
            {/* 主会话含子代理/同线程成员时：默认展示「全部汇总」对齐列表轮数与金额，支持一键切到主会话或单个子代理 */}
            {groupMembers && combinedView && detail && (
              <div className="flex shrink-0 items-center gap-1 overflow-x-auto pb-0.5 text-[11px]">
                <button
                  type="button"
                  onClick={() => { setActiveMemberId("all"); setFocusedCallIndex(null); }}
                  aria-pressed={activeMemberId === "all"}
                  className={`inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md border px-2 font-mono text-[10.5px] tabular-nums transition-colors ${
                    activeMemberId === "all"
                      ? "theme-accent-pill font-semibold"
                      : "border-[var(--theme-border)] bg-[var(--theme-surface-solid)] text-[var(--theme-text-muted)] hover:border-[var(--theme-border-strong)] hover:text-[var(--theme-text)]"
                  }`}
                >
                  <span className="font-sans">全部</span>
                  <span>{combinedView.detail.steps.length}轮</span>
                </button>
                {groupMembers.map((m) => {
                  const active = activeMemberId === m.conversationId;
                  const label = resolveGroupMemberLabel(m, detail);
                  return (
                    <button
                      key={m.conversationId}
                      type="button"
                      title={`${m.title} · ${formatUsd(m.estimatedCostUsd)} · ${m.steps.length}轮`}
                      onClick={() => { setActiveMemberId(m.conversationId); setFocusedCallIndex(null); }}
                      aria-pressed={active}
                      className={`inline-flex h-6 max-w-40 shrink-0 cursor-pointer items-center gap-1 rounded-md border px-2 font-mono text-[10.5px] tabular-nums transition-colors ${
                        active
                          ? "theme-accent-pill font-semibold"
                          : "border-[var(--theme-border)] bg-[var(--theme-surface-solid)] text-[var(--theme-text-muted)] hover:border-[var(--theme-border-strong)] hover:text-[var(--theme-text)]"
                      }`}
                    >
                      <span className="truncate font-sans">{label}</span>
                      <span className="shrink-0">{m.steps.length}轮</span>
                    </button>
                  );
                })}
              </div>
            )}

            {/* 响应式汇总格（移动端 2x2 对齐，桌面端单行平铺；金额深色加粗为主） */}
            {(() => {
              const ctx = resolveContextHealth(
                viewDetail.latestContextUsed ?? viewDetail.peakContextUsed,
                viewDetail.contextLimit
              );
              return (
                <div className="grid shrink-0 grid-cols-2 gap-x-3 gap-y-1.5 rounded-lg border border-[var(--theme-border)] bg-[var(--theme-surface-muted)]/60 px-2.5 py-2 text-[11px] tabular-nums md:flex md:flex-wrap md:items-center md:gap-x-4 md:py-1.5">
                  <div
                    className="flex items-baseline gap-1.5"
                    title={modelCostSplit.length > 0 ? modelCostSplit.map(([m, c]) => `${m}: ${formatUsd(c)}`).join(" · ") : undefined}
                  >
                    <strong className="font-mono text-[13px] font-semibold text-[var(--theme-text)]">
                      {formatUsd(viewDetail.estimatedCostUsd)}
                    </strong>
                    <span title={`精确总计: ${formatExactNumber(viewDetail.totalTokens)}`} className="font-mono text-[10.5px] text-[var(--theme-text-muted)]">
                      {formatTokens(viewDetail.totalTokens)} · {viewDetail.steps.length}轮
                    </span>
                  </div>
                  <div className="flex items-baseline justify-end gap-1 md:justify-start">
                    <span className="text-[var(--theme-text-muted)]">缓存</span>
                    <strong className="font-mono font-semibold text-emerald-600 dark:text-emerald-400">
                      {formatPercent(viewDetail.cacheHitRate)}
                    </strong>
                    <span className="font-mono text-[10px] text-[var(--theme-text-muted)]">
                      省{formatUsd(viewDetail.cacheSavedUsd)}
                    </span>
                  </div>
                  <div className="flex items-baseline gap-1">
                    <span className="text-[var(--theme-text-muted)]">上下文</span>
                    <strong
                      className={`font-mono ${
                        !viewDetail.archived && ctx.level === "high"
                          ? "text-rose-600 dark:text-rose-400"
                          : !viewDetail.archived && ctx.level === "warn"
                            ? "text-amber-600 dark:text-amber-400"
                            : "text-[var(--theme-text)]"
                      }`}
                    >
                      {formatTokens(ctx.used)}
                    </strong>
                    {!viewDetail.archived && ctx.level !== "ok" && (
                      <span className={`rounded px-1 text-[9.5px] font-medium ${ctx.level === "high" ? "bg-rose-500/12 text-rose-600 dark:text-rose-400" : "bg-amber-500/12 text-amber-600 dark:text-amber-400"}`}>
                        /compact
                      </span>
                    )}
                  </div>
                  <div className="flex items-baseline justify-end gap-1 font-mono text-[10.5px] text-[var(--theme-text-muted)] md:ml-auto">
                    <span>思{formatTokens(viewDetail.thinkingTokens)} / 回{formatTokens(viewDetail.responseTokens)}</span>
                    <span className="hidden sm:inline">· {formatDurationMs(viewDetail.totalLatencyMs)}</span>
                  </div>
                </div>
              );
            })()}

            {/* 收敛工具频次芯片条（默认 Top 6 + 一键展开，彻底告别 2300px 横滚条） */}
            {sortedTools.length > 0 && (
              <div className="flex shrink-0 flex-wrap items-center gap-1 text-[11px]">
                <Wrench className="size-3 shrink-0 text-[var(--theme-text-muted)]" />
                {visibleTools.map(([name, count]) => (
                  <Badge key={name} variant="secondary" title={name} className="h-4.5 max-w-36 shrink-0 truncate px-1.5 font-mono text-[10px] tabular-nums">
                    {formatShortToolName(name)}×{count}
                  </Badge>
                ))}
                {hiddenToolCount > 0 && (
                  <button type="button" onClick={() => setShowAllTools(true)} className="theme-accent-text cursor-pointer rounded px-1.5 py-0.5 font-mono text-[10px] font-medium hover:underline">
                    +{hiddenToolCount}
                  </button>
                )}
                {showAllTools && sortedTools.length > TOP_TOOLS_COLLAPSED && (
                  <button type="button" onClick={() => setShowAllTools(false)} className="cursor-pointer rounded px-1.5 py-0.5 text-[10px] text-[var(--theme-text-muted)] hover:text-[var(--theme-text)]">
                    收起
                  </button>
                )}
              </div>
            )}

            {/* 会话逐轮 Prompt 缓存命中率折线图（点击/触摸定位具体轮次） */}
            {viewDetail.steps.length > 0 && (
              <ConversationCacheRateChart
                key={`${viewDetail.conversationId}-${activeMemberId}`}
                steps={viewDetail.steps}
                annotations={activeView.annotations}
                ttlSummary={activeView.ttlSummary}
                overallCacheHitRate={viewDetail.cacheHitRate}
                onSelectCallIndex={(callIdx) => setFocusedCallIndex(callIdx)}
              />
            )}

            {/* 响应式步骤明细列表（移动端零横滑卡片 + 桌面端零横滑表格 + 快筛 + 分页） */}
            <ConversationStepList
              key={`${viewDetail.conversationId}-${activeMemberId}-${viewDetail.steps.length}`}
              steps={viewDetail.steps}
              annotations={activeView.annotations}
              focusedCallIndex={focusedCallIndex}
              onClearFocus={clearFocus}
              stepMemberLabels={activeView.memberLabels}
            />
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
