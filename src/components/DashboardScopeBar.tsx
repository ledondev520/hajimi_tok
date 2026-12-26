/**
 * Input: React 钩子、DashboardSummaryPayload / DataSourceInfo / QuotaCycleInfo / QuotaCycleMode 类型、@/lib/format 与 @/lib/quotaForecast 格式化工具、@/lib/summaryCache 本机环回判定、@/components/ui Badge/Tooltip 与 lucide-react 图标。
 * Output: 导出 ResetCountdownBadge（内置 60s 可见态节拍器，防止 304 静默轮询冻结顶栏重置倒计时）与 DashboardScopeBar（单行统计口径与同步鲜度条 + 移动端/触屏可点按「口径说明」抽屉）。
 * Pos: 看板顶栏重置倒计时与核心指标区上方的统计口径说明层（src/components/DashboardScopeBar.tsx），解决「全部」是否含独立 Claude 池歧义、同步时间不可见与触屏端 hover Tooltip 不可达问题。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { memo, useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronUp, Info } from "lucide-react";
import type {
  DashboardSummaryPayload,
  QuotaCycleInfo,
  QuotaCycleMode,
} from "@/types/telemetry";
import {
  formatCycleCountdown,
  formatDateTime,
  formatExactNumber,
  formatTokens,
  formatUsd,
} from "@/lib/format";
import { formatPeerAgeShort } from "@/lib/quotaForecast";
import { isLoopbackOrigin } from "@/lib/summaryCache";
import { Badge } from "@/components/ui/badge";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

/** 60 秒可见态时钟钩子：防止 /api/summary 命中 304 Not Modified 时倒计时与相对同步时间冻结 */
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

/** DashboardScopeBar 入参 */
export interface DashboardScopeBarProps {
  summary: DashboardSummaryPayload;
  appliedSource: string;
  appliedPeer: string;
  activeModelLabel?: string;
  activePoolKey: string;
  isClaudePoolSource: boolean;
  isNonQuotaPoolSource: boolean;
}

/** 解析当前视图的一句话统计口径描述（供单行摘要条与单元测试复用） */
export function resolveScopeSummaryLabel(opts: {
  sources: DashboardSummaryPayload["sources"];
  appliedSource: string;
  activeModelLabel?: string;
  isClaudePoolSource: boolean;
  isNonQuotaPoolSource: boolean;
}): { scopeText: string; excludesClaudeNote: boolean } {
  const sources = opts.sources ?? [];
  const hasClaudePool = sources.some((s) => s.kind === "claude");
  const hasPiPool = sources.some((s) => s.kind === "pi");
  const poolSuffix = opts.activeModelLabel ? ` · ${opts.activeModelLabel}池` : "";

  if (opts.isClaudePoolSource) {
    const src = sources.find((s) => s.id === opts.appliedSource);
    return {
      scopeText: `${src?.label || "独立 Claude 池"}（与主总账隔离）`,
      excludesClaudeNote: false,
    };
  }
  if (opts.isNonQuotaPoolSource) {
    const src = sources.find((s) => s.id === opts.appliedSource);
    return {
      scopeText: `${src?.label || "三方 Ultra 池"}（独立固定周期，不计入 7d 周配额）`,
      excludesClaudeNote: false,
    };
  }
  if (!opts.appliedSource || opts.appliedSource === "all") {
    if (hasClaudePool) {
      return {
        scopeText: `Antigravity${hasPiPool ? " + Pi" : ""}${poolSuffix}（不含独立 Claude 池）`,
        excludesClaudeNote: true,
      };
    }
    return {
      scopeText: `全部账号${poolSuffix}`,
      excludesClaudeNote: false,
    };
  }
  const src = sources.find((s) => s.id === opts.appliedSource);
  return {
    scopeText: `${src?.label || opts.appliedSource}${poolSuffix}`,
    excludesClaudeNote: false,
  };
}

/** 看板单行统计口径与鲜度条（自带可点按「口径说明」抽屉，替代手机端不可见的悬停 Tooltip） */
export const DashboardScopeBar = memo(function DashboardScopeBar({
  summary,
  appliedSource,
  appliedPeer,
  activeModelLabel,
  activePoolKey,
  isClaudePoolSource,
  isNonQuotaPoolSource,
}: DashboardScopeBarProps) {
  const [open, setOpen] = useState(false);
  const nowMs = useVisibleMinuteClock();
  const isRemoteMirror = !isLoopbackOrigin();

  const { scopeText, excludesClaudeNote } = useMemo(
    () =>
      resolveScopeSummaryLabel({
        sources: summary.sources,
        appliedSource,
        activeModelLabel,
        isClaudePoolSource,
        isNonQuotaPoolSource,
      }),
    [summary.sources, appliedSource, activeModelLabel, isClaudePoolSource, isNonQuotaPoolSource]
  );

  const peerRatioText = useMemo(() => {
    if (isClaudePoolSource) return "";
    const peerTok = summary.totals.peerTotalTokens ?? 0;
    const localTok = summary.totals.localTotalTokens ?? 0;
    const sum = localTok + peerTok;
    if (peerTok <= 0 || sum <= 0) return "";
    const localPct = Math.round((localTok / sum) * 100);
    const peerPct = Math.max(0, 100 - localPct);
    const peerCount = summary.peerStatuses?.length ?? 0;
    return `本机 ${localPct}% · ${peerCount > 0 ? `${peerCount}副机` : "远端"} ${peerPct}%`;
  }, [isClaudePoolSource, summary.totals.localTotalTokens, summary.totals.peerTotalTokens, summary.peerStatuses]);

  const activePeerLabel = useMemo(() => {
    if (!appliedPeer) return "";
    return summary.peerStatuses?.find((p) => p.peerId === appliedPeer)?.label || appliedPeer;
  }, [appliedPeer, summary.peerStatuses]);

  const freshnessText = useMemo(() => {
    const liveIso = activePoolKey
      ? summary.liveQuota?.[activePoolKey]?.updatedAt
      : summary.liveQuota?.["pool:gemini"]?.updatedAt || summary.liveQuota?.["pool:claude"]?.updatedAt;
    const refIso = isClaudePoolSource
      ? summary.claudeQuota?.updatedAt || summary.health.scannedAt
      : liveIso || summary.health.scannedAt;
    if (!refIso) return "";
    const ms = Date.parse(refIso);
    if (!Number.isFinite(ms)) return "";
    const age = Math.max(0, nowMs - ms);
    return `${liveIso && !isClaudePoolSource ? "配额同步" : "更新"} ${formatPeerAgeShort(age)}`;
  }, [activePoolKey, isClaudePoolSource, summary.liveQuota, summary.claudeQuota?.updatedAt, summary.health.scannedAt, nowMs]);

  const windowRangeText =
    summary.quotaWindow?.windowStart && summary.quotaWindow?.windowEnd
      ? `${formatDateTime(summary.quotaWindow.windowStart).slice(0, 11)} ~ ${formatDateTime(summary.quotaWindow.windowEnd).slice(0, 11)}`
      : "全历史周期";

  return (
    <section
      aria-label="当前统计口径与同步状态"
      className="rounded-xl border border-[var(--theme-border)]/80 bg-[var(--theme-surface)]/80 px-3 py-1.5 text-[11px] text-[var(--theme-text-muted)]"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <span className="inline-flex min-w-0 items-center gap-1.5 text-[var(--theme-text-secondary)]">
            <span className="size-1.5 shrink-0 rounded-full bg-[var(--theme-accent)]/80" />
            <span className="truncate font-medium">口径：{scopeText}</span>
          </span>
          {activePeerLabel && (
            <span className="rounded border border-[var(--theme-accent-border)] bg-[var(--theme-accent-soft)] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[var(--theme-accent-ink)]">
              单机：{activePeerLabel}
            </span>
          )}
          {peerRatioText && !activePeerLabel && (
            <span className="font-mono text-[10.5px] tabular-nums">{peerRatioText}</span>
          )}
          {isRemoteMirror && (
            <span className="rounded border border-[var(--theme-border)] bg-[var(--theme-surface-elevated)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--theme-text-secondary)]">
              远程只读
            </span>
          )}
          {freshnessText && (
            <span className="font-mono text-[10.5px] tabular-nums">{freshnessText}</span>
          )}
        </div>

        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-[var(--theme-text-secondary)] transition-colors hover:bg-[var(--theme-surface-elevated)] hover:text-[var(--theme-text)] sm:h-6"
        >
          <Info className="size-3 shrink-0" />
          <span>口径说明</span>
          {open ? <ChevronUp className="size-3" /> : <ChevronDown className="size-3" />}
        </button>
      </div>

      {open && (
        <div className="mt-2 grid grid-cols-1 gap-2 border-t border-[var(--theme-border)]/70 pt-2 text-[11px] leading-relaxed text-[var(--theme-text-secondary)] sm:grid-cols-2 lg:grid-cols-3">
          <div className="space-y-0.5">
            <div className="font-semibold text-[var(--theme-text)]">统计范围与时间窗</div>
            <div className="font-mono text-[10.5px] text-[var(--theme-text-muted)] tabular-nums">
              区间：{windowRangeText}
            </div>
            <div>
              精确总计 <span className="font-mono font-medium text-[var(--theme-text)]">{formatExactNumber(summary.totals.totalTokens)}</span> tokens
              （{formatExactNumber(summary.totals.callCount)} 轮 · 缓存省 {formatUsd(summary.totals.cacheSavedUsd)}）。
            </div>
            {excludesClaudeNote && (
              <div className="text-[10.5px] text-[var(--theme-text-muted)]">
                「全部」仅汇总 Antigravity 与 Pi，独立 Claude 订阅账号请点上方独立池胶囊单独查看。
              </div>
            )}
          </div>

          <div className="space-y-0.5">
            <div className="font-semibold text-[var(--theme-text)]">等效成本与缓存口径</div>
            <div>
              等效成本（<span className="font-mono font-medium text-[var(--theme-text)]">{formatUsd(summary.totals.estimatedCostUsd)}</span>）按各模型公开 API 单价估算，非订阅实付账单。
            </div>
            <div className="text-[10.5px] text-[var(--theme-text-muted)]">
              缓存命中率 = 缓存读取 / (新增输入 + 缓存读取)；单次新会话首轮记为冷启动，不计入真掉缓存。
            </div>
          </div>

          <div className="space-y-0.5">
            <div className="font-semibold text-[var(--theme-text)]">本机/副机与周校准规则</div>
            {summary.totals.peerTotalTokens !== undefined && !isClaudePoolSource ? (
              <div className="font-mono text-[10.5px] text-[var(--theme-text-muted)] tabular-nums">
                本机 {formatTokens(summary.totals.localTotalTokens ?? 0)} · 远端同步 {formatTokens(summary.totals.peerTotalTokens)}
              </div>
            ) : (
              <div className="text-[10.5px] text-[var(--theme-text-muted)]">当前仅含本机/当前选中源数据。</div>
            )}
            <div className="text-[10.5px] text-[var(--theme-text-muted)]">
              周满额反算与燃尽预测仅在单池当前 7d 整池视图生效；远程镜像为只读模式，周剩随本机快照同步。
            </div>
          </div>
        </div>
      )}
    </section>
  );
});
