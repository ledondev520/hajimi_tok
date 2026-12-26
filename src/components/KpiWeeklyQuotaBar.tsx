/**
 * Input: 周配额校准控制态、QuotaBurnForecast 燃尽速率预测、第三方池上限状态（ThirdPartyQuotaStatus）、独立 Claude 双窗口限额状态（ClaudePoolQuotaStatus）、反算满额结果、@/lib/format、@/lib/quotaForecast 格式化函数及 UI 基础组件。
 * Output: 导出 WowDeltaPill、KpiWeeklyQuotaBar（含官方同步鲜度/只读态标、3px 剩余进度条、配额燃尽预测胶囊与移动端触控放大热区）、KpiThirdPartyQuotaBar、KpiClaudeQuotaBar 及 formatThirdPartyWindowLabel。
 * Pos: KpiCards 配套子视图层（src/components/KpiWeeklyQuotaBar.tsx），承载周期环比徽标与单行配额底栏（含可选另端美元消耗补录与燃尽预测），保持 KpiCards 布局紧凑齐平。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { AlertTriangle, RefreshCw } from "lucide-react";
import type { ClaudePoolQuotaStatus, ThirdPartyQuotaStatus, WeeklyQuotaCalibration } from "@/types/telemetry";
import { formatCycleCountdown, formatDateTime, formatTokens, formatUsd } from "@/lib/format";
import {
  formatDeltaText,
  formatPeerAgeShort,
  formatRunwayShort,
  type QuotaBurnForecast,
} from "@/lib/quotaForecast";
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
  calibrationSourceKind?: "live" | "manual" | null;
  lastSyncedAt?: string;
  draftPct: string;
  draftExternalCost?: string;
  weeklyProjection: { fullCostUsd: number; fullTokens: number } | null;
  burnForecast?: QuotaBurnForecast | null;
  canRefreshQuota: boolean;
  refreshingQuota: boolean;
  quotaRefreshNotice: string;
  quotaRefreshNoticeTone?: "ok" | "error";
  onRemainingPctChange: (val: string) => void;
  onDraftBlur: () => void;
  onExternalCostChange?: (val: string) => void;
  onExternalCostBlur?: () => void;
  onRefreshQuota: () => void;
}

/** 单池 7d 周剩余校准输入、另端美元补录、官方刷新触发、燃尽预测与周满额反算底栏 */
export function KpiWeeklyQuotaBar({
  canWriteWeeklyCalibration,
  isCalibrationReadOnly,
  calibrationSyncError,
  activeCalibration,
  calibrationSourceKind = null,
  lastSyncedAt = "",
  draftPct,
  draftExternalCost = "",
  weeklyProjection,
  burnForecast = null,
  canRefreshQuota,
  refreshingQuota,
  quotaRefreshNotice,
  quotaRefreshNoticeTone = "error",
  onRemainingPctChange,
  onDraftBlur,
  onExternalCostChange,
  onExternalCostBlur,
  onRefreshQuota,
}: KpiWeeklyQuotaBarProps) {
  const extCost =
    activeCalibration?.externalCostUsd && activeCalibration.externalCostUsd > 0
      ? activeCalibration.externalCostUsd
      : 0;
  const remPct = activeCalibration?.remainingPct ?? null;
  const usedBarPct = remPct !== null ? Math.max(0, Math.min(100, 100 - remPct)) : 0;
  const progressBarCls =
    remPct === null
      ? "bg-[var(--theme-border-strong)]"
      : remPct >= 50
        ? "bg-emerald-500"
        : remPct >= 20
          ? "bg-amber-500"
          : "bg-rose-500";
  const syncAgeText = (() => {
    if (!lastSyncedAt) return "";
    const ms = Date.parse(lastSyncedAt);
    if (!Number.isFinite(ms)) return "";
    const diff = Date.now() - ms;
    return diff >= 0 ? formatPeerAgeShort(diff) : "";
  })();
  const runwayToneCls =
    burnForecast?.status === "risk"
      ? "border-rose-500/35 bg-rose-500/10 text-rose-700 dark:text-rose-300"
      : burnForecast?.status === "tight"
        ? "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300"
        : "border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300";

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--theme-border)] bg-[var(--theme-surface)] px-3 py-2 text-[11px] tabular-nums sm:px-5">
      <div className="inline-flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5 text-[var(--theme-text-muted)]">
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
            className="h-8 w-16 rounded px-1.5 text-center font-mono text-xs tabular-nums sm:h-6 sm:w-14 sm:text-[11px]"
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
            className="inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-md border border-transparent text-[var(--theme-text-muted)] transition-colors hover:border-[var(--theme-border)] hover:bg-[var(--theme-surface-elevated)] hover:text-[var(--theme-text)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--theme-accent)] disabled:cursor-wait disabled:opacity-60 sm:size-6"
          >
            <RefreshCw className={`size-3.5 sm:size-3 ${refreshingQuota ? "animate-spin" : ""}`} />
          </button>
        )}
        {remPct !== null && (
          <div
            aria-hidden="true"
            className="hidden h-[3px] w-16 overflow-hidden rounded-full bg-[var(--theme-surface-muted)] md:block"
          >
            <div style={{ width: `${usedBarPct}%` }} className={`h-full rounded-full transition-all duration-300 ${progressBarCls}`} />
          </div>
        )}
        {(canWriteWeeklyCalibration || extCost > 0) && (
          <label className="inline-flex shrink-0 items-center gap-1 border-l border-[var(--theme-border)] pl-2">
            <span>另端</span>
            <span className="-mr-0.5 font-mono text-[10.5px] opacity-80">$</span>
            <Input
              type="text"
              inputMode="decimal"
              disabled={!canWriteWeeklyCalibration || !activeCalibration}
              title={
                !canWriteWeeklyCalibration
                  ? "仅本机当前 7d 整池可修改另端消耗补录"
                  : !activeCalibration
                    ? "请先填入或同步官方周剩%后再补录另端消耗"
                    : "手动补录本周期另一端消耗的美元金额，仅用于修正周满额反算（清空或填 0 取消）"
              }
              aria-label="输入本周期另一端消耗美元金额以修正周满额反算"
              placeholder="0"
              value={draftExternalCost}
              onChange={(e) => onExternalCostChange?.(e.target.value)}
              onBlur={onExternalCostBlur}
              className="h-8 w-16 rounded px-1.5 text-center font-mono text-xs tabular-nums sm:h-6 sm:w-14 sm:text-[11px]"
            />
          </label>
        )}
        {isCalibrationReadOnly ? (
          <span className="inline-flex h-5 shrink-0 items-center rounded border border-[var(--theme-border)] bg-[var(--theme-surface-muted)] px-1.5 text-[10px] font-medium text-[var(--theme-text-secondary)]">
            只读镜像{syncAgeText ? ` · ${syncAgeText}` : ""}
          </span>
        ) : calibrationSourceKind && syncAgeText ? (
          <span
            title={lastSyncedAt ? `最近校准/采样：${formatDateTime(lastSyncedAt)}` : undefined}
            className="hidden shrink-0 font-mono text-[10px] text-[var(--theme-text-muted)] lg:inline"
          >
            {calibrationSourceKind === "live" ? "官方" : "校准"} {syncAgeText}
          </span>
        ) : null}
        {quotaRefreshNotice && (
          <span
            role="status"
            title={quotaRefreshNotice}
            className={`truncate text-[10.5px] font-medium ${
              quotaRefreshNoticeTone === "ok"
                ? "text-emerald-600 dark:text-emerald-400"
                : "text-amber-600 dark:text-amber-400"
            }`}
          >
            {quotaRefreshNotice}
          </span>
        )}
      </div>

      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {burnForecast && (
          <Tooltip>
            <TooltipTrigger asChild>
              <span
                className={`inline-flex h-5.5 shrink-0 cursor-default items-center gap-1 rounded-md border px-1.5 font-mono text-[10.5px] font-medium tabular-nums ${runwayToneCls}`}
              >
                <span>日均 {burnForecast.burnPctPerDay}%</span>
                <span className="opacity-45">·</span>
                <span>
                  {burnForecast.status === "risk"
                    ? `恐触顶(${formatRunwayShort(burnForecast.runwayMs)})`
                    : burnForecast.canLastUntilReset
                      ? `可撑 ${formatRunwayShort(burnForecast.runwayMs)}`
                      : `偏紧 ${formatRunwayShort(burnForecast.runwayMs)}`}
                </span>
              </span>
            </TooltipTrigger>
            <TooltipContent className="max-w-xs space-y-1 p-2.5 text-[11px] tabular-nums">
              <div className="font-medium">
                按当前 7d 燃尽速度（{burnForecast.burnPctPerDay}%/天）推算
              </div>
              <div className="font-mono text-[10.5px] opacity-90">
                预计可撑 {formatRunwayShort(burnForecast.runwayMs)} · 距重置 {formatRunwayShort(burnForecast.remainingMs)}
              </div>
              {(burnForecast.dailyBudgetCostUsd > 0 || burnForecast.dailyBudgetTokens > 0) && (
                <div className="font-mono text-[10.5px] opacity-85">
                  剩余日均预算：
                  {burnForecast.dailyBudgetCostUsd > 0 ? formatUsd(burnForecast.dailyBudgetCostUsd) : ""}
                  {burnForecast.dailyBudgetCostUsd > 0 && burnForecast.dailyBudgetTokens > 0 ? " · " : ""}
                  {burnForecast.dailyBudgetTokens > 0 ? formatTokens(burnForecast.dailyBudgetTokens) : ""}
                </div>
              )}
            </TooltipContent>
          </Tooltip>
        )}

        {weeklyProjection && activeCalibration ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="min-w-0 truncate font-mono text-[11px] font-medium text-amber-700 dark:text-amber-300">
                满额 ≈ {formatUsd(weeklyProjection.fullCostUsd)}
                {weeklyProjection.fullTokens > 0 ? ` · ${formatTokens(weeklyProjection.fullTokens)}` : ""}
              </span>
            </TooltipTrigger>
            <TooltipContent className="max-w-xs space-y-1 p-2.5 text-[11px] tabular-nums">
              <div className="font-medium">
                按官方周剩 {activeCalibration.remainingPct}% 反算（已用{" "}
                {Number((100 - activeCalibration.remainingPct).toFixed(1))}%）
              </div>
              {extCost > 0 && (
                <div className="font-mono text-[10.5px] opacity-90">
                  基准消耗：本机 {formatUsd(activeCalibration.calibratedCostUsd)} + 另端 {formatUsd(extCost)} ={" "}
                  {formatUsd(activeCalibration.calibratedCostUsd + extCost)}
                </div>
              )}
              <div>
                100% 周满额：{formatUsd(weeklyProjection.fullCostUsd)}
                {weeklyProjection.fullTokens > 0 ? ` · ${formatTokens(weeklyProjection.fullTokens)} tokens` : ""}
              </div>
              {extCost > 0 && weeklyProjection.fullTokens > 0 && (
                <div className="text-[10px] opacity-75">另端等效 Token 按本机同池均价折算</div>
              )}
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

function fmtClaudePct(pct: number | null | undefined): string {
  if (pct === null || pct === undefined || !Number.isFinite(pct)) return "--";
  return `${Math.max(0, Math.min(100, pct)).toFixed(1).replace(/\.0$/, "")}%`;
}

function claudeToneText(remPct: number | null | undefined, limitHit?: boolean): string {
  if (limitHit) return "text-rose-600 dark:text-rose-400";
  if (remPct === null || remPct === undefined || !Number.isFinite(remPct)) return "text-[var(--theme-text-muted)]";
  if (remPct >= 50) return "text-emerald-600 dark:text-emerald-400";
  if (remPct >= 20) return "text-amber-600 dark:text-amber-400";
  return "text-rose-600 dark:text-rose-400";
}

function claudeBarColor(remPct: number | null | undefined, limitHit?: boolean): string {
  if (limitHit) return "bg-rose-500";
  if (remPct === null || remPct === undefined || !Number.isFinite(remPct)) return "bg-[var(--theme-border-strong)]";
  if (remPct >= 50) return "bg-emerald-500";
  if (remPct >= 20) return "bg-amber-500";
  return "bg-rose-500";
}

function fmtResetHint(iso?: string): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const diff = ms - Date.now();
  return diff > 0 ? `${formatCycleCountdown(diff)}后` : formatDateTime(iso).slice(0, 11);
}

/** 独立 Claude 账号官方 5h + 7d 双窗口剩余与重置底栏（单账号直显重置倒计时，多账号保留逐账号明细） */
export function KpiClaudeQuotaBar({ quota }: { quota: ClaudePoolQuotaStatus }) {
  const sRem = quota.sessionRemainingPct;
  const wRem = quota.weekRemainingPct;
  const sUsedW = sRem !== null ? Math.max(0, Math.min(100, 100 - sRem)) : 0;
  const wUsedW = wRem !== null ? Math.max(0, Math.min(100, 100 - wRem)) : 0;
  const sResetHint = fmtResetHint(quota.earliestSessionResetAt);
  const wResetHint = fmtResetHint(quota.earliestWeekResetAt);
  const singleAcc = quota.accounts.length === 1 ? quota.accounts[0] : null;
  const barTitle = singleAcc
    ? singleAcc.label.toLowerCase().startsWith("claude")
      ? singleAcc.label
      : `Claude ${singleAcc.label}`
    : "Claude 池";

  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-t border-[var(--theme-border)] bg-[var(--theme-surface)] px-3 py-2 text-[11px] tabular-nums sm:px-5">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        <span className="inline-flex shrink-0 items-center gap-1 font-medium text-[var(--theme-text-secondary)]">
          {quota.anyLimitHit && <AlertTriangle className="size-3 shrink-0 text-rose-500" />}
          <span>{barTitle}</span>
        </span>

        <Tooltip>
          <TooltipTrigger asChild>
            <span className="inline-flex cursor-default items-center gap-1.5 font-mono text-[10.5px] sm:text-[11px]">
              <span className="text-[var(--theme-text-muted)]">5h</span>
              <span className="hidden h-[3px] w-14 overflow-hidden rounded-full bg-[var(--theme-surface-muted)] sm:inline-block">
                <span style={{ width: `${sUsedW}%` }} className={`block h-full rounded-full transition-all duration-300 ${claudeBarColor(sRem, quota.allLimitHit)}`} />
              </span>
              <span className={`font-medium ${claudeToneText(sRem, quota.allLimitHit)}`}>余 {fmtClaudePct(sRem)}</span>
              {!singleAcc && sResetHint && <span className="hidden text-[10px] text-[var(--theme-text-muted)] md:inline">({sResetHint})</span>}
            </span>
          </TooltipTrigger>
          <TooltipContent className="space-y-1 p-2.5 text-[11px] tabular-nums">
            <div className="font-medium">{singleAcc ? "当前 5h 窗口" : "合并 5h 窗口"}：余 {fmtClaudePct(sRem)}（已用 {fmtClaudePct(quota.sessionUsedPct)}）</div>
            {quota.earliestSessionResetAt && (
              <div className="font-mono text-[10.5px] opacity-85">重置时间：{formatDateTime(quota.earliestSessionResetAt)}</div>
            )}
          </TooltipContent>
        </Tooltip>

        <Tooltip>
          <TooltipTrigger asChild>
            <span className="inline-flex cursor-default items-center gap-1.5 font-mono text-[10.5px] sm:text-[11px]">
              <span className="text-[var(--theme-text-muted)]">7d</span>
              <span className="hidden h-[3px] w-16 overflow-hidden rounded-full bg-[var(--theme-surface-muted)] sm:inline-block">
                <span style={{ width: `${wUsedW}%` }} className={`block h-full rounded-full transition-all duration-300 ${claudeBarColor(wRem, quota.allLimitHit)}`} />
              </span>
              <span className={`font-medium ${claudeToneText(wRem, quota.allLimitHit)}`}>余 {fmtClaudePct(wRem)}</span>
              {!singleAcc && wResetHint && <span className="hidden text-[10px] text-[var(--theme-text-muted)] md:inline">({wResetHint})</span>}
            </span>
          </TooltipTrigger>
          <TooltipContent className="space-y-1 p-2.5 text-[11px] tabular-nums">
            <div className="font-medium">{singleAcc ? "当前 7d 窗口" : "合并 7d 窗口"}：余 {fmtClaudePct(wRem)}（已用 {fmtClaudePct(quota.weekUsedPct)}）</div>
            {quota.earliestWeekResetAt && (
              <div className="font-mono text-[10.5px] opacity-85">重置时间：{formatDateTime(quota.earliestWeekResetAt)}</div>
            )}
            <div className="text-[10px] opacity-75">独立 Claude 订阅账号（与 Antigravity / Gemini 彻底隔离）</div>
          </TooltipContent>
        </Tooltip>
      </div>

      {singleAcc ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <span
              className={`inline-flex min-w-0 shrink-0 cursor-default items-center gap-1 font-mono text-[10.5px] tabular-nums ${
                singleAcc.limitHit ? "font-medium text-rose-600 dark:text-rose-400" : "text-[var(--theme-text-muted)]"
              }`}
            >
              {singleAcc.limitHit ? (
                <span>
                  {singleAcc.limitHit === "week" ? "7d 触顶" : "5h 触顶"}
                  {singleAcc.limitResetsAt ? ` · ${fmtResetHint(singleAcc.limitResetsAt)}恢复` : ""}
                </span>
              ) : (
                <>
                  {sResetHint && <span>5h {sResetHint}</span>}
                  {sResetHint && wResetHint && <span className="opacity-35">·</span>}
                  {wResetHint && <span>7d {wResetHint}</span>}
                </>
              )}
            </span>
          </TooltipTrigger>
          <TooltipContent className="space-y-1 p-2.5 text-[11px] tabular-nums">
            <div className="flex items-center justify-between gap-4 font-semibold">
              <span>{barTitle}</span>
              <span className="font-mono text-[10px] opacity-75">
                {singleAcc.source === "ccusage-fallback" ? "本地估算" : "官方 /usage"}
              </span>
            </div>
            {singleAcc.sessionResetsAt && (
              <div className="font-mono text-[10.5px]">5h 重置：{formatDateTime(singleAcc.sessionResetsAt)}</div>
            )}
            {singleAcc.weekResetsAt && (
              <div className="font-mono text-[10.5px]">7d 重置：{formatDateTime(singleAcc.weekResetsAt)}</div>
            )}
            <div className="border-t border-white/15 pt-1 font-mono text-[10px] opacity-75">
              采样时间：{formatDateTime(singleAcc.updatedAt)}
            </div>
          </TooltipContent>
        </Tooltip>
      ) : quota.accounts.length > 1 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {quota.accounts.map((acc) => {
            const hit = Boolean(acc.limitHit);
            return (
              <Tooltip key={acc.host}>
                <TooltipTrigger asChild>
                  <span
                    className={`inline-flex cursor-default items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-[10px] tabular-nums ${
                      hit
                        ? "border-rose-500/30 bg-rose-500/10 text-rose-600 dark:text-rose-400"
                        : "border-[var(--theme-border)] bg-[var(--theme-surface-elevated)]/60 text-[var(--theme-text-secondary)]"
                    }`}
                  >
                    <span className="font-semibold text-[var(--theme-text)]">{acc.label}</span>
                    {hit ? (
                      <span>{acc.limitHit === "week" ? "周触顶" : "5h触顶"}</span>
                    ) : (
                      <>
                        <span className={claudeToneText(acc.sessionRemainingPct)}>5h {fmtClaudePct(acc.sessionRemainingPct)}</span>
                        <span className="opacity-40">·</span>
                        <span className={claudeToneText(acc.weekRemainingPct)}>7d {fmtClaudePct(acc.weekRemainingPct)}</span>
                      </>
                    )}
                  </span>
                </TooltipTrigger>
                <TooltipContent className="space-y-1 p-2.5 text-[11px] tabular-nums">
                  <div className="flex items-center justify-between gap-4 font-semibold">
                    <span>Claude 账号 {acc.label}</span>
                    <span className="font-mono text-[10px] opacity-75">
                      {acc.source === "ccusage-fallback" ? "本地估算" : "官方 /usage"}
                    </span>
                  </div>
                  <div className="font-mono text-[10.5px]">
                    5h：余 {fmtClaudePct(acc.sessionRemainingPct)}（已用 {fmtClaudePct(acc.sessionUsedPct)}）
                    {acc.sessionResetsAt ? ` · 重置 ${formatDateTime(acc.sessionResetsAt).slice(0, 11)}` : ""}
                  </div>
                  <div className="font-mono text-[10.5px]">
                    7d：余 {fmtClaudePct(acc.weekRemainingPct)}（已用 {fmtClaudePct(acc.weekUsedPct)}）
                    {acc.weekResetsAt ? ` · 重置 ${formatDateTime(acc.weekResetsAt).slice(0, 11)}` : ""}
                  </div>
                  {hit && acc.limitResetsAt && (
                    <div className="font-mono text-[10.5px] text-rose-300">
                      限流恢复：{formatDateTime(acc.limitResetsAt)}
                    </div>
                  )}
                  <div className="border-t border-white/15 pt-1 font-mono text-[10px] opacity-75">
                    采样时间：{formatDateTime(acc.updatedAt)}
                  </div>
                </TooltipContent>
              </Tooltip>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
