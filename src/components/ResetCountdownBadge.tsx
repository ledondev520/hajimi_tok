/**
 * Input: React memo/useEffect/useState 钩子、QuotaCycleInfo / QuotaCycleMode 类型、@/lib/format 格式化工具与 @/components/ui Badge/Tooltip。
 * Output: 导出 useVisibleMinuteClock（60 秒可见态节拍器）与 ResetCountdownBadge（顶栏 7d 重置倒计时胶囊，防止 304 静默轮询冻结倒计时）。
 * Pos: 看板顶栏重置倒计时子组件（src/components/ResetCountdownBadge.tsx）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { memo, useEffect, useState } from "react";
import type { QuotaCycleInfo, QuotaCycleMode } from "@/types/telemetry";
import { formatCycleCountdown, formatDateTime } from "@/lib/format";
import { Badge } from "@/components/ui/badge";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

/** 60 秒可见态时钟钩子：防止 /api/summary 命中 304 Not Modified 时顶栏倒计时冻结 */
export function useVisibleMinuteClock(): number {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const tick = () => {
      if (document.visibilityState === "visible") setNowMs(Date.now());
    };
    const timer = window.setInterval(tick, 60_000);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, []);
  return nowMs;
}

/** ResetCountdownBadge 入参 */
export interface ResetCountdownBadgeProps {
  quotaWindow?: QuotaCycleInfo;
  cycle: QuotaCycleMode;
  hidden: boolean;
}

/** 顶栏 7d 重置倒计时胶囊（自带 60s 可见态刷新节拍，304 轮询不冻结） */
export const ResetCountdownBadge = memo(function ResetCountdownBadge({
  quotaWindow,
  cycle,
  hidden,
}: ResetCountdownBadgeProps) {
  const nowMs = useVisibleMinuteClock();
  if (hidden || !quotaWindow || quotaWindow.mode !== cycle || quotaWindow.mode === "all") {
    return null;
  }
  const endMs = quotaWindow.windowEnd ? Date.parse(quotaWindow.windowEnd) : Number.NaN;
  const liveResetsInMs = Number.isFinite(endMs) ? Math.max(0, endMs - nowMs) : quotaWindow.resetsInMs;
  if (!quotaWindow.isIdleReset && liveResetsInMs <= 0) return null;

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Badge
          variant="secondary"
          className={
            quotaWindow.isIdleReset
              ? "h-8 shrink-0 cursor-default gap-1 rounded-lg border border-emerald-500/25 bg-emerald-500/10 px-2 text-[11px] font-medium text-emerald-700 tabular-nums sm:px-2.5 dark:text-emerald-300"
              : "theme-accent-pill h-8 shrink-0 cursor-default gap-1 rounded-lg border px-2 text-[11px] font-medium tabular-nums sm:px-2.5"
          }
        >
          <span
            className={`size-1.5 rounded-full ${
              quotaWindow.isIdleReset ? "bg-emerald-500" : "bg-[var(--theme-accent)]"
            }`}
          />
          {quotaWindow.isIdleReset ? (
            <>
              <span className="sm:hidden">已重置</span>
              <span className="hidden sm:inline">已重置·待触发</span>
            </>
          ) : (
            <>
              <span>{formatCycleCountdown(liveResetsInMs)}</span>
              <span className="hidden sm:inline">后重置</span>
            </>
          )}
        </Badge>
      </TooltipTrigger>
      <TooltipContent>
        {quotaWindow.isIdleReset
          ? "上一周期已完成重置，下次发起模型调用时自动开启新周期窗口"
          : quotaWindow.windowStart && quotaWindow.windowEnd
            ? `本周期区间：${formatDateTime(quotaWindow.windowStart).slice(0, 11)} ~ ${formatDateTime(quotaWindow.windowEnd).slice(0, 11)}`
            : "当前配额周期窗口"}
      </TooltipContent>
    </Tooltip>
  );
});
