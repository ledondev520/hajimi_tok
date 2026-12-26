/**
 * Input: UsageTimeBucket 每日趋势序列、CallNodePoint 调用节点序列、WorkspaceUsageBreakdown、CacheTtlSummary、DailyUsageCard 共享日期归并工具、ModelCallChart、CacheTtlPanel、SvgChartPrimitives 容器宽度钩子与 @/components/ui 组件。
 * Output: 导出 CacheHitRateCard 缓存命中率趋势折线卡片（默认展示「今日」单次节点缓存率，支持与「按日」分模型及「TTL 衰减」一键切换，按日仅含今日单活跃日时默认切至「今日」）。
 * Pos: 看板中部趋势可视化扩展卡片，专门追踪 Prompt 缓存命中率波动与实测缓存 TTL 衰减曲线，头部为统一响应式布局（移动端双行 grid、桌面端单行 flex，移动端 TTL 标签页简写为 TTL）（src/components/CacheHitRateCard.tsx）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { memo, useEffect, useMemo, useState } from "react";
import { Percent } from "lucide-react";
import type {
  CacheTtlSummary,
  CallNodePoint,
  ModelUsageBreakdown,
  UsageTimeBucket,
  WorkspaceUsageBreakdown,
} from "@/types/telemetry";
import {
  calcCacheHitRate,
  computeAdaptivePercentBounds,
  formatPercent,
  formatTokens,
  readStoredJson,
  writeStoredJson,
} from "@/lib/format";
import { buildSmoothAreaPath, buildSmoothLinePath } from "@/lib/chartPath";
import { CacheTtlPanel } from "@/components/CacheTtlPanel";
import {
  extractTodayCallSummary,
  resolveDayMeta,
  toLocalDayKey,
} from "@/components/DailyUsageCard";
import {
  ensureDistinctColors,
  ModelCallChart,
  resolveModelStyle,
  type NodeWindowKey,
} from "@/components/ModelCallChart";
import { useContainerWidth } from "@/components/SvgChartPrimitives";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";

/** 缓存率趋势图时间粒度模式 */
type CacheTrendMode = "7d" | "today" | "ttl";

/** 单日内按模型家族归并的缓存命中统计 */
interface DayFamilyCacheStat {
  familyKey: string; // 模型家族唯一键
  label: string; // 模型短名称
  color: string; // 专属颜色 HEX
  inputTokens: number; // 当日新增未缓存输入
  cacheReadTokens: number; // 当日命中缓存读取
  cacheHitRate: number; // 当日该模型家族缓存命中率（0 ~ 1）
}

/** 标准化后的单日缓存率时间序列点 */
interface DailyCacheDay {
  bucketKey: string; // YYYY-MM-DD
  label: string; // MM-DD
  weekdayLabel: string; // 周几或“今日·周几”
  isToday: boolean; // 是否为本地今日
  inputTokens: number; // 当日总未缓存输入
  cacheReadTokens: number; // 当日总缓存读取
  cacheHitRate: number; // 当日整体缓存命中率（0 ~ 1）
  byFamily: Map<string, DayFamilyCacheStat>; // 模型家族键 -> 当日缓存率明细
}

/** 周期内模型家族缓存率汇总元数据 */
interface ModelCacheMeta {
  familyKey: string; // 模型家族唯一键
  label: string; // 模型展示名
  color: string; // 颜色 HEX
  inputTokens: number; // 周期累计未缓存输入
  cacheReadTokens: number; // 周期累计缓存读取
  cacheHitRate: number; // 周期加权缓存命中率（0 ~ 1）
}

/** CacheHitRateCard 组件入参 */
export interface CacheHitRateCardProps {
  dailyTrend: UsageTimeBucket[]; // 按日期升序排列的日趋势桶数组
  callTimeline: CallNodePoint[]; // 按时间升序排列的单次调用节点数组
  byModel: ModelUsageBreakdown[]; // 当前周期按模型汇总列表
  byWorkspace?: WorkspaceUsageBreakdown[]; // 当前周期各项目汇总列表（供 TTL 衰减按项目切换）
  cacheTtl?: CacheTtlSummary; // 当前筛选范围全局实测缓存 TTL 摘要与 6 档衰减分桶
  windowKey: NodeWindowKey; // 单次节点窗口档位（与其余节点图联动）
  onWindowKeyChange: (key: NodeWindowKey) => void; // 窗口切换回调
  granularity?: CacheTrendMode; // 可选：外部共享的「按日 / 今日 / TTL 衰减」联动状态
  manualGranularity?: boolean; // 可选：外部已手动切换粒度标记
  onGranularityChange?: (mode: CacheTrendMode) => void; // 可选：联动切换回调
  hoveredSeq: number | null; // 跨图同步悬停节点序号
  onHoverSeq: (seq: number | null) => void; // 悬停节点变更回调
  onSelectConversationId: (conversationId: string) => void; // 点击单次节点打开会话详情
}

const CHART_HEIGHT = 196; // 与趋势主图保持统一高度（像素）
const PAD_LEFT = 48; // 左侧 0%–100% 刻度留白
const PAD_RIGHT = 18; // 右侧边缘留白
const PAD_TOP = 16; // 顶部圆点防裁切留白
const PAD_BOTTOM = 24; // 底部日期横轴留白

/**
 * 职责：渲染 Prompt 缓存命中率趋势折线图卡片，支持「近7天」按日分模型缓存率与「今日」单次调用节点缓存率切换。
 * 思路：1) 「近7天」模式按日聚合整日与各模型家族的 cacheRead / (input + cacheRead) 命中率，固定 0%–100% Y 轴便于横向对比；
 *      2) 「今日」模式复用 ModelCallChart(variant="cacheRate")，并与全局节点窗口及悬停准星保持同步。
 * 参数：props — dailyTrend、callTimeline、byModel 及跨图联动回调。
 * 返回值：shadcn Card 包裹的缓存率趋势折线卡片。
 */
export const CacheHitRateCard = memo(function CacheHitRateCard({
  dailyTrend,
  callTimeline,
  byModel,
  byWorkspace = [],
  cacheTtl,
  windowKey,
  onWindowKeyChange,
  granularity: controlledGranularity,
  manualGranularity: controlledManual,
  onGranularityChange,
  hoveredSeq,
  onHoverSeq,
  onSelectConversationId,
}: CacheHitRateCardProps) {
  // 0. 粒度模式（支持外部多图联动或独立持久化），图例显隐集合与宽度测量
  const [innerGranularity, setInnerGranularity] = useState<CacheTrendMode>(() => {
    const saved = readStoredJson<string>("agy_chart_cache_granularity_v1", "today");
    return saved === "7d" || saved === "ttl" ? saved : "today";
  });
  const [innerManual, setInnerManual] = useState(false);
  const granularity = controlledGranularity ?? innerGranularity;
  const manualGranularity = controlledManual ?? innerManual;
  const isSingleTodayOnly = useMemo(() => {
    const active = dailyTrend.filter((b) => b.inputTokens + b.cacheReadTokens > 0);
    return active.length === 1 && active[0].bucketKey === toLocalDayKey(new Date());
  }, [dailyTrend]);
  const effectiveGranularity: CacheTrendMode =
    !manualGranularity && granularity === "7d" && isSingleTodayOnly ? "today" : granularity;
  const [hiddenSeries, setHiddenSeries] = useState<Set<string>>(
    () => new Set(readStoredJson<string[]>("agy_chart_hidden_cache_rate_v1", []))
  );
  const [hoveredDayIdx, setHoveredDayIdx] = useState<number | null>(null);
  const { containerRef, wrapRef, svgWidth } = useContainerWidth(effectiveGranularity === "7d", 560);

  useEffect(() => {
    writeStoredJson("agy_chart_hidden_cache_rate_v1", [...hiddenSeries]);
  }, [hiddenSeries]);

  const toggleSeries = (key: string) => {
    setHiddenSeries((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  useEffect(() => {
    if (hoveredDayIdx === null) return;
    const onOutside = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setHoveredDayIdx(null);
      }
    };
    document.addEventListener("pointerdown", onOutside);
    return () => document.removeEventListener("pointerdown", onOutside);
  }, [hoveredDayIdx, wrapRef]);

  // 1.1. 仅在「今日」模式下遍历自然今日单次调用节点，并结合 dailyTrend 今日桶还原完整今日计数与缓存率
  const { todayNodes, todayByModel, todayTotalCalls } = useMemo(
    () =>
      effectiveGranularity === "today"
        ? extractTodayCallSummary(callTimeline, byModel, dailyTrend)
        : { todayNodes: [], todayByModel: [], todayTotalCalls: 0 },
    [effectiveGranularity, callTimeline, byModel, dailyTrend]
  );

  // 1.2. 整理「近7天」按日整体与分模型家族缓存命中率序列
  const { days, families, periodCacheRate } = useMemo(() => {
    const todayKey = toLocalDayKey(new Date());
    const familyMap = new Map<string, ModelCacheMeta>();
    let totalInput = 0;
    let totalCacheRead = 0;

    const seriesDays: DailyCacheDay[] = dailyTrend
      .filter((b) => b.inputTokens + b.cacheReadTokens > 0)
      .sort((a, b) => a.bucketKey.localeCompare(b.bucketKey))
      .map((b) => {
        const { weekdayLabel, isToday } = resolveDayMeta(b.bucketKey, todayKey);
        const byFamily = new Map<string, DayFamilyCacheStat>();

        (b.models ?? []).forEach((m, idx) => {
          if (m.inputTokens + m.cacheReadTokens <= 0) return;
          const style = resolveModelStyle(m.modelName, idx);
          const cur = byFamily.get(style.familyKey);
          if (cur) {
            cur.inputTokens += m.inputTokens;
            cur.cacheReadTokens += m.cacheReadTokens;
            cur.cacheHitRate = calcCacheHitRate(cur.inputTokens, cur.cacheReadTokens);
          } else {
            byFamily.set(style.familyKey, {
              familyKey: style.familyKey,
              label: style.shortLabel,
              color: style.color,
              inputTokens: m.inputTokens,
              cacheReadTokens: m.cacheReadTokens,
              cacheHitRate: calcCacheHitRate(m.inputTokens, m.cacheReadTokens),
            });
          }

          const gFam = familyMap.get(style.familyKey);
          if (gFam) {
            gFam.inputTokens += m.inputTokens;
            gFam.cacheReadTokens += m.cacheReadTokens;
            gFam.cacheHitRate = calcCacheHitRate(gFam.inputTokens, gFam.cacheReadTokens);
          } else {
            familyMap.set(style.familyKey, {
              familyKey: style.familyKey,
              label: style.shortLabel,
              color: style.color,
              inputTokens: m.inputTokens,
              cacheReadTokens: m.cacheReadTokens,
              cacheHitRate: calcCacheHitRate(m.inputTokens, m.cacheReadTokens),
            });
          }
        });

        totalInput += b.inputTokens;
        totalCacheRead += b.cacheReadTokens;

        return {
          bucketKey: b.bucketKey,
          label: b.label,
          weekdayLabel,
          isToday,
          inputTokens: b.inputTokens,
          cacheReadTokens: b.cacheReadTokens,
          cacheHitRate: calcCacheHitRate(b.inputTokens, b.cacheReadTokens),
          byFamily,
        };
      });

    const sortedFamilies = ensureDistinctColors(
      [...familyMap.values()].sort(
        (a, b) => b.cacheReadTokens + b.inputTokens - (a.cacheReadTokens + a.inputTokens)
      )
    );
    const colorByKey = new Map(sortedFamilies.map((f) => [f.familyKey, f.color]));
    for (const d of seriesDays) {
      for (const stat of d.byFamily.values()) {
        const resolved = colorByKey.get(stat.familyKey);
        if (resolved) stat.color = resolved;
      }
    }

    return {
      days: seriesDays,
      families: sortedFamilies,
      periodCacheRate: calcCacheHitRate(totalInput, totalCacheRead),
    };
  }, [dailyTrend]);

  // 1.3. 共享「按日 | 今日 | TTL 衰减」切换器（仅含今日单活跃日时「按日」默认切至「今日」，手动点击后锁定本次偏好）
  const granularityTabs = (
    <Tabs
      value={effectiveGranularity}
      onValueChange={(v) => {
        const next = v as CacheTrendMode;
        if (onGranularityChange) {
          onGranularityChange(next);
        } else {
          setInnerManual(true);
          setInnerGranularity(next);
          writeStoredJson("agy_chart_cache_granularity_v1", next);
        }
      }}
      aria-label="缓存率趋势与 TTL 衰减视图切换"
    >
      <TabsList className="!h-7 rounded-lg p-0.5">
        <TabsTrigger value="7d" className="h-6 rounded-md px-2 py-0 text-[11px] sm:px-2.5">
          按日
        </TabsTrigger>
        <TabsTrigger value="today" className="h-6 rounded-md px-2 py-0 text-[11px] sm:px-2.5">
          今日
        </TabsTrigger>
        <TabsTrigger value="ttl" className="h-6 rounded-md px-2 py-0 text-[11px] sm:px-2.5">
          TTL<span className="hidden sm:inline"> 衰减</span>
        </TabsTrigger>
      </TabsList>
    </Tabs>
  );

  // 2.0. 「TTL 衰减」模式：展示空闲间隔衰减折线与各项目上次有效时长速览
  if (effectiveGranularity === "ttl") {
    return (
      <CacheTtlPanel
        cacheTtl={cacheTtl}
        byWorkspace={byWorkspace}
        leadingTabsSlot={granularityTabs}
      />
    );
  }

  // 2.1. 「今日」模式：复用 ModelCallChart 单次节点缓存率视图
  if (effectiveGranularity === "today") {
    return (
      <ModelCallChart
        variant="cacheRate"
        titleOverride="今日缓存率"
        nodes={todayNodes}
        byModel={todayByModel}
        totalCallCount={todayTotalCalls}
        windowKey={windowKey}
        onWindowKeyChange={onWindowKeyChange}
        hoveredSeq={hoveredSeq}
        onHoverSeq={onHoverSeq}
        onSelectConversationId={onSelectConversationId}
        leadingTabsSlot={granularityTabs}
        emptyMessage="今日暂无数据"
      />
    );
  }

  // 2.2. 「近7天」模式：渲染按日整体缓存率与分模型家族缓存率折线图（自适应 Y 轴 + 可交互图例）
  const showOverall = !hiddenSeries.has("overall");
  const visibleRates: number[] = [];
  if (showOverall) {
    for (const d of days) visibleRates.push(d.cacheHitRate * 100);
  }
  for (const fam of families) {
    if (hiddenSeries.has(fam.familyKey)) continue;
    for (const d of days) {
      const stat = d.byFamily.get(fam.familyKey);
      if (stat) visibleRates.push(stat.cacheHitRate * 100);
    }
  }
  const { minY, maxY } = computeAdaptivePercentBounds(visibleRates);
  const ySpan = Math.max(1, maxY - minY);

  const plotW = Math.max(80, svgWidth - PAD_LEFT - PAD_RIGHT);
  const plotH = CHART_HEIGHT - PAD_TOP - PAD_BOTTOM;
  const toX = (i: number): number =>
    days.length <= 1 ? PAD_LEFT + plotW / 2 : PAD_LEFT + (i / (days.length - 1)) * plotW;
  const toY = (rate: number): number =>
    PAD_TOP + plotH - Math.min(1, Math.max(0, (rate * 100 - minY) / ySpan)) * plotH;

  const baseLineY = PAD_TOP + plotH;
  const overallPts = showOverall
    ? days.map((d, idx) => ({
        x: toX(idx),
        y: toY(d.cacheHitRate),
        rate: d.cacheHitRate,
        idx,
      }))
    : [];
  const overallLine = buildSmoothLinePath(overallPts, PAD_TOP, baseLineY);
  const overallArea = buildSmoothAreaPath(overallPts, baseLineY, PAD_TOP, baseLineY);

  const familySeries = families
    .filter((fam) => !hiddenSeries.has(fam.familyKey))
    .map((fam) => {
      const pts = days
        .map((d, idx) => {
          const stat = d.byFamily.get(fam.familyKey);
          if (!stat) return null;
          return { x: toX(idx), y: toY(stat.cacheHitRate), stat, idx };
        })
        .filter((p): p is NonNullable<typeof p> => p !== null);
      const lineD = buildSmoothLinePath(pts, PAD_TOP, baseLineY);
      return { fam, pts, lineD };
    });

  const hoveredDay =
    hoveredDayIdx !== null && hoveredDayIdx >= 0 && hoveredDayIdx < days.length
      ? days[hoveredDayIdx]
      : null;
  const activeX = hoveredDay && hoveredDayIdx !== null ? toX(hoveredDayIdx) : 0;

  // 识别按日视图中的显著低缓存低谷（低于 78% 或低于周期均值 8pp 以上），供标题与曲线直出标注
  const dipDayInfo = useMemo(() => {
    if (days.length < 2) return null;
    let lowestIdx = 0;
    for (let i = 1; i < days.length; i++) {
      if (days[i].cacheHitRate < days[lowestIdx].cacheHitRate) lowestIdx = i;
    }
    const lowest = days[lowestIdx];
    const dropFromAvg = periodCacheRate - lowest.cacheHitRate;
    if (lowest.cacheHitRate >= 0.78 && dropFromAvg < 0.08) return null;
    return {
      idx: lowestIdx,
      day: lowest,
      isSevere: lowest.cacheHitRate < 0.65,
    };
  }, [days, periodCacheRate]);

  return (
    <Card className="min-w-0 gap-2.5 py-3.5 sm:py-4">
      <CardHeader className="space-y-2 px-4 pb-0 sm:px-5">
        <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1.5 sm:flex sm:flex-wrap sm:items-center sm:gap-2">
          <div className="order-1 flex min-w-0 items-center gap-1.5">
            <Percent className="size-3.5 shrink-0 text-[var(--theme-text-muted)]" />
            <CardTitle className="truncate text-[13.5px] font-semibold tracking-tight text-[var(--theme-text)]">
              缓存命中率
            </CardTitle>
          </div>
          <div className="order-2 justify-self-end sm:order-3 sm:ml-auto">{granularityTabs}</div>
          <div className="order-3 col-span-2 flex min-w-0 flex-wrap items-center gap-2 font-mono text-[11px] text-[var(--theme-text-muted)] tabular-nums sm:order-2 sm:col-span-1">
            <span className="truncate">
              {days.length} 活跃日 · 均 {formatPercent(periodCacheRate)}
            </span>
            {dipDayInfo && (
              <span
                title={`按日最低缓存命中率出现在 ${dipDayInfo.day.bucketKey}（${formatPercent(dipDayInfo.day.cacheHitRate)}）`}
                className={`inline-flex h-5 shrink-0 items-center rounded-md border px-1.5 text-[10px] font-medium ${
                  dipDayInfo.isSevere
                    ? "border-rose-500/35 bg-rose-500/10 text-rose-600 dark:text-rose-300"
                    : "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300"
                }`}
              >
                低谷 {dipDayInfo.day.isToday ? "今日" : dipDayInfo.day.label} {formatPercent(dipDayInfo.day.cacheHitRate)}
              </span>
            )}
          </div>
        </div>

        {/* 扁平内联交互图例 */}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px]">
          <button
            type="button"
            onClick={() => toggleSeries("overall")}
            aria-pressed={showOverall}
            title="点击显示/隐藏日均总命中率"
            className={`inline-flex cursor-pointer items-center gap-1.5 py-1 transition-opacity sm:py-0.5 ${
              showOverall
                ? "text-[var(--theme-text-secondary)] hover:text-[var(--theme-text)]"
                : "text-[var(--theme-text-muted)] line-through opacity-40 hover:opacity-70"
            }`}
          >
            <span
              className="inline-block h-0.5 w-3 border-t-2 border-dashed"
              style={{ borderColor: "var(--theme-chart-2)" }}
            />
            <span className="font-medium">总命中</span>
          </button>
          {families.map((fam) => {
            const isVisible = !hiddenSeries.has(fam.familyKey);
            return (
              <button
                key={fam.familyKey}
                type="button"
                onClick={() => toggleSeries(fam.familyKey)}
                aria-pressed={isVisible}
                title={`点击显示/隐藏 ${fam.label}`}
                className={`inline-flex cursor-pointer items-center gap-1.5 py-1 tabular-nums transition-opacity sm:py-0.5 ${
                  isVisible
                    ? "text-[var(--theme-text-secondary)] hover:text-[var(--theme-text)]"
                    : "text-[var(--theme-text-muted)] line-through opacity-40 hover:opacity-70"
                }`}
              >
                <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: fam.color }} />
                <span className="font-medium">{fam.label}</span>
                <span className="font-mono text-[10px] text-[var(--theme-text-muted)]">
                  {formatPercent(fam.cacheHitRate)}
                </span>
              </button>
            );
          })}
        </div>
      </CardHeader>

      <CardContent className="px-5">
        {days.length === 0 ? (
          <div className="flex h-[196px] items-center justify-center rounded-xl border border-dashed border-[var(--theme-border)] text-xs text-[var(--theme-text-muted)]">
            当前周期暂无缓存命中记录
          </div>
        ) : (
          <div ref={containerRef} className="relative w-full select-none">
            <svg
              width={svgWidth}
              height={CHART_HEIGHT}
              viewBox={`0 0 ${svgWidth} ${CHART_HEIGHT}`}
              role="img"
              aria-label="所选周期按日缓存命中率变化折线图"
              className="block w-full max-w-full overflow-hidden"
              onMouseLeave={() => setHoveredDayIdx(null)}
            >
              <defs>
                <linearGradient id="cache-rate-overall-grad" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="var(--theme-chart-2)" stopOpacity="0.20" />
                  <stop offset="100%" stopColor="var(--theme-chart-2)" stopOpacity="0" />
                </linearGradient>
              </defs>

              {/* 极简水平参考发丝线与自适应百分比刻度 */}
              {[0, 0.5, 1].map((ratio) => {
                const y = PAD_TOP + plotH * (1 - ratio);
                const tickVal = minY + ySpan * ratio;
                return (
                  <g key={ratio}>
                    <line
                      x1={PAD_LEFT}
                      y1={y}
                      x2={svgWidth - PAD_RIGHT}
                      y2={y}
                      strokeDasharray={ratio === 0 ? undefined : "3 3"}
                      stroke="var(--theme-grid-line)"
                    />
                    <text x={PAD_LEFT - 8} y={y + 3.5} textAnchor="end" fill="var(--theme-chart-axis)" className="font-mono text-[10px]">
                      {`${Number.isInteger(tickVal) ? tickVal : tickVal.toFixed(1)}%`}
                    </text>
                  </g>
                );
              })}

              {/* 悬停纵向准星线 + 干净日期横轴 */}
              {hoveredDay && (
                <line
                  x1={activeX}
                  y1={PAD_TOP}
                  x2={activeX}
                  y2={PAD_TOP + plotH}
                  strokeDasharray="3 3"
                  strokeWidth={1}
                  stroke="var(--theme-border-strong)"
                />
              )}
              {days.map((d, idx) => {
                const x = toX(idx);
                const isHovered = hoveredDayIdx === idx;
                return (
                  <text
                    key={d.bucketKey}
                    x={x}
                    y={CHART_HEIGHT - 4}
                    textAnchor="middle"
                    fill={d.isToday || isHovered ? "var(--theme-text)" : "var(--theme-chart-axis)"}
                    className={`font-mono text-[10px] ${d.isToday || isHovered ? "font-semibold" : ""}`}
                  >
                    {d.isToday ? "今日" : d.label}
                  </text>
                );
              })}

              {/* 整体日缓存率平滑渐变面积 + 虚线 */}
              {overallArea && <path d={overallArea} fill="url(#cache-rate-overall-grad)" />}
              {overallLine && (
                <path
                  d={overallLine}
                  fill="none"
                  stroke="var(--theme-chart-2)"
                  strokeWidth={2}
                  strokeDasharray="4 3"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              )}

              {/* 各模型家族日缓存率平滑实线与节点 */}
              {familySeries.map(({ fam, pts, lineD }) => (
                <g key={fam.familyKey}>
                  {lineD && (
                    <path d={lineD} fill="none" stroke={fam.color} strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" />
                  )}
                  {pts.map((p) => {
                    const isHovered = hoveredDayIdx === p.idx;
                    return (
                      <g key={`${fam.familyKey}-${p.idx}`}>
                        {isHovered && <circle cx={p.x} cy={p.y} r={6.5} fill={fam.color} fillOpacity={0.18} />}
                        <circle
                          cx={p.x}
                          cy={p.y}
                          r={isHovered ? 3.8 : 2.3}
                          fill={fam.color}
                          stroke="var(--theme-surface)"
                          strokeWidth={1.4}
                        />
                      </g>
                    );
                  })}
                </g>
              ))}

              {/* 整体日缓存率空心节点 + 显著低谷视觉标注 */}
              {overallPts.map((p) => {
                const isHovered = hoveredDayIdx === p.idx;
                const isDip = dipDayInfo?.idx === p.idx;
                const dipColor = dipDayInfo?.isSevere ? "#f43f5e" : "#f59e0b";
                return (
                  <g key={`overall-${p.idx}`}>
                    {isDip && (
                      <>
                        <circle cx={p.x} cy={p.y} r={6.5} fill={dipColor} fillOpacity={0.18} />
                        <text
                          x={p.x}
                          y={Math.min(baseLineY - 4, p.y + 15)}
                          textAnchor={p.idx === 0 ? "start" : p.idx === days.length - 1 ? "end" : "middle"}
                          fill={dipColor}
                          className="font-mono text-[9.5px] font-semibold tabular-nums"
                        >
                          {formatPercent(p.rate)}
                        </text>
                      </>
                    )}
                    <circle
                      cx={p.x}
                      cy={p.y}
                      r={isHovered ? 4 : isDip ? 3.2 : 2.4}
                      fill="var(--theme-surface)"
                      stroke={isDip ? dipColor : "var(--theme-chart-2)"}
                      strokeWidth={1.8}
                    />
                  </g>
                );
              })}

              {/* 透明热区列 */}
              {days.map((d, idx) => {
                const colW = days.length <= 1 ? plotW : plotW / Math.max(1, days.length - 1);
                const xStart = days.length <= 1 ? PAD_LEFT : Math.max(PAD_LEFT, toX(idx) - colW / 2);
                const xEnd = days.length <= 1 ? PAD_LEFT + plotW : Math.min(svgWidth - PAD_RIGHT, toX(idx) + colW / 2);
                return (
                  <rect
                    key={`hit-${d.bucketKey}`}
                    x={xStart}
                    y={0}
                    width={Math.max(12, xEnd - xStart)}
                    height={CHART_HEIGHT}
                    fill="transparent"
                    className="cursor-crosshair"
                    onMouseEnter={() => setHoveredDayIdx(idx)}
                    onPointerDown={(e) => {
                      if (e.pointerType !== "mouse") {
                        setHoveredDayIdx((prev) => (prev === idx ? null : idx));
                      }
                    }}
                  />
                );
              })}
            </svg>

            {/* 悬停精致浮窗 */}
            {hoveredDay && (
              <div
                style={{
                  left:
                    activeX > svgWidth * 0.62
                      ? `${Math.max(8, activeX - 246)}px`
                      : `${Math.min(Math.max(4, svgWidth - 246), activeX + 12)}px`,
                  top: "4px",
                }}
                className="theme-popover-surface pointer-events-none absolute z-20 w-[238px] rounded-xl border p-3 text-[11px]"
              >
                <div className="flex items-center justify-between border-b border-[var(--theme-border)] pb-1.5">
                  <span className="font-mono font-semibold text-[var(--theme-text)]">
                    {hoveredDay.bucketKey} · {hoveredDay.weekdayLabel}
                  </span>
                  <span className="font-mono font-bold text-emerald-600 tabular-nums dark:text-emerald-400">
                    {formatPercent(hoveredDay.cacheHitRate)}
                  </span>
                </div>
                <div className="mt-1.5 flex items-center justify-between text-[10.5px] text-[var(--theme-text-muted)] tabular-nums">
                  <span>读缓存 {formatTokens(hoveredDay.cacheReadTokens)}</span>
                  <span>新输入 {formatTokens(hoveredDay.inputTokens)}</span>
                </div>
                <div className="mt-1.5 space-y-1 border-t border-[var(--theme-border)] pt-1.5">
                  {families
                    .map((fam) => hoveredDay.byFamily.get(fam.familyKey))
                    .filter((fp): fp is DayFamilyCacheStat => Boolean(fp))
                    .map((fp) => (
                      <div key={fp.familyKey} className="flex items-center justify-between gap-2 text-[10.5px] tabular-nums">
                        <span className="inline-flex min-w-0 items-center gap-1.5 truncate text-[var(--theme-text-secondary)]">
                          <span className="size-1.5 shrink-0 rounded-full" style={{ backgroundColor: fp.color }} />
                          <span className="truncate">{fp.label}</span>
                        </span>
                        <span className="shrink-0 font-mono font-medium text-[var(--theme-text)]">
                          {formatPercent(fp.cacheHitRate)}
                        </span>
                      </div>
                    ))}
                </div>
              </div>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
});
