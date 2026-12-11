/**
 * Input: 周配额校准控制态、第三方池上限状态（ThirdPartyQuotaStatus）、反算满额结果、@/lib/format、@/lib/quotaForecast 环比格式化函数及 UI 基础组件。
 * Output: 导出 WowDeltaPill、KpiWeeklyQuotaBar、KpiThirdPartyQuotaBar（展示固定周期 12/10~01/09、由官方周满额反算直判的 20x/5x 上限与 429 触顶状态）及 formatThirdPartyWindowLabel。
 * Pos: KpiCards 配套子视图层（src/components/KpiWeeklyQuotaBar.tsx），承载周期环比徽标与单行配额底栏，保持 KpiCards 布局紧凑齐平。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { AlertTriangle, RefreshCw } from "lucide-react";
import type { ThirdPartyQuotaStatus, WeeklyQuotaCalibration } from "@/types/telemetry";
import { formatDateTime, formatTokens, formatUsd } from "@/lib/format";
import { formatDeltaText } from "@/lib/quotaForecast";
import { Input } from "@/components/ui/input";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

/** 极简周期环比徽标（仅在存在有效上周期基线时展示，悬浮看上周期精确基线） */
export function WowDeltaPill({
  delta,
  suffix,
  positiveGood,
  baselineLabel,
}: {
  delta: number | null | undefined;
  suffix: "%" | "pp";
  positiveGood?: boolean;
  baselineLabel: string;
}) {
  const text = formatDeltaText(delta, suffix);
  if (!text) return null;
  const val = delta ?? 0;
  const toneCls =
    Math.abs(val) < 0.05
      ? "text-[var(--theme-text-muted)]"
      : positiveGood
        ? val > 0
          ? "text-emerald-600 dark:text-emerald-400"
          : "text-rose-600 dark:text-rose-400"
        : "text-[var(--theme-text-secondary)]";
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          className={`inline-block shrink-0 font-mono text-[10px] leading-none font-medium tabular-nums sm:text-[10.5px] ${toneCls}`}
        >
          {text}
        </span>
      </TooltipTrigger>
      <TooltipContent className="font-mono text-[11px]">{baselineLabel}</TooltipContent>
    </Tooltip>
  );
}

/** KpiWeeklyQuotaBar 入参属性 */
export interface KpiWeeklyQuotaBarProps {
  canWriteWeeklyCalibration: boolean;
  isCalibrationReadOnly: boolean;
  calibrationSyncError: string;
  activeCalibration: WeeklyQuotaCalibration | null;
  draftPct: string;
  weeklyProjection: { fullCostUsd: number; fullTokens: number } | null;
  canRefreshQuota: boolean;
  refreshingQuota: boolean;
  quotaRefreshNotice: string;
  onRemainingPctChange: (val: string) => void;
  onDraftBlur: () => void;
  onRefreshQuota: () => void;
}

/** 单池 7d 周剩余校准输入、官方刷新触发与周满额反算单行底栏 */
export function KpiWeeklyQuotaBar({
  canWriteWeeklyCalibration,
  isCalibrationReadOnly,
  calibrationSyncError,
  activeCalibration,
  draftPct,
  weeklyProjection,
  canRefreshQuota,
  refreshingQuota,
  quotaRefreshNotice,
  onRemainingPctChange,
  onDraftBlur,
  onRefreshQuota,
}: KpiWeeklyQuotaBarProps) {
  return (
    <div className="flex items-center justify-between gap-2 border-t border-[var(--theme-border)] bg-[var(--theme-surface)] px-3 py-2 text-[11px] tabular-nums sm:px-5">
      <div className="inline-flex min-w-0 shrink-0 items-center gap-1.5 text-[var(--theme-text-muted)]">
        <label className="inline-flex shrink-0 items-center gap-1.5">
          <span>周剩</span>
          <Input
            type="text"
            inputMode="decimal"
            disabled={!canWriteWeeklyCalibration}
            title={
              calibrationSyncError
                ? calibrationSyncError
                : canWriteWeeklyCalibration
                  ? undefined
                  : isCalibrationReadOnly
                    ? "云端只读镜像，周剩自动跟随官方实时快照（手工修改请前往本机看板）"
                    : "历史周视图或同步中仅支持只读查看，切回当前 7d 整池可修改校准"
            }
            aria-label="输入官方周剩余百分比以反算周满额"
            placeholder="--"
            value={draftPct}
            onChange={(e) => onRemainingPctChange(e.target.value)}
            onBlur={onDraftBlur}
            className="h-5.5 w-14 rounded px-1.5 text-center font-mono text-[11px] tabular-nums"
          />
          <span>%</span>
        </label>
        {canRefreshQuota && (
          <button
            type="button"
            onClick={onRefreshQuota}
            disabled={refreshingQuota}
            aria-label="手动刷新官方周剩余配额"
            aria-busy={refreshingQuota}
            title={refreshingQuota ? "正在同步官方周剩..." : "立即刷新官方周剩"}
            className="inline-flex size-5.5 shrink-0 cursor-pointer items-center justify-center rounded text-[var(--theme-text-muted)] transition-colors hover:bg-[var(--theme-surface-elevated)] hover:text-[var(--theme-text)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--theme-accent)] disabled:cursor-wait disabled:opacity-60"
          >
            <RefreshCw className={`size-3 ${refreshingQuota ? "animate-spin" : ""}`} />
          </button>
        )}
        {quotaRefreshNotice && (
          <span title={quotaRefreshNotice} className="truncate text-[10.5px] text-amber-600 dark:text-amber-400">
            {quotaRefreshNotice}
          </span>
        )}
      </div>

      {weeklyProjection && activeCalibration ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <span className="min-w-0 truncate font-mono text-[11px] font-medium text-amber-700 dark:text-amber-300">
              满额 ≈ {formatUsd(weeklyProjection.fullCostUsd)} ·{" "}
              {formatTokens(weeklyProjection.fullTokens)}
            </span>
          </TooltipTrigger>
          <TooltipContent className="max-w-xs space-y-1 p-2.5 text-[11px] tabular-nums">
            <div className="font-medium">
              按官方周剩 {activeCalibration.remainingPct}% 反算（已用{" "}
              {Number((100 - activeCalibration.remainingPct).toFixed(1))}%）
            </div>
            <div>
              100% 周满额：{formatUsd(weeklyProjection.fullCostUsd)} ·{" "}
              {formatTokens(weeklyProjection.fullTokens)} tokens
            </div>
          </TooltipContent>
        </Tooltip>
      ) : calibrationSyncError ? (
        <span title={calibrationSyncError} className="truncate text-[10.5px] text-amber-600 dark:text-amber-400">
          校准同步异常（已保留本地）
        </span>
      ) : (
        <span className="truncate text-[10.5px] text-[var(--theme-text-muted)]">
          填剩余%反算满额
        </span>
      )}
    </div>
  );
}

/** 将固定周期起止 ISO 格式化为 MM/DD~MM/DD */
export function formatThirdPartyWindowLabel(windowStart?: string, windowEnd?: string): string {
  const fmt = (iso?: string) => {
    if (!iso || iso.length < 10) return "";
    return `${iso.slice(5, 7)}/${iso.slice(8, 10)}`;
  };
  const s = fmt(windowStart);
  const e = fmt(windowEnd);
  return s && e ? `${s}~${e}` : "12/10~01/09";
}

/** 第三方 Google AI Ultra 独立池（Pi / omp / OpenCode）固定周期上限与 429 触顶单行底栏 */
export function KpiThirdPartyQuotaBar({ quota }: { quota: ThirdPartyQuotaStatus }) {
  const tier = quota.tier ?? (quota.capUsd <= 100 ? "5x" : "20x");
  const windowLabel = formatThirdPartyWindowLabel(quota.windowStart, quota.windowEnd);
  const pctText = `${Math.max(0, Math.min(100, quota.remainingPct)).toFixed(1).replace(/\.0$/, "")}%`;
  const barWidth = quota.limitReached ? 100 : Math.max(0, Math.min(100, quota.usedPct));
  const barColor = quota.limitReached
    ? "bg-rose-500"
    : quota.usedPct >= 80
      ? "bg-amber-500"
      : "bg-emerald-500";
  const statusTone = quota.limitReached
    ? "text-rose-600 dark:text-rose-400"
    : quota.remainingPct >= 50
      ? "text-emerald-600 dark:text-emerald-400"
      : quota.remainingPct >= 20
        ? "text-amber-600 dark:text-amber-400"
        : "text-rose-600 dark:text-rose-400";
  const limitLabel =
    quota.limitReason === "429"
      ? "429 触发上限（剩余 0%）"
      : quota.limitReason === "both"
        ? `已达 ${formatUsd(quota.capUsd)} 上限 · 429`
        : `已达 ${formatUsd(quota.capUsd)} 上限（剩余 0%）`;

  return (
    <div className="flex items-center justify-between gap-2 border-t border-[var(--theme-border)] bg-[var(--theme-surface)] px-3 py-2 text-[11px] tabular-nums sm:px-5">
      <div className="flex min-w-0 items-center gap-2 text-[var(--theme-text-muted)]">
        <span className="shrink-0 font-medium text-[var(--theme-text-secondary)]">
          三方 Ultra 池
        </span>
        <span className="hidden shrink-0 font-mono text-[10px] opacity-80 sm:inline">
          {windowLabel} · {tier}
        </span>
        <div className="hidden h-[3px] w-20 overflow-hidden rounded-full bg-[var(--theme-surface-muted)] md:block lg:w-28">
          <div style={{ width: `${barWidth}%` }} className={`h-full rounded-full transition-all duration-300 ${barColor}`} />
        </div>
        <span className="truncate font-mono text-[10.5px] sm:text-[11px]">
          {formatUsd(quota.usedUsd)} / {formatUsd(quota.capUsd)}
        </span>
      </div>

      <Tooltip>
        <TooltipTrigger asChild>
          <span className={`inline-flex min-w-0 shrink-0 cursor-default items-center gap-1 font-mono text-[11px] font-medium ${statusTone}`}>
            {quota.limitReached && <AlertTriangle className="size-3 shrink-0" />}
            <span className="truncate">
              {quota.limitReached ? limitLabel : `剩余 ${formatUsd(quota.remainingUsd)} (${pctText})`}
            </span>
          </span>
        </TooltipTrigger>
        <TooltipContent className="max-w-xs space-y-1 p-2.5 text-[11px] tabular-nums">
          <div className="font-medium">
            固定周期 {windowLabel} · {tier} 档位：{formatUsd(quota.usedUsd)} / {formatUsd(quota.capUsd)}
          </div>
          {quota.weeklyFullCostUsd !== undefined ? (
            <div className="font-mono text-[10.5px] opacity-85">
              由官方 7d 周满额反算（{formatUsd(quota.weeklyFullCostUsd)}）自动判定
            </div>
          ) : (
            <div className="text-[10.5px] opacity-85">未获取到官方周满额反算，默认按 20x ($200) 计算</div>
          )}
          {Math.abs(quota.sourceUsedUsd - quota.usedUsd) > 0.0001 && (
            <div className="font-mono text-[10.5px] opacity-85">
              当前客户端贡献：{formatUsd(quota.sourceUsedUsd)}
            </div>
          )}
          <div className="text-[10.5px] opacity-85">
            达到上限或捕获到 429 报错即视为触顶（与 Antigravity 周配额独立）
          </div>
          {quota.rateLimit429Count > 0 && (
            <div className="border-t border-white/15 pt-1 font-mono text-[10.5px] text-rose-300">
              <div>
                已捕获 {quota.rateLimit429Count} 次 429 限流报错
                {quota.lastRateLimit429At ? `（最近 ${formatDateTime(quota.lastRateLimit429At)}）` : ""}
              </div>
              {quota.lastRateLimit429Message && (
                <div className="mt-0.5 line-clamp-2 opacity-85">{quota.lastRateLimit429Message}</div>
              )}
            </div>
          )}
        </TooltipContent>
      </Tooltip>
    </div>
  );
}
