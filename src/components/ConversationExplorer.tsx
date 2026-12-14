/**
 * Input: React 状态与记忆化钩子、ConversationUsageSummary 类型、@/lib/format、@/lib/cacheTtl 与 @/lib/exportTelemetry 工具、@/lib/conversationGroups 分组器、ConversationDesktopTable、ConversationMobileList 与 @/components/ui 基础组件。
 * Output: 导出 ConversationExplorer 响应式主会话聚合列表容器（含极简图标筛选、低缓存/超 400K 异常快筛、CSV/JSON 一键导出、Swarm/Orchestrator 模式对比快筛条、搜索、移动端排序条与分页展开）及 groupByMainConversation。
 * Pos: 主会话级 Token 汇总、同线程运行与子代理折叠展开及单步详情钻取核心调度容器（src/components/ConversationExplorer.tsx）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { Archive, ArrowDown, ArrowUp, Download, Flame, Gauge, Network, RotateCcw, Search, TrendingDown, Workflow, X } from "lucide-react";
import type { ConversationUsageSummary } from "@/types/telemetry";
import { formatPercent, formatTokens, formatUsd, readStoredJson, toLocalDayKey, writeStoredJson } from "@/lib/format";
import { groupByMainConversation, type MainConversationGroup } from "@/lib/conversationGroups";
import { resolveLiveCacheWarmth } from "@/lib/cacheTtl";
import {
  buildExportFilename,
  resolveGroupPeakContext,
  serializeGroupsToCsv,
  serializeGroupsToJson,
  triggerTextDownload,
} from "@/lib/exportTelemetry";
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
const LOAD_MORE_STEP = 50; // 增量展开步长，避免一次挂载数百行与上千个 Tooltip 阻塞主线程
const LOW_CACHE_HIT_THRESHOLD = 0.6; // 低缓存异常快筛阈值（<60%）
const LOW_CACHE_MIN_PROMPT_TOKENS = 10_000; // 低缓存异常快筛最小提示词基线，避免极短寒暄误报
const OVER_400K_CONTEXT_THRESHOLD = 400_000; // 超 400K 上下文快筛阈值（对齐压缩提醒线）

const MOBILE_SORT_OPTIONS: ReadonlyArray<{ key: ConversationSortKey; label: string }> = [
  { key: "recent", label: "活跃" },
  { key: "tokens", label: "Token" },
  { key: "cost", label: "成本" },
  { key: "cacheRate", label: "缓存" },
];

type ExecutionModeFilter = "all" | "swarm" | "orchestrator" | "normal";

function resolveGroupMode(g: MainConversationGroup): Exclude<ExecutionModeFilter, "all"> {
  if (g.root.swarm) return "swarm";
  if (g.root.orchestrator) return "orchestrator";
  return "normal";
}

function matchesConversationDay(c: ConversationUsageSummary, dayKey: string): boolean {
  if (Array.isArray(c.activeDays) && c.activeDays.length > 0) return c.activeDays.includes(dayKey);
  const d = new Date(c.lastModifiedAt);
  return !Number.isNaN(d.getTime()) && toLocalDayKey(d) === dayKey;
}

/** ConversationExplorer 组件入参属性 */
export interface ConversationExplorerProps {
  conversations: ConversationUsageSummary[]; // 服务端返回的全量会话（含主会话与 Subagent）
  selectedWorkspace: string; // 当前选中的项目过滤值
  onWorkspaceChange: (ws: string) => void; // 项目筛选变更回调
  selectedModel: string; // 当前选中的模型过滤值
  onModelChange: (model: string) => void; // 模型筛选变更回调
  selectedDay?: string; // 可选：按日柱状图点选的日期过滤值（YYYY-MM-DD）
  onDayChange?: (dayKey: string) => void; // 可选：清除或变更日期过滤回调
  onInspectConversation: (conv: ConversationUsageSummary, orderedIds?: string[]) => void; // 打开单会话步骤明细回调（附带当前有序主会话 ID 供弹窗上下切换）
}

/**
 * 职责：承载主会话聚合列表的筛选、排序、展开状态与极简工具栏，按视口自动切换移动端双行列表与桌面端 6 列精简表。
 * 思路：1) 归并同 T3 线程运行与全部 Subagent；2) 顶部以极简线性/加粗图标替代冗长文字开关，移动端内置单行排序条；
 *      3) 计算筛选集合的 Token/成本峰值并下发至桌面与移动双视图渲染相对占比条。
 * 参数：props — 会话列表、筛选控制项及单步详情回调。
 * 返回值：高信息密度响应式主会话列表卡片。
 */
export const ConversationExplorer = memo(function ConversationExplorer({
  conversations, selectedWorkspace, onWorkspaceChange, selectedModel, onModelChange, selectedDay = "", onDayChange, onInspectConversation,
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
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const [modeFilter, setModeFilter] = useState<ExecutionModeFilter>("all");
  const [sortBy, setSortBy] = useState<ConversationSortKey>(initPrefs.sortBy ?? "recent");
  const [sortDir, setSortDir] = useState<"desc" | "asc">(
    initPrefs.sortDir === "asc" ? "asc" : "desc"
  );
  const [includeArchived, setIncludeArchived] = useState(initPrefs.includeArchived ?? true);
  const [onlyWarm, setOnlyWarm] = useState(initPrefs.onlyWarm ?? false);
  const [onlyLowCache, setOnlyLowCache] = useState(false);
  const [onlyOver400k, setOnlyOver400k] = useState(false);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const exportMenuRef = useRef<HTMLDivElement | null>(null);
  const [expandedRootIds, setExpandedRootIds] = useState<Set<string>>(() => new Set());
  const [expandedAllChildrenIds, setExpandedAllChildrenIds] = useState<Set<string>>(() => new Set());
  const [visibleLimit, setVisibleLimit] = useState(INITIAL_VISIBLE_ROWS);
  const [isDesktop, setIsDesktop] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(min-width: 768px)").matches
      : true
  );
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(min-width: 768px)");
    const onChange = () => setIsDesktop(mq.matches);
    onChange();
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    writeStoredJson("agy_conv_explorer_prefs_v1", { sortBy, sortDir, includeArchived, onlyWarm });
  }, [sortBy, sortDir, includeArchived, onlyWarm]);

  const handleToggleSort = useCallback((key: ConversationSortKey) => {
    setSortBy((prev) => {
      if (prev === key) {
        setSortDir((d) => (d === "desc" ? "asc" : "desc"));
        return prev;
      }
      setSortDir("desc");
      return key;
    });
  }, []);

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

  // 0.2. 导出菜单点击外部或按 Esc 自动收起
  useEffect(() => {
    if (!exportMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (exportMenuRef.current && !exportMenuRef.current.contains(e.target as Node)) {
        setExportMenuOpen(false);
      }
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setExportMenuOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onEsc);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onEsc);
    };
  }, [exportMenuOpen]);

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
      const w = resolveLiveCacheWarmth(g.rolledLastModifiedAt, g.root.primaryModel, g.root.cacheTtl, nowTick);
      if (w && (w.state === "warm" || w.state === "borderline")) ids.add(g.root.conversationId);
    }
    return ids;
  }, [allGroups, nowTick]);

  const { lowCacheGroupIds, over400kGroupIds } = useMemo(() => {
    const lowIds = new Set<string>(), fatIds = new Set<string>();
    for (const g of allGroups) {
      const promptSum = g.rolledInputTokens + g.rolledCacheReadTokens;
      if (g.rolledCallCount >= 2 && promptSum >= LOW_CACHE_MIN_PROMPT_TOKENS && g.rolledCacheHitRate < LOW_CACHE_HIT_THRESHOLD) {
        lowIds.add(g.root.conversationId);
      }
      if (resolveGroupPeakContext(g) >= OVER_400K_CONTEXT_THRESHOLD) fatIds.add(g.root.conversationId);
    }
    return { lowCacheGroupIds: lowIds, over400kGroupIds: fatIds };
  }, [allGroups]);

  const baseGroups = useMemo(() => {
    const q = deferredSearchQuery.trim().toLowerCase();
    return allGroups.filter((g) => {
      const c = g.root;
      if (!includeArchived && c.archived) return false;
      if (onlyWarm && !warmGroupIds.has(c.conversationId)) return false;
      if (onlyLowCache && !lowCacheGroupIds.has(c.conversationId)) return false;
      if (onlyOver400k && !over400kGroupIds.has(c.conversationId)) return false;
      if (selectedWorkspace && c.workspaceName !== selectedWorkspace) return false;
      if (selectedDay && !matchesConversationDay(c, selectedDay) && !g.children.some((ch) => matchesConversationDay(ch, selectedDay))) return false;
      if (!q) return true;
      const inRoot =
        c.title.toLowerCase().includes(q) || (c.firstPromptPreview || "").toLowerCase().includes(q) ||
        c.conversationId.toLowerCase().includes(q) || c.workspaceName.toLowerCase().includes(q) ||
        Boolean(c.swarm && "swarm".includes(q)) || Boolean(c.orchestrator && "orchestrator".includes(q));
      const inChild = g.children.some((ch) =>
        ch.title.toLowerCase().includes(q) || (ch.runTitle || "").toLowerCase().includes(q) ||
        ch.agentName.toLowerCase().includes(q) || ch.conversationId.toLowerCase().includes(q)
      );
      return inRoot || inChild;
    });
  }, [allGroups, includeArchived, onlyWarm, onlyLowCache, onlyOver400k, warmGroupIds, lowCacheGroupIds, over400kGroupIds, selectedWorkspace, selectedDay, deferredSearchQuery]);

  // 1.2. 汇总 Swarm / Orchestrator / 普通会话横向对比（基于模式筛选前集合，便于点击对比切换）
  const modeBreakdown = useMemo(() => {
    const mk = () => ({ count: 0, cost: 0, tokens: 0, calls: 0, input: 0, cache: 0 });
    const buckets = { swarm: mk(), orchestrator: mk(), normal: mk() };
    for (const g of baseGroups) {
      const b = buckets[resolveGroupMode(g)];
      b.count += 1;
      b.cost += g.rolledCostUsd;
      b.tokens += g.rolledTotalTokens;
      b.calls += g.rolledCallCount;
      b.input += g.rolledInputTokens;
      b.cache += g.rolledCacheReadTokens;
    }
    const toRow = (key: Exclude<ExecutionModeFilter, "all">, label: string) => {
      const b = buckets[key];
      const pSum = b.input + b.cache;
      return {
        key, label, count: b.count, totalCost: b.cost,
        avgCost: b.count > 0 ? b.cost / b.count : 0,
        totalTokens: b.tokens,
        avgTokens: b.count > 0 ? b.tokens / b.count : 0,
        avgCalls: b.count > 0 ? b.calls / b.count : 0,
        cacheHitRate: pSum > 0 ? b.cache / pSum : 0,
      };
    };
    return {
      show: buckets.swarm.count > 0 || buckets.orchestrator.count > 0,
      rows: [toRow("swarm", "Swarm"), toRow("orchestrator", "Orchestrator"), toRow("normal", "普通会话")],
    };
  }, [baseGroups]);

  const filteredGroups = useMemo(() => {
    const list =
      modeFilter === "all"
        ? baseGroups.slice()
        : baseGroups.filter((g) => resolveGroupMode(g) === modeFilter);

    const dir = sortDir === "desc" ? 1 : -1;
    return list.sort((a, b) => {
      if (sortBy === "tokens") return (b.rolledTotalTokens - a.rolledTotalTokens) * dir;
      if (sortBy === "cost") return (b.rolledCostUsd - a.rolledCostUsd) * dir;
      if (sortBy === "calls") return (b.rolledCallCount - a.rolledCallCount) * dir;
      if (sortBy === "cacheRate") return (b.rolledCacheHitRate - a.rolledCacheHitRate) * dir;
      return b.rolledLastModifiedAt.localeCompare(a.rolledLastModifiedAt) * dir;
    });
  }, [baseGroups, modeFilter, sortBy, sortDir]);

  const { maxTokens, maxCostUsd } = useMemo(() => {
    let tokens = 0, cost = 0;
    for (const g of filteredGroups) {
      if (g.rolledTotalTokens > tokens) tokens = g.rolledTotalTokens;
      if (g.rolledCostUsd > cost) cost = g.rolledCostUsd;
    }
    return { maxTokens: tokens, maxCostUsd: cost };
  }, [filteredGroups]);

  const visibleGroups = useMemo(
    () => filteredGroups.slice(0, visibleLimit),
    [filteredGroups, visibleLimit]
  );
  const hiddenRowCount = Math.max(0, filteredGroups.length - visibleGroups.length);
  const hasActiveFilter = Boolean(
    searchQuery.trim() || selectedWorkspace || selectedModel || selectedDay || !includeArchived || onlyWarm || onlyLowCache || onlyOver400k || modeFilter !== "all"
  );
  const handleInspect = useCallback(
    (conv: ConversationUsageSummary) => onInspectConversation(conv, filteredGroups.map((g) => g.root.conversationId)),
    [onInspectConversation, filteredGroups]
  );

  const toggleExpand = useCallback((rootId: string) => {
    setExpandedRootIds((prev) => {
      const next = new Set(prev);
      if (next.has(rootId)) next.delete(rootId);
      else next.add(rootId);
      return next;
    });
  }, []);

  const expandAllChildrenFor = useCallback((rootId: string) => {
    setExpandedAllChildrenIds((prev) => {
      const next = new Set(prev);
      next.add(rootId);
      return next;
    });
  }, []);

  const resetAllFilters = () => {
    setSearchQuery(""); setModeFilter("all"); onWorkspaceChange(""); onModelChange(""); onDayChange?.("");
    setIncludeArchived(true); setOnlyWarm(false); setOnlyLowCache(false); setOnlyOver400k(false);
  };

  const handleExport = (format: "csv" | "json") => {
    setExportMenuOpen(false);
    if (filteredGroups.length === 0) return;
    if (format === "csv") {
      triggerTextDownload(
        buildExportFilename("csv"),
        serializeGroupsToCsv(filteredGroups),
        "text/csv;charset=utf-8"
      );
      return;
    }
    triggerTextDownload(
      buildExportFilename("json"),
      serializeGroupsToJson(filteredGroups, {
        workspace: selectedWorkspace || undefined,
        model: selectedModel || undefined,
        search: searchQuery.trim() || undefined,
        onlyWarm,
        onlyLowCache,
        onlyOver400k,
        modeFilter,
      }),
      "application/json;charset=utf-8"
    );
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
              <button type="button" onClick={() => onWorkspaceChange("")} title="点击清除项目筛选" className="theme-accent-pill inline-flex h-6 max-w-28 cursor-pointer items-center gap-1 rounded-md border px-2 text-[11px] font-medium">
                <span className="truncate">{selectedWorkspace}</span><X className="size-3 shrink-0" />
              </button>
            )}
            {selectedDay && (
              <button type="button" onClick={() => onDayChange?.("")} title={`正在筛选 ${selectedDay} 活跃会话，点击清除`} className="theme-accent-pill inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md border px-2 font-mono text-[11px] font-medium tabular-nums">
                <span>{selectedDay.slice(5)}</span><X className="size-3 shrink-0" />
              </button>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1 sm:gap-1.5">
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  onClick={() => setOnlyWarm((v) => !v)}
                  aria-pressed={onlyWarm}
                  aria-label={`仅看缓存仍热会话（当前 ${warmGroupIds.size} 条）`}
                  className={`inline-flex h-8 cursor-pointer items-center gap-1 rounded-lg border px-1.5 text-xs tabular-nums transition-colors sm:px-2 ${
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

            {(lowCacheGroupIds.size > 0 || onlyLowCache) && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    onClick={() => setOnlyLowCache((v) => !v)}
                    aria-pressed={onlyLowCache}
                    aria-label={`仅看低缓存异常会话（命中率 <60%，当前 ${lowCacheGroupIds.size} 条）`}
                    className={`inline-flex h-8 cursor-pointer items-center gap-1 rounded-lg border px-1.5 text-xs tabular-nums transition-colors sm:px-2 ${
                      onlyLowCache
                        ? "border-rose-500/45 bg-rose-500/12 font-semibold text-rose-700 dark:text-rose-300"
                        : "border-[var(--theme-border)] bg-[var(--theme-surface-solid)] text-[var(--theme-text-muted)] hover:border-[var(--theme-border-strong)] hover:text-[var(--theme-text)]"
                    }`}
                  >
                    <TrendingDown
                      className={`size-3.5 ${
                        onlyLowCache ? "text-rose-600 dark:text-rose-400" : "text-amber-600/85 dark:text-amber-400/85"
                      }`}
                      strokeWidth={onlyLowCache ? 2.4 : 1.75}
                    />
                    <span className="font-mono text-[11px]">{lowCacheGroupIds.size}</span>
                  </button>
                </TooltipTrigger>
                <TooltipContent>
                  {onlyLowCache
                    ? "正在仅显示低缓存会话（命中率 <60%）"
                    : `低缓存元凶快筛（命中率 <60% · ${lowCacheGroupIds.size} 条）`}
                </TooltipContent>
              </Tooltip>
            )}

            {(over400kGroupIds.size > 0 || onlyOver400k) && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    onClick={() => setOnlyOver400k((v) => !v)}
                    aria-pressed={onlyOver400k}
                    aria-label={`仅看超 400K 上下文会话（当前 ${over400kGroupIds.size} 条）`}
                    className={`inline-flex h-8 cursor-pointer items-center gap-1 rounded-lg border px-1.5 text-xs tabular-nums transition-colors sm:px-2 ${
                      onlyOver400k
                        ? "border-amber-500/50 bg-amber-500/12 font-semibold text-amber-700 dark:text-amber-300"
                        : "border-[var(--theme-border)] bg-[var(--theme-surface-solid)] text-[var(--theme-text-muted)] hover:border-[var(--theme-border-strong)] hover:text-[var(--theme-text)]"
                    }`}
                  >
                    <Gauge
                      className={`size-3.5 ${
                        onlyOver400k ? "text-amber-600 dark:text-amber-400" : ""
                      }`}
                      strokeWidth={onlyOver400k ? 2.4 : 1.75}
                    />
                    <span className="font-mono text-[11px]">{over400kGroupIds.size}</span>
                  </button>
                </TooltipTrigger>
                <TooltipContent>
                  {onlyOver400k
                    ? "正在仅显示峰值上下文 >=400K 会话"
                    : `峰值上下文 >=400K 快筛（${over400kGroupIds.size} 条）`}
                </TooltipContent>
              </Tooltip>
            )}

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

            <div ref={exportMenuRef} className="relative">
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    disabled={filteredGroups.length === 0}
                    onClick={() => setExportMenuOpen((v) => !v)}
                    aria-expanded={exportMenuOpen}
                    aria-haspopup="menu"
                    aria-label="导出当前筛选会话为 CSV 或 JSON"
                    className={`inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg border transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                      exportMenuOpen
                        ? "theme-accent-pill"
                        : "border-[var(--theme-border)] bg-[var(--theme-surface-solid)] text-[var(--theme-text-muted)] hover:border-[var(--theme-border-strong)] hover:text-[var(--theme-text)]"
                    }`}
                  >
                    <Download className="size-3.5" strokeWidth={exportMenuOpen ? 2.3 : 1.75} />
                  </button>
                </TooltipTrigger>
                <TooltipContent>导出当前筛选结果（CSV / JSON）</TooltipContent>
              </Tooltip>
              {exportMenuOpen && (
                <div
                  role="menu"
                  aria-label="导出格式选择"
                  className="absolute right-0 z-30 mt-1.5 flex w-28 flex-col rounded-lg border border-[var(--theme-border)] bg-[var(--theme-surface-solid)] p-1 shadow-lg"
                >
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => handleExport("csv")}
                    className="flex cursor-pointer items-center justify-between rounded-md px-2.5 py-1.5 text-left font-mono text-[11px] text-[var(--theme-text)] transition-colors hover:bg-[var(--theme-surface-elevated)]"
                  >
                    <span>CSV</span>
                    <span className="text-[10px] text-[var(--theme-text-muted)]">Excel</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => handleExport("json")}
                    className="flex cursor-pointer items-center justify-between rounded-md px-2.5 py-1.5 text-left font-mono text-[11px] text-[var(--theme-text)] transition-colors hover:bg-[var(--theme-surface-elevated)]"
                  >
                    <span>JSON</span>
                    <span className="text-[10px] text-[var(--theme-text-muted)]">原始</span>
                  </button>
                </div>
              )}
            </div>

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

          {/* 执行模式对比与快筛条（单行 3 小块：Swarm / Orchestrator / 普通；仅当存在 Swarm 或 Orchestrator 时渲染） */}
          {modeBreakdown.show && (
            <div
              role="group"
              aria-label="执行模式消耗对比与筛选"
              className="grid grid-cols-3 gap-1.5"
            >
              {modeBreakdown.rows.map((row) => {
                const active = modeFilter === row.key;
                const empty = row.count === 0;
                const activeCls =
                  row.key === "swarm"
                    ? "border-teal-500/45 bg-teal-500/10"
                    : row.key === "orchestrator"
                      ? "border-indigo-500/45 bg-indigo-500/10"
                      : "border-[var(--theme-accent-border)] bg-[var(--theme-accent-soft)]";
                const iconCls =
                  row.key === "swarm"
                    ? "text-teal-600 dark:text-teal-400"
                    : row.key === "orchestrator"
                      ? "text-indigo-600 dark:text-indigo-400"
                      : "text-[var(--theme-text-muted)]";
                const shortLabel = row.key === "orchestrator" ? "Orch" : row.key === "normal" ? "普通" : "Swarm";
                return (
                  <Tooltip key={row.key}>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        disabled={empty && !active}
                        onClick={() => setModeFilter((prev) => (prev === row.key ? "all" : row.key))}
                        aria-pressed={active}
                        className={`flex min-w-0 flex-col gap-0.5 rounded-lg border px-2 py-1 text-left transition-colors tabular-nums ${
                          active
                            ? activeCls
                            : empty
                              ? "cursor-not-allowed border-[var(--theme-border)]/60 bg-[var(--theme-surface-muted)]/35 opacity-55"
                              : "cursor-pointer border-[var(--theme-border)] bg-[var(--theme-surface-solid)] hover:border-[var(--theme-border-strong)] hover:bg-[var(--theme-row-hover)]"
                        }`}
                      >
                        <div className="flex min-w-0 items-center justify-between gap-1 text-[10.5px]">
                          <span className="inline-flex min-w-0 items-center gap-1 font-medium text-[var(--theme-text)]">
                            {row.key === "swarm" ? (
                              <Network className={`size-2.5 shrink-0 ${iconCls}`} />
                            ) : row.key === "orchestrator" ? (
                              <Workflow className={`size-2.5 shrink-0 ${iconCls}`} />
                            ) : (
                              <span className="inline-block size-1.5 shrink-0 rounded-full bg-[var(--theme-border-strong)]" />
                            )}
                            <span className="truncate sm:hidden">{shortLabel}</span>
                            <span className="hidden truncate sm:inline">{row.label}</span>
                          </span>
                          <span className="shrink-0 font-mono text-[10px] text-[var(--theme-text-muted)]">
                            {row.count}
                          </span>
                        </div>
                        <div className="flex min-w-0 items-baseline justify-between gap-1 font-mono text-[10px]">
                          <span className="truncate font-semibold text-[var(--theme-text)]">
                            {empty ? "—" : formatUsd(row.totalCost)}
                          </span>
                          {!empty && (
                            <span className="hidden truncate text-[var(--theme-text-muted)] sm:inline">
                              均{formatUsd(row.avgCost)} · {formatTokens(row.avgTokens)}
                            </span>
                          )}
                          {!empty && (
                            <span className="shrink-0 text-[9.5px] text-[var(--theme-text-muted)] sm:hidden">
                              均{formatUsd(row.avgCost)}
                            </span>
                          )}
                        </div>
                      </button>
                    </TooltipTrigger>
                    <TooltipContent className="font-mono text-[11px]">
                      {empty
                        ? `${row.label}：当前范围暂无会话`
                        : `${row.label}（${row.count} 个）· 总 ${formatUsd(row.totalCost)} · 均 ${formatUsd(row.avgCost)}/次 · 均 ${formatTokens(row.avgTokens)} · 均 ${Math.round(row.avgCalls)}轮 · 缓存 ${formatPercent(row.cacheHitRate)}`}
                    </TooltipContent>
                  </Tooltip>
                );
              })}
            </div>
          )}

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
        ) : isDesktop ? (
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
            onInspectConversation={handleInspect}
          />
        ) : (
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
            onInspectConversation={handleInspect}
          />
        )}

        {hiddenRowCount > 0 && (
          <div className="mt-3 flex items-center justify-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => setVisibleLimit((n) => n + LOAD_MORE_STEP)}
              className="h-8 rounded-lg px-3.5 text-xs"
            >
              展开更多 {Math.min(LOAD_MORE_STEP, hiddenRowCount)} 条（剩余 {hiddenRowCount} / 共 {filteredGroups.length} 条）
            </Button>
            {hiddenRowCount > LOAD_MORE_STEP && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => setVisibleLimit(filteredGroups.length)}
                className="h-8 rounded-lg px-2.5 text-xs text-[var(--theme-text-muted)]"
              >
                全部展开
              </Button>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
});
