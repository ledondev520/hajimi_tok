/**
 * Input: React 状态/副作用/记忆化钩子、@/types/telemetry 类型、@/lib/resilientFetch 抗瞬断请求原语、@/components 业务组件、@/components/ui 基础组件与 lucide-react 图标。
 * Output: 导出 App 紧凑高密度版统计主界面与 buildModelShortcuts 动态模型家族快捷项生成器。
 * Pos: 前端单页根组件，自动识别本机已用模型生成顶栏快捷切换并展示单行四卡与主会话折叠表。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { lazy, startTransition, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, ArrowUp, CalendarDays, List } from "lucide-react";
import type {
  ConversationUsageSummary,
  DashboardSummaryPayload,
  QuotaCycleMode,
} from "@/types/telemetry";
import {
  formatCycleCountdown,
  formatDateTime,
  formatTokens,
  readStoredJson,
  writeStoredJson,
} from "@/lib/format";
import { buildModelShortcuts, type ModelShortcutItem } from "@/lib/models";
export { buildModelShortcuts, type ModelShortcutItem };
import { bindPageResumeLifecycle, fetchWithRetry, isSilentFetchAbort } from "@/lib/resilientFetch";
import { useDashboardAvatarMilestone } from "@/lib/avatarMilestones";
import { useThemeState } from "@/lib/theme";
import { BrandLogo } from "@/components/BrandLogo";
import { CacheHitRateCard } from "@/components/CacheHitRateCard";
import { DailyUsageCard } from "@/components/DailyUsageCard";
import { KpiCards } from "@/components/KpiCards";
import { ModelCallChart, type NodeWindowKey } from "@/components/ModelCallChart";
import {
  ConversationExplorer,
  groupByMainConversation,
} from "@/components/ConversationExplorer";
import { GithubRepoButton } from "@/components/GithubRepoButton";
import { SourceSwitcherBar } from "@/components/SourceSwitcherBar";
import { ThemeSwitcher } from "@/components/ThemeSwitcher";

const ConversationDetailDialog = lazy(() =>
  import("@/components/ConversationDetailDialog").then((m) => ({ default: m.ConversationDetailDialog }))
);
const ResetCalendarPage = lazy(() =>
  import("@/components/ResetCalendarPage").then((m) => ({ default: m.ResetCalendarPage }))
);
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";

const CYCLE_STORAGE_KEY = "agy_quota_cycle_v2"; // 本地持久化配额周期选择偏好的键名（默认 7d 周周期）
const VALID_CYCLE_SET = new Set<QuotaCycleMode>(["7d", "prev-7d", "all"]); // 固定枚举周期集合
const WINDOW_CYCLE_RE = /^window:\d+:\d+$/; // 任意历史 7 天周期窗口标识正则

/**
 * 职责：读取初始配额周期模式，默认选中「当前 7d 周周期」。
 * 返回值：QuotaCycleMode 枚举值。
 */
function resolveInitialCycle(): QuotaCycleMode {
  // 0. 优先读取 localStorage，未设置或非法时默认返回 "7d"
  try {
    const saved = window.localStorage.getItem(CYCLE_STORAGE_KEY);
    return saved && (VALID_CYCLE_SET.has(saved as QuotaCycleMode) || WINDOW_CYCLE_RE.test(saved))
      ? (saved as QuotaCycleMode)
      : "7d";
  } catch {
    return "7d";
  }
}

/**
 * 职责：渲染高密度紧凑版 AntiGravity 会话 Token 统计主视图。
 * 思路：1) 顶部紧凑单行四卡；2) 下方仅按主会话行展示（Subagent 自动合并折叠在对应主会话下）；3) 支持多主题配色与浅色/深色/跟随系统实时切换。
 * 参数：无。
 * 返回值：React 根视图节点。
 */
export function App() {
  // 0. 同页 SPA 路由状态（主看板 <-> /calendar 重置日历无缝切换，不新开标签页）
  const [pathname, setPathname] = useState<string>(() =>
    typeof window !== "undefined" ? window.location.pathname.replace(/\/+$/, "") : ""
  );
  useEffect(() => {
    const onPop = () => setPathname(window.location.pathname.replace(/\/+$/, ""));
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  const navigateTo = useCallback((nextUrl: string) => {
    window.history.pushState(null, "", nextUrl);
    setPathname(new URL(nextUrl, window.location.origin).pathname.replace(/\/+$/, ""));
    window.scrollTo({ top: 0 });
  }, []);
  const isCalendarRoute = pathname === "/calendar";
  const [pastTop, setPastTop] = useState(false);
  useEffect(() => {
    const onScroll = () => setPastTop(window.scrollY > 420);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  // 0.1. 筛选、主题与详情弹窗状态（配额池、项目、节点窗口与周期均持久化至 localStorage）
  const initViewPrefs = useMemo(
    () =>
      readStoredJson<{
        selectedSource?: string;
        selectedModel?: string;
        selectedWorkspace?: string;
        chartWindow?: NodeWindowKey;
      }>("agy_dashboard_view_prefs_v1", {}),
    []
  );
  const [selectedSource, setSelectedSource] = useState<string>(initViewPrefs.selectedSource ?? "all");
  const [appliedSource, setAppliedSource] = useState<string>(initViewPrefs.selectedSource ?? "all");
  const [cycle, setCycle] = useState<QuotaCycleMode>(resolveInitialCycle);
  const [selectedWorkspace, setSelectedWorkspace] = useState<string>(initViewPrefs.selectedWorkspace ?? "");
  const [appliedWorkspace, setAppliedWorkspace] = useState<string>(initViewPrefs.selectedWorkspace ?? "");
  const [selectedModel, setSelectedModel] = useState<string>(initViewPrefs.selectedModel ?? "");
  const [appliedModel, setAppliedModel] = useState<string>(initViewPrefs.selectedModel ?? "");
  const theme = useThemeState();
  // 首屏秒开快照（SWR）：先瞬显本地缓存的上次视图，再在后台无感拉取最新数据覆盖
  const bootSnapshot = useMemo(() => {
    const snap = readStoredJson<{ key?: string; data?: DashboardSummaryPayload }>(
      "agy_dashboard_boot_snap_v1",
      {}
    );
    const expectedKey = `${initViewPrefs.selectedSource ?? "all"}|${resolveInitialCycle()}|${initViewPrefs.selectedWorkspace ?? ""}|${initViewPrefs.selectedModel ?? ""}`;
    return snap.key === expectedKey && snap.data?.totals ? snap.data : null;
  }, [initViewPrefs]);
  const [summary, setSummary] = useState<DashboardSummaryPayload | null>(bootSnapshot);
  const [loading, setLoading] = useState<boolean>(bootSnapshot === null);
  const [error, setError] = useState<string | null>(null);
  const [activeConvId, setActiveConvId] = useState<string | null>(null);
  const activeConvIdRef = useRef<string | null>(null);
  activeConvIdRef.current = activeConvId;
  const [chartWindow, setChartWindow] = useState<NodeWindowKey>(
    initViewPrefs.chartWindow === "150" || initViewPrefs.chartWindow === "all"
      ? initViewPrefs.chartWindow
      : "60"
  );
  const [hoveredNodeSeq, setHoveredNodeSeq] = useState<number | null>(null);
  const avatar = useDashboardAvatarMilestone(summary, cycle, Boolean(appliedModel || appliedWorkspace), theme.resolvedMode);
  const summaryCacheRef = useRef<Map<string, DashboardSummaryPayload>>(new Map()); // 前端切池瞬显缓存（SWR）
  const etagCacheRef = useRef<Map<string, string>>(new Map()); // 前端 ETag 缓存，数据未变时 304 零重绘
  const abortRef = useRef<AbortController | null>(null); // 取消过期在途请求，防止慢响应反覆盖新切池
  const requestSeqRef = useRef(0); // 单调请求序号，保证竞态下仅采纳最新响应
  const buildIdRef = useRef<string>(""); // 记录当前前端构建指纹，后台静默更新重启后自动无感重载页面
  const nodeLimitParam = chartWindow === "all" ? "" : "300"; // 非「全部」节点模式按需拉取尾部与今日节点，减负 90%+ 载荷

  // 0.1. 同步周期偏好至 localStorage

  useEffect(() => {
    try {
      window.localStorage.setItem(CYCLE_STORAGE_KEY, cycle);
    } catch {
      /* 忽略受限存储异常 */
    }
  }, [cycle]);

  useEffect(() => {
    writeStoredJson("agy_dashboard_view_prefs_v1", {
      selectedSource,
      selectedModel,
      selectedWorkspace,
      chartWindow,
    });
  }, [selectedSource, selectedModel, selectedWorkspace, chartWindow]);

  /**
   * 职责：向本地只读服务请求会话 Token 汇总数据。
   * 参数：forceRefresh — 是否强制跳过服务端文件指纹缓存。
   */
  const fetchSummary = useCallback(
    async (forceRefresh = false) => {
      // 1.1. 命中前端缓存时先瞬显旧快照，同时取消过期请求并在后台静默拉新
      const cacheKey = `${selectedSource}|${cycle}|${selectedWorkspace}|${selectedModel}|${nodeLimitParam}`;
      const cached = !forceRefresh ? summaryCacheRef.current.get(cacheKey) : undefined;
      if (cached) {
        startTransition(() => {
          setSummary(cached);
          setAppliedSource(cached.activeSource ?? selectedSource);
          setAppliedModel(selectedModel);
          setAppliedWorkspace(selectedWorkspace);
        });
      }

      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const reqSeq = ++requestSeqRef.current;

      try {
        const params = new URLSearchParams();
        if (selectedSource) params.set("source", selectedSource);
        params.set("cycle", cycle);
        if (selectedWorkspace) params.set("workspace", selectedWorkspace);
        if (selectedModel) params.set("model", selectedModel);
        if (nodeLimitParam) params.set("nodeLimit", nodeLimitParam);
        if (forceRefresh) params.set("refresh", "1");

        const savedEtag = cached ? etagCacheRef.current.get(cacheKey) : undefined;
        const res = await fetchWithRetry(
          `/api/summary?${params.toString()}`,
          {
            signal: controller.signal,
            ...(savedEtag ? { headers: { "If-None-Match": savedEtag } } : {}),
          },
          { retryDelaysMs: forceRefresh ? [300, 900] : [350, 1000, 2000] }
        );
        const nextBuildId = res.headers.get("X-Hamiji-Build") || "";
        if (nextBuildId) {
          if (buildIdRef.current && buildIdRef.current !== nextBuildId) {
            const focusedTag = document.activeElement?.tagName?.toLowerCase() || "";
            if (activeConvIdRef.current === null && focusedTag !== "input" && focusedTag !== "textarea") {
              window.location.reload();
              return;
            }
          } else {
            buildIdRef.current = nextBuildId;
          }
        }
        if (res.status === 401) {
          window.location.reload();
          return;
        }
        if (res.status === 304) {
          if (reqSeq === requestSeqRef.current) setError(null);
          return;
        }
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const data = (await res.json()) as DashboardSummaryPayload;
        if (reqSeq !== requestSeqRef.current) return;
        const resolvedSource = data.activeSource ?? selectedSource;
        const nextEtag = res.headers.get("ETag");
        if (nextEtag) etagCacheRef.current.set(cacheKey, nextEtag);
        summaryCacheRef.current.set(cacheKey, data);
        writeStoredJson("agy_dashboard_boot_snap_v1", {
          key: `${resolvedSource}|${cycle}|${selectedWorkspace}|${selectedModel}`,
          data: { ...data, callTimeline: data.callTimeline.slice(-60), conversations: data.conversations.slice(0, 30) },
        });
        if (summaryCacheRef.current.size > 24) {
          const oldest = summaryCacheRef.current.keys().next().value;
          if (oldest !== undefined) {
            summaryCacheRef.current.delete(oldest);
            etagCacheRef.current.delete(oldest);
          }
        }
        startTransition(() => {
          setSummary(data);
          setAppliedSource(resolvedSource);
          if (data.activeSource && data.activeSource !== selectedSource) {
            setSelectedSource(data.activeSource);
          }
          setAppliedModel(selectedModel);
          setAppliedWorkspace(selectedWorkspace);
        });
        setError(null);
      } catch (err) {
        if (isSilentFetchAbort(err, controller.signal)) return;
        if (reqSeq !== requestSeqRef.current) return;
        setError(err instanceof Error ? err.message : "无法连接本地统计服务");
      } finally {
        if (reqSeq === requestSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [selectedSource, cycle, selectedWorkspace, selectedModel, nodeLimitParam]
  );

  // 1.2. 筛选变化即拉取；仅在前台可见且位于主看板时 10 秒轮询，并在 Safari 唤醒/恢复联网时防抖重连
  useEffect(() => {
    if (isCalendarRoute) return;
    void fetchSummary(false);
    return () => { abortRef.current?.abort(); };
  }, [fetchSummary, isCalendarRoute]);

  useEffect(() => {
    if (isCalendarRoute) return;
    const poll = () => { if (document.visibilityState === "visible") void fetchSummary(false); };
    const timer = window.setInterval(poll, 10_000);
    const unbind = bindPageResumeLifecycle(poll, () => abortRef.current?.abort(), 120);
    return () => { window.clearInterval(timer); unbind(); };
  }, [fetchSummary, isCalendarRoute]);

  // 1.2.1. 首屏加载完成后空闲静默预热其余核心配额池缓存，实现 1/2/3 快捷键 0ms 瞬切
  const hasSummary = summary !== null;
  useEffect(() => {
    if (isCalendarRoute || !hasSummary) return;
    const targets = ["", "pool:claude", "pool:gemini"].filter(
      (m) => m !== selectedModel && !summaryCacheRef.current.has(`${selectedSource}|${cycle}|${selectedWorkspace}|${m}|${nodeLimitParam}`)
    );
    if (targets.length === 0) return;
    let cancelled = false;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      for (const m of targets) {
        if (cancelled || document.visibilityState !== "visible") return;
        const key = `${selectedSource}|${cycle}|${selectedWorkspace}|${m}|${nodeLimitParam}`;
        if (summaryCacheRef.current.has(key)) continue;
        try {
          const params = new URLSearchParams({ cycle });
          if (selectedSource) params.set("source", selectedSource);
          if (selectedWorkspace) params.set("workspace", selectedWorkspace);
          if (m) params.set("model", m);
          if (nodeLimitParam) params.set("nodeLimit", nodeLimitParam);
          const res = await fetch(`/api/summary?${params.toString()}`, { signal: controller.signal });
          if (!res.ok || cancelled) continue;
          const etag = res.headers.get("ETag");
          const data = (await res.json()) as DashboardSummaryPayload;
          if (cancelled) return;
          if (etag) etagCacheRef.current.set(key, etag);
          summaryCacheRef.current.set(key, data);
          if (m === "" && !selectedWorkspace) avatar.ingestAllPoolsSummary(cycle, data);
        } catch {
          /* 预热失败静默忽略 */
        }
      }
    }, 450);
    return () => {
      cancelled = true;
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [isCalendarRoute, hasSummary, selectedSource, cycle, selectedWorkspace, selectedModel, nodeLimitParam]);

  // 1.3. 根据本机已扫描到的全部模型动态生成顶栏快捷切换按钮（新用 Sonnet 5.5 等会自动长出新按钮）
  const modelShortcuts = useMemo(
    () => buildModelShortcuts(summary?.availableModels ?? []),
    [summary?.availableModels]
  );

  // 1.4. 监听键盘数字快捷键 1~9，一键切换全部或任意已出现的模型统计面板
  useEffect(() => {
    if (isCalendarRoute) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.isComposing || activeConvId !== null) {
        return;
      }
      const target = e.target as HTMLElement | null;
      if (target && target.closest('input, textarea, select, [contenteditable="true"]')) {
        return;
      }
      const matched = modelShortcuts.find((item) => item.hotkey && item.hotkey === e.key);
      if (matched) {
        e.preventDefault();
        if (document.activeElement instanceof HTMLElement) {
          document.activeElement.blur();
        }
        setSelectedModel(matched.modelQuery);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isCalendarRoute, activeConvId, modelShortcuts]);

  // 1.5. 统计顶层主会话数量与当前快捷选中的模型名称供卡片展示
  const mainConvCount = useMemo(
    () => (summary ? groupByMainConversation(summary.conversations).length : 0),
    [summary]
  );

  const activeModelShortcut = useMemo(
    () =>
      modelShortcuts.find((item) => item.modelQuery === selectedModel) ??
      modelShortcuts[0],
    [modelShortcuts, selectedModel]
  );

  const appliedModelShortcut = useMemo(
    () =>
      modelShortcuts.find((item) => item.modelQuery === appliedModel) ??
      modelShortcuts[0],
    [modelShortcuts, appliedModel]
  );

  const handleInspectConversation = useCallback((conv: ConversationUsageSummary) => {
    setActiveConvId(conv.conversationId);
  }, []);

  const handleSelectSource = useCallback((nextSource: string) => {
    setSelectedSource(nextSource);
    setSelectedWorkspace("");
  }, []);

  if (isCalendarRoute) {
    return (
      <Suspense fallback={<div className="py-16 text-center text-xs text-[var(--theme-text-muted)]">正在加载重置日历...</div>}>
        <ResetCalendarPage theme={theme} onNavigateHome={() => navigateTo("/")} />
      </Suspense>
    );
  }

  return (
    <TooltipProvider delayDuration={150}>
      <div className="theme-canvas min-h-screen overflow-x-clip">
        {/* 现代极简粘性顶栏（移动端严格 2 行紧凑排布，桌面端单行对齐） */}
        <header className="theme-header sticky top-0 z-30 border-b pt-[env(safe-area-inset-top)]">
          <div className="mx-auto flex max-w-[1320px] flex-wrap items-center justify-between gap-2 px-3 py-2 sm:gap-3 sm:px-6 sm:py-2.5">
            <div className="flex min-w-0 flex-wrap items-center gap-2 sm:gap-3">
              <div className="flex shrink-0 items-center gap-2">
                <BrandLogo avatar={avatar.active} />
                <h1 className="text-[14px] font-semibold tracking-tight whitespace-nowrap text-[var(--theme-text)]">
                  MiTok
                </h1>
              </div>

              <span className="hidden h-4 w-px bg-[var(--theme-border)] sm:inline-block" />

              {/* 配额池一键切换栏 */}
              <Tabs
                value={activeModelShortcut.tabValue}
                onValueChange={(val) => {
                  const hit = modelShortcuts.find((m) => m.tabValue === val);
                  setSelectedModel(hit ? hit.modelQuery : "");
                }}
                aria-label="模型配额池快捷切换"
              >
                <TabsList className="h-7 rounded-lg p-0.5 sm:h-8">
                  {modelShortcuts.map((item) => (
                    <Tooltip key={item.tabValue}>
                      <TooltipTrigger asChild>
                        <span className="inline-flex h-full">
                          <TabsTrigger
                            value={item.tabValue}
                            className="gap-1.5 rounded-md px-2 text-xs font-medium sm:px-2.5"
                          >
                            <span>{item.label}</span>
                            {item.hotkey && (
                              <kbd className="hidden rounded border border-[var(--theme-border)] bg-[var(--theme-surface-elevated)] px-1 font-mono text-[9.5px] leading-3.5 text-[var(--theme-text-muted)] sm:inline">
                                {item.hotkey}
                              </kbd>
                            )}
                          </TabsTrigger>
                        </span>
                      </TooltipTrigger>
                      <TooltipContent>{item.tooltip}</TooltipContent>
                    </Tooltip>
                  ))}
                </TabsList>
              </Tabs>
            </div>

            <div className="flex w-full items-center gap-1.5 sm:w-auto sm:flex-wrap sm:gap-2">
              {(() => {
                const availableCycles = summary?.quotaWindow?.available7dCycles ?? [];
                const cycleInOptions =
                  cycle === "all" ||
                  (availableCycles.length > 0
                    ? availableCycles.some((opt) => opt.key === cycle)
                    : cycle === "7d" || cycle === "prev-7d");
                let fallbackCycleLabel = summary?.quotaWindow?.label || "当前 7d 周周期";
                if (cycle.startsWith("window:")) {
                  const [, sStr, eStr] = cycle.split(":");
                  const sMs = Number(sStr);
                  const eMs = Number(eStr);
                  if (Number.isFinite(sMs) && Number.isFinite(eMs)) {
                    fallbackCycleLabel = `${formatDateTime(new Date(sMs).toISOString()).slice(0, 11)} ~ ${formatDateTime(new Date(eMs).toISOString()).slice(0, 11)}`;
                  }
                }
                return (
                  <Select value={cycle} onValueChange={(v) => setCycle(v as QuotaCycleMode)}>
                    <SelectTrigger
                      size="sm"
                      className="h-7 min-w-0 flex-1 rounded-lg px-2 text-xs font-medium tabular-nums sm:h-8 sm:w-auto sm:flex-none sm:min-w-[172px] sm:max-w-[258px] sm:px-2.5"
                      aria-label="配额周期切换"
                    >
                      <SelectValue placeholder="当前 7d 周周期" />
                    </SelectTrigger>
                    <SelectContent>
                      {!cycleInOptions && (
                        <SelectItem value={cycle} className="text-xs tabular-nums">
                          {fallbackCycleLabel}
                        </SelectItem>
                      )}
                      {availableCycles.length > 0 ? (
                        availableCycles.map((opt) => {
                          const startText = formatDateTime(
                            new Date(opt.startMs).toISOString()
                          ).slice(0, 11);
                          const endText = formatDateTime(new Date(opt.endMs).toISOString()).slice(
                            0,
                            11
                          );
                          return (
                            <SelectItem
                              key={opt.key}
                              value={opt.key}
                              className="text-xs tabular-nums"
                            >
                              {opt.isCurrent
                                ? `当前 7d (${startText} ~ ${endText})`
                                : `${startText} ~ ${endText} (${formatTokens(opt.totalTokens)})`}
                            </SelectItem>
                          );
                        })
                      ) : (
                        <>
                          <SelectItem value="7d">当前 7d 周周期</SelectItem>
                          <SelectItem value="prev-7d">上一 7d 周周期</SelectItem>
                        </>
                      )}
                      <SelectItem value="all" className="text-xs">
                        全部
                      </SelectItem>
                    </SelectContent>
                  </Select>
                );
              })()}

              {summary?.quotaWindow &&
                !(summary.sources && summary.sources.length > 1 && appliedSource === "all") &&
                summary.quotaWindow.mode !== "all" &&
                (summary.quotaWindow.isIdleReset || summary.quotaWindow.resetsInMs > 0) && (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Badge
                        variant="secondary"
                        className={
                          summary.quotaWindow.isIdleReset
                            ? "h-7 shrink-0 cursor-default gap-1 rounded-lg border border-emerald-500/25 bg-emerald-500/10 px-2 text-[11px] font-medium text-emerald-700 tabular-nums sm:px-2.5 dark:text-emerald-300"
                            : "theme-accent-pill h-7 shrink-0 cursor-default gap-1 rounded-lg border px-2 text-[11px] font-medium tabular-nums sm:px-2.5"
                        }
                      >
                        <span className={`size-1.5 rounded-full ${summary.quotaWindow.isIdleReset ? "bg-emerald-500" : "bg-[var(--theme-accent)]"}`} />
                        {summary.quotaWindow.isIdleReset ? (
                          <><span className="sm:hidden">已重置</span><span className="hidden sm:inline">已重置·待触发</span></>
                        ) : (
                          <><span>{formatCycleCountdown(summary.quotaWindow.resetsInMs)}</span><span className="hidden sm:inline">后重置</span></>
                        )}
                      </Badge>
                    </TooltipTrigger>
                    <TooltipContent>
                      {summary.quotaWindow.isIdleReset
                        ? "上一周期已完成重置，下次发起模型调用时自动开启新周期窗口"
                        : summary.quotaWindow.windowStart && summary.quotaWindow.windowEnd
                          ? `本周期区间：${formatDateTime(summary.quotaWindow.windowStart).slice(0, 11)} ~ ${formatDateTime(summary.quotaWindow.windowEnd).slice(0, 11)}（基于本地池内调用时间线推算）`
                          : "基于本地池内调用时间线推算"}
                    </TooltipContent>
                  </Tooltip>
                )}

              <span className="hidden h-4 w-px bg-[var(--theme-border)] sm:inline-block" />

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="outline"
                    size="xs"
                    asChild
                    className="h-7 w-7 shrink-0 rounded-lg p-0 sm:h-8 sm:w-8"
                  >
                    <a
                      href={selectedSource && selectedSource !== "all" ? `/calendar?source=${encodeURIComponent(selectedSource)}` : "/calendar"}
                      onClick={(e) => {
                        if (!e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
                          e.preventDefault();
                          navigateTo(selectedSource && selectedSource !== "all" ? `/calendar?source=${encodeURIComponent(selectedSource)}` : "/calendar");
                        }
                      }}
                      aria-label="打开重置日历与登记页"
                    >
                      <CalendarDays className="size-3.5 text-[var(--theme-text-secondary)]" />
                    </a>
                  </Button>
                </TooltipTrigger>
                <TooltipContent>重置日历 / 登记</TooltipContent>
              </Tooltip>

              <ThemeSwitcher theme={theme} avatar={avatar} />
              <GithubRepoButton />
            </div>
          </div>
        </header>

        {/* 分层 Bento 仪表盘内容区 */}
        <main className="mx-auto max-w-[1320px] space-y-4 px-4 pt-4 pb-16 sm:px-6 sm:py-5">
          {error && (
            <div
              role="alert"
              className="flex items-center justify-between gap-3 rounded-xl border border-red-500/25 bg-red-500/8 px-4 py-2.5 text-xs text-red-700 dark:text-red-300"
            >
              <div className="flex items-center gap-2">
                <AlertCircle className="size-4 shrink-0" />
                <span>读取统计服务失败：{error}</span>
              </div>
              <Button size="xs" variant="outline" onClick={() => void fetchSummary(true)}>
                重试
              </Button>
            </div>
          )}

          {loading && !summary ? (
            <div className="space-y-4">
              <div className="theme-card h-[118px] animate-pulse rounded-2xl border" />
              <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                <div className="theme-card h-[268px] animate-pulse rounded-2xl border" />
                <div className="theme-card h-[268px] animate-pulse rounded-2xl border" />
              </div>
              <div className="theme-card h-[268px] animate-pulse rounded-2xl border" />
            </div>
          ) : summary ? (
            <>
              {summary.sources && summary.sources.length > 1 && (
                <SourceSwitcherBar
                  sources={summary.sources}
                  activeSource={selectedSource}
                  onSelectSource={handleSelectSource}
                />
              )}
              <KpiCards
                key={appliedSource || "all"}
                activeSource={appliedSource}
                totals={summary.totals}
                byModel={summary.byModel}
                dailyTrend={summary.dailyTrend}
                callTimeline={summary.callTimeline}
                mainConversationCount={mainConvCount}
                activeModelLabel={
                  appliedModelShortcut.modelQuery ? appliedModelShortcut.label : undefined
                }
                activePoolKey={appliedModelShortcut.modelQuery}
                quotaWindow={summary.quotaWindow}
                liveQuota={
                  appliedModelShortcut.modelQuery
                    ? summary.liveQuota?.[appliedModelShortcut.modelQuery]
                    : undefined
                }
                isWorkspaceFiltered={
                  Boolean(selectedWorkspace || appliedWorkspace) ||
                  selectedModel !== appliedModel ||
                  selectedSource !== appliedSource ||
                  Boolean(summary.sources && summary.sources.length > 1 && appliedSource === "all") ||
                  Boolean(summary.quotaWindow && summary.quotaWindow.mode !== cycle)
                }
              />
              <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                <div id="chart-daily-usage" className="grid min-w-0 scroll-mt-24">
                  <DailyUsageCard
                    dailyTrend={summary.dailyTrend}
                    callTimeline={summary.callTimeline}
                    byModel={summary.byModel}
                    windowKey={chartWindow}
                    onWindowKeyChange={setChartWindow}
                    hoveredSeq={hoveredNodeSeq}
                    onHoverSeq={setHoveredNodeSeq}
                    onSelectConversationId={setActiveConvId}
                  />
                </div>
                <div id="chart-cache-hit" className="grid min-w-0 scroll-mt-24">
                  <CacheHitRateCard
                    dailyTrend={summary.dailyTrend}
                    callTimeline={summary.callTimeline}
                    byModel={summary.byModel}
                    byWorkspace={summary.byWorkspace}
                    cacheTtl={summary.cacheTtl}
                    windowKey={chartWindow}
                    onWindowKeyChange={setChartWindow}
                    hoveredSeq={hoveredNodeSeq}
                    onHoverSeq={setHoveredNodeSeq}
                    onSelectConversationId={setActiveConvId}
                  />
                </div>
              </div>
              <div id="chart-output-tps" className="scroll-mt-24">
                <ModelCallChart
                  variant="tps"
                  nodes={summary.callTimeline}
                  byModel={summary.byModel}
                  totalCallCount={summary.totals.callCount}
                  windowKey={chartWindow}
                  onWindowKeyChange={setChartWindow}
                  hoveredSeq={hoveredNodeSeq}
                  onHoverSeq={setHoveredNodeSeq}
                  onSelectConversationId={setActiveConvId}
                />
              </div>
              <div id="main-conversations" className="scroll-mt-24">
                <ConversationExplorer
                  conversations={summary.conversations}
                  selectedWorkspace={selectedWorkspace}
                  onWorkspaceChange={setSelectedWorkspace}
                  selectedModel={selectedModel}
                  onModelChange={setSelectedModel}
                  onInspectConversation={handleInspectConversation}
                />
              </div>
            </>
          ) : null}
        </main>
        <button
          type="button"
          aria-label={pastTop ? "返回顶部" : "直达主会话列表"}
          title={pastTop ? "回到顶部" : "主会话"}
          onClick={() =>
            pastTop
              ? window.scrollTo({ top: 0, behavior: "smooth" })
              : document.getElementById("main-conversations")?.scrollIntoView({ behavior: "smooth" })
          }
          className="fixed right-3 bottom-4 z-20 flex size-8 cursor-pointer items-center justify-center rounded-full border border-[var(--theme-border)] bg-[var(--theme-surface-solid)]/85 text-[var(--theme-text-secondary)] shadow-sm backdrop-blur-md transition-colors hover:border-[var(--theme-border-strong)] hover:text-[var(--theme-text)] sm:right-5 sm:bottom-5 sm:size-9"
        >
          {pastTop ? <ArrowUp className="size-4" strokeWidth={1.8} /> : <List className="size-4" strokeWidth={1.8} />}
        </button>

        {/* 点击会话“详情”按需加载的单步 Token 拆解对话框 */}
        {activeConvId !== null && (
          <Suspense fallback={null}>
            <ConversationDetailDialog
              conversationId={activeConvId}
              sourceId={appliedSource}
              open
              onOpenChange={(open) => { if (!open) setActiveConvId(null); }}
            />
          </Suspense>
        )}
      </div>
    </TooltipProvider>
  );
}
