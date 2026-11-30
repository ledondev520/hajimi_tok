/**
 * Input: React 状态与记忆化钩子、ConversationUsageSummary 类型、@/lib/format 与 @/lib/cacheTtl 工具、@/lib/conversationGroups 分组器、ConversationDesktopTable、ConversationMobileList 与 @/components/ui 基础组件。
 * Output: 导出 ConversationExplorer 响应式主会话聚合列表容器（含极简图标筛选、搜索、移动端排序条与分页展开）及 groupByMainConversation。
 * Pos: 主会话级 Token 汇总、同线程运行与子代理折叠展开及单步详情钻取核心调度容器（src/components/ConversationExplorer.tsx）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Archive, ArrowDown, ArrowUp, Flame, RotateCcw, Search, X } from "lucide-react";
import type { ConversationUsageSummary } from "@/types/telemetry";
import { readStoredJson, writeStoredJson } from "@/lib/format";
import { groupByMainConversation, type MainConversationGroup } from "@/lib/conversationGroups";
import { resolveLiveCacheWarmth } from "@/lib/cacheTtl";
import { ConversationDesktopTable } from "@/components/ConversationDesktopTable";
import {
  ConversationMobileList,
  type ConversationSortKey,
} from "@/components/ConversationMobileList";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

export { groupByMainConversation, type MainConversationGroup };

const INITIAL_VISIBLE_ROWS = 30; // 首屏默认渲染主会话条数，降低移动端与长列表 DOM 压力

const MOBILE_SORT_OPTIONS: ReadonlyArray<{ key: ConversationSortKey; label: string }> = [
  { key: "recent", label: "活跃" },
  { key: "tokens", label: "Token" },
  { key: "cost", label: "成本" },
  { key: "cacheRate", label: "缓存" },
];

/** ConversationExplorer 组件入参属性 */
export interface ConversationExplorerProps {
  conversations: ConversationUsageSummary[]; // 服务端返回的全量会话（含主会话与 Subagent）
  selectedWorkspace: string; // 当前选中的项目过滤值
  onWorkspaceChange: (ws: string) => void; // 项目筛选变更回调
  selectedModel: string; // 当前选中的模型过滤值
  onModelChange: (model: string) => void; // 模型筛选变更回调
  onInspectConversation: (conv: ConversationUsageSummary) => void; // 打开单会话步骤明细回调
}

/**
 * 职责：承载主会话聚合列表的筛选、排序、展开状态与极简工具栏，按视口自动切换移动端双行列表与桌面端 6 列精简表。
 * 思路：1) 归并同 T3 线程运行与全部 Subagent；2) 顶部以极简线性/加粗图标替代冗长文字开关，移动端内置单行排序条；
 *      3) 计算筛选集合的 Token/成本峰值并下发至桌面与移动双视图渲染相对占比条。
 * 参数：props — 会话列表、筛选控制项及单步详情回调。
 * 返回值：高信息密度响应式主会话列表卡片。
 */
export const ConversationExplorer = memo(function ConversationExplorer({
  conversations,
  selectedWorkspace,
  onWorkspaceChange,
  selectedModel,
  onModelChange,
  onInspectConversation,
}: ConversationExplorerProps) {
  // 0. 持久化排序、归档开关、缓存仍热开关，刷新页面自动恢复上次筛选态
  const initPrefs = useMemo(
    () =>
      readStoredJson<{
        sortBy?: ConversationSortKey;
        sortDir?: "desc" | "asc";
        includeArchived?: boolean;
        onlyWarm?: boolean;
      }>("agy_conv_explorer_prefs_v1", {}),
    []
  );
  const [searchQuery, setSearchQuery] = useState("");
  const [sortBy, setSortBy] = useState<ConversationSortKey>(initPrefs.sortBy ?? "recent");
  const [sortDir, setSortDir] = useState<"desc" | "asc">(
    initPrefs.sortDir === "asc" ? "asc" : "desc"
  );
  const [includeArchived, setIncludeArchived] = useState(initPrefs.includeArchived ?? true);
  const [onlyWarm, setOnlyWarm] = useState(initPrefs.onlyWarm ?? false);
  const [expandedRootIds, setExpandedRootIds] = useState<Set<string>>(() => new Set());
  const [expandedAllChildrenIds, setExpandedAllChildrenIds] = useState<Set<string>>(
    () => new Set()
  );
  const [showAllRows, setShowAllRows] = useState(false);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    writeStoredJson("agy_conv_explorer_prefs_v1", { sortBy, sortDir, includeArchived, onlyWarm });
  }, [sortBy, sortDir, includeArchived, onlyWarm]);

  const handleToggleSort = (key: ConversationSortKey) => {
    if (sortBy === key) {
      setSortDir((d) => (d === "desc" ? "asc" : "desc"));
    } else {
      setSortBy(key);
      setSortDir("desc");
    }
  };

  // 0.1. 按 `/` 快捷键直达搜索框
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return;
      const el = e.target as HTMLElement | null;
      if (el && el.closest('input, textarea, select, [contenteditable="true"]')) return;
      e.preventDefault();
      searchInputRef.current?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // 1.1. 归并子代理与同线程运行，计算当前仍热集合、筛选排序与消耗占比上限
  const [nowTick, setNowTick] = useState(() => Date.now());
  useEffect(() => {
    let timer: number | null = null;
    const start = () => {
      if (timer === null) timer = window.setInterval(() => setNowTick(Date.now()), 60_000);
    };
    const stop = () => {
      if (timer !== null) {
        window.clearInterval(timer);
        timer = null;
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        setNowTick(Date.now());
        start();
      } else {
        stop();
      }
    };
    if (document.visibilityState === "visible") start();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  const allGroups = useMemo(() => groupByMainConversation(conversations), [conversations]);

  const warmGroupIds = useMemo(() => {
    const ids = new Set<string>();
    for (const g of allGroups) {
      if (g.root.archived) continue;
      const w = resolveLiveCacheWarmth(
        g.rolledLastModifiedAt,
        g.root.primaryModel,
        g.root.cacheTtl,
        nowTick
      );
      if (w && (w.state === "warm" || w.state === "borderline")) {
        ids.add(g.root.conversationId);
      }
    }
    return ids;
  }, [allGroups, nowTick]);

  const filteredGroups = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = allGroups.filter((g) => {
      const c = g.root;
      if (!includeArchived && c.archived) return false;
      if (onlyWarm && !warmGroupIds.has(c.conversationId)) return false;
      if (selectedWorkspace && c.workspaceName !== selectedWorkspace) return false;
      if (!q) return true;
      const inRoot =
        c.title.toLowerCase().includes(q) ||
        c.firstPromptPreview.toLowerCase().includes(q) ||
        c.conversationId.toLowerCase().includes(q) ||
        c.workspaceName.toLowerCase().includes(q);
      const inChild = g.children.some(
        (ch) =>
          ch.title.toLowerCase().includes(q) ||
          (ch.runTitle || "").toLowerCase().includes(q) ||
          ch.agentName.toLowerCase().includes(q) ||
          ch.conversationId.toLowerCase().includes(q)
      );
      return inRoot || inChild;
    });

    const dir = sortDir === "desc" ? 1 : -1;
    return list.sort((a, b) => {
      if (sortBy === "tokens") return (b.rolledTotalTokens - a.rolledTotalTokens) * dir;
      if (sortBy === "cost") return (b.rolledCostUsd - a.rolledCostUsd) * dir;
      if (sortBy === "calls") return (b.rolledCallCount - a.rolledCallCount) * dir;
      if (sortBy === "cacheRate") return (b.rolledCacheHitRate - a.rolledCacheHitRate) * dir;
      return (
        (new Date(b.rolledLastModifiedAt).getTime() - new Date(a.rolledLastModifiedAt).getTime()) *
        dir
      );
    });
  }, [
    allGroups,
    includeArchived,
    onlyWarm,
    warmGroupIds,
    selectedWorkspace,
    searchQuery,
    sortBy,
    sortDir,
  ]);

  const { maxTokens, maxCostUsd } = useMemo(() => {
    let tokens = 0;
    let cost = 0;
    for (const g of filteredGroups) {
      if (g.rolledTotalTokens > tokens) tokens = g.rolledTotalTokens;
      if (g.rolledCostUsd > cost) cost = g.rolledCostUsd;
    }
    return { maxTokens: tokens, maxCostUsd: cost };
  }, [filteredGroups]);

  const visibleGroups = showAllRows ? filteredGroups : filteredGroups.slice(0, INITIAL_VISIBLE_ROWS);
  const hiddenRowCount = Math.max(0, filteredGroups.length - visibleGroups.length);
  const hasActiveFilter = Boolean(
    searchQuery.trim() || selectedWorkspace || selectedModel || !includeArchived || onlyWarm
  );

  const toggleExpand = (rootId: string) => {
    setExpandedRootIds((prev) => {
      const next = new Set(prev);
      if (next.has(rootId)) next.delete(rootId);
      else next.add(rootId);
      return next;
    });
  };

  const expandAllChildrenFor = (rootId: string) => {
    setExpandedAllChildrenIds((prev) => {
      const next = new Set(prev);
      next.add(rootId);
      return next;
    });
  };

  const resetAllFilters = () => {
    setSearchQuery("");
    onWorkspaceChange("");
    onModelChange("");
    setIncludeArchived(true);
    setOnlyWarm(false);
  };

  return (
    <Card className="gap-3 py-3.5 sm:py-4">
      <CardHeader className="space-y-2.5 px-3.5 pb-0 sm:px-5">
        {/* 顶行：标题计数 + 极简线性/加粗图标筛选控件 */}
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <CardTitle className="text-[13px] font-semibold tracking-tight text-[var(--theme-text)]">
              主会话
            </CardTitle>
            <Badge
              variant="secondary"
              className="theme-accent-pill h-5 rounded-full border px-2 font-mono text-[11px] font-medium tabular-nums"
            >
              {filteredGroups.length}
            </Badge>
            {selectedWorkspace && (
              <button
                type="button"
                onClick={() => onWorkspaceChange("")}
                title="点击清除项目筛选"
                className="theme-accent-pill inline-flex h-6 max-w-28 cursor-pointer items-center gap-1 rounded-md border px-2 text-[11px] font-medium"
              >
                <span className="truncate">{selectedWorkspace}</span>
                <X className="size-3 shrink-0" />
              </button>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  onClick={() => setOnlyWarm((v) => !v)}
                  aria-pressed={onlyWarm}
                  aria-label={`仅看缓存仍热会话（当前 ${warmGroupIds.size} 条）`}
                  className={`inline-flex h-8 cursor-pointer items-center gap-1 rounded-lg border px-2 text-xs tabular-nums transition-colors ${
                    onlyWarm
                      ? "border-emerald-500/45 bg-emerald-500/12 font-semibold text-emerald-700 dark:text-emerald-300"
                      : "border-[var(--theme-border)] bg-[var(--theme-surface-solid)] text-[var(--theme-text-muted)] hover:border-[var(--theme-border-strong)] hover:text-[var(--theme-text)]"
                  }`}
                >
                  <Flame
                    className={`size-3.5 ${
                      onlyWarm || warmGroupIds.size > 0
                        ? "text-emerald-600 dark:text-emerald-400"
                        : ""
                    }`}
                    strokeWidth={onlyWarm ? 2.4 : 1.75}
                  />
                  <span className="font-mono text-[11px]">{warmGroupIds.size}</span>
                </button>
              </TooltipTrigger>
              <TooltipContent>
                {onlyWarm
                  ? "正在仅显示缓存仍热会话"
                  : `仅看缓存仍热会话（当前 ${warmGroupIds.size} 条）`}
              </TooltipContent>
            </Tooltip>

            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  onClick={() => setIncludeArchived((v) => !v)}
                  aria-pressed={!includeArchived}
                  aria-label={includeArchived ? "隐藏已归档会话" : "显示已归档会话"}
                  className={`inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg border transition-colors ${
                    !includeArchived
                      ? "theme-accent-pill"
                      : "border-[var(--theme-border)] bg-[var(--theme-surface-solid)] text-[var(--theme-text-muted)] hover:border-[var(--theme-border-strong)] hover:text-[var(--theme-text)]"
                  }`}
                >
                  <Archive className="size-3.5" strokeWidth={!includeArchived ? 2.3 : 1.75} />
                </button>
              </TooltipTrigger>
              <TooltipContent>
                {includeArchived ? "已含归档（点击隐藏）" : "已隐藏归档（点击恢复显示）"}
              </TooltipContent>
            </Tooltip>

            {hasActiveFilter && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={resetAllFilters}
                    aria-label="重置全部筛选"
                    className="theme-accent-text h-8 w-8 rounded-lg p-0"
                  >
                    <RotateCcw className="size-3.5" strokeWidth={2} />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>重置筛选</TooltipContent>
              </Tooltip>
            )}
          </div>
        </div>

        {/* 单行搜索框 + 移动端紧凑排序条 */}
        <div className="space-y-2">
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-[var(--theme-text-muted)]" />
            <Input
              ref={searchInputRef}
              aria-label="搜索会话、项目或 Prompt"
              placeholder="搜索标题、项目或 Prompt"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  setSearchQuery("");
                  e.currentTarget.blur();
                }
              }}
              className="h-8 rounded-lg border-[var(--theme-border)] bg-[var(--theme-surface-solid)] pr-8 pl-8 text-xs text-[var(--theme-text)] placeholder:text-[var(--theme-text-muted)]"
            />
            {searchQuery ? (
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                aria-label="清空搜索"
                className="absolute top-1/2 right-2 -translate-y-1/2 cursor-pointer rounded p-0.5 text-[var(--theme-text-muted)] transition-colors hover:text-[var(--theme-text)]"
              >
                <X className="size-3.5" />
              </button>
            ) : (
              <kbd className="pointer-events-none absolute top-1/2 right-2 hidden -translate-y-1/2 rounded border border-[var(--theme-border)] bg-[var(--theme-surface-elevated)] px-1.5 py-0.5 font-mono text-[10px] leading-none text-[var(--theme-text-muted)] sm:inline-block">
                /
              </kbd>
            )}
          </div>

          <div
            role="group"
            aria-label="排序方式"
            className="grid grid-cols-4 gap-1 rounded-lg bg-[var(--theme-surface-muted)]/70 p-0.5 md:hidden"
          >
            {MOBILE_SORT_OPTIONS.map((opt) => {
              const active = sortBy === opt.key;
              const SortIcon = sortDir === "desc" ? ArrowDown : ArrowUp;
              return (
                <button
                  key={opt.key}
                  type="button"
                  onClick={() => handleToggleSort(opt.key)}
                  aria-pressed={active}
                  className={`inline-flex h-7 cursor-pointer items-center justify-center gap-0.5 rounded-md text-[11px] transition-colors ${
                    active
                      ? "bg-[var(--theme-surface-solid)] font-semibold text-[var(--theme-text)] shadow-xs"
                      : "text-[var(--theme-text-muted)] hover:text-[var(--theme-text)]"
                  }`}
                >
                  <span>{opt.label}</span>
                  {active && <SortIcon className="size-3" strokeWidth={2.3} />}
                </button>
              );
            })}
          </div>
        </div>
      </CardHeader>

      <CardContent className="px-3.5 sm:px-5">
        {filteredGroups.length === 0 ? (
          <div className="rounded-xl border border-dashed border-[var(--theme-border)] py-10 text-center text-xs text-[var(--theme-text-muted)]">
            暂无匹配会话
          </div>
        ) : (
          <>
            <ConversationMobileList
              groups={visibleGroups}
              sortBy={sortBy}
              maxTokens={maxTokens}
              maxCostUsd={maxCostUsd}
              selectedWorkspace={selectedWorkspace}
              expandedRootIds={expandedRootIds}
              expandedAllChildrenIds={expandedAllChildrenIds}
              onWorkspaceChange={onWorkspaceChange}
              onToggleExpand={toggleExpand}
              onExpandAllChildren={expandAllChildrenFor}
              onInspectConversation={onInspectConversation}
            />

            <ConversationDesktopTable
              groups={visibleGroups}
              sortBy={sortBy}
              sortDir={sortDir}
              maxTokens={maxTokens}
              maxCostUsd={maxCostUsd}
              selectedWorkspace={selectedWorkspace}
              expandedRootIds={expandedRootIds}
              expandedAllChildrenIds={expandedAllChildrenIds}
              onToggleSort={handleToggleSort}
              onWorkspaceChange={onWorkspaceChange}
              onToggleExpand={toggleExpand}
              onExpandAllChildren={expandAllChildrenFor}
              onInspectConversation={onInspectConversation}
            />
          </>
        )}

        {hiddenRowCount > 0 && (
          <div className="mt-3 flex justify-center">
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => setShowAllRows(true)}
              className="h-8 rounded-lg px-3.5 text-xs"
            >
              展开剩余 {hiddenRowCount} 条（共 {filteredGroups.length} 条）
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
});
