/**
 * Input: React 状态与副作用钩子、QuotaResetEvent 类型、@/lib/format 重置类型与倒计时工具、SourceSwitcherBar 品牌 Logo（GoogleMark/ClaudeMark）、@/components/ui 基础组件与 lucide-react 图标。
 * Output: 导出 PoolBrandMark 配额池品牌图标、cleanDisplayResetNote 备注降噪工具、ResetCalendarLegend 极简二项图例、ResetDayDetailPanel 当日明细面板、ResetCalendarList 重置记录明细卡片及 ResetPairedRow 类型。
 * Pos: 配合 ResetCalendarPage 用 Google / Claude 品牌图标直览所属池，以绿/黄两态清晰区分自然重置与提前重置，并在记录区提供 Gemini/Claude 快捷筛选且过滤系统冗余信息（src/components/ResetCalendarList.tsx）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { useEffect, useRef, useState } from "react";
import { Trash2 } from "lucide-react";
import type { QuotaResetEvent } from "@/types/telemetry";
import {
  formatCycleCountdown,
  formatDateTime,
  resolveResetCalendarItemMeta,
  toLocalDayKey,
  type ResetCalendarItem,
  type ResetOriginKind,
} from "@/lib/format";
import { ClaudeMark, GoogleMark } from "@/components/SourceSwitcherBar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

export const POOL_LABEL: Record<QuotaResetEvent["pool"], string> = {
  all: "双池",
  gemini: "Gemini",
  claude: "Claude",
};

export const RESET_ORIGIN_SHORT_LABEL: Record<ResetOriginKind, string> = {
  natural: "自然重置",
  early: "提前重置",
};

export const RESET_ORIGIN_BADGE_CLS: Record<ResetOriginKind, string> = {
  natural: "border-emerald-500/45 bg-emerald-500/10 text-emerald-800 dark:text-emerald-300",
  early: "border-amber-500/50 bg-amber-500/14 text-amber-800 dark:text-amber-300",
};

/** 按配额池直接渲染 Google / Claude 品牌 Logo（双池并排显示），免去记颜色成本 */
export function PoolBrandMark({
  pool,
  sizeClass = "size-3",
}: {
  pool: QuotaResetEvent["pool"];
  sizeClass?: string;
}) {
  if (pool === "gemini") return <GoogleMark className={`${sizeClass} shrink-0`} />;
  if (pool === "claude") return <ClaudeMark className={`${sizeClass} shrink-0`} />;
  return (
    <span className="inline-flex shrink-0 items-center -space-x-0.5">
      <GoogleMark className={`${sizeClass} shrink-0`} />
      <ClaudeMark className={`${sizeClass} shrink-0`} />
    </span>
  );
}

/** 极简二项图例：图标自带品牌识别，绿=自然重置，黄=提前重置 */
export function ResetCalendarLegend() {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[11px] text-[var(--theme-text-muted)]">
      <span className="inline-flex items-center gap-1.5 text-[var(--theme-text)]">
        <span className="inline-block size-3 rounded-[4px] border border-emerald-500/55 bg-emerald-500/15" />
        自然重置
      </span>
      <span className="inline-flex items-center gap-1.5 text-[var(--theme-text)]">
        <span className="inline-block size-3 rounded-[4px] border border-amber-500/60 bg-amber-500/20" />
        提前重置
      </span>
    </div>
  );
}

const REDUNDANT_RESET_NOTE_RE =
  /(自动检测|本机校准|全网共识|官方周周期重置|官方提前重置|官方重置|中途重置|^周[一二三四五六日天]?(自然|提前|强制)?重置$|^(自然|提前)重置$)/;

/** 过滤仅重复状态/采集来源的系统模板备注（如「自动检测」「本机校准」），仅保留有业务含义的自定义备注 */
export function cleanDisplayResetNote(note?: string): string {
  const trimmed = (note || "").trim();
  if (!trimmed || REDUNDANT_RESET_NOTE_RE.test(trimmed)) return "";
  return trimmed;
}

/** 渲染月历选中日期的展开明细面板（仅展示时间、品牌、自然/提前类型及必要说明，无冗余采集标签） */
export function ResetDayDetailPanel({
  dayKey,
  items,
  nowMs,
  onClose,
}: {
  dayKey: string;
  items: ResetCalendarItem[];
  nowMs: number;
  onClose: () => void;
}) {
  if (items.length === 0) return null;
  return (
    <div className="mt-3 rounded-xl border border-[var(--theme-border)] bg-[var(--theme-surface-muted)]/45 p-3 text-xs">
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="font-mono font-semibold text-[var(--theme-text)] tabular-nums">{dayKey}</span>
        <button
          type="button"
          onClick={onClose}
          className="cursor-pointer text-[11px] text-[var(--theme-text-muted)] hover:text-[var(--theme-text)]"
        >
          关闭
        </button>
      </div>
      <div className="space-y-1.5">
        {items.map((it) => {
          const meta = resolveResetCalendarItemMeta(it, nowMs);
          const isActual = meta.state === "actual";
          const isEarly = isActual && meta.resetOrigin === "early";
          const isUpcoming = meta.state === "upcoming";
          const cleanNote = isActual ? cleanDisplayResetNote(it.note) : "";
          return (
            <div
              key={it.key}
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--theme-border)] bg-[var(--theme-surface-solid)] px-2.5 py-1.5"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <span className={isUpcoming ? "opacity-70" : ""}>
                  <PoolBrandMark pool={it.pool} sizeClass="size-3.5" />
                </span>
                <span className="font-mono font-semibold text-[var(--theme-text)] tabular-nums">
                  {it.timeText}
                </span>
                <Badge variant="secondary" className="h-4.5 px-1.5 text-[10px]">
                  {POOL_LABEL[it.pool]}
                </Badge>
                <Badge
                  variant="outline"
                  className={`h-4.5 px-1.5 text-[10px] ${
                    isEarly
                      ? RESET_ORIGIN_BADGE_CLS.early
                      : isUpcoming
                        ? "border-dashed border-emerald-500/55 bg-emerald-500/8 text-emerald-700 dark:text-emerald-300"
                        : RESET_ORIGIN_BADGE_CLS.natural
                  }`}
                >
                  {isEarly ? (it.keepCycleEnd ? "中途重置 · 到期不变" : "提前重置") : isUpcoming ? "自然重置 · 预计" : "自然重置"}
                </Badge>
                {!isActual && meta.originTimeText && (
                  <span className="text-[10.5px] text-[var(--theme-text-muted)]">
                    源自 {meta.originTimeText} 满 7 天
                  </span>
                )}
                {cleanNote && (
                  <span className="truncate text-[11px] text-[var(--theme-text-muted)]">{cleanNote}</span>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export interface ResetPairedRow {
  reset: QuotaResetEvent;
  actual?: ResetCalendarItem;
  natural?: ResetCalendarItem;
}

export interface ResetCalendarListProps {
  rows: ResetPairedRow[];
  loading: boolean;
  nowMs: number;
  readOnly?: boolean;
  selectedDayKey: string | null;
  onJumpToDay: (tsMs: number, dayKey: string) => void;
  onDeleteReset: (id: string) => Promise<void> | void;
}

/**
 * 职责：渲染重置记录倒序明细列表，用品牌图标与清晰徽章区分自然重置/提前重置；支持点击行跳转月历定位及 5 秒二次确认删除（远程只读镜像自动隐藏无效删除按钮）。
 */
export function ResetCalendarList({
  rows,
  loading,
  nowMs,
  readOnly = false,
  selectedDayKey,
  onJumpToDay,
  onDeleteReset,
}: ResetCalendarListProps) {
  const [poolFilter, setPoolFilter] = useState<"all" | "gemini" | "claude">("all");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const confirmTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (confirmTimerRef.current !== null) window.clearTimeout(confirmTimerRef.current);
    };
  }, []);

  const armDelete = (id: string) => {
    setConfirmDeleteId(id);
    if (confirmTimerRef.current !== null) window.clearTimeout(confirmTimerRef.current);
    confirmTimerRef.current = window.setTimeout(() => {
      setConfirmDeleteId((cur) => (cur === id ? null : cur));
      confirmTimerRef.current = null;
    }, 5000);
  };

  const triggerDelete = (id: string) => {
    if (confirmDeleteId !== id) {
      armDelete(id);
      return;
    }
    if (confirmTimerRef.current !== null) {
      window.clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = null;
    }
    setConfirmDeleteId(null);
    void onDeleteReset(id);
  };

  const visibleRows =
    poolFilter === "all"
      ? rows
      : rows.filter((r) => r.reset.pool === "all" || r.reset.pool === poolFilter);
  const countText =
    poolFilter === "all" ? String(rows.length) : `${visibleRows.length}/${rows.length}`;

  return (
    <Card className="gap-3 py-4">
      <CardHeader className="px-5 pb-0">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <CardTitle className="text-[13px] font-semibold tracking-tight text-[var(--theme-text)]">
              重置记录
            </CardTitle>
            <Badge
              variant="secondary"
              className="theme-accent-pill h-5 rounded-full border px-2 font-mono text-[11px] tabular-nums"
            >
              {countText}
            </Badge>
          </div>
          <div className="flex items-center gap-1 rounded-lg border border-[var(--theme-border)] bg-[var(--theme-surface-muted)]/50 p-0.5 text-[11px]">
            {(
              [
                { id: "all", label: "全部" },
                { id: "gemini", label: "Gemini" },
                { id: "claude", label: "Claude" },
              ] as const
            ).map((opt) => {
              const active = poolFilter === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setPoolFilter(opt.id !== "all" && active ? "all" : opt.id)}
                  className={`inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-2 transition-colors ${
                    active
                      ? "bg-[var(--theme-surface-solid)] font-semibold text-[var(--theme-text)] shadow-2xs"
                      : "text-[var(--theme-text-muted)] hover:text-[var(--theme-text)]"
                  }`}
                >
                  {opt.id !== "all" && <PoolBrandMark pool={opt.id} sizeClass="size-2.5" />}
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>
      </CardHeader>
      <CardContent className="px-5">
        {loading ? (
          <div className="py-6 text-center text-xs text-[var(--theme-text-muted)]">
            加载中...
          </div>
        ) : visibleRows.length === 0 ? (
          <div className="rounded-xl border border-dashed border-[var(--theme-border)] py-6 text-center text-xs text-[var(--theme-text-muted)]">
            暂无记录
          </div>
        ) : (
          <div className="divide-y divide-[var(--theme-border)]">
            {visibleRows.map(({ reset, actual, natural }) => {
              const tsMs = actual?.timestampMs ?? Date.parse(reset.timestamp);
              const dayKey = actual?.dayKey ?? (Number.isFinite(tsMs) ? toLocalDayKey(new Date(tsMs)) : "");
              const startText = formatDateTime(reset.timestamp).slice(0, 11);
              const natText = natural
                ? formatDateTime(new Date(natural.timestampMs).toISOString()).slice(0, 11)
                : "-";
              const origin: ResetOriginKind = actual?.resetOrigin ?? (reset.source === "shared" ? "early" : "natural");
              const superseded = natural?.supersededByMs != null;
              const remMs = natural ? Math.max(0, natural.timestampMs - nowMs) : 0;
              const cleanNote = cleanDisplayResetNote(reset.note);
              const isHighlighted = Boolean(selectedDayKey && dayKey === selectedDayKey);
              const isConfirming = confirmDeleteId === reset.id;
              const isShared = reset.source === "shared";

              return (
                <div
                  key={reset.id}
                  className={`flex items-center justify-between gap-2 rounded-lg px-1.5 py-2 text-xs transition-colors ${
                    isHighlighted ? "bg-[var(--theme-accent-soft)]/70" : "hover:bg-[var(--theme-surface-muted)]/40"
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => {
                      if (Number.isFinite(tsMs) && dayKey) onJumpToDay(tsMs, dayKey);
                    }}
                    title="点击跳转到月历对应日期"
                    className="flex min-w-0 flex-1 cursor-pointer flex-wrap items-center gap-x-2 gap-y-1 text-left"
                  >
                    <span className="font-mono font-semibold text-[var(--theme-text)] tabular-nums">
                      {startText}
                    </span>
                    <Badge variant="secondary" className="h-5 gap-1 rounded-md px-1.5 text-[10px]">
                      <PoolBrandMark pool={reset.pool} sizeClass="size-2.5" />
                      {POOL_LABEL[reset.pool]}
                    </Badge>
                    <Badge
                      variant="outline"
                      className={`h-5 rounded-md px-1.5 text-[10px] ${RESET_ORIGIN_BADGE_CLS[origin]}`}
                    >
                      {reset.keepCycleEnd ? "中途重置" : RESET_ORIGIN_SHORT_LABEL[origin]}
                    </Badge>
                    {superseded && actual?.actualDurationMs ? (
                      <span className="font-mono text-[11px] text-[var(--theme-text-muted)] tabular-nums">
                        持续 {formatCycleCountdown(actual.actualDurationMs)}
                      </span>
                    ) : remMs > 0 ? (
                      <>
                        <span className="font-mono text-[11px] text-[var(--theme-text-muted)] tabular-nums">
                          → {natText}{reset.keepCycleEnd ? "（到期不变）" : ""}
                        </span>
                        <Badge className="h-5 rounded-md bg-emerald-600 px-1.5 text-[10px] text-white tabular-nums">
                          剩 {formatCycleCountdown(remMs)}
                        </Badge>
                      </>
                    ) : (
                      <span className="font-mono text-[11px] text-[var(--theme-text-muted)] tabular-nums">
                        {reset.keepCycleEnd ? "已到期" : "满 7 天"}
                      </span>
                    )}
                    {cleanNote && (
                      <span className="truncate text-[11px] text-[var(--theme-text-muted)]">
                        {cleanNote}
                      </span>
                    )}
                  </button>
                  {!readOnly && (
                    <Button
                      type="button"
                      size="xs"
                      variant={isConfirming ? "destructive" : "ghost"}
                      aria-label={
                        isConfirming
                          ? isShared
                            ? "确认隐藏公共记录"
                            : "确认删除记录"
                          : isShared
                            ? "隐藏公共记录"
                            : "删除记录"
                      }
                      title={
                        isConfirming
                          ? "再次点击确认操作（5 秒后自动取消）"
                          : isShared
                            ? "仅本机隐藏此公共记录"
                            : "删除记录"
                      }
                      onClick={() => triggerDelete(reset.id)}
                      className={
                        isConfirming
                          ? "h-7 shrink-0 rounded-md px-2 text-[11px]"
                          : "h-7 w-7 shrink-0 rounded-md p-0 text-[var(--theme-text-muted)] hover:text-rose-600"
                      }
                    >
                      {isConfirming ? (isShared ? "确认隐藏" : "确认删除") : <Trash2 className="size-3.5" />}
                    </Button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
