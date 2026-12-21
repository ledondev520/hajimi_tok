/**
 * Input: React 钩子、CallNodePoint 类型、@/lib/callChartModel 数据建模器、@/lib/format、@/lib/cacheTtl、SvgChartPrimitives、@/components/ui 与 lucide-react 图标。
 * Output: 导出 ModelCallChart 模型调用节点折线图组件与 resolveModelStyle 模型图例样式解析器。
 * Pos: 看板中部紧凑趋势可视化层，将每次增量读取的模型推理调用渲染为可交互 Token、缓存率或 TPS 折线节点，卡片头部为统一响应式布局（移动端双行 grid、桌面端单行 flex）（src/components/ModelCallChart.tsx）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { memo, type ReactNode, useEffect, useMemo, useState } from "react";
import { Gauge, Percent, TrendingUp } from "lucide-react";
import type { CallNodePoint, ModelUsageBreakdown } from "@/types/telemetry";
import { formatCompactGap, type CallCacheKind } from "@/lib/cacheTtl";
import { buildModelCallChartData } from "@/lib/callChartModel";
import {
  calcCacheHitRate,
  formatDateTime,
  formatDurationMs,
  formatPercent,
  formatTokens,
  formatUsd,
  readStoredJson,
  writeStoredJson,
} from "@/lib/format";
import {
  CURATED_SERIES_PALETTE,
  ensureDistinctColors,
  resolveModelStyle,
  type ModelSeriesStyle,
} from "@/lib/modelStyle";
import { useContainerWidth } from "@/components/SvgChartPrimitives";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";

export { CURATED_SERIES_PALETTE, ensureDistinctColors, resolveModelStyle, type ModelSeriesStyle };

/** 展示节点窗口规模 */
export type NodeWindowKey = "60" | "150" | "all";

/** ModelCallChart 组件入参属性 */
export interface ModelCallChartProps {
  nodes: CallNodePoint[]; // 按时间升序排列的增量调用节点数组
  byModel: ModelUsageBreakdown[]; // 当前视图下按模型汇总的消耗列表
  totalCallCount: number; // 当前筛选条件下的总调用次数
  onSelectConversationId: (conversationId: string) => void; // 点击某个节点时打开对应会话详情
  variant?: "tokens" | "tps" | "cacheRate"; // 图表度量维度：tokens、tps 或 cacheRate（缓存命中率）
  windowKey?: NodeWindowKey; // 可选受控窗口档位（用于左右双图同步缩放）
  onWindowKeyChange?: (key: NodeWindowKey) => void; // 受控窗口切换回调
  hoveredSeq?: number | null; // 可选受控悬停节点序号（用于左右双图十字准星同步）
  onHoverSeq?: (seq: number | null) => void; // 受控悬停节点变更回调
  titleOverride?: string; // 可选自定义卡片标题（如“今日调用增量折线”）
  leadingTabsSlot?: ReactNode; // 可选右上角前置切换器插槽（如「近7天 | 今日」切换）
  emptyMessage?: string; // 可选空数据提示文案
}

const CHART_HEIGHT = 188; // SVG 绘图区统一优雅高度（像素）
const PAD_LEFT = 48; // 左侧 Y 轴刻度留白
const PAD_RIGHT = 14; // 右侧边缘留白
const PAD_TOP = 12; // 顶部圆点防裁切留白
const PAD_BOTTOM = 22; // 底部 X 轴日期-时间留白

const CACHE_KIND_STYLE: Record<CallCacheKind, { pillCls: string; rateCls: string; label: string }> = {
  miss: { pillCls: "bg-rose-500/12 text-rose-600 dark:text-rose-300", rateCls: "font-mono font-bold text-rose-600 dark:text-rose-400", label: "真掉缓存" },
  compacted: { pillCls: "bg-violet-500/12 text-violet-600 dark:text-violet-300", rateCls: "font-mono font-bold text-violet-600 dark:text-violet-400", label: "上下文压缩" },
  "model-switch": { pillCls: "bg-amber-500/12 text-amber-600 dark:text-amber-300", rateCls: "font-mono font-bold text-amber-600 dark:text-amber-400", label: "切换模型" },
  "cold-start": { pillCls: "bg-[var(--theme-surface-muted)] text-[var(--theme-text-muted)]", rateCls: "font-mono font-semibold text-[var(--theme-text-muted)]", label: "新会话首轮" },
  normal: { pillCls: "", rateCls: "font-mono font-bold text-emerald-600 dark:text-emerald-400", label: "" },
};

const TTL_FOOTER_STYLE = {
  expired: { cls: "font-semibold text-rose-600 dark:text-rose-400", label: "TTL 失效" },
  "short-miss": { cls: "font-semibold text-rose-600 dark:text-rose-400", label: "短间隔失效" },
  kept: { cls: "font-medium text-emerald-600 dark:text-emerald-400", label: "缓存保活" },
  compacted: { cls: "font-medium text-violet-600 dark:text-violet-400", label: "上下文压缩" },
  "model-switch": { cls: "font-medium text-amber-600 dark:text-amber-400", label: "切换模型" },
  normal: { cls: "text-[var(--theme-text-muted)]", label: "连续调用" },
} as const;

/**
 * 职责：渲染高信息密度的模型调用增量节点曲线图。
 * 思路：1) 通过 useContainerWidth（callback ref + ResizeObserver）实时获取容器像素宽度避免条件挂载漏绑与 SVG 溢出；2) 同模型仅在跨越长空窗或大段异模型区间时断线，避免并行混跑被切碎，多系列并存时关闭重叠面积填充并移除孤立点垂地虚线；3) 支持悬停十字准星透视与点击节点打开会话详情。
 * 参数：props — 调用节点序列、总调用次数与点击会话回调。
 * 返回值：shadcn Card 包裹的可交互曲线图组件。
 */
export const ModelCallChart = memo(function ModelCallChart({
  nodes,
  byModel,
  totalCallCount,
  onSelectConversationId,
  variant = "tokens",
  windowKey: controlledWindow,
  onWindowKeyChange,
  hoveredSeq,
  onHoverSeq,
  titleOverride,
  leadingTabsSlot,
  emptyMessage,
}: ModelCallChartProps) {
  // 0. 节点窗口、容器像素宽度与当前悬停节点索引状态
  const isTps = variant === "tps"; // 是否为单次节点 TPS 速率模式
  const isCacheRate = variant === "cacheRate"; // 是否为单次节点缓存命中率模式
  const [innerWindowKey, setInnerWindowKey] = useState<NodeWindowKey>("60"); // 非受控默认窗口
  const windowKey = controlledWindow ?? innerWindowKey;
  const setWindowKey = (k: NodeWindowKey) => {
    setInnerWindowKey(k);
    onWindowKeyChange?.(k);
  };
  const storageKey = `agy_chart_hidden_nodes_${variant}_v1`;
  const { containerRef, wrapRef, svgWidth } = useContainerWidth(true, 560); // 回调 Ref 实测像素宽度（支持空态切有数据自动重绑）
  const [innerHoveredIdx, setInnerHoveredIdx] = useState<number | null>(null); // 非受控悬停下标
  const [touchPinned, setTouchPinned] = useState(false); // 移动端触摸定格浮窗态
  const [hiddenFamilies, setHiddenFamilies] = useState<Set<string>>(
    () => new Set(readStoredJson<string[]>(storageKey, []))
  ); // 持久化的图例隐藏模型家族键集合

  useEffect(() => {
    writeStoredJson(storageKey, [...hiddenFamilies]);
  }, [storageKey, hiddenFamilies]);

  useEffect(() => {
    if (!touchPinned) return;
    const onOutside = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setTouchPinned(false);
        setInnerHoveredIdx(null);
        onHoverSeq?.(null);
      }
    };
    document.addEventListener("pointerdown", onOutside);
    return () => document.removeEventListener("pointerdown", onOutside);
  }, [touchPinned, wrapRef, onHoverSeq]);

  const toggleFamily = (familyKey: string) => {
    setHiddenFamilies((prev) => {
      const next = new Set(prev);
      if (next.has(familyKey)) next.delete(familyKey);
      else next.add(familyKey);
      return next;
    });
  };

  // 1.1. 根据窗口档位截取尾部最近 N 个增量节点
  const visibleNodes = useMemo(() => {
    if (windowKey === "all") return nodes;
    const limit = windowKey === "60" ? 60 : 150;
    return nodes.slice(-limit);
  }, [nodes, windowKey]);

  // 1.2. 委托纯函数模块构建多模型防撞色图例、节点坐标、断线路径与统计摘要
  const chartData = useMemo(
    () =>
      buildModelCallChartData({
        allNodes: nodes,
        visibleNodes,
        byModel,
        isTps,
        isCacheRate,
        hiddenFamilies,
        svgWidth,
        chartHeight: CHART_HEIGHT,
        padLeft: PAD_LEFT,
        padRight: PAD_RIGHT,
        padTop: PAD_TOP,
        padBottom: PAD_BOTTOM,
      }),
    [nodes, visibleNodes, byModel, isTps, isCacheRate, hiddenFamilies, svgWidth]
  );

  const seqToIdx = useMemo(() => {
    const m = new Map<number, number>();
    for (let i = 0; i < chartData.plotted.length; i++) m.set(chartData.plotted[i].node.seq, i);
    return m;
  }, [chartData.plotted]);

  const hoveredIdx = useMemo(() => {
    if (hoveredSeq !== undefined) {
      if (hoveredSeq === null) return null;
      return seqToIdx.get(hoveredSeq) ?? null;
    }
    return innerHoveredIdx;
  }, [hoveredSeq, innerHoveredIdx, seqToIdx]);

  const updateHoverIdx = (idx: number | null) => {
    if (hoveredSeq === undefined) setInnerHoveredIdx(idx);
    if (onHoverSeq) {
      onHoverSeq(idx !== null && chartData.plotted[idx] ? chartData.plotted[idx].node.seq : null);
    }
  };

  const activePoint =
    hoveredIdx !== null && hoveredIdx >= 0 && hoveredIdx < chartData.plotted.length
      ? chartData.plotted[hoveredIdx]
      : null;

  const isSparse = visibleNodes.length <= 28;

  return (
    <Card className="h-full min-w-0 gap-2.5 py-3.5 sm:py-4">
      <CardHeader className="space-y-2 px-4 pb-0 sm:px-5">
        <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-2 sm:flex sm:flex-wrap sm:items-center sm:gap-2">
          <div className="order-1 flex min-w-0 items-center gap-1.5">
            {isCacheRate ? (
              <Percent className="size-3.5 shrink-0 text-[var(--theme-text-muted)]" />
            ) : isTps ? (
              <Gauge className="size-3.5 shrink-0 text-[var(--theme-text-muted)]" />
            ) : (
              <TrendingUp className="size-3.5 shrink-0 text-[var(--theme-text-muted)]" />
            )}
            <CardTitle className="truncate text-[13.5px] font-semibold tracking-tight text-[var(--theme-text)]">
              {titleOverride ??
                (isCacheRate ? "单次缓存率" : isTps ? "生成速率 TPS" : "单次消耗")}
            </CardTitle>
          </div>

          <div
            className={
              leadingTabsSlot
                ? "order-3 flex min-w-0 flex-wrap items-center gap-1.5 sm:order-2"
                : "order-3 col-span-2 flex min-w-0 flex-wrap items-center gap-2 sm:order-2 sm:col-span-1"
            }
          >
            <span className="font-mono text-[11px] text-[var(--theme-text-muted)] tabular-nums">
              {visibleNodes.length === totalCallCount
                ? `${totalCallCount} 次`
                : `${visibleNodes.length} / ${totalCallCount}`}
            </span>
            {isTps && chartData.windowAvgTps > 0 && (
              <span className="inline-flex items-center gap-2 border-l border-[var(--theme-border)] pl-2 font-mono text-[11px] text-[var(--theme-text-muted)] tabular-nums">
                <span>
                  均 <strong className="font-medium text-[var(--theme-text-secondary)]">{chartData.windowAvgTps.toFixed(1)}/s</strong>
                </span>
                <span>
                  峰 <strong className="font-medium text-[var(--theme-text-secondary)]">{Math.round(chartData.windowPeakTps)}/s</strong>
                </span>
              </span>
            )}
            {isCacheRate && chartData.realMissCount > 0 && (
              <Badge
                variant="outline"
                title="老会话非首轮且非压缩的真实缓存失效次数"
                className="h-5 rounded-md border-rose-500/35 bg-rose-500/10 px-1.5 font-mono text-[10px] text-rose-600 tabular-nums dark:text-rose-300"
              >
                掉 {chartData.realMissCount} 次
              </Badge>
            )}
          </div>

          <div
            className={
              leadingTabsSlot
                ? "order-4 justify-self-end sm:order-3 sm:ml-auto"
                : "order-2 justify-self-end sm:order-3 sm:ml-auto"
            }
          >
            <Tabs
              value={windowKey}
              onValueChange={(v) => setWindowKey(v as NodeWindowKey)}
              aria-label="调用节点数量范围"
            >
              <TabsList className="!h-7 rounded-lg p-0.5">
                <TabsTrigger value="60" className="h-6 rounded-md px-2 py-0 text-[11px]">60</TabsTrigger>
                <TabsTrigger value="150" className="h-6 rounded-md px-2 py-0 text-[11px]">150</TabsTrigger>
                <TabsTrigger value="all" className="h-6 rounded-md px-2 py-0 text-[11px]">全部</TabsTrigger>
              </TabsList>
            </Tabs>
          </div>

          {leadingTabsSlot && (
            <div className="order-2 justify-self-end sm:order-4">{leadingTabsSlot}</div>
          )}
        </div>

        {/* 第二行：Vercel / OpenRouter 风格扁平内联图例（告别繁杂灰底胶囊堆砌） */}
        {chartData.legend.length > 0 && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11.5px]">
            {chartData.legend.map((s) => {
              const isVisible = !hiddenFamilies.has(s.familyKey);
              return (
                <button
                  key={s.familyKey}
                  type="button"
                  onClick={() => toggleFamily(s.familyKey)}
                  aria-pressed={isVisible}
                  title={`点击显示/隐藏 ${s.shortLabel}`}
                  className={`inline-flex cursor-pointer items-center gap-1.5 rounded-md px-1 py-1 font-medium tabular-nums transition-all hover:bg-[var(--theme-surface-elevated)] sm:py-0.5 ${
                    isVisible
                      ? "text-[var(--theme-text-secondary)]"
                      : "text-[var(--theme-text-muted)] line-through opacity-35 hover:opacity-70"
                  }`}
                >
                  <span style={{ backgroundColor: s.color }} className="inline-block size-2 shrink-0 rounded-full" />
                  <span>{s.shortLabel}</span>
                  {isCacheRate ? (
                    s.avgCacheHitRate !== undefined && (
                      <span className="font-mono text-[10.5px] font-normal text-[var(--theme-text-muted)]">
                        {formatPercent(s.avgCacheHitRate)}
                      </span>
                    )
                  ) : isTps ? (
                    s.avgTps > 0 && (
                      <span className="font-mono text-[10.5px] font-normal text-[var(--theme-text-muted)]">
                        {s.avgTps.toFixed(1)}/s
                      </span>
                    )
                  ) : (
                    s.poolTokens > 0 && (
                      <span className="font-mono text-[10.5px] font-normal text-[var(--theme-text-muted)]">
                        {`${formatTokens(s.poolTokens)}${(s.poolCostUsd ?? 0) > 0 ? ` · ${formatUsd(s.poolCostUsd!)}` : ""}`}
                      </span>
                    )
                  )}
                </button>
              );
            })}
          </div>
        )}
      </CardHeader>

      <CardContent className="px-5">
        {chartData.plotted.length === 0 ? (
          <div className="flex h-[188px] items-center justify-center rounded-xl border border-dashed border-[var(--theme-border)] text-xs text-[var(--theme-text-muted)]">
            {emptyMessage ?? "暂无数据"}
          </div>
        ) : (
          <div
            ref={containerRef}
            className="relative w-full touch-pan-y select-none"
            onPointerMove={(e) => {
              if (e.pointerType === "touch" && e.buttons === 0) return;
              const rect = e.currentTarget.getBoundingClientRect();
              const relX = e.clientX - rect.left - PAD_LEFT;
              if (chartData.plotted.length === 1) {
                updateHoverIdx(0);
                return;
              }
              const ratio = Math.max(0, Math.min(1, relX / chartData.plotW));
              updateHoverIdx(Math.round(ratio * (chartData.plotted.length - 1)));
            }}
            onPointerDown={(e) => {
              if (e.pointerType === "mouse") return;
              const rect = e.currentTarget.getBoundingClientRect();
              const relX = e.clientX - rect.left - PAD_LEFT;
              const idx =
                chartData.plotted.length === 1
                  ? 0
                  : Math.round(
                      Math.max(0, Math.min(1, relX / chartData.plotW)) *
                        (chartData.plotted.length - 1)
                    );
              setTouchPinned(true);
              updateHoverIdx(idx);
            }}
            onPointerLeave={(e) => {
              if (e.pointerType === "mouse") {
                setTouchPinned(false);
                updateHoverIdx(null);
              }
            }}
            onClick={() => {
              if (!touchPinned && activePoint) {
                onSelectConversationId(activePoint.node.conversationId);
              }
            }}
          >
            <svg
              width={svgWidth}
              height={CHART_HEIGHT}
              viewBox={`0 0 ${svgWidth} ${CHART_HEIGHT}`}
              role="img"
              aria-label={
                isCacheRate
                  ? "单次调用节点缓存率曲线图"
                  : isTps
                    ? "单次调用节点 TPS 曲线图"
                    : "模型调用节点 Token 曲线图"
              }
              className="block w-full max-w-full cursor-crosshair overflow-hidden"
            >
              <defs>
                {chartData.seriesPaths.map(({ style }) => (
                  <linearGradient
                    key={style.familyKey}
                    id={`grad-${variant}-${style.familyKey.replace(/[^a-z0-9]/g, "-")}`}
                    x1="0"
                    y1="0"
                    x2="0"
                    y2="1"
                  >
                    <stop offset="0%" stopColor={style.color} stopOpacity={0.14} />
                    <stop offset="100%" stopColor={style.color} stopOpacity={0} />
                  </linearGradient>
                ))}
              </defs>

              {/* 极简水平参考发丝线与 Y 轴刻度 */}
              {[0, 0.5, 1].map((ratio) => {
                const y = PAD_TOP + chartData.plotH * (1 - ratio);
                const val = chartData.minY + (chartData.maxY - chartData.minY) * ratio;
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
                      {isCacheRate
                        ? `${Number.isInteger(val) ? val : val.toFixed(1)}%`
                        : val <= 0
                          ? "0"
                          : isTps
                            ? `${Math.round(val)}/s`
                            : formatTokens(Math.round(val))}
                    </text>
                  </g>
                );
              })}

              {/* X 轴日期-时间刻度 */}
              {chartData.tickIndices.map((idx, pos) => {
                const pt = chartData.plotted[idx];
                if (!pt) return null;
                const anchor =
                  chartData.tickIndices.length === 1
                    ? "middle"
                    : pos === 0
                      ? "start"
                      : pos === chartData.tickIndices.length - 1
                        ? "end"
                        : "middle";
                return (
                  <text key={pt.node.seq} x={pt.x} y={CHART_HEIGHT - 4} textAnchor={anchor} fill="var(--theme-chart-axis)" className="font-mono text-[10px]">
                    {formatDateTime(pt.node.timestamp).slice(0, 11)}
                  </text>
                );
              })}

              {/* 绘制连续片段平滑曲线（仅单模型时叠渐变面积，杜绝多模型重叠产生垂直色带）；真孤立点仅以干净圆点呈现 */}
              {chartData.seriesPaths.map(({ style, drawnSegments, isolatedPts }) => {
                const gradId = `grad-${variant}-${style.familyKey.replace(/[^a-z0-9]/g, "-")}`;
                return (
                  <g key={style.familyKey}>
                    {drawnSegments.map((seg, segIdx) => (
                      <g key={segIdx}>
                        {chartData.showSeriesArea && seg.areaD && <path d={seg.areaD} fill={`url(#${gradId})`} />}
                        {seg.lineD && (
                          <path
                            d={seg.lineD}
                            fill="none"
                            stroke={style.color}
                            strokeWidth={1.85}
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        )}
                      </g>
                    ))}
                    {isolatedPts.map((pt) => (
                      <circle
                        key={`iso-${pt.node.seq}`}
                        cx={pt.x}
                        cy={pt.y}
                        r={3.2}
                        fill={style.color}
                        stroke="var(--theme-surface)"
                        strokeWidth={1.5}
                      />
                    ))}
                  </g>
                );
              })}

              {/* 悬停十字准星竖线 */}
              {activePoint && (
                <line
                  x1={activePoint.x}
                  y1={PAD_TOP}
                  x2={activePoint.x}
                  y2={PAD_TOP + chartData.plotH}
                  strokeDasharray="3 3"
                  strokeWidth={1}
                  stroke="var(--theme-border-strong)"
                />
              )}

              {/* 仅突出悬停点、最新点、稀疏点与异常掉缓存/压缩/切模型点，杜绝密集圆点噪点 */}
              {chartData.plotted.map((pt, idx) => {
                const isLatest = idx === chartData.plotted.length - 1;
                const isHovered = hoveredIdx === idx;
                const isCold = pt.cacheKind === "cold-start";
                const isCompacted = pt.cacheKind === "compacted";
                const isModelSwitch = pt.cacheKind === "model-switch";
                const isMiss = pt.cacheKind === "miss";
                if (!isHovered && !isLatest && !isMiss && !isCompacted && !isModelSwitch && !isSparse && !isCold) {
                  return null;
                }
                const fillColor = isMiss ? "#f43f5e" : isCompacted ? "#8b5cf6" : isModelSwitch ? "#f59e0b" : pt.style.color;
                return (
                  <g key={pt.node.seq}>
                    {(isLatest || isHovered || isMiss || isCompacted || isModelSwitch) && (
                      <circle
                        cx={pt.x}
                        cy={pt.y}
                        r={isHovered ? 7.5 : 5.5}
                        fill={isCold ? "#94a3b8" : fillColor}
                        fillOpacity={isHovered ? 0.22 : 0.16}
                      />
                    )}
                    {isCold ? (
                      <circle
                        cx={pt.x}
                        cy={pt.y}
                        r={isHovered ? 4 : 2.3}
                        stroke="#94a3b8"
                        strokeWidth={1.4}
                        fill="var(--theme-surface)"
                      />
                    ) : (
                      <circle
                        cx={pt.x}
                        cy={pt.y}
                        r={isHovered ? 4.2 : isMiss || isCompacted ? 3.2 : isModelSwitch ? 2.8 : 2.5}
                        fill={fillColor}
                        stroke="var(--theme-surface)"
                        strokeWidth={1.4}
                      />
                    )}
                  </g>
                );
              })}
            </svg>

            {/* 悬停 / 触摸精致浮窗 */}
            {activePoint && (
              <div
                style={{
                  left:
                    activePoint.x > svgWidth * 0.6
                      ? `${Math.max(8, activePoint.x - 262)}px`
                      : `${Math.min(Math.max(4, svgWidth - 262), activePoint.x + 12)}px`,
                  top: "4px",
                }}
                onPointerDown={(e) => e.stopPropagation()}
                className={`theme-popover-surface absolute z-20 w-[250px] rounded-xl border p-3 text-[11px] ${
                  touchPinned ? "pointer-events-auto" : "pointer-events-none"
                }`}
              >
                <div className="flex items-center justify-between gap-2 font-mono text-[10px] whitespace-nowrap text-[var(--theme-text-muted)]">
                  <span>{formatDateTime(activePoint.node.timestamp)} · #{activePoint.node.seq}</span>
                  <span style={{ color: activePoint.style.color }} className="truncate font-sans font-semibold">
                    {activePoint.style.shortLabel}
                  </span>
                </div>
                <div className="mt-1 truncate font-medium text-[var(--theme-text)]">
                  {activePoint.node.conversationTitle}
                </div>
                {isCacheRate ? (
                  <>
                    {(() => {
                      const kindUi = CACHE_KIND_STYLE[activePoint.cacheKind];
                      const badgeText =
                        activePoint.cacheKind === "cold-start" && activePoint.node.agentName === "btw"
                          ? "/btw 旁路"
                          : kindUi.label;
                      const footerKey =
                        activePoint.cacheMeta.ttlStatus === "expired"
                          ? "expired"
                          : activePoint.cacheKind === "miss"
                            ? "short-miss"
                            : activePoint.cacheMeta.ttlStatus === "kept"
                              ? "kept"
                              : activePoint.cacheMeta.ttlStatus === "compacted" || activePoint.cacheKind === "compacted"
                                ? "compacted"
                                : activePoint.cacheMeta.ttlStatus === "model-switch" || activePoint.cacheKind === "model-switch"
                                  ? "model-switch"
                                  : "normal";
                      const footerUi = TTL_FOOTER_STYLE[footerKey];
                      return (
                        <>
                          <div className="mt-2 flex items-baseline justify-between border-t border-[var(--theme-border)] pt-1.5 tabular-nums">
                            <span className="inline-flex items-center gap-1 text-[var(--theme-text-muted)]">
                              <span>当次缓存率</span>
                              {activePoint.cacheKind !== "normal" && (
                                <span className={`rounded px-1 py-0.5 text-[9.5px] font-medium ${kindUi.pillCls}`}>
                                  {badgeText}
                                </span>
                              )}
                            </span>
                            <span className={kindUi.rateCls}>
                              {formatPercent(calcCacheHitRate(activePoint.node.inputTokens, activePoint.node.cacheReadTokens))}
                            </span>
                          </div>
                          <div className="mt-1 flex items-center justify-between text-[10.5px] text-[var(--theme-text-muted)] tabular-nums">
                            <span>读缓存 {formatTokens(activePoint.node.cacheReadTokens)}</span>
                            <span>新输入 {formatTokens(activePoint.node.inputTokens)}</span>
                          </div>
                          <div className="mt-0.5 flex items-center justify-between text-[10.5px] text-[var(--theme-text-muted)] tabular-nums">
                            <span>输出 {formatTokens(activePoint.node.outputTokens)}</span>
                            <span className="font-mono">{formatUsd(activePoint.node.estimatedCostUsd)}</span>
                          </div>
                          {activePoint.cacheMeta.gapMs !== null && (
                            <div className="mt-1.5 flex items-center justify-between border-t border-[var(--theme-border)] pt-1 text-[10.5px] tabular-nums">
                              <span className="text-[var(--theme-text-muted)]">距上步 +{formatCompactGap(activePoint.cacheMeta.gapMs)}</span>
                              <span className={footerUi.cls}>{footerUi.label}</span>
                            </div>
                          )}
                        </>
                      );
                    })()}
                  </>
                ) : isTps ? (
                  <>
                    <div className="mt-2 flex items-baseline justify-between border-t border-[var(--theme-border)] pt-1.5 tabular-nums">
                      <span className="text-[var(--theme-text-muted)]">当次 TPS</span>
                      <span className="font-mono font-bold text-[var(--theme-text)]">
                        {activePoint.node.outputTps > 0 ? `${activePoint.node.outputTps.toFixed(1)} tok/s` : "待落库"}
                      </span>
                    </div>
                    <div className="mt-1 flex items-center justify-between text-[10.5px] text-[var(--theme-text-muted)] tabular-nums">
                      <span>输出 {formatTokens(activePoint.node.outputTokens)}</span>
                      <span>耗时 {formatDurationMs(activePoint.node.latencyMs)}</span>
                    </div>
                    <div className="mt-0.5 flex items-center justify-between text-[10.5px] text-[var(--theme-text-muted)] tabular-nums">
                      <span>首包 {formatDurationMs(activePoint.node.ttftMs)}</span>
                      <span>流式 {formatDurationMs(Math.max(0, activePoint.node.latencyMs - activePoint.node.ttftMs))}</span>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="mt-2 flex items-baseline justify-between border-t border-[var(--theme-border)] pt-1.5 tabular-nums">
                      <span className="text-[var(--theme-text-muted)]">本次节点</span>
                      <span className="font-mono font-bold text-[var(--theme-text)]">
                        {formatTokens(activePoint.node.totalTokens)}
                      </span>
                    </div>
                    <div className="mt-1 flex items-center justify-between text-[10.5px] text-[var(--theme-text-muted)] tabular-nums">
                      <span>缓 {formatTokens(activePoint.node.cacheReadTokens)}</span>
                      <span>新 {formatTokens(activePoint.node.inputTokens)}</span>
                      <span>出 {formatTokens(activePoint.node.outputTokens)}</span>
                    </div>
                    <div className="mt-0.5 flex items-center justify-between text-[10.5px] text-[var(--theme-text-muted)] tabular-nums">
                      <span>耗时 {formatDurationMs(activePoint.node.latencyMs)}</span>
                      <span className="font-mono">
                        {activePoint.node.outputTps > 0
                          ? `${activePoint.node.outputTps.toFixed(1)}/s · ${formatUsd(activePoint.node.estimatedCostUsd)}`
                          : formatUsd(activePoint.node.estimatedCostUsd)}
                      </span>
                    </div>
                  </>
                )}
                {touchPinned && (
                  <div className="mt-2 flex items-center justify-between border-t border-[var(--theme-border)] pt-1.5">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setTouchPinned(false);
                        updateHoverIdx(null);
                      }}
                      className="cursor-pointer text-[10.5px] text-[var(--theme-text-muted)]"
                    >
                      收起
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setTouchPinned(false);
                        onSelectConversationId(activePoint.node.conversationId);
                      }}
                      className="theme-accent-text cursor-pointer text-[10.5px] font-semibold"
                    >
                      查看明细
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
});
