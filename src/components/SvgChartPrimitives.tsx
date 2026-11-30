/**
 * Input: React 钩子与节点类型。
 * Output: 导出折线图共享原语：容器宽度监听、路径构造、坐标轴网格、渐变定义、十字准星、浮窗与空态占位框。
 * Pos: 前端 5 张 SVG 折线图的公共底座（src/components/SvgChartPrimitives.tsx），消除跨组件重复手写绘图样板。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

/** 看板中部折线图卡片统一样式 */
export const CHART_CARD_CLASS = "min-w-0 gap-2 py-2.5";

/** 可测量宽度的最小元素接口（便于单测与真实 DOM 共享） */
export interface WidthMeasurableElement {
  getBoundingClientRect(): { width: number };
}

/**
 * 职责：立即测量元素宽度并持续监听尺寸变化（优先 ResizeObserver，不支持时回退 window resize）。
 * 思路：仅在宽度 > 120px 时回调，避免隐藏态或动画首帧的 0px 污染坐标系，并返回统一清理函数。
 * 参数：el — 目标容器元素；onWidth — 有效像素宽度回调。
 * 返回值：取消监听的清理函数。
 */
export function observeElementWidth(
  el: WidthMeasurableElement,
  onWidth: (width: number) => void
): () => void {
  const updateWidth = () => {
    const w = Math.round(el.getBoundingClientRect().width);
    if (Number.isFinite(w) && w > 120) onWidth(w);
  };
  updateWidth();
  if (typeof ResizeObserver === "undefined") {
    if (typeof window === "undefined") return () => {};
    window.addEventListener("resize", updateWidth);
    return () => window.removeEventListener("resize", updateWidth);
  }
  const ro = new ResizeObserver(updateWidth);
  ro.observe(el as unknown as Element);
  return () => ro.disconnect();
}

/**
 * 职责：监听图表外层容器像素宽度并在挂载、空态切有数据或窗口缩放时平滑重算 SVG 坐标系。
 * 思路：使用 callback ref（containerRef）跟踪真实 DOM 挂载状态，避免条件渲染导致 ResizeObserver 漏绑、宽度卡死与 SVG 溢出。
 * 参数：active — 当前视图是否激活宽度监听；defaultWidth — 初始兜底宽度（像素）。
 * 返回值：{ containerRef, wrapRef, svgWidth }。
 */
export function useContainerWidth(active = true, defaultWidth = 560) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [wrapEl, setWrapEl] = useState<HTMLDivElement | null>(null);
  const [svgWidth, setSvgWidth] = useState<number>(defaultWidth);

  const containerRef = useCallback((node: HTMLDivElement | null) => {
    wrapRef.current = node;
    setWrapEl(node);
  }, []);

  useIsomorphicLayoutEffect(() => {
    if (!active || !wrapEl) return;
    return observeElementWidth(wrapEl, (w) => {
      setSvgWidth((prev) => (prev === w ? prev : w));
    });
  }, [active, wrapEl]);

  return { containerRef, wrapRef, svgWidth };
}

/** 构造 SVG 折线 path d 字符串 */
export function buildLinePath(pts: ReadonlyArray<{ x: number; y: number }>): string {
  return pts.length >= 2
    ? pts.map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ")
    : "";
}

/** 构造贴底闭环 SVG 渐变面积 path d 字符串 */
export function buildAreaPath(
  pts: ReadonlyArray<{ x: number; y: number }>,
  baselineY: number
): string {
  const line = buildLinePath(pts);
  if (!line) return "";
  const bY = baselineY.toFixed(1);
  return `${line} L${pts[pts.length - 1].x.toFixed(1)},${bY} L${pts[0].x.toFixed(1)},${bY} Z`;
}

/** 格式化纵轴百分比刻度文本（整值去小数，非整值保留 1 位） */
export function formatPercentTick(val: number): string {
  return `${Number.isInteger(val) ? val : val.toFixed(1)}%`;
}

/** 计算均匀分布的横轴刻度索引数组（首尾必含，自动去重） */
export function computeUniformTickIndices(total: number, maxTicks: number): number[] {
  if (total <= 0) return [];
  if (total <= maxTicks) return Array.from({ length: total }, (_, i) => i);
  return [
    ...new Set(
      Array.from({ length: maxTicks }, (_, i) => Math.round((i / (maxTicks - 1)) * (total - 1)))
    ),
  ];
}

/** 将指针/触摸/鼠标的 clientX 水平坐标映射为图表最近数据点索引 */
export function resolveHoverIndexFromClientX(
  clientX: number,
  targetEl: HTMLElement,
  padLeft: number,
  plotW: number,
  count: number
): number | null {
  if (count <= 0) return null;
  if (count === 1) return 0;
  const rect = targetEl.getBoundingClientRect();
  const ratio = Math.max(0, Math.min(1, (clientX - rect.left - padLeft) / plotW));
  return Math.round(ratio * (count - 1));
}

/** 渐变面积填充 defs 批量声明 */
export function SvgAreaGradients({
  items,
}: {
  items: Array<{
    id: string;
    color: string;
    topOpacity?: number;
    bottomColor?: string;
    bottomOpacity?: number;
  }>;
}) {
  return (
    <defs>
      {items.map((g) => (
        <linearGradient key={g.id} id={g.id} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={g.color} stopOpacity={g.topOpacity ?? 0.2} />
          <stop
            offset="100%"
            stopColor={g.bottomColor ?? g.color}
            stopOpacity={g.bottomOpacity ?? 0.01}
          />
        </linearGradient>
      ))}
    </defs>
  );
}

/** 3 档水平参考网格线 + 左/右 Y 轴刻度文本 */
export function SvgGridAxes({
  padLeft,
  padRight,
  padTop,
  plotH,
  svgWidth,
  formatLeftLabel,
  leftLabelClassName = "fill-slate-400 font-mono text-[10px] dark:fill-slate-500",
  formatRightLabel,
  rightLabelClassName = "fill-amber-600/90 font-mono text-[10px] dark:fill-amber-400/90",
  highlightRatio,
}: {
  padLeft: number;
  padRight: number;
  padTop: number;
  plotH: number;
  svgWidth: number;
  formatLeftLabel?: (ratio: number) => string | null;
  leftLabelClassName?: string;
  formatRightLabel?: (ratio: number) => string | null;
  rightLabelClassName?: string;
  highlightRatio?: number;
}) {
  return (
    <>
      {[0, 0.5, 1].map((ratio) => {
        const y = padTop + plotH * (1 - ratio);
        const isHighlight = highlightRatio !== undefined && ratio === highlightRatio;
        const leftText = formatLeftLabel ? formatLeftLabel(ratio) : null;
        const rightText = formatRightLabel ? formatRightLabel(ratio) : null;
        return (
          <g key={ratio}>
            <line
              x1={padLeft}
              y1={y}
              x2={svgWidth - padRight}
              y2={y}
              strokeDasharray={isHighlight ? "4 3" : ratio === 0 ? undefined : "3 3"}
              className={
                isHighlight
                  ? "stroke-amber-400/70 dark:stroke-amber-500/50"
                  : "stroke-slate-200/90 dark:stroke-slate-800"
              }
            />
            {leftText !== null && (
              <text
                x={padLeft - 6}
                y={y + 3.5}
                textAnchor="end"
                className={
                  isHighlight
                    ? "fill-amber-600 font-mono text-[10px] dark:fill-amber-400"
                    : leftLabelClassName
                }
              >
                {leftText}
              </text>
            )}
            {rightText !== null && (
              <text
                x={svgWidth - padRight + 6}
                y={y + 3.5}
                textAnchor="start"
                className={rightLabelClassName}
              >
                {rightText}
              </text>
            )}
          </g>
        );
      })}
    </>
  );
}

/** 悬停竖向虚线准星 */
export function SvgCrosshair({
  x,
  padTop,
  plotH,
  className = "stroke-slate-400 dark:stroke-slate-500",
}: {
  x: number;
  padTop: number;
  plotH: number;
  className?: string;
}) {
  return (
    <line
      x1={x}
      y1={padTop}
      x2={x}
      y2={padTop + plotH}
      strokeDasharray="3 2"
      strokeWidth={1}
      className={className}
    />
  );
}

/** 防溢出悬浮明细浮窗 */
export function ChartFloatingTooltip({
  x,
  svgWidth,
  width,
  top = 4,
  flipRatio = 0.58,
  children,
}: {
  x: number;
  svgWidth: number;
  width: number;
  top?: number;
  flipRatio?: number;
  children: ReactNode;
}) {
  const offset = width + 10;
  const left =
    x > svgWidth * flipRatio
      ? Math.max(4, x - offset)
      : Math.min(Math.max(4, svgWidth - offset), x + 12);
  return (
    <div
      style={{ left: `${left}px`, top: `${top}px`, width: `${width}px` }}
      className="theme-popover-surface pointer-events-none absolute z-20 rounded-lg border p-2 text-[11px] backdrop-blur-xs"
    >
      {children}
    </div>
  );
}

/** 统一空数据占位框 */
export function ChartEmptyBox({ message, height = 152 }: { message: string; height?: number }) {
  return (
    <div
      style={{ height: `${height}px` }}
      className="flex items-center justify-center rounded-md border border-dashed border-[var(--theme-border)] text-xs text-[var(--theme-text-muted)]"
    >
      {message}
    </div>
  );
}
