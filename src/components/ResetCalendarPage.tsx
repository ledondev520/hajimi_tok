/**
 * Input: React 状态与副作用钩子、QuotaResetEvent 类型、@/lib/format 日历事件构造与网格合并工具、@/lib/theme 主题控制器、SourceSwitcherBar 隐私/别名工具、ResetCalendarList 清单组件、@/components/ui 基础组件与 lucide-react 图标。
 * Output: 导出 ResetCalendarPage 独立重置日历页面（挂载于 /calendar 路由，直接用 Google / Claude 品牌 Logo 展示全池重置、以绿/黄区分自然与提前重置、提供下轮倒计时速览、隐私脱敏账号切换与清单跳转定位）。
 * Pos: 纯浏览型配额重置月历（自动读取本机实时配额与公共重置波次，免手工填写，点击月历或清单速览历史重置节点）（src/components/ResetCalendarPage.tsx）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
} from "lucide-react";
import type { DataSourceInfo, QuotaResetEvent } from "@/types/telemetry";
import {
  buildResetCalendarItems,
  filterCalendarGridItems,
  formatCycleCountdown,
  formatDateTime,
  resolveResetCalendarItemMeta,
  toLocalDayKey,
  type ResetCalendarItem,
} from "@/lib/format";
import { useAvatarMilestoneState } from "@/lib/avatarMilestones";
import { isLoopbackOrigin } from "@/lib/summaryCache";
import type { ThemeController } from "@/lib/theme";
import { BrandLogo } from "@/components/BrandLogo";
import { GithubRepoButton } from "@/components/GithubRepoButton";
import {
  cleanDisplayResetNote,
  POOL_LABEL,
  PoolBrandMark,
  ResetCalendarLegend,
  ResetCalendarList,
  ResetDayDetailPanel,
  type ResetPairedRow,
} from "@/components/ResetCalendarList";
import {
  maskAccountEmail,
  maskEmailInLabel,
  readStoredShowEmail,
  readStoredSourceAliases,
  SOURCE_PREFS_EVENT,
} from "@/components/SourceSwitcherBar";
import { ThemeSwitcher } from "@/components/ThemeSwitcher";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { TooltipProvider } from "@/components/ui/tooltip";

const WEEKDAYS = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"]; // 月历表头（周一为首列）
const NATURAL_CHIP_CLS =
  "border border-emerald-500/50 bg-emerald-500/12 text-[var(--theme-text)]";
const UPCOMING_NATURAL_CHIP_CLS =
  "border border-dashed border-emerald-500/60 bg-emerald-500/8 text-emerald-800 dark:text-emerald-300";
const EARLY_CHIP_CLS =
  "border border-amber-500/55 bg-amber-500/15 text-amber-900 dark:text-amber-200";

/** 判断数据源是否为独立非 Antigravity 池源（Pi 或独立 Claude 订阅池） */
const isNonQuotaSourceId = (id: string) => id.startsWith("pi:") || id.includes(":pi:") || id.startsWith("claude:");

/** 选取首个参与 Antigravity 周配额重置的源（全部被过滤时回退原首个源） */
const firstQuotaSourceId = (list: DataSourceInfo[]) =>
  (list.find((s) => s.kind !== "pi" && s.kind !== "claude" && !isNonQuotaSourceId(s.id)) ?? list[0])?.id ?? "";

/** 复用主面板隐私与自定义别名策略格式化账号下拉展示文本 */
function formatSourceOptionLabel(
  src: DataSourceInfo,
  aliases: Record<string, string>,
  showEmail: boolean
): string {
  const custom = aliases[src.id]?.trim();
  const base = custom || (showEmail ? src.label : maskEmailInLabel(src.label, src.accountEmail));
  if (!src.accountEmail) return base;
  const displayEmail = showEmail ? src.accountEmail : maskAccountEmail(src.accountEmail);
  if (
    base.toLowerCase().includes(src.accountEmail.toLowerCase()) ||
    base.toLowerCase().includes(displayEmail.toLowerCase())
  ) {
    return base;
  }
  return `${base} · ${displayEmail}`;
}

/**
 * 职责：渲染独立重置日历页面，支持登记/删除每次重置时刻，并在月历与明细表中明确区分「自然重置 / 提前重置 / 公共公布」与「+7 天自然重置」。
 * 思路：1) 读写 /api/resets 持久化至 ~/.hamiji-sta/resets.json；2) 复用 buildResetCalendarItems 生成带来源标注的双轨日历项；3) 顶栏展示各池下轮自然重置倒计时与池子筛选，支持点击空日期快速补登与清单定位。
 */
export function ResetCalendarPage({
  theme,
  onNavigateHome,
  initialSources,
}: {
  theme: ThemeController;
  onNavigateHome?: () => void;
  initialSources?: DataSourceInfo[];
}) {
  const avatar = useAvatarMilestoneState(0, theme.resolvedMode, true);
  const [sources, setSources] = useState<DataSourceInfo[]>(() => initialSources ?? []);
  const [sourceAliases, setSourceAliases] = useState<Record<string, string>>(() => readStoredSourceAliases());
  const [showEmail, setShowEmail] = useState<boolean>(() => readStoredShowEmail());
  const quotaSources = useMemo(() => {
    const filtered = sources.filter((s) => s.kind !== "pi" && s.kind !== "claude" && !isNonQuotaSourceId(s.id));
    return filtered.length > 0 ? filtered : sources;
  }, [sources]);
  const [selectedDayKey, setSelectedDayKey] = useState<string | null>(null);
  const [activeSource, setActiveSource] = useState<string>(() => {
    try {
      const raw = new URLSearchParams(window.location.search).get("source")?.trim() || "";
      return raw && raw !== "all" && !isNonQuotaSourceId(raw) ? raw : "";
    } catch {
      return "";
    }
  });
  const activeSourceRef = useRef(activeSource);
  activeSourceRef.current = activeSource;
  const loadAbortRef = useRef<AbortController | null>(null);
  const loadSeqRef = useRef(0);
  const calendarCardRef = useRef<HTMLDivElement | null>(null);
  const [resets, setResets] = useState<QuotaResetEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const isReadOnlyMirror = !isLoopbackOrigin();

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

  useEffect(() => {
    if (typeof window === "undefined") return;
    const syncPrefs = () => {
      setSourceAliases(readStoredSourceAliases());
      setShowEmail(readStoredShowEmail());
    };
    window.addEventListener(SOURCE_PREFS_EVENT, syncPrefs);
    window.addEventListener("storage", syncPrefs);
    return () => {
      window.removeEventListener(SOURCE_PREFS_EVENT, syncPrefs);
      window.removeEventListener("storage", syncPrefs);
    };
  }, []);

  const [viewYear, setViewYear] = useState(() => new Date(nowMs).getFullYear());
  const [viewMonth, setViewMonth] = useState(() => new Date(nowMs).getMonth());
  const sourceQuery = activeSource ? `?source=${encodeURIComponent(activeSource)}` : "";

  useEffect(() => {
    if (initialSources && initialSources.length > 0) {
      setSources(initialSources);
      if (!activeSource && initialSources.length > 1) setActiveSource(firstQuotaSourceId(initialSources));
      return;
    }
    let cancelled = false;
    fetch("/api/sources?lite=1")
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { sources?: DataSourceInfo[] } | null) => {
        if (cancelled || !data?.sources) return;
        setSources(data.sources);
        if (!activeSource && data.sources.length > 1) {
          setActiveSource(firstQuotaSourceId(data.sources));
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [initialSources]);

  useEffect(() => {
    document.title = "MiTok · 重置日历";
    return () => {
      document.title = "MiTok";
    };
  }, []);

  const loadResets = useCallback(async () => {
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    const reqSeq = ++loadSeqRef.current;
    try {
      const res = await fetch(`/api/resets${sourceQuery}`, { signal: controller.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { resets?: QuotaResetEvent[] };
      if (reqSeq !== loadSeqRef.current) return;
      setResets(Array.isArray(data.resets) ? data.resets : []);
      setErrorMsg(null);
    } catch (err) {
      if (controller.signal.aborted || reqSeq !== loadSeqRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : "加载重置记录失败");
    } finally {
      if (reqSeq === loadSeqRef.current) setLoading(false);
    }
  }, [sourceQuery]);

  useEffect(() => {
    void loadResets();
    return () => {
      loadAbortRef.current?.abort();
    };
  }, [loadResets]);

  const handleDeleteReset = async (id: string) => {
    const reqSource = activeSource;
    try {
      const res = await fetch(`/api/resets/${encodeURIComponent(id)}${sourceQuery}`, {
        method: "DELETE",
      });
      const data = (await res.json().catch(() => ({}))) as { resets?: QuotaResetEvent[]; error?: string };
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      if (activeSourceRef.current !== reqSource) return;
      setResets(Array.isArray(data.resets) ? data.resets : []);
    } catch (err) {
      if (activeSourceRef.current === reqSource) {
        setErrorMsg(err instanceof Error ? err.message : "删除失败");
      }
    }
  };

  // 1.1. 构造双轨日历事件并过滤网格展示项（去掉已作废的幽灵 +7d，并合并同日/24h 内已落盘的自然重置）
  const calendarItems = useMemo(() => buildResetCalendarItems(resets, nowMs), [resets, nowMs]);
  const gridItems = useMemo(() => filterCalendarGridItems(calendarItems), [calendarItems]);
  const itemsByDay = useMemo(() => {
    const map = new Map<string, ResetCalendarItem[]>();
    for (const item of gridItems) {
      const list = map.get(item.dayKey) ?? [];
      list.push(item);
      map.set(item.dayKey, list);
    }
    return map;
  }, [gridItems]);

  // 1.2. 构造当前月的 6×7 或 5×7 日期格子（周一作为第一列）
  const todayKey = useMemo(() => toLocalDayKey(new Date(nowMs)), [nowMs]);
  const monthCells = useMemo(() => {
    const firstDay = new Date(viewYear, viewMonth, 1);
    const startOffset = (firstDay.getDay() + 6) % 7;
    const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();
    const totalCells = Math.ceil((startOffset + daysInMonth) / 7) * 7;
    const cells: Array<{ date: Date; dayKey: string; inMonth: boolean }> = [];
    for (let i = 0; i < totalCells; i++) {
      const d = new Date(viewYear, viewMonth, 1 - startOffset + i);
      cells.push({
        date: d,
        dayKey: toLocalDayKey(d),
        inMonth: d.getMonth() === viewMonth,
      });
    }
    return cells;
  }, [viewYear, viewMonth]);

  const shiftMonth = (delta: number) => {
    const d = new Date(viewYear, viewMonth + delta, 1);
    setViewYear(d.getFullYear());
    setViewMonth(d.getMonth());
  };

  // 1.3. 整理倒序重置记录对照表（关联对应 +7d 自然重置与来源标注）
  const pairedRows = useMemo<ResetPairedRow[]>(() => {
    const natById = new Map<string, ResetCalendarItem>();
    const actById = new Map<string, ResetCalendarItem>();
    for (const it of calendarItems) {
      if (it.kind === "natural") natById.set(it.resetId, it);
      else actById.set(it.resetId, it);
    }
    return [...resets]
      .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))
      .map((r) => ({
        reset: r,
        actual: actById.get(r.id),
        natural: natById.get(r.id),
      }));
  }, [resets, calendarItems]);

  // 1.4. 提取各池即将到来的下一轮 +7d 自然重置倒计时（供顶部摘要条一眼速览）
  const upcomingSummary = useMemo(() => {
    return (["gemini", "claude"] as const)
      .map((pool) => {
        const hit = pairedRows.find(
          (row) =>
            (row.reset.pool === pool || row.reset.pool === "all") &&
            row.natural &&
            row.natural.supersededByMs == null &&
            row.natural.timestampMs > nowMs
        );
        if (!hit?.natural) return null;
        return {
          pool,
          label: POOL_LABEL[pool],
          dayKey: hit.natural.dayKey,
          tsMs: hit.natural.timestampMs,
          dateText: formatDateTime(new Date(hit.natural.timestampMs).toISOString()).slice(0, 11),
          remText: formatCycleCountdown(hit.natural.timestampMs - nowMs),
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
  }, [pairedRows, nowMs]);

  const handleJumpToDay = useCallback((tsMs: number, dayKey: string) => {
    const d = new Date(tsMs);
    if (!Number.isNaN(d.getTime())) {
      setViewYear(d.getFullYear());
      setViewMonth(d.getMonth());
    }
    setSelectedDayKey(dayKey);
    calendarCardRef.current?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
  }, []);

  return (
    <TooltipProvider delayDuration={120}>
      <div className="theme-canvas min-h-screen">
        <header className="theme-header sticky top-0 z-30 border-b pt-[env(safe-area-inset-top)]">
          <div className="mx-auto flex max-w-[1320px] flex-wrap items-center justify-between gap-2 px-3 py-2 sm:px-6 sm:py-2.5">
            <div className="flex min-w-0 items-center gap-2">
              <BrandLogo avatar={avatar.active} resolvedMode={theme.resolvedMode} />
              <h1 className="shrink-0 text-[13px] font-semibold tracking-tight text-[var(--theme-text)]">
                重置日历
              </h1>
              {quotaSources.length > 1 && (
                <Select
                  value={activeSource || quotaSources[0].id}
                  onValueChange={(next) => {
                    setActiveSource(next);
                    setSelectedDayKey(null);
                    setLoading(true);
                    const url = new URL(window.location.href);
                    url.searchParams.set("source", next);
                    window.history.replaceState(null, "", url.toString());
                  }}
                >
                  <SelectTrigger
                    aria-label="切换重置日历账号"
                    size="sm"
                    className="h-7 max-w-[130px] rounded-lg px-2 text-xs sm:h-8 sm:min-w-[128px] sm:max-w-[260px] sm:px-2.5"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {quotaSources.map((src) => (
                      <SelectItem key={src.id} value={src.id}>
                        {formatSourceOptionLabel(src, sourceAliases, showEmail)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
              <Button variant="outline" size="xs" asChild className="h-7 shrink-0 rounded-lg px-2 text-xs sm:h-8 sm:px-2.5">
                <a
                  href="/"
                  aria-label="返回主面板"
                  onClick={(e) => {
                    if (onNavigateHome && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
                      e.preventDefault();
                      onNavigateHome();
                    }
                  }}
                >
                  <ArrowLeft className="size-3.5" />
                  <span className="hidden sm:inline">返回面板</span>
                </a>
              </Button>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <ThemeSwitcher theme={theme} avatar={avatar} />
              <GithubRepoButton />
            </div>
          </div>
        </header>

        <main className="mx-auto max-w-[1320px] space-y-4 px-4 py-5 sm:px-6">
          {errorMsg && (
            <div
              role="alert"
              className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-700 dark:text-rose-300"
            >
              {errorMsg}
            </div>
          )}

          {/* 月历视图：全池直出，以 Google / Claude 品牌 Logo 取代色块，绿/黄两态区分自然与提前重置 */}
          <Card ref={calendarCardRef} className="gap-3 py-4">
            <CardHeader className="space-y-2.5 px-5 pb-0">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <CalendarDays className="theme-accent-icon size-4" />
                  <CardTitle className="text-[13px] font-semibold tracking-tight text-[var(--theme-text)] tabular-nums">
                    {viewYear} 年 {viewMonth + 1} 月
                  </CardTitle>
                  <div className="flex items-center gap-1">
                    <Button type="button" variant="outline" size="xs" aria-label="上一月" onClick={() => shiftMonth(-1)} className="h-7 w-7 rounded-md p-0">
                      <ChevronLeft className="size-3.5" />
                    </Button>
                    <Button
                      type="button" variant="outline" size="xs"
                      onClick={() => {
                        const t = new Date();
                        setViewYear(t.getFullYear());
                        setViewMonth(t.getMonth());
                      }}
                      className="h-7 rounded-md px-2.5 text-[11px]"
                    >
                      今天
                    </Button>
                    <Button type="button" variant="outline" size="xs" aria-label="下一月" onClick={() => shiftMonth(1)} className="h-7 w-7 rounded-md p-0">
                      <ChevronRight className="size-3.5" />
                    </Button>
                  </div>
                </div>
                <ResetCalendarLegend />
              </div>

              {/* 下轮自然重置速览（有未到期周期时展示，点击直跳对应日期） */}
              {upcomingSummary.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                  {upcomingSummary.map((u) => (
                    <button
                      key={u.pool}
                      type="button"
                      onClick={() => handleJumpToDay(u.tsMs, u.dayKey)}
                      className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[var(--theme-border)] bg-[var(--theme-surface-solid)] px-2.5 py-0.5 text-[11px] text-[var(--theme-text)] transition-colors hover:border-[var(--theme-border-strong)] tabular-nums"
                    >
                      <PoolBrandMark pool={u.pool} sizeClass="size-3" />
                      <span className="text-[var(--theme-text-muted)]">下轮自然</span>
                      <span className="font-mono font-medium">{u.dateText}</span>
                      <span className="font-mono text-emerald-700 dark:text-emerald-300">剩 {u.remText}</span>
                    </button>
                  ))}
                </div>
              )}
            </CardHeader>

            <CardContent className="px-3 sm:px-5">
              <div className="grid grid-cols-7 gap-1 text-center text-[11px] font-medium text-[var(--theme-text-muted)] sm:gap-1.5">
                {WEEKDAYS.map((w) => (
                  <div key={w} className="py-1 sm:py-1.5">
                    {w}
                  </div>
                ))}
              </div>
              <div className="grid grid-cols-7 gap-1 sm:gap-1.5">
                {monthCells.map((cell) => {
                  const isToday = cell.dayKey === todayKey;
                  const dayItems = itemsByDay.get(cell.dayKey) ?? [];
                  const hasItems = dayItems.length > 0;
                  const isSelected = selectedDayKey === cell.dayKey;
                  return (
                    <div
                      key={cell.dayKey}
                      role={hasItems ? "button" : undefined}
                      tabIndex={hasItems ? 0 : undefined}
                      title={hasItems ? "点击查看当日重置明细" : undefined}
                      onClick={() => {
                        if (!hasItems) return;
                        setSelectedDayKey((prev) => (prev === cell.dayKey ? null : cell.dayKey));
                      }}
                      onKeyDown={(e) => {
                        if (!hasItems) return;
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          setSelectedDayKey((prev) => (prev === cell.dayKey ? null : cell.dayKey));
                        }
                      }}
                      className={`min-h-[54px] rounded-xl border p-1.5 text-left transition-colors sm:min-h-[84px] sm:p-2 ${
                        hasItems ? "cursor-pointer" : ""
                      } ${
                        isSelected
                          ? "border-[var(--theme-accent)] bg-[var(--theme-accent-soft)] ring-1 ring-[var(--theme-accent)]"
                          : isToday
                            ? "border-[var(--theme-border-strong)] bg-[var(--theme-accent-soft)]"
                            : cell.inMonth
                              ? "border-[var(--theme-border)] bg-[var(--theme-surface-solid)] hover:border-[var(--theme-border-strong)]"
                              : "border-[var(--theme-border)]/50 bg-[var(--theme-surface-muted)]/40 opacity-50"
                      }`}
                    >
                      <div className="mb-1 flex items-center justify-center sm:mb-1.5 sm:justify-start">
                        <span
                          className={`inline-flex size-5 items-center justify-center rounded-full font-mono text-[11px] tabular-nums ${
                            isToday
                              ? "bg-[var(--theme-accent)] font-bold text-[var(--theme-accent-contrast)]"
                              : "text-[var(--theme-text-secondary)]"
                          }`}
                        >
                          {cell.date.getDate()}
                        </span>
                      </div>

                      {/* 移动端/窄屏（<640px）：绿框=自然重置、黄框=提前重置，纯品牌 Logo 单行紧凑不撑高 */}
                      {hasItems && (
                        <div className="flex flex-wrap items-center justify-center gap-1 pt-0.5 sm:hidden">
                          {dayItems.map((it) => {
                            const meta = resolveResetCalendarItemMeta(it, nowMs);
                            const isEarly = meta.state === "actual" && meta.resetOrigin === "early";
                            const isUpcoming = meta.state === "upcoming";
                            const chipCls = isEarly
                              ? EARLY_CHIP_CLS
                              : isUpcoming
                                ? UPCOMING_NATURAL_CHIP_CLS
                                : NATURAL_CHIP_CLS;
                            return (
                              <span
                                key={it.key}
                                className={`inline-flex h-5 min-w-5 items-center justify-center rounded-[5px] px-1 ${chipCls}`}
                                aria-label={`${POOL_LABEL[it.pool]} ${isEarly ? "提前重置" : isUpcoming ? "自然重置（预计）" : "自然重置"}`}
                              >
                                <span className={isUpcoming ? "opacity-70" : ""}>
                                  <PoolBrandMark pool={it.pool} sizeClass="size-3" />
                                </span>
                              </span>
                            );
                          })}
                        </div>
                      )}

                      {/* 桌面端（>=640px）：品牌 Logo + 时间胶囊（绿框=自然重置、黄框=提前重置） */}
                      <div className="hidden space-y-1 sm:block">
                        {dayItems.map((it) => {
                          const meta = resolveResetCalendarItemMeta(it, nowMs);
                          const isActual = meta.state === "actual";
                          const isEarly = isActual && meta.resetOrigin === "early";
                          const isUpcoming = meta.state === "upcoming";
                          const pillCls = isEarly
                            ? EARLY_CHIP_CLS
                            : isUpcoming
                              ? UPCOMING_NATURAL_CHIP_CLS
                              : NATURAL_CHIP_CLS;

                          const pillTitle = [
                            `${isEarly ? "提前重置" : isUpcoming ? "自然重置（预计）" : "自然重置"} · ${POOL_LABEL[it.pool]}`,
                            formatDateTime(new Date(it.timestampMs).toISOString()),
                            !isActual && meta.originTimeText ? `源自 ${meta.originTimeText} 满 7 天` : "",
                            isActual ? cleanDisplayResetNote(it.note) : "",
                          ]
                            .filter(Boolean)
                            .join("\n");

                          return (
                            <div
                              key={it.key}
                              title={pillTitle}
                              className={`flex cursor-pointer items-center gap-1 truncate rounded-md px-1.5 py-0.5 font-mono text-[10px] leading-tight tabular-nums ${pillCls}`}
                            >
                              <span className={isUpcoming ? "opacity-70" : ""}>
                                <PoolBrandMark pool={it.pool} sizeClass="size-2.5" />
                              </span>
                              <span className="truncate font-medium">
                                {isUpcoming ? `${it.timeText} 预计` : it.timeText}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>

              {selectedDayKey && (
                <ResetDayDetailPanel
                  dayKey={selectedDayKey}
                  items={itemsByDay.get(selectedDayKey) ?? []}
                  nowMs={nowMs}
                  onClose={() => setSelectedDayKey(null)}
                />
              )}
            </CardContent>
          </Card>

          <ResetCalendarList
            rows={pairedRows}
            loading={loading}
            nowMs={nowMs}
            readOnly={isReadOnlyMirror}
            selectedDayKey={selectedDayKey}
            onJumpToDay={handleJumpToDay}
            onDeleteReset={handleDeleteReset}
          />
        </main>
      </div>
    </TooltipProvider>
  );
}
