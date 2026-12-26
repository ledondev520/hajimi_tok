/**
 * Input: UsageTimeBucket 每日趋势序列、CallNodePoint 调用节点序列、ModelCallChart 单次节点折线组件、SvgChartPrimitives 容器宽度钩子与 @/components/ui 组件。
 * Output: 导出 DailyUsageCard 趋势主图组件（「按日」对标 OpenRouter / Anthropic Console 堆叠圆角柱状图并支持显式 Token / 费用双段切换与移动端触摸直选按钮，「今日」复用单次调用节点折线图）。
 * Pos: 看板中部核心双图之一（图 1），呈现按日分模型堆叠消耗柱状图与今日单次节点调用增量折线，头部为统一响应式布局（移动端双行 grid、桌面端单行 flex，Token / 费用以显式双段切换呈现）（src/components/DailyUsageCard.tsx）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { memo, useEffect, useId, useMemo, useState } from "react";
import { TrendingUp } from "lucide-react";
import type {
  CallNodePoint,
  ModelUsageBreakdown,
  UsageTimeBucket,
} from "@/types/telemetry";
import {
  extractTodayCallSummary,
  formatExactNumber,
  formatTokens,
  formatUsd,
  readStoredJson,
  resolveDayMeta,
  toLocalDayKey,
  writeStoredJson,
} from "@/lib/format";
import {
  ensureDistinctColors,
  ModelCallChart,
  resolveModelStyle,
  type NodeWindowKey,
} from "@/components/ModelCallChart";
import { useContainerWidth } from "@/components/SvgChartPrimitives";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";

export { extractTodayCallSummary, resolveDayMeta, toLocalDayKey };

/** 图表时间粒度模式：按日堆叠柱状图 vs 今日单次调用节点折线 */
type TrendGranularityMode = "7d" | "today";

/** 按日堆叠柱状图度量维度：Token 或等效美元费用 */
type DailyMetricMode = "tokens" | "cost";

/** 单日内按模型家族归并后的数值项 */
interface DayFamilyPoint {
  familyKey: string; // 模型家族唯一键
  label: string; // 模型短名称
  color: string; // 专属无冲突颜色 HEX
  callCount: number; // 当日调用轮数
  totalTokens: number; // 当日总 Token
  estimatedCostUsd: number; // 当日等效美元成本
}

/** 标准化后的单日时间序列点 */
interface DailySeriesDay {
  bucketKey: string; // YYYY-MM-DD
  label: string; // MM-DD
  weekdayLabel: string; // 周几或“今日·周几”
  isToday: boolean; // 是否为本地今日
  callCount: number; // 当日总调用次数
  totalTokens: number; // 当日总 Token
  estimatedCostUsd: number; // 当日总等效成本（USD）
  byFamily: Map<string, DayFamilyPoint>; // 模型家族键 -> 当日聚合值
}

/** 周期内模型家族元数据 */
interface ModelFamilyMeta {
  familyKey: string; // 模型家族唯一键
  label: string; // 模型展示名
  color: string; // 唯一颜色 HEX
  periodTokens: number; // 周期累计 Token
  periodCostUsd: number; // 周期累计美元成本
}

/** DailyUsageCard 组件入参 */
export interface DailyUsageCardProps {
  dailyTrend: UsageTimeBucket[]; // 按日期升序排列的日趋势桶数组
  callTimeline: CallNodePoint[]; // 按时间升序排列的单次调用节点数组
  byModel: ModelUsageBreakdown[]; // 当前周期按模型汇总列表
  windowKey: NodeWindowKey; // 单次节点窗口档位（与右侧曲线联动）
  onWindowKeyChange: (key: NodeWindowKey) => void; // 窗口切换回调
  granularity?: TrendGranularityMode; // 可选：外部共享的「按日 / 今日」联动状态
  manualGranularity?: boolean; // 可选：外部已手动切换粒度标记
  onGranularityChange?: (mode: TrendGranularityMode) => void; // 可选：联动切换回调
  selectedDay?: string; // 可选：当前选中的按日筛选键（YYYY-MM-DD）
  onSelectDay?: (dayKey: string) => void; // 可选：点击历史日柱体切换当日主会话筛选
  hoveredSeq: number | null; // 跨图同步悬停节点序号
  onHoverSeq: (seq: number | null) => void; // 悬停节点变更回调
  onSelectConversationId: (conversationId: string) => void; // 点击单次节点打开会话详情
}

const CHART_HEIGHT = 196; // 与右侧缓存命中率卡片保持统一高度（像素）
const PAD_LEFT = 50; // 左侧纵轴刻度留白
const PAD_RIGHT = 14; // 右侧留白
const PAD_TOP = 24; // 顶部柱顶数字标签留白
const PAD_BOTTOM = 24; // 底部日期横轴留白

/**
 * 职责：构造仅顶部带圆角、底部齐平坐标轴的柱体 SVG 路径（用于堆叠柱体统一圆角裁剪）。
 * 参数：x, y, w, h, r — 矩形左上角坐标、宽高与顶部圆角半径。
 * 返回值：SVG path d 字符串。
 */
function buildTopRoundedRectPath(
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): string {
  const safeH = Math.max(0, h);
  const cr = Math.min(r, w / 2, safeH);
  const bottom = y + safeH;
  return [
    `M ${x.toFixed(1)},${(y + cr).toFixed(1)}`,
    `Q ${x.toFixed(1)},${y.toFixed(1)} ${(x + cr).toFixed(1)},${y.toFixed(1)}`,
    `L ${(x + w - cr).toFixed(1)},${y.toFixed(1)}`,
    `Q ${(x + w).toFixed(1)},${y.toFixed(1)} ${(x + w).toFixed(1)},${(y + cr).toFixed(1)}`,
    `L ${(x + w).toFixed(1)},${bottom.toFixed(1)}`,
    `L ${x.toFixed(1)},${bottom.toFixed(1)}`,
    "Z",
  ].join(" ");
}

/**
 * 职责：渲染合并后的趋势主图卡片——「按日」模式采用 OpenRouter / Anthropic Console 风格的堆叠圆角柱状图并支持 Token/费用一键切换，「今日」模式呈现当日单次调用节点增量曲线。
 * 思路：1) 用清晰的堆叠圆角柱状图代替容易互相遮挡的实线+虚线双轴面条图，柱顶直出当日总计值，3~14 天均有极佳阅读节奏；
 *      2) 顶栏提供紧凑的「按日 | 今日」分段切换与单个 28x28 极简 $ 图标按钮切换 Token/费用度量（悬浮提示当前模式），配合扁平内联模型图例（无冲突配色，点击可显隐模型）；
 *      3) 悬停柱列点亮柔和底轨并聚焦该日，浮窗同步展示 Token 与等效美元拆解。
 * 参数：props — dailyTrend、callTimeline、byModel 及跨图联动状态。
 * 返回值：与右侧缓存命中率卡片等高对齐的趋势图表卡片。
 */
export const DailyUsageCard = memo(function DailyUsageCard({
  dailyTrend,
  callTimeline,
  byModel,
  windowKey,
  onWindowKeyChange,
  granularity: controlledGranularity,
  manualGranularity: controlledManual,
  onGranularityChange,
  selectedDay = "",
  onSelectDay,
  hoveredSeq,
  onHoverSeq,
  onSelectConversationId,
}: DailyUsageCardProps) {
  const clipPrefix = useId().replace(/:/g, "");
  const [innerGranularity, setInnerGranularity] = useState<TrendGranularityMode>(() =>
    readStoredJson<string>("agy_chart_daily_granularity_v1", "7d") === "today" ? "today" : "7d"
  );
  const [innerManual, setInnerManual] = useState(false);
  const granularity = controlledGranularity ?? innerGranularity;
  const manualGranularity = controlledManual ?? innerManual;
  const isSingleTodayOnly = useMemo(() => {
    const active = dailyTrend.filter((b) => b.totalTokens > 0 || b.callCount > 0);
    return active.length === 1 && active[0].bucketKey === toLocalDayKey(new Date());
  }, [dailyTrend]);
  const effectiveGranularity: TrendGranularityMode =
    !manualGranularity && isSingleTodayOnly ? "today" : granularity;
  const [metric, setMetric] = useState<DailyMetricMode>(() =>
    readStoredJson<string>("agy_chart_daily_metric_v2", "tokens") === "cost" ? "cost" : "tokens"
  );
  const [hiddenFamilies, setHiddenFamilies] = useState<Set<string>>(
    () => new Set(readStoredJson<string[]>("agy_chart_hidden_daily_usage_v1", []))
  );
  const [hoveredDayIdx, setHoveredDayIdx] = useState<number | null>(null);
  const [touchPinnedDay, setTouchPinnedDay] = useState(false);
  const { containerRef, wrapRef, svgWidth } = useContainerWidth(effectiveGranularity === "7d", 560);

  useEffect(() => {
    writeStoredJson("agy_chart_daily_metric_v2", metric);
  }, [metric]);

  useEffect(() => {
    writeStoredJson("agy_chart_hidden_daily_usage_v1", [...hiddenFamilies]);
  }, [hiddenFamilies]);

  const toggleFamily = (familyKey: string) => {
    setHiddenFamilies((prev) => {
      const next = new Set(prev);
      if (next.has(familyKey)) next.delete(familyKey);
      else next.add(familyKey);
      return next;
    });
  };

  useEffect(() => {
    if (hoveredDayIdx === null) return;
    const onOutside = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setHoveredDayIdx(null);
        setTouchPinnedDay(false);
      }
    };
    document.addEventListener("pointerdown", onOutside);
    return () => document.removeEventListener("pointerdown", onOutside);
  }, [hoveredDayIdx, wrapRef]);

  // 1.1. 「今日」模式筛选自然今日节点
  const { todayNodes, todayByModel, todayTotalCalls } = useMemo(
    () =>
      effectiveGranularity === "today"
        ? extractTodayCallSummary(callTimeline, byModel, dailyTrend)
        : { todayNodes: [], todayByModel: [], todayTotalCalls: 0 },
    [effectiveGranularity, callTimeline, byModel, dailyTrend]
  );

  // 1.2. 整理「按日」分模型数据并分配无冲突色值
  const { days, families, avgTokens, avgCost } = useMemo(() => {
    const todayKey = toLocalDayKey(new Date());
    const familyMap = new Map<string, ModelFamilyMeta>();
    let sumTokens = 0;
    let sumCost = 0;

    const rawDays: DailySeriesDay[] = dailyTrend
      .filter((b) => b.totalTokens > 0 || b.callCount > 0)
      .sort((a, b) => a.bucketKey.localeCompare(b.bucketKey))
      .map((b) => {
        const { weekdayLabel, isToday } = resolveDayMeta(b.bucketKey, todayKey);
        const byFamily = new Map<string, DayFamilyPoint>();

        (b.models ?? []).forEach((m, idx) => {
          const style = resolveModelStyle(m.modelName, idx);
          const cur = byFamily.get(style.familyKey);
          if (cur) {
            cur.callCount += m.callCount;
            cur.totalTokens += m.totalTokens;
            cur.estimatedCostUsd += m.estimatedCostUsd;
          } else {
            byFamily.set(style.familyKey, {
              familyKey: style.familyKey,
              label: style.shortLabel,
              color: style.color,
              callCount: m.callCount,
              totalTokens: m.totalTokens,
              estimatedCostUsd: m.estimatedCostUsd,
            });
          }

          const gFam = familyMap.get(style.familyKey);
          if (gFam) {
            gFam.periodTokens += m.totalTokens;
            gFam.periodCostUsd += m.estimatedCostUsd;
          } else {
            familyMap.set(style.familyKey, {
              familyKey: style.familyKey,
              label: style.shortLabel,
              color: style.color,
              periodTokens: m.totalTokens,
              periodCostUsd: m.estimatedCostUsd,
            });
          }
        });

        sumTokens += b.totalTokens;
        sumCost += b.estimatedCostUsd;

        return {
          bucketKey: b.bucketKey,
          label: b.label,
          weekdayLabel,
          isToday,
          callCount: b.callCount,
          totalTokens: b.totalTokens,
          estimatedCostUsd: b.estimatedCostUsd,
          byFamily,
        };
      });

    const sortedFamilies = ensureDistinctColors(
      [...familyMap.values()].sort(
        (a, b) => b.periodCostUsd - a.periodCostUsd || b.periodTokens - a.periodTokens
      )
    );
    const colorByKey = new Map(sortedFamilies.map((f) => [f.familyKey, f.color]));
    for (const d of rawDays) {
      for (const fp of d.byFamily.values()) {
        const resolved = colorByKey.get(fp.familyKey);
        if (resolved) fp.color = resolved;
      }
    }

    const activeCount = Math.max(1, rawDays.length);
    return {
      days: rawDays,
      families: sortedFamilies,
      avgTokens: sumTokens / activeCount,
      avgCost: sumCost / activeCount,
    };
  }, [dailyTrend]);

  // 1.3. 粒度切换器（仅含今日单活跃日时默认展示「今日」，用户手动点击后锁定本次视图偏好）
  const granularityTabs = (
    <Tabs
      value={effectiveGranularity}
      onValueChange={(v) => {
        const next = v as TrendGranularityMode;
        if (onGranularityChange) {
          onGranularityChange(next);
        } else {
          setInnerManual(true);
          setInnerGranularity(next);
          writeStoredJson("agy_chart_daily_granularity_v1", next);
        }
      }}
      aria-label="趋势时间范围切换"
    >
      <TabsList className="!h-7 rounded-lg p-0.5">
        <TabsTrigger value="7d" className="h-6 rounded-md px-2 py-0 text-[11px] sm:px-2.5">
          按日
        </TabsTrigger>
        <TabsTrigger value="today" className="h-6 rounded-md px-2 py-0 text-[11px] sm:px-2.5">
          今日
        </TabsTrigger>
      </TabsList>
    </Tabs>
  );

  // 2.1. 「今日」模式：单次节点调用增量折线图
  if (effectiveGranularity === "today") {
    return (
      <ModelCallChart
        variant="tokens"
        titleOverride="今日消耗"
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

  // 2.2. 「按日」模式：OpenRouter / Anthropic 风格堆叠圆角柱状图
  const visibleFamilies = families.filter((fam) => !hiddenFamilies.has(fam.familyKey));
  const isCost = metric === "cost";
  const formatVal = (v: number) => (isCost ? formatUsd(v) : formatTokens(v));

  const dayColumns = days.map((d) => {
    const segments: Array<{
      familyKey: string;
      label: string;
      color: string;
      val: number;
    }> = [];
    let visibleTotal = 0;
    for (const fam of visibleFamilies) {
      const fp = d.byFamily.get(fam.familyKey);
      const val = fp ? (isCost ? fp.estimatedCostUsd : fp.totalTokens) : 0;
      if (val > 0) {
        segments.push({ familyKey: fam.familyKey, label: fam.label, color: fam.color, val });
        visibleTotal += val;
      }
    }
    return { day: d, segments, visibleTotal };
  });

  const rawMax = Math.max(0, ...dayColumns.map((c) => c.visibleTotal));
  const niceMax = rawMax > 0 ? rawMax * 1.12 : 1;

  const plotW = Math.max(100, svgWidth - PAD_LEFT - PAD_RIGHT);
  const plotH = CHART_HEIGHT - PAD_TOP - PAD_BOTTOM;
  const baseLineY = PAD_TOP + plotH;
  const slotW = days.length > 0 ? plotW / days.length : plotW;
  const barW = Math.min(44, Math.max(18, Math.floor(slotW * 0.44)));
  const backdropW = Math.min(slotW - 6, barW + 22);

  const toSlotCenterX = (i: number): number => PAD_LEFT + slotW * (i + 0.5);
  const toBarHeight = (val: number): number => Math.max(0, (val / niceMax) * plotH);

  const hoveredCol =
    hoveredDayIdx !== null && hoveredDayIdx >= 0 && hoveredDayIdx < dayColumns.length
      ? dayColumns[hoveredDayIdx]
      : null;
  const hoveredDay = hoveredCol?.day ?? null;
  const activeX = hoveredDayIdx !== null ? toSlotCenterX(hoveredDayIdx) : 0;

  return (
    <Card className="min-w-0 gap-2.5 py-3.5 sm:py-4">
      <CardHeader className="space-y-2 px-4 pb-0 sm:px-5">
        <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1.5 sm:flex sm:flex-wrap sm:items-center sm:gap-2">
          <div className="order-1 flex min-w-0 items-center gap-1.5">
            <TrendingUp className="size-3.5 shrink-0 text-[var(--theme-text-muted)]" />
            <CardTitle className="truncate text-[13.5px] font-semibold tracking-tight text-[var(--theme-text)]">
              每日消耗趋势
            </CardTitle>
          </div>
          <div className="order-2 flex items-center gap-1.5 justify-self-end sm:order-3 sm:ml-auto">
            <div
              role="group"
              aria-label="按日图表度量切换"
              className="inline-flex h-7 shrink-0 items-center rounded-lg border border-[var(--theme-border)] bg-[var(--theme-surface-muted)] p-0.5 text-[11px]"
            >
              <button
                type="button"
                onClick={() => setMetric("tokens")}
                aria-pressed={!isCost}
                className={`h-6 cursor-pointer rounded-md px-2 font-medium transition-colors ${
                  !isCost
                    ? "border border-[var(--theme-accent-border)] bg-[var(--theme-accent-soft)] text-[var(--theme-accent-ink)] shadow-2xs"
                    : "border border-transparent text-[var(--theme-text-muted)] hover:text-[var(--theme-text)]"
                }`}
              >
                Token
              </button>
              <button
                type="button"
                onClick={() => setMetric("cost")}
                aria-pressed={isCost}
                className={`h-6 cursor-pointer rounded-md px-2 font-medium transition-colors ${
                  isCost
                    ? "border border-amber-500/45 bg-amber-500/12 text-amber-700 shadow-2xs dark:text-amber-300"
                    : "border border-transparent text-[var(--theme-text-muted)] hover:text-[var(--theme-text)]"
                }`}
              >
                费用
              </button>
            </div>
            {granularityTabs}
          </div>
          <div className="order-3 col-span-2 truncate font-mono text-[11px] text-[var(--theme-text-muted)] tabular-nums sm:order-2 sm:col-span-1">
            {days.length} 活跃日 · 日均 {formatTokens(avgTokens)} · {formatUsd(avgCost)}
          </div>
        </div>

        {/* 扁平内联模型图例（对标 OpenRouter / Vercel，零厚重胶囊边框） */}
        {families.length > 0 && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px]">
            {families.map((fam) => {
              const isVisible = !hiddenFamilies.has(fam.familyKey);
              return (
                <button
                  key={fam.familyKey}
                  type="button"
                  onClick={() => toggleFamily(fam.familyKey)}
                  aria-pressed={isVisible}
                  title={`点击显示/隐藏 ${fam.label}`}
                  className={`inline-flex cursor-pointer items-center gap-1.5 py-1 tabular-nums transition-opacity sm:py-0.5 ${
                    isVisible
                      ? "text-[var(--theme-text-secondary)] hover:text-[var(--theme-text)]"
                      : "text-[var(--theme-text-muted)] line-through opacity-40 hover:opacity-70"
                  }`}
                >
                  <span
                    className="size-2 shrink-0 rounded-full"
                    style={{ backgroundColor: fam.color }}
                  />
                  <span className="font-medium">{fam.label}</span>
                  <span className="font-mono text-[10px] text-[var(--theme-text-muted)]">
                    {isCost ? formatUsd(fam.periodCostUsd) : formatTokens(fam.periodTokens)}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </CardHeader>

      <CardContent className="px-5">
        {days.length === 0 ? (
          <div className="flex h-[196px] items-center justify-center rounded-xl border border-dashed border-[var(--theme-border)] text-xs text-[var(--theme-text-muted)]">
            当前周期暂无按日消耗记录
          </div>
        ) : (
          <div ref={containerRef} className="relative w-full select-none">
            <svg
              width={svgWidth}
              height={CHART_HEIGHT}
              viewBox={`0 0 ${svgWidth} ${CHART_HEIGHT}`}
              role="img"
              aria-label="所选周期按日分模型堆叠消耗柱状图"
              className="block w-full max-w-full overflow-hidden"
              onMouseLeave={() => setHoveredDayIdx(null)}
            >
              <defs>
                {dayColumns.map((col, idx) => {
                  const totalH = toBarHeight(col.visibleTotal);
                  const barX = toSlotCenterX(idx) - barW / 2;
                  const topY = baseLineY - totalH;
                  return (
                    <clipPath key={`clip-${col.day.bucketKey}`} id={`${clipPrefix}-bar-${idx}`}>
                      <path d={buildTopRoundedRectPath(barX, topY, barW, totalH, 5)} />
                    </clipPath>
                  );
                })}
              </defs>

              {/* 极简三档水平参考线与左侧单轴刻度 */}
              {[0, 0.5, 1].map((ratio) => {
                const tickVal = niceMax * ratio;
                const y = PAD_TOP + plotH * (1 - ratio);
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
                    <text
                      x={PAD_LEFT - 8}
                      y={y + 3.5}
                      textAnchor="end"
                      fill="var(--theme-chart-axis)"
                      className="font-mono text-[10px]"
                    >
                      {ratio === 0 ? (isCost ? "$0" : "0") : formatVal(tickVal)}
                    </text>
                  </g>
                );
              })}

              {/* 堆叠圆角柱列 + 悬停/选中聚焦底轨 + 柱顶数值直出 */}
              {dayColumns.map((col, idx) => {
                const cx = toSlotCenterX(idx);
                const barX = cx - barW / 2;
                const isHovered = hoveredDayIdx === idx;
                const isSelected = Boolean(selectedDay && col.day.bucketKey === selectedDay);
                const dimmed = (hoveredDayIdx !== null && !isHovered && !isSelected) || (hoveredDayIdx === null && Boolean(selectedDay) && !isSelected);
                const totalH = toBarHeight(col.visibleTotal);
                const topY = baseLineY - totalH;

                let cursorY = baseLineY;
                const rects = col.segments.map((seg, sIdx) => {
                  const rawSegH = toBarHeight(seg.val);
                  const gap = sIdx > 0 && rawSegH > 3 ? 1.5 : 0;
                  const segH = Math.max(1.5, rawSegH - gap);
                  cursorY -= rawSegH;
                  return {
                    ...seg,
                    y: cursorY + (rawSegH - segH),
                    h: segH,
                  };
                });

                return (
                  <g
                    key={col.day.bucketKey}
                    style={{
                      opacity: dimmed ? 0.52 : 1,
                      transition: "opacity 140ms ease",
                    }}
                  >
                    {/* 悬停或选中高亮柔和底轨 */}
                    {(isHovered || isSelected) && (
                      <rect
                        x={cx - backdropW / 2}
                        y={PAD_TOP - 4}
                        width={backdropW}
                        height={plotH + 4}
                        rx={8}
                        fill={isSelected ? "var(--theme-accent-soft)" : "var(--theme-surface-elevated)"}
                        fillOpacity={isSelected ? 0.9 : 0.85}
                        stroke={isSelected ? "var(--theme-accent-border)" : "none"}
                        strokeWidth={isSelected ? 1 : 0}
                      />
                    )}

                    {/* 统一圆角裁剪的堆叠模型色段 */}
                    {totalH > 0 && (
                      <g clipPath={`url(#${clipPrefix}-bar-${idx})`}>
                        {rects.map((seg) => (
                          <rect
                            key={`${col.day.bucketKey}-${seg.familyKey}`}
                            x={barX}
                            y={seg.y}
                            width={barW}
                            height={seg.h}
                            fill={seg.color}
                          />
                        ))}
                      </g>
                    )}

                    {/* 柱顶当日合计值标签 */}
                    {col.visibleTotal > 0 && (days.length <= 10 || isHovered || isSelected) && (
                      <text
                        x={cx}
                        y={Math.max(11, topY - 7)}
                        textAnchor="middle"
                        fill={
                          isHovered || isSelected || col.day.isToday
                            ? "var(--theme-text)"
                            : "var(--theme-text-muted)"
                        }
                        className={`font-mono text-[10px] tabular-nums ${
                          isHovered || isSelected || col.day.isToday ? "font-semibold" : "font-medium"
                        }`}
                      >
                        {formatVal(col.visibleTotal)}
                      </text>
                    )}

                    {/* 底部日期刻度 */}
                    <text
                      x={cx}
                      y={CHART_HEIGHT - 5}
                      textAnchor="middle"
                      fill={
                        isSelected
                          ? "var(--theme-accent-ink)"
                          : col.day.isToday || isHovered
                            ? "var(--theme-text)"
                            : "var(--theme-chart-axis)"
                      }
                      className={`font-mono text-[10px] ${
                        col.day.isToday || isHovered || isSelected ? "font-semibold" : ""
                      }`}
                    >
                      {col.day.isToday ? "今日" : col.day.label}
                    </text>

                    {/* 全列透明交互热区（支持桌面悬停与移动端触摸点选查看/反筛当日会话） */}
                    <rect
                      x={PAD_LEFT + idx * slotW}
                      y={0}
                      width={slotW}
                      height={CHART_HEIGHT}
                      fill="transparent"
                      className={col.day.isToday || onSelectDay ? "cursor-pointer" : "cursor-crosshair"}
                      onMouseEnter={() => { setTouchPinnedDay(false); setHoveredDayIdx(idx); }}
                      onPointerDown={(e) => {
                        if (e.pointerType !== "mouse") {
                          setTouchPinnedDay(true);
                          setHoveredDayIdx((prev) => (prev === idx ? null : idx));
                        }
                      }}
                      onClick={(e) => {
                        if (touchPinnedDay) return;
                        const allowAct = (e.detail > 0 || hoveredDayIdx === idx) && window.matchMedia("(pointer: fine)").matches;
                        if (!allowAct) return;
                        if (col.day.isToday) {
                          if (onGranularityChange) {
                            onGranularityChange("today");
                          } else {
                            setInnerManual(true);
                            setInnerGranularity("today");
                            writeStoredJson("agy_chart_daily_granularity_v1", "today");
                          }
                        } else if (onSelectDay) {
                          onSelectDay(isSelected ? "" : col.day.bucketKey);
                        }
                      }}
                    />
                  </g>
                );
              })}
            </svg>

            {/* 悬停精致浮窗 */}
            {hoveredDay && (
              <div
                style={{
                  left:
                    activeX > svgWidth * 0.55
                      ? `${Math.max(8, activeX - 256)}px`
                      : `${Math.min(Math.max(4, svgWidth - 256), activeX + 14)}px`,
                  top: "4px",
                }}
                onPointerDown={(e) => e.stopPropagation()}
                className={`theme-popover-surface absolute z-20 w-[248px] rounded-xl border p-3 text-[11px] ${
                  touchPinnedDay ? "pointer-events-auto" : "pointer-events-none"
                }`}
              >
                <div className="flex items-center justify-between gap-2 border-b border-[var(--theme-border)] pb-1.5">
                  <span className="font-semibold text-[var(--theme-text)] tabular-nums">
                    {hoveredDay.bucketKey} ({hoveredDay.weekdayLabel})
                  </span>
                  <span className="font-mono text-[10px] text-[var(--theme-text-muted)]">
                    {formatExactNumber(hoveredDay.callCount)} 轮
                  </span>
                </div>
                <div className="mt-2 flex items-center justify-between font-medium text-[var(--theme-text-secondary)] tabular-nums">
                  <span>当日合计</span>
                  <span className="font-mono">
                    <strong className="text-[var(--theme-text)]">
                      {formatTokens(hoveredDay.totalTokens)}
                    </strong>
                    {" · "}
                    <strong className="text-amber-600 dark:text-amber-400">
                      {formatUsd(hoveredDay.estimatedCostUsd)}
                    </strong>
                  </span>
                </div>
                <div className="mt-1.5 space-y-1 border-t border-[var(--theme-border)] pt-1.5 tabular-nums">
                  {families.map((fam) => {
                    const fp = hoveredDay.byFamily.get(fam.familyKey);
                    if (!fp || (fp.totalTokens <= 0 && fp.estimatedCostUsd <= 0)) return null;
                    return (
                      <div
                        key={fam.familyKey}
                        className="flex items-center justify-between gap-2 text-[10.5px]"
                      >
                        <span className="inline-flex min-w-0 items-center gap-1.5 truncate text-[var(--theme-text-secondary)]">
                          <span
                            className="size-1.5 shrink-0 rounded-full"
                            style={{ backgroundColor: fam.color }}
                          />
                          <span className="truncate">{fam.label}</span>
                        </span>
                        <span className="shrink-0 font-mono text-[var(--theme-text-muted)]">
                          {formatTokens(fp.totalTokens)} ·{" "}
                          <strong className="font-medium text-amber-600 dark:text-amber-400">
                            {formatUsd(fp.estimatedCostUsd)}
                          </strong>
                        </span>
                      </div>
                    );
                  })}
                </div>
                {(hoveredDay.isToday || onSelectDay) && (
                  touchPinnedDay ? (
                    <div className="mt-2 flex items-center justify-between border-t border-[var(--theme-border)] pt-1.5">
                      <button
                        type="button"
                        onClick={() => { setHoveredDayIdx(null); setTouchPinnedDay(false); }}
                        className="cursor-pointer text-[10.5px] text-[var(--theme-text-muted)]"
                      >
                        收起
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          if (hoveredDay.isToday) {
                            if (onGranularityChange) onGranularityChange("today");
                            else {
                              setInnerManual(true);
                              setInnerGranularity("today");
                              writeStoredJson("agy_chart_daily_granularity_v1", "today");
                            }
                          } else if (onSelectDay) {
                            onSelectDay(selectedDay === hoveredDay.bucketKey ? "" : hoveredDay.bucketKey);
                          }
                          setHoveredDayIdx(null);
                          setTouchPinnedDay(false);
                        }}
                        className="theme-accent-text cursor-pointer text-[10.5px] font-semibold"
                      >
                        {hoveredDay.isToday
                          ? "切入今日明细"
                          : selectedDay === hoveredDay.bucketKey
                            ? "取消日期筛选"
                            : "筛选当日主会话"}
                      </button>
                    </div>
                  ) : (
                    <div className="mt-1.5 border-t border-[var(--theme-border)] pt-1 text-[10px] text-[var(--theme-text-muted)]">
                      {hoveredDay.isToday
                        ? "点击柱体切入今日单次调用节点"
                        : selectedDay === hoveredDay.bucketKey
                          ? "再次点击取消日期筛选"
                          : "点击柱体筛选当日主会话"}
                    </div>
                  )
                )}
              </div>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
});
