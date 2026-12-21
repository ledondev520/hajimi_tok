/**
 * Input: CallNodePoint、ModelUsageBreakdown 类型、@/lib/cacheTtl、@/lib/format、@/lib/chartPath 与 @/lib/modelStyle。
 * Output: 导出 ModelCallChartData、PlottedCallPoint、ModelSeriesSegmentGroup 与 buildModelCallChartData 纯计算构造器。
 * Pos: 单次调用节点曲线图纯数据建模层，负责多模型防撞色图例、TTL 缓存归因、断线分段路径与坐标刻度计算（src/lib/callChartModel.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import type { CallNodePoint, ModelUsageBreakdown } from "@/types/telemetry";
import { resolveCallNodeCacheMeta, type CallCacheKind, type CallNodeCacheMeta } from "@/lib/cacheTtl";
import {
  calcCacheHitRate,
  computeAdaptiveLinearBounds,
  computeAdaptivePercentBounds,
} from "@/lib/format";
import { buildSmoothAreaPath, buildSmoothLinePath } from "@/lib/chartPath";
import {
  ensureDistinctColors,
  resolveModelStyle,
  type ModelSeriesStyle,
} from "@/lib/modelStyle";

export interface PlottedCallPoint {
  node: CallNodePoint;
  style: ModelSeriesStyle;
  x: number;
  y: number;
  val: number;
  cacheKind: CallCacheKind;
  cacheMeta: CallNodeCacheMeta;
  plotIdx: number;
}

export interface ModelSeriesSegmentGroup {
  style: ModelSeriesStyle;
  pts: PlottedCallPoint[];
  drawnSegments: Array<{ lineD: string; areaD: string }>;
  isolatedPts: PlottedCallPoint[];
}

export interface ModelCallChartData {
  legend: ModelSeriesStyle[];
  plotted: PlottedCallPoint[];
  seriesPaths: ModelSeriesSegmentGroup[];
  showSeriesArea: boolean;
  minY: number;
  maxY: number;
  plotW: number;
  plotH: number;
  tickIndices: number[];
  realMissCount: number;
  windowAvgTps: number;
  windowPeakTps: number;
}

export interface BuildCallChartInput {
  allNodes: CallNodePoint[];
  visibleNodes: CallNodePoint[];
  byModel: ModelUsageBreakdown[];
  isTps: boolean;
  isCacheRate: boolean;
  hiddenFamilies: Set<string>;
  svgWidth: number;
  chartHeight: number;
  padLeft: number;
  padRight: number;
  padTop: number;
  padBottom: number;
}

const MAX_SEGMENT_TIME_GAP_MS = 30 * 60_000;

/** 纯函数构造 ModelCallChart 所需图例、节点坐标、按模型断线路径与统计摘要 */
export function buildModelCallChartData(input: BuildCallChartInput): ModelCallChartData {
  const {
    allNodes,
    visibleNodes,
    byModel,
    isTps,
    isCacheRate,
    hiddenFamilies,
    svgWidth,
    chartHeight,
    padLeft,
    padRight,
    padTop,
    padBottom,
  } = input;

  const styleMap = new Map<string, ModelSeriesStyle>();
  let fallbackCounter = 0;

  for (const m of byModel) {
    const probe = resolveModelStyle(m.modelName, fallbackCounter);
    const existing = styleMap.get(probe.familyKey);
    if (existing) {
      const nextTokens = existing.poolTokens + m.totalTokens;
      existing.avgTps =
        nextTokens > 0
          ? (existing.avgTps * existing.poolTokens + m.avgOutputTps * m.totalTokens) / nextTokens
          : m.avgOutputTps;
      existing.avgCacheHitRate =
        nextTokens > 0
          ? ((existing.avgCacheHitRate ?? 0) * existing.poolTokens + m.cacheHitRate * m.totalTokens) /
            nextTokens
          : m.cacheHitRate;
      existing.poolTokens = nextTokens;
      existing.poolCostUsd = (existing.poolCostUsd ?? 0) + (m.estimatedCostUsd || 0);
    } else {
      styleMap.set(probe.familyKey, {
        ...probe,
        poolTokens: m.totalTokens,
        poolCostUsd: m.estimatedCostUsd || 0,
        avgTps: m.avgOutputTps,
        avgCacheHitRate: m.cacheHitRate,
      });
      fallbackCounter += 1;
    }
  }

  for (const n of visibleNodes) {
    const probe = resolveModelStyle(n.modelName, fallbackCounter);
    if (!styleMap.has(probe.familyKey)) {
      styleMap.set(probe.familyKey, probe);
      fallbackCounter += 1;
    }
  }

  const distinctLegend = ensureDistinctColors([...styleMap.values()]);
  const distinctStyleMap = new Map(distinctLegend.map((s) => [s.familyKey, s]));

  const activeNodes = visibleNodes.filter(
    (n) =>
      !hiddenFamilies.has(resolveModelStyle(n.modelName, 0).familyKey) &&
      (!isCacheRate || n.inputTokens + n.cacheReadTokens > 0)
  );

  const valueOf = (n: CallNodePoint) =>
    isCacheRate
      ? calcCacheHitRate(n.inputTokens, n.cacheReadTokens) * 100
      : isTps
        ? n.outputTps
        : n.totalTokens;

  const defaultMeta: CallNodeCacheMeta = { kind: "normal", gapMs: null, ttlStatus: "normal" };
  const cacheMetaList = isCacheRate ? resolveCallNodeCacheMeta(allNodes, activeNodes) : [];
  const realMissCount = cacheMetaList.reduce((acc, m) => acc + (m.kind === "miss" ? 1 : 0), 0);

  const boundSource = isCacheRate ? activeNodes.filter((_, i) => cacheMetaList[i]?.kind !== "cold-start") : activeNodes;
  const bounds = isCacheRate
    ? computeAdaptivePercentBounds((boundSource.length > 0 ? boundSource : activeNodes).map(valueOf))
    : computeAdaptiveLinearBounds(activeNodes.map(valueOf), isTps ? 100 : 1000);
  const minY = bounds.minY;
  const maxY = bounds.maxY;
  const ySpan = Math.max(1, maxY - minY);
  const plotW = Math.max(80, svgWidth - padLeft - padRight);
  const plotH = chartHeight - padTop - padBottom;

  const plotted: PlottedCallPoint[] = activeNodes.map((node, idx) => {
    const fk = resolveModelStyle(node.modelName, 0).familyKey;
    const style = distinctStyleMap.get(fk) ?? resolveModelStyle(node.modelName, 0);
    const cacheMeta = isCacheRate ? (cacheMetaList[idx] ?? defaultMeta) : defaultMeta;
    const cacheKind = cacheMeta.kind;
    const x = activeNodes.length === 1 ? padLeft + plotW / 2 : padLeft + (idx / (activeNodes.length - 1)) * plotW;
    const val = valueOf(node);
    const y = cacheKind === "cold-start" ? padTop + plotH : padTop + plotH - Math.min(1, Math.max(0, (val - minY) / ySpan)) * plotH;
    return { node, style, x, y, val, cacheKind, cacheMeta, plotIdx: idx };
  });

  const linePlotted = isCacheRate ? plotted.filter((p) => p.cacheKind !== "cold-start") : plotted;
  const baseLineY = padTop + plotH;
  const maxIndexGap = Math.max(16, Math.round(plotted.length * 0.2));
  const seriesPaths: ModelSeriesSegmentGroup[] = distinctLegend
    .filter((style) => !hiddenFamilies.has(style.familyKey))
    .map((style) => {
      const pts = linePlotted.filter((p) => p.style.familyKey === style.familyKey);
      const segments: Array<PlottedCallPoint[]> = [];
      let current: PlottedCallPoint[] = [];
      for (const p of pts) {
        const prev = current[current.length - 1];
        const idxGap = prev ? p.plotIdx - prev.plotIdx : 0;
        const timeGapMs = prev ? Date.parse(p.node.timestamp) - Date.parse(prev.node.timestamp) : 0;
        const shouldBreak =
          prev !== undefined &&
          (idxGap > maxIndexGap ||
            (idxGap > 6 && Number.isFinite(timeGapMs) && timeGapMs > MAX_SEGMENT_TIME_GAP_MS));
        if (shouldBreak) {
          segments.push(current);
          current = [p];
        } else {
          current.push(p);
        }
      }
      if (current.length > 0) segments.push(current);

      const drawnSegments = segments
        .filter((seg) => seg.length >= 2)
        .map((seg) => ({
          lineD: buildSmoothLinePath(seg, padTop, baseLineY),
          areaD: buildSmoothAreaPath(seg, baseLineY, padTop, baseLineY),
        }));
      const isolatedPts = segments.filter((seg) => seg.length === 1).map((seg) => seg[0]);
      return { style, pts, drawnSegments, isolatedPts };
    });
  const showSeriesArea = seriesPaths.filter((s) => s.pts.length > 0).length <= 1;

  const tpsVals = isTps ? plotted.map((p) => p.val).filter((v) => v > 0) : [];
  const windowAvgTps = tpsVals.length > 0 ? tpsVals.reduce((s, v) => s + v, 0) / tpsVals.length : 0;
  const windowPeakTps = tpsVals.length > 0 ? Math.max(...tpsVals) : 0;

  const maxTicks = plotW < 360 ? 2 : 4;
  const tickIndices =
    plotted.length <= maxTicks
      ? plotted.map((_, i) => i)
      : maxTicks === 2
        ? [0, plotted.length - 1]
        : [
            0,
            Math.floor((plotted.length - 1) / 3),
            Math.floor(((plotted.length - 1) * 2) / 3),
            plotted.length - 1,
          ];

  return {
    legend: distinctLegend,
    plotted,
    seriesPaths,
    showSeriesArea,
    minY,
    maxY,
    plotW,
    plotH,
    tickIndices,
    realMissCount,
    windowAvgTps,
    windowPeakTps,
  };
}
