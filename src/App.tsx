/**
 * Input: React 状态/副作用/记忆化钩子、@/types/telemetry 类型、@/lib/resilientFetch 抗瞬断请求原语、@/lib/summaryCache 历史持久缓存与下拉预热工具、@/components 业务组件、@/components/ui 基础组件与 lucide-react 图标。
 * Output: 导出 App 紧凑高密度版统计主界面与 buildModelShortcuts 动态模型家族快捷项生成器（含首屏秒开快照 ETag/304 无损复用、独立 Claude 订阅池隔离视图与双窗限额底栏；选中 Pi/Claude 独立池源时隐藏 Antigravity 周倒计时、家庭车与周校准，单 Antigravity + 独立池时「全部」视图保留 7d 倒计时，支持按日柱图下钻与全局筛选提示条）。
 * Pos: 前端单页根组件，自动识别本机已用模型生成顶栏快捷切换并展示单行四卡与主会话折叠表。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { lazy, startTransition, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, ArrowUp, CalendarDays, List, Loader2, X } from "lucide-react";
import type { ConversationUsageSummary, DashboardSummaryPayload, QuotaCycleMode } from "@/types/telemetry";
import { formatCycleCountdown, formatDateTime, formatTokens, readStoredJson, writeStoredJson } from "@/lib/format";
import { buildModelShortcuts, resolveSourceAfterModelChange, type ModelShortcutItem } from "@/lib/models";
export { buildModelShortcuts, type ModelShortcutItem };
import { bindPageResumeLifecycle, fetchWithRetry, isSilentFetchAbort } from "@/lib/resilientFetch";
import { buildSummaryQueryString, clearPersistentSummaryCache, consumeBootSummaryFetch, createSummaryViewCache, CYCLE_STORAGE_KEY, isLoopbackOrigin, isSealedHistoricalCycle, pickPrefetchHistoryCycles, readBootSummarySnapshot, resolveCycleSelectLabels, resolveInitialCycle, writeBootSummarySnapshot, writePersistentSummary } from "@/lib/summaryCache";
import { groupByMainConversation } from "@/lib/conversationGroups";
import { useDashboardAvatarMilestone } from "@/lib/avatarMilestones";
import { useThemeState } from "@/lib/theme";
import { BrandLogo } from "@/components/BrandLogo";
import { CacheHitRateCard } from "@/components/CacheHitRateCard";
import { DailyUsageCard } from "@/components/DailyUsageCard";
import { KpiCards } from "@/components/KpiCards";
import { ModelCallChart, type NodeWindowKey } from "@/components/ModelCallChart";
import { CompactHookIndicator } from "@/components/CompactHookIndicator";
import { ConversationExplorer } from "@/components/ConversationExplorer";
import { FamilyHeaderButton, FamilyPoolSection, useFamilyPoolState } from "@/components/FamilyPoolCard";
import { GithubRepoButton } from "@/components/GithubRepoButton";
import { SourceSwitcherBar } from "@/components/SourceSwitcherBar";
import { ThemeSwitcher } from "@/components/ThemeSwitcher";

const loadDetailDialog = () => import("@/components/ConversationDetailDialog");
const loadResetCalendar = () => import("@/components/ResetCalendarPage");
const ConversationDetailDialog = lazy(() => loadDetailDialog().then((m) => ({ default: m.ConversationDetailDialog })));
const ResetCalendarPage = lazy(() => loadResetCalendar().then((m) => ({ default: m.ResetCalendarPage })));
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";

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
    () => readStoredJson<{ selectedSource?: string; selectedModel?: string; selectedWorkspace?: string; chartWindow?: NodeWindowKey }>("agy_dashboard_view_prefs_v1", {}),
    []
  );
  const [selectedSource, setSelectedSource] = useState<string>(initViewPrefs.selectedSource ?? "all");
  const [appliedSource, setAppliedSource] = useState<string>(initViewPrefs.selectedSource ?? "all");
  const [selectedPeer, setSelectedPeer] = useState<string>("");
  const [appliedPeer, setAppliedPeer] = useState<string>("");
  const [cycle, setCycle] = useState<QuotaCycleMode>(resolveInitialCycle);
  const [selectedWorkspace, setSelectedWorkspace] = useState<string>(initViewPrefs.selectedWorkspace ?? "");
  const [appliedWorkspace, setAppliedWorkspace] = useState<string>(initViewPrefs.selectedWorkspace ?? "");
  const initSelectedModel = initViewPrefs.selectedModel === "orchestrator" ? "" : (initViewPrefs.selectedModel ?? "");
  const [selectedModel, setSelectedModel] = useState<string>(initSelectedModel);
  const [appliedModel, setAppliedModel] = useState<string>(initSelectedModel);
  const theme = useThemeState();
  // 首屏秒开快照（SWR）：瞬显本地缓存的上次视图（无损快照携带 ETag 供 304 复验），后台并行拉取最新数据
  const bootSnapshot = useMemo(() => {
    const src = initViewPrefs.selectedSource ?? "all";
    const cyc = resolveInitialCycle();
    const ws = initViewPrefs.selectedWorkspace ?? "";
    return readBootSummarySnapshot(`${src}|${cyc}|${ws}|${initSelectedModel}`);
  }, [initViewPrefs, initSelectedModel]);
  const [summary, setSummary] = useState<DashboardSummaryPayload | null>(bootSnapshot?.data ?? null);
  const summaryRef = useRef<DashboardSummaryPayload | null>(bootSnapshot?.data ?? null);
  summaryRef.current = summary;
  const [loading, setLoading] = useState<boolean>(bootSnapshot?.data == null);
  const [isSwitching, setIsSwitching] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [activeConvId, setActiveConvId] = useState<string | null>(null);
  const [navConvIds, setNavConvIds] = useState<string[]>([]);
  const [selectedDay, setSelectedDay] = useState<string>("");
  const family = useFamilyPoolState(cycle, selectedModel, !isCalendarRoute);
  const activeConvIdRef = useRef<string | null>(null);
  activeConvIdRef.current = activeConvId;
  const [chartWindow, setChartWindow] = useState<NodeWindowKey>(
    initViewPrefs.chartWindow === "150" || initViewPrefs.chartWindow === "all"
      ? initViewPrefs.chartWindow
      : "60"
  );
  // 跨图联动「按日 / 今日」视图：任意图表点击按日或今日时，缓存率与每日消耗同步切换；切周期或历史周期首屏自动落回「按日」避免今日空图
  const [chartGranularity, setChartGranularity] = useState<"7d" | "today">(() =>
    !isSealedHistoricalCycle(cycle) && cycle !== "prev-7d" && readStoredJson<string>("agy_chart_granularity_v2", "7d") === "today" ? "today" : "7d"
  );
  const [manualGranularity, setManualGranularity] = useState(false);
  const [cacheTtlMode, setCacheTtlMode] = useState(false);
  const syncGranularity = useCallback((next: "7d" | "today" | "ttl") => {
    setManualGranularity(true);
    if (next === "ttl") { setCacheTtlMode(true); return; }
    setCacheTtlMode(false); setChartGranularity(next); writeStoredJson("agy_chart_granularity_v2", next);
  }, []);
  const handleCycleChange = useCallback((next: QuotaCycleMode) => {
    setCycle(next);
    setSelectedDay("");
    if (next !== cycle && chartGranularity === "today") {
      setChartGranularity("7d");
      writeStoredJson("agy_chart_granularity_v2", "7d");
    }
  }, [cycle, chartGranularity]);
  const chartWindowRef = useRef<NodeWindowKey>(chartWindow);
  chartWindowRef.current = chartWindow;
  const [hoveredNodeSeq, setHoveredNodeSeq] = useState<number | null>(null);
  const hoverRafRef = useRef<number | null>(null);
  const pendingHoverRef = useRef<number | null>(null);
  const handleHoverSeq = useCallback((seq: number | null) => {
    pendingHoverRef.current = seq;
    if (hoverRafRef.current !== null) return;
    hoverRafRef.current = window.requestAnimationFrame(() => {
      hoverRafRef.current = null;
      setHoveredNodeSeq(pendingHoverRef.current);
    });
  }, []);
  useEffect(() => () => { if (hoverRafRef.current !== null) window.cancelAnimationFrame(hoverRafRef.current); }, []);
  const avatar = useDashboardAvatarMilestone(summary, theme.resolvedMode);
  const viewCacheRef = useRef<ReturnType<typeof createSummaryViewCache> | null>(null);
  if (!viewCacheRef.current) viewCacheRef.current = createSummaryViewCache(32);
  const abortRef = useRef<AbortController | null>(null); // 取消过期在途请求，防止慢响应反覆盖新切池
  const requestSeqRef = useRef(0); // 单调请求序号，保证竞态下仅采纳最新响应
  const buildIdRef = useRef<string>(""); // 记录当前前端构建指纹，后台静默更新重启后自动无感重载页面
  const nodeLimitParam = chartWindow === "all" ? "" : chartWindow; // 按当前图窗精准拉取尾部节点（60/150/300），大幅瘦身首屏载荷
  // 启动秒开快照 ETag 预填内存视图缓存，使启动 304 与后续轮询请求均携带 If-None-Match
  const bootSeededRef = useRef(false);
  if (!bootSeededRef.current && bootSnapshot?.etag) {
    bootSeededRef.current = true;
    viewCacheRef.current!.put(`${initViewPrefs.selectedSource ?? "all"}||${cycle}|${initViewPrefs.selectedWorkspace ?? ""}|${initSelectedModel}|${nodeLimitParam}`, bootSnapshot.data, bootSnapshot.etag);
  }

  // 0.1. 同步周期偏好至 localStorage

  useEffect(() => {
    try {
      window.localStorage.setItem(CYCLE_STORAGE_KEY, cycle);
    } catch {
      /* 忽略受限存储异常 */
    }
  }, [cycle]);

  useEffect(() => {
    writeStoredJson("agy_dashboard_view_prefs_v1", { selectedSource, selectedModel, selectedWorkspace, chartWindow });
  }, [selectedSource, selectedModel, selectedWorkspace, chartWindow]);
  useEffect(() => { setSelectedDay(""); }, [selectedModel]);

  const applyViewData = useCallback(
    (data: DashboardSummaryPayload, syncSource = false) => {
      const resolvedSource = data.activeSource ?? selectedSource;
      const peerMissing = Boolean(selectedPeer && (!data.peerStatuses || !data.peerStatuses.some((p) => p.peerId === selectedPeer)));
      startTransition(() => {
        setSummary(data);
        setAppliedSource(resolvedSource);
        if (syncSource && data.activeSource && data.activeSource !== selectedSource) setSelectedSource(data.activeSource);
        if (syncSource && peerMissing) setSelectedPeer("");
        setAppliedPeer(peerMissing ? "" : selectedPeer);
        setAppliedModel(selectedModel);
        setAppliedWorkspace(selectedWorkspace);
      });
      return resolvedSource;
    },
    [selectedSource, selectedPeer, selectedModel, selectedWorkspace]
  );

  /**
   * 职责：向本地/云端只读服务请求会话 Token 汇总数据（内存 SWR -> 已封板历史 CacheStorage -> 复用预热在途请求 -> 网络拉取）。
   * 参数：forceRefresh — 是否强制跳过服务端缓存。
   */
  const fetchSummary = useCallback(
    async (forceRefresh = false) => {
      const cache = viewCacheRef.current!;
      const cacheKey = `${selectedSource}|${selectedPeer}|${cycle}|${selectedWorkspace}|${selectedModel}|${nodeLimitParam}`;
      const sealed = !selectedPeer && isSealedHistoricalCycle(cycle);
      let hit = !forceRefresh ? cache.get(cacheKey) : null;
      if (hit) {
        setIsSwitching(false);
        applyViewData(hit.data);
      } else if (summaryRef.current !== null && !forceRefresh) {
        setIsSwitching(true);
      }

      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const reqSeq = ++requestSeqRef.current;

      try {
        if (!hit && !forceRefresh && sealed) {
          const diskHit = await cache.hydrateFromDisk(cacheKey, cycle);
          if (reqSeq !== requestSeqRef.current) return;
          if (diskHit) {
            hit = diskHit;
            setIsSwitching(false);
            applyViewData(diskHit.data);
          }
        }
        if (!hit && !forceRefresh) {
          const pending = cache.awaitInFlight(cacheKey);
          if (pending) {
            const prefetched = await pending;
            if (reqSeq !== requestSeqRef.current) return;
            if (prefetched?.data) {
              applyViewData(prefetched.data, true);
              setError(null);
              return;
            }
          }
        }

        const qs = buildSummaryQueryString({
          source: selectedSource,
          peer: selectedPeer,
          cycle,
          workspace: selectedWorkspace,
          model: selectedModel,
          nodeLimit: nodeLimitParam,
          refresh: forceRefresh,
        });
        const boot = !forceRefresh ? consumeBootSummaryFetch(qs) : null;
        let bootRes: Response | null = null;
        if (boot) {
          const onAbortBoot = () => boot.abort?.();
          controller.signal.addEventListener("abort", onAbortBoot, { once: true });
          try {
            bootRes = await boot.promise;
          } finally {
            controller.signal.removeEventListener("abort", onAbortBoot);
          }
          if (reqSeq !== requestSeqRef.current) return;
        }
        const res =
          bootRes && (bootRes.ok || bootRes.status === 304 || bootRes.status === 401)
            ? bootRes
            : await fetchWithRetry(
                `/api/summary?${qs}`,
                {
                  signal: controller.signal,
                  ...(hit?.etag ? { headers: { "If-None-Match": hit.etag } } : {}),
                },
                { retryDelaysMs: [300, 900] }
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
          void clearPersistentSummaryCache();
          window.location.reload();
          return;
        }
        if (res.status === 304) {
          if (reqSeq === requestSeqRef.current) setError(null);
          return;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as DashboardSummaryPayload;
        if (reqSeq !== requestSeqRef.current) return;
        const nextEtag = res.headers.get("ETag");
        cache.put(cacheKey, data, nextEtag);
        if (sealed) void writePersistentSummary(cacheKey, data, nextEtag);
        const resolvedSource = applyViewData(data, true);
        if (!selectedPeer) {
          const bootKeep = chartWindowRef.current === "60" ? 60 : chartWindowRef.current === "150" ? 150 : 300;
          const bootKey = `${resolvedSource}|${cycle}|${selectedWorkspace}|${selectedModel}`;
          window.setTimeout(() => writeBootSummarySnapshot(bootKey, data, bootKeep, nextEtag), 0);
        }
        setError(null);
      } catch (err) {
        if (isSilentFetchAbort(err, controller.signal)) return;
        if (reqSeq !== requestSeqRef.current) return;
        setError(err instanceof Error ? err.message : "无法连接本地统计服务");
      } finally {
        if (reqSeq === requestSeqRef.current) {
          setLoading(false);
          setIsSwitching(false);
        }
      }
    },
    [selectedSource, selectedPeer, cycle, selectedWorkspace, selectedModel, nodeLimitParam, applyViewData]
  );

  // 打开周期下拉瞬间并发预热近期 2 个历史周期（移动端/桌面端均生效，利用选周停顿隐藏跨洋 RTT）
  const handleCycleMenuOpenChange = useCallback(
    (open: boolean) => {
      if (!open) return;
      const cache = viewCacheRef.current!;
      const saveData = Boolean((navigator as { connection?: { saveData?: boolean } }).connection?.saveData);
      for (const targetCycle of pickPrefetchHistoryCycles(summaryRef.current?.quotaWindow?.available7dCycles, cycle, 2)) {
        const key = `${selectedSource}|${selectedPeer}|${targetCycle}|${selectedWorkspace}|${selectedModel}|${nodeLimitParam}`;
        cache.prefetch(key, { source: selectedSource, peer: selectedPeer, cycle: targetCycle, workspace: selectedWorkspace, model: selectedModel, nodeLimit: nodeLimitParam }, !saveData);
      }
    },
    [selectedSource, selectedPeer, cycle, selectedWorkspace, selectedModel, nodeLimitParam]
  );

  // live-quota.json 已纳入服务端 summaryCache 指纹键，刷新配额无需 refresh=1 清空 500+ 历史会话缓存
  const handleRefreshLiveQuota = useCallback(() => fetchSummary(false), [fetchSummary]);

  // 1.2. 筛选变化即拉取；仅在前台可见且位于主看板时按运行来源轮询（本机 10 秒 / 远程镜像 30 秒），并在 Safari 唤醒/恢复联网时防抖重连
  useEffect(() => {
    if (isCalendarRoute) return;
    void fetchSummary(false);
    return () => { abortRef.current?.abort(); };
  }, [fetchSummary, isCalendarRoute]);

  useEffect(() => {
    if (isCalendarRoute) return;
    const poll = () => { if (document.visibilityState === "visible") void fetchSummary(false); };
    const timer = window.setInterval(poll, isLoopbackOrigin() ? 10_000 : 30_000);
    const unbind = bindPageResumeLifecycle(poll, () => abortRef.current?.abort(), 120);
    return () => { window.clearInterval(timer); unbind(); };
  }, [fetchSummary, isCalendarRoute]);

  // 1.2.1. 桌面宽屏首屏加载完成后空闲静默预热其余核心配额池缓存；移动端窄屏/省流模式跳过以减少流量与云端往返
  const hasSummary = summary !== null;
  useEffect(() => {
    const cache = viewCacheRef.current!;
    const saveData = Boolean((navigator as { connection?: { saveData?: boolean } }).connection?.saveData);
    if (isCalendarRoute || !hasSummary || window.innerWidth < 640 || saveData) return;
    const targets = ["", "pool:claude", "pool:gemini"].filter(
      (m) => m !== selectedModel && !cache.has(`${selectedSource}|${selectedPeer}|${cycle}|${selectedWorkspace}|${m}|${nodeLimitParam}`)
    );
    if (targets.length === 0) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      if (document.visibilityState !== "visible") return;
      for (const m of targets) {
        const key = `${selectedSource}|${selectedPeer}|${cycle}|${selectedWorkspace}|${m}|${nodeLimitParam}`;
        cache.prefetch(key, { source: selectedSource, peer: selectedPeer, cycle, workspace: selectedWorkspace, model: m, nodeLimit: nodeLimitParam }, true, controller.signal);
      }
    }, 450);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [isCalendarRoute, hasSummary, selectedSource, selectedPeer, cycle, selectedWorkspace, selectedModel, nodeLimitParam]);

  // 1.2.2. 主屏稳定后空闲预热详情弹窗 chunk，消除首次点击会话详情的懒加载停顿
  useEffect(() => {
    if (isCalendarRoute || !hasSummary) return;
    const t = window.setTimeout(() => { void loadDetailDialog(); }, 1000);
    return () => window.clearTimeout(t);
  }, [isCalendarRoute, hasSummary]);

  // 非 Antigravity 周配额池源（Pi 独立试点池或独立 Claude 订阅池）：隐藏周倒计时胶囊、KPI 周校准与日历 source 参数
  const isPiSourceMeta = (s: { id: string; kind?: string }) => s.kind === "pi" || s.id.startsWith("pi:") || s.id.includes(":pi:");
  const isIsolatedSourceMeta = (s: { id: string; kind?: string }) => isPiSourceMeta(s) || s.kind === "claude" || s.id === "claude:pool" || s.id.startsWith("claude:");
  const activeSourceMeta = summary?.sources?.find((s) => s.id === appliedSource);
  const nonPiSources = useMemo(() => (summary?.sources ?? []).filter((s) => !isIsolatedSourceMeta(s)), [summary?.sources]);
  const hasActivePiTokens = useMemo(() => (summary?.sources ?? []).some((s) => isPiSourceMeta(s) && (s.totalTokens > 0 || s.callCount > 0)), [summary?.sources]);
  const soleQuotaSourceId = appliedSource === "all" && nonPiSources.length === 1 && !hasActivePiTokens ? nonPiSources[0].id : appliedSource;
  const isClaudePoolSource = Boolean(activeSourceMeta?.kind === "claude" || appliedSource === "claude:pool" || appliedSource.startsWith("claude:"));
  const isNonQuotaPoolSource = Boolean(isClaudePoolSource || activeSourceMeta?.kind === "pi" || appliedSource.startsWith("pi:") || appliedSource.includes(":pi:"));
  const selectedIsIsolatedSource = selectedSource !== "all" && (selectedSource.startsWith("pi:") || selectedSource.includes(":pi:") || selectedSource.startsWith("claude:") || ["pi", "claude"].includes(summary?.sources?.find((s) => s.id === selectedSource)?.kind ?? ""));
  const calendarUrl = selectedSource && selectedSource !== "all" && !selectedIsIsolatedSource ? `/calendar?source=${encodeURIComponent(selectedSource)}` : "/calendar";

  // 1.3. 顶栏配额池快捷切换栏始终保持高优先级（全部 / Claude / Gemini），不因切换独立源丢失顶层入口
  const modelShortcuts = useMemo(
    () => buildModelShortcuts(summary?.availableModels ?? []),
    [summary?.availableModels]
  );

  const handleSelectModel = useCallback((nextModel: string) => {
    setSelectedModel(nextModel);
    setSelectedSource((prev) => resolveSourceAfterModelChange(nextModel, prev, summaryRef.current?.sources));
  }, []);

  // 1.4. 监听键盘数字快捷键 1~9，一键切换全部或任意已出现的模型统计面板
  useEffect(() => {
    if (isCalendarRoute) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.isComposing || activeConvId !== null || family.dialogOpen) {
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
        handleSelectModel(matched.modelQuery);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isCalendarRoute, activeConvId, family.dialogOpen, modelShortcuts, handleSelectModel]);

  // 1.5. 统计顶层主会话数量与当前快捷选中的模型名称供卡片展示
  const mainConvCount = useMemo(
    () => (summary ? groupByMainConversation(summary.conversations).length : 0),
    [summary]
  );

  const activeModelShortcut = useMemo(
    () => modelShortcuts.find((item) => item.modelQuery === selectedModel) ?? modelShortcuts[0],
    [modelShortcuts, selectedModel]
  );
  const appliedModelShortcut = useMemo(
    () => modelShortcuts.find((item) => item.modelQuery === appliedModel) ?? modelShortcuts[0],
    [modelShortcuts, appliedModel]
  );
  const handleInspectConversation = useCallback((conv: ConversationUsageSummary, orderedIds?: string[]) => {
    setActiveConvId(conv.conversationId); setNavConvIds(orderedIds ?? []);
  }, []);
  const handleSelectConvFromChart = useCallback((id: string) => { setActiveConvId(id); setNavConvIds([]); }, []);
  const handleSelectSource = useCallback((nextSource: string) => {
    const nextIsClaude = nextSource === "claude:pool" || nextSource.startsWith("claude:");
    setSelectedSource(nextSource); setSelectedPeer(""); setSelectedWorkspace(""); setSelectedDay("");
    if (nextIsClaude) setSelectedModel((prev) => (prev === "pool:gemini" ? "" : prev));
  }, []);
  const handleSelectPeer = useCallback((nextPeer: string) => { setSelectedPeer(nextPeer); setSelectedWorkspace(""); setSelectedDay(""); }, []);

  if (isCalendarRoute) {
    return (
      <Suspense fallback={<div className="py-16 text-center text-xs text-[var(--theme-text-muted)]">正在加载重置日历...</div>}>
        <ResetCalendarPage theme={theme} onNavigateHome={() => navigateTo("/")} initialSources={summary?.sources} />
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
                <BrandLogo avatar={avatar.active} resolvedMode={theme.resolvedMode} />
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
                  handleSelectModel(hit ? hit.modelQuery : "");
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
                  (availableCycles.length > 0 ? availableCycles.some((opt) => opt.key === cycle) : cycle === "7d" || cycle === "prev-7d");
                const { fallbackCycleLabel, compactCycleLabel } = resolveCycleSelectLabels(cycle, summary?.quotaWindow?.label, formatDateTime);
                return (
                  <Select value={cycle} onValueChange={(v) => handleCycleChange(v as QuotaCycleMode)} onOpenChange={handleCycleMenuOpenChange}>
                    <SelectTrigger
                      size="sm"
                      className="h-7 min-w-0 flex-1 rounded-lg px-2 text-xs font-medium tabular-nums sm:h-8 sm:w-auto sm:flex-none sm:min-w-[172px] sm:max-w-[258px] sm:px-2.5"
                      aria-label="配额周期切换"
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        {isSwitching && <Loader2 className="size-3 shrink-0 animate-spin text-[var(--theme-accent)]" aria-hidden="true" />}
                        <span className="truncate sm:hidden">{compactCycleLabel}</span>
                        <span className="hidden min-w-0 truncate sm:inline">
                          <SelectValue placeholder="当前 7d 周周期" />
                        </span>
                      </span>
                    </SelectTrigger>
                    <SelectContent>
                      {!cycleInOptions && <SelectItem value={cycle} className="text-xs tabular-nums">{fallbackCycleLabel}</SelectItem>}
                      {availableCycles.length > 0 ? (
                        availableCycles.map((opt) => {
                          const startText = formatDateTime(new Date(opt.startMs).toISOString()).slice(0, 11);
                          const endText = formatDateTime(new Date(opt.endMs).toISOString()).slice(0, 11);
                          return (
                            <SelectItem key={opt.key} value={opt.key} className="text-xs tabular-nums">
                              {opt.isCurrent ? `当前 7d (${startText} ~ ${endText})` : `${startText} ~ ${endText} (${formatTokens(opt.totalTokens)})`}
                            </SelectItem>
                          );
                        })
                      ) : (
                        <>
                          <SelectItem value="7d">当前 7d 周周期</SelectItem>
                          <SelectItem value="prev-7d">上一 7d 周周期</SelectItem>
                        </>
                      )}
                      <SelectItem value="all" className="text-xs">全部</SelectItem>
                    </SelectContent>
                  </Select>
                );
              })()}

              {(() => {
                const qw = summary?.quotaWindow;
                const multiOrNoQuotaPoolAll = Boolean(summary?.sources?.length && appliedSource === "all" && nonPiSources.length !== 1);
                if (!qw || qw.mode !== cycle || multiOrNoQuotaPoolAll || qw.mode === "all" || isNonQuotaPoolSource) return null;
                const endMs = qw.windowEnd ? Date.parse(qw.windowEnd) : Number.NaN;
                const liveResetsInMs = Number.isFinite(endMs) ? Math.max(0, endMs - Date.now()) : qw.resetsInMs;
                if (!qw.isIdleReset && liveResetsInMs <= 0) return null;
                return (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Badge
                        variant="secondary"
                        className={
                          qw.isIdleReset
                            ? "h-7 shrink-0 cursor-default gap-1 rounded-lg border border-emerald-500/25 bg-emerald-500/10 px-2 text-[11px] font-medium text-emerald-700 tabular-nums sm:px-2.5 dark:text-emerald-300"
                            : "theme-accent-pill h-7 shrink-0 cursor-default gap-1 rounded-lg border px-2 text-[11px] font-medium tabular-nums sm:px-2.5"
                        }
                      >
                        <span className={`size-1.5 rounded-full ${qw.isIdleReset ? "bg-emerald-500" : "bg-[var(--theme-accent)]"}`} />
                        {qw.isIdleReset ? (
                          <><span className="sm:hidden">已重置</span><span className="hidden sm:inline">已重置·待触发</span></>
                        ) : (
                          <><span>{formatCycleCountdown(liveResetsInMs)}</span><span className="hidden sm:inline">后重置</span></>
                        )}
                      </Badge>
                    </TooltipTrigger>
                    <TooltipContent>
                      {qw.isIdleReset
                        ? "上一周期已完成重置，下次发起模型调用时自动开启新周期窗口"
                        : qw.windowStart && qw.windowEnd
                          ? `本周期区间：${formatDateTime(qw.windowStart).slice(0, 11)} ~ ${formatDateTime(qw.windowEnd).slice(0, 11)}`
                          : "当前配额周期窗口"}
                    </TooltipContent>
                  </Tooltip>
                );
              })()}

              <span className="hidden h-4 w-px bg-[var(--theme-border)] sm:inline-block" />

              <FamilyHeaderButton data={family.data} onClick={family.openConfig} />

              <CompactHookIndicator />

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="outline"
                    size="xs"
                    asChild
                    className="h-7 w-7 shrink-0 rounded-lg p-0 sm:h-8 sm:w-8"
                  >
                    <a
                      href={calendarUrl}
                      onMouseEnter={() => { void loadResetCalendar(); }}
                      onFocus={() => { void loadResetCalendar(); }}
                      onClick={(e) => {
                        if (!e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
                          e.preventDefault();
                          navigateTo(calendarUrl);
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
            <div className={`space-y-4 transition-opacity duration-150 ${isSwitching ? "opacity-65" : "opacity-100"}`} aria-busy={isSwitching}>
              {((summary.sources && summary.sources.length > 1) ||
                (summary.peerStatuses && summary.peerStatuses.length > 0)) && (
                <SourceSwitcherBar
                  sources={summary.sources ?? []}
                  activeSource={selectedSource}
                  activeModel={selectedModel}
                  onSelectSource={handleSelectSource}
                  peerStatuses={summary.peerStatuses}
                  activePeer={selectedPeer}
                  onSelectPeer={handleSelectPeer}
                  localTotalTokens={summary.totals.localTotalTokens}
                />
              )}
              {!isClaudePoolSource && <FamilyPoolSection family={family} />}
              {(selectedWorkspace || selectedDay) && (
                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                  <span className="text-[var(--theme-text-muted)]">当前筛选</span>
                  {selectedWorkspace && (
                    <button type="button" onClick={() => setSelectedWorkspace("")} title="点击清除项目筛选" className="theme-accent-pill inline-flex h-6 cursor-pointer items-center gap-1 rounded-md border px-2 font-medium">
                      <span>项目: {selectedWorkspace}</span><X className="size-3" />
                    </button>
                  )}
                  {selectedDay && (
                    <>
                      <button type="button" onClick={() => setSelectedDay("")} title="点击清除日期筛选" className="theme-accent-pill inline-flex h-6 cursor-pointer items-center gap-1 rounded-md border px-2 font-mono font-medium tabular-nums">
                        <span>日期: {selectedDay.slice(5)}</span><X className="size-3" />
                      </button>
                      <button type="button" onClick={() => document.getElementById("main-conversations")?.scrollIntoView({ behavior: "smooth" })} className="cursor-pointer rounded-md px-1.5 py-0.5 text-[11px] text-[var(--theme-text-muted)] hover:text-[var(--theme-text)] hover:underline">
                        定位当日主会话 ↓
                      </button>
                    </>
                  )}
                </div>
              )}
              <KpiCards
                key={soleQuotaSourceId || "all"}
                activeSource={soleQuotaSourceId}
                totals={summary.totals}
                prevCycleComparison={summary.prevCycleComparison}
                byModel={summary.byModel}
                dailyTrend={summary.dailyTrend}
                callTimeline={summary.callTimeline}
                mainConversationCount={mainConvCount}
                activeModelLabel={appliedModelShortcut.modelQuery ? appliedModelShortcut.label : undefined}
                activePoolKey={appliedModelShortcut.modelQuery}
                quotaWindow={isNonQuotaPoolSource ? undefined : summary.quotaWindow}
                liveQuota={isNonQuotaPoolSource ? undefined : (appliedModelShortcut.modelQuery ? summary.liveQuota?.[appliedModelShortcut.modelQuery] : undefined)}
                thirdPartyQuota={isNonQuotaPoolSource ? summary.thirdPartyQuota : undefined}
                claudeQuota={isClaudePoolSource ? summary.claudeQuota : undefined}
                isWorkspaceFiltered={
                  Boolean(selectedWorkspace || appliedWorkspace || selectedPeer || appliedPeer) ||
                  selectedModel !== appliedModel || selectedSource !== appliedSource ||
                  Boolean(summary.sources?.length && appliedSource === "all" && (nonPiSources.length !== 1 || hasActivePiTokens)) ||
                  Boolean(summary.quotaWindow && summary.quotaWindow.mode !== cycle) || isNonQuotaPoolSource
                }
                onRefreshLiveQuota={handleRefreshLiveQuota}
              />
              <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                <div id="chart-cache-hit" className="grid min-w-0 scroll-mt-24">
                  <CacheHitRateCard
                    dailyTrend={summary.dailyTrend} callTimeline={summary.callTimeline} byModel={summary.byModel} byWorkspace={summary.byWorkspace} cacheTtl={summary.cacheTtl}
                    windowKey={chartWindow} onWindowKeyChange={setChartWindow}
                    granularity={cacheTtlMode ? "ttl" : chartGranularity} manualGranularity={manualGranularity} onGranularityChange={syncGranularity}
                    hoveredSeq={!cacheTtlMode && chartGranularity === "today" ? hoveredNodeSeq : null} onHoverSeq={handleHoverSeq} onSelectConversationId={handleSelectConvFromChart}
                  />
                </div>
                <div id="chart-daily-usage" className="grid min-w-0 scroll-mt-24">
                  <DailyUsageCard
                    dailyTrend={summary.dailyTrend} callTimeline={summary.callTimeline} byModel={summary.byModel}
                    windowKey={chartWindow} onWindowKeyChange={setChartWindow}
                    granularity={chartGranularity} manualGranularity={manualGranularity} onGranularityChange={syncGranularity}
                    selectedDay={selectedDay} onSelectDay={setSelectedDay}
                    hoveredSeq={chartGranularity === "today" ? hoveredNodeSeq : null} onHoverSeq={handleHoverSeq} onSelectConversationId={handleSelectConvFromChart}
                  />
                </div>
              </div>
              {(!isClaudePoolSource || summary.callTimeline.some((n) => n.outputTps > 0)) && (
                <div id="chart-output-tps" className="scroll-mt-24">
                  <ModelCallChart
                    variant="tps" nodes={summary.callTimeline} byModel={summary.byModel}
                    totalCallCount={summary.totals.callCount} windowKey={chartWindow} onWindowKeyChange={setChartWindow}
                    hoveredSeq={hoveredNodeSeq} onHoverSeq={handleHoverSeq} onSelectConversationId={handleSelectConvFromChart}
                  />
                </div>
              )}
              <div id="main-conversations" className="scroll-mt-24">
                <ConversationExplorer
                  conversations={summary.conversations} selectedWorkspace={selectedWorkspace} onWorkspaceChange={setSelectedWorkspace}
                  selectedModel={selectedModel} onModelChange={setSelectedModel} selectedDay={selectedDay} onDayChange={setSelectedDay}
                  onInspectConversation={handleInspectConversation}
                />
              </div>
            </div>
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
          className="fixed right-3 bottom-4 z-20 flex size-8 cursor-pointer items-center justify-center rounded-full border border-[var(--theme-border)] bg-[var(--theme-surface-solid)] text-[var(--theme-text-secondary)] shadow-sm transition-colors hover:border-[var(--theme-border-strong)] hover:text-[var(--theme-text)] sm:right-5 sm:bottom-5 sm:size-9"
        >
          {pastTop ? <ArrowUp className="size-4" strokeWidth={1.8} /> : <List className="size-4" strokeWidth={1.8} />}
        </button>

        {/* 点击会话“详情”按需加载的单步 Token 拆解对话框 */}
        {activeConvId !== null && (
          <Suspense fallback={null}>
            <ConversationDetailDialog
              conversationId={activeConvId}
              sourceId={appliedSource}
              navIds={navConvIds}
              onSelectConversationId={setActiveConvId}
              open
              onOpenChange={(open) => { if (!open) { setActiveConvId(null); setNavConvIds([]); } }}
            />
          </Suspense>
        )}
      </div>
    </TooltipProvider>
  );
}
