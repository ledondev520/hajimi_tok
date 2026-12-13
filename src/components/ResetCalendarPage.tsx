/**
 * Input: React 状态与副作用钩子、QuotaResetEvent 类型、@/lib/format 日历事件构造与时间格式化工具、@/lib/theme 主题控制器、@/components/ui 基础组件与 lucide-react 图标。
 * Output: 导出 ResetCalendarPage 独立重置日历与登记管理页面（挂载于 /calendar 路由，账号下拉仅列参与 Antigravity 周配额重置的非 Pi 源）。
 * Pos: 可视化展示每一次实际登记重置与 +7 天自然重置日期对照，过滤 Pi 独立试点池源并支持在线登记/删除重置时间（src/components/ResetCalendarPage.tsx）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  Plus,
  Trash2,
} from "lucide-react";
import type { DataSourceInfo, QuotaResetEvent } from "@/types/telemetry";
import {
  buildResetCalendarItems,
  formatCycleCountdown,
  formatDateTime,
  resolveResetCalendarItemMeta,
  toLocalDayKey,
  type ResetCalendarItem,
  type ResetCalendarItemState,
} from "@/lib/format";
import { useAvatarMilestoneState } from "@/lib/avatarMilestones";
import type { ThemeController } from "@/lib/theme";
import { BrandLogo } from "@/components/BrandLogo";
import { GithubRepoButton } from "@/components/GithubRepoButton";
import { ThemeSwitcher } from "@/components/ThemeSwitcher";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { TooltipProvider } from "@/components/ui/tooltip";

const WEEKDAYS = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"]; // 月历表头（周一为首列）
const POOL_LABEL: Record<QuotaResetEvent["pool"], string> = {
  all: "双池",
  gemini: "Gemini",
  claude: "Claude",
};
const ACTUAL_POOL_BG: Record<QuotaResetEvent["pool"], string> = {
  all: "bg-emerald-600",
  gemini: "bg-sky-600",
  claude: "bg-violet-600",
};
const NATURAL_DOT_CLS: Record<Exclude<ResetCalendarItemState, "actual">, string> = {
  upcoming: "border border-dashed border-amber-500 bg-amber-500/25",
  completed: "border border-dashed border-[var(--theme-border-strong)] bg-[var(--theme-surface-muted)]",
  superseded: "border border-dashed border-[var(--theme-border)] bg-[var(--theme-surface-muted)] opacity-55",
};
const NATURAL_PILL_CLS: Record<Exclude<ResetCalendarItemState, "actual">, string> = {
  upcoming: "border border-dashed border-amber-500/75 bg-amber-500/12 font-medium text-amber-800 dark:text-amber-300",
  completed: "border border-dashed border-[var(--theme-border-strong)]/60 bg-[var(--theme-surface-muted)]/60 text-[var(--theme-text-muted)]",
  superseded: "border border-dashed border-[var(--theme-border)] bg-[var(--theme-surface-muted)]/50 text-[var(--theme-text-muted)] opacity-60 line-through",
};
const NATURAL_DETAIL_DOT_CLS: Record<Exclude<ResetCalendarItemState, "actual">, string> = {
  upcoming: "bg-amber-500",
  completed: "bg-[var(--theme-border-strong)]",
  superseded: "bg-[var(--theme-border)]",
};

/** 判断数据源是否为独立非 Antigravity 池源（Pi 或独立 Claude 订阅池） */
const isNonQuotaSourceId = (id: string) => id.startsWith("pi:") || id.includes(":pi:") || id.startsWith("claude:");

/** 选取首个参与 Antigravity 周配额重置的源（全部被过滤时回退原首个源） */
const firstQuotaSourceId = (list: DataSourceInfo[]) =>
  (list.find((s) => s.kind !== "pi" && s.kind !== "claude" && !isNonQuotaSourceId(s.id)) ?? list[0])?.id ?? "";

/** 将 Date 对象格式化为 datetime-local 输入框所需的 YYYY-MM-DDTHH:mm 本地文本 */
function toDatetimeLocalValue(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${toLocalDayKey(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * 职责：渲染独立重置日历页面，支持登记/删除每次重置时刻，并在月历与明细表中对照「实际重置」与「+7 天自然重置」。
 * 思路：1) 读写 /api/resets 持久化至 ~/.hamiji-sta/resets.json；2) 复用 buildResetCalendarItems 生成双轨日历项；3) 以标准周一到周日网格展示全月重置节点。
 * 返回值：完整独立页面节点。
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
  // 0. 主题、重置记录列表、当前查看月份、选中日期与登记表单状态
  const avatar = useAvatarMilestoneState(0, theme.resolvedMode, true);
  const [sources, setSources] = useState<DataSourceInfo[]>(() => initialSources ?? []);
  // 账号下拉仅展示参与 Antigravity 周配额重置的源：过滤 Pi 独立试点池源，全被过滤时保留原列表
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
  const [resets, setResets] = useState<QuotaResetEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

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
  const [viewYear, setViewYear] = useState(() => new Date(nowMs).getFullYear());
  const [viewMonth, setViewMonth] = useState(() => new Date(nowMs).getMonth()); // 0-based

  const [inputDatetime, setInputDatetime] = useState(() => {
    const d = new Date();
    d.setMinutes(0, 0, 0);
    return toDatetimeLocalValue(d);
  });
  const [inputPool, setInputPool] = useState<QuotaResetEvent["pool"]>("all");
  const [inputNote, setInputNote] = useState("");
  const sourceQuery = activeSource ? `?source=${encodeURIComponent(activeSource)}` : "";

  useEffect(() => {
    // 路由内跳转已有主面板传入的 sources 时零请求直用；直开 /calendar 则走 lite=1 极速元数据路径免触发全历史聚合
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

  const handleAddReset = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = new Date(inputDatetime);
    if (Number.isNaN(parsed.getTime())) {
      setErrorMsg("请选择有效的日期时间");
      return;
    }
    const reqSource = activeSource;
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/resets${sourceQuery}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          timestamp: parsed.toISOString(),
          pool: inputPool,
          note: inputNote.trim(),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { resets?: QuotaResetEvent[]; error?: string };
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      if (activeSourceRef.current !== reqSource) return;
      setResets(Array.isArray(data.resets) ? data.resets : []);
      setInputNote("");
      setViewYear(parsed.getFullYear());
      setViewMonth(parsed.getMonth());
    } catch (err) {
      if (activeSourceRef.current === reqSource) {
        setErrorMsg(err instanceof Error ? err.message : "登记失败");
      }
    } finally {
      setSubmitting(false);
    }
  };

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

  // 1.1. 构造双轨日历事件并按本地日期分组
  const calendarItems = useMemo(() => buildResetCalendarItems(resets, nowMs), [resets, nowMs]);
  const itemsByDay = useMemo(() => {
    const map = new Map<string, ResetCalendarItem[]>();
    for (const item of calendarItems) {
      const list = map.get(item.dayKey) ?? [];
      list.push(item);
      map.set(item.dayKey, list);
    }
    return map;
  }, [calendarItems]);

  // 1.2. 构造当前月的 6×7 或 5×7 日期格子（周一作为第一列）
  const todayKey = useMemo(() => toLocalDayKey(new Date(nowMs)), [nowMs]);
  const monthCells = useMemo(() => {
    const firstDay = new Date(viewYear, viewMonth, 1);
    const startOffset = (firstDay.getDay() + 6) % 7; // 周一=0 .. 周日=6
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

  // 1.3. 整理倒序重置记录对照表（关联对应 +7d 自然重置与实际时长）
  const pairedRows = useMemo(() => {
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
                    setLoading(true);
                    const url = new URL(window.location.href);
                    url.searchParams.set("source", next);
                    window.history.replaceState(null, "", url.toString());
                  }}
                >
                  <SelectTrigger
                    aria-label="切换重置日历账号"
                    size="sm"
                    className="h-7 max-w-[110px] rounded-lg px-2 text-xs sm:h-8 sm:min-w-[116px] sm:max-w-none sm:px-2.5"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {quotaSources.map((src) => (
                      <SelectItem key={src.id} value={src.id}>
                        {src.accountEmail && !src.label.toLowerCase().includes(src.accountEmail.toLowerCase())
                          ? `${src.label} · ${src.accountEmail}`
                          : src.label}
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

        <main className="mx-auto max-w-[1320px] space-y-5 px-4 py-5 sm:px-6">
          {errorMsg && (
            <div
              role="alert"
              className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-700 dark:text-rose-300"
            >
              {errorMsg}
            </div>
          )}

          {/* 极简登记条（移动端两行整齐网格，桌面端单行对齐） */}
          <Card className="py-3.5 sm:py-4">
            <CardContent className="px-3.5 sm:px-5">
              <form
                onSubmit={handleAddReset}
                className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:gap-2.5"
              >
                <div className="flex items-center gap-2">
                  <Input
                    type="datetime-local"
                    value={inputDatetime}
                    onChange={(e) => setInputDatetime(e.target.value)}
                    aria-label="重置日期与时间"
                    required
                    className="h-8 min-w-0 flex-1 rounded-lg font-mono text-xs tabular-nums sm:w-48 sm:flex-none"
                  />
                  <Select
                    value={inputPool}
                    onValueChange={(v) => setInputPool(v as QuotaResetEvent["pool"])}
                  >
                    <SelectTrigger
                      aria-label="配额池"
                      size="sm"
                      className="h-8 w-24 shrink-0 rounded-lg text-xs"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">双池</SelectItem>
                      <SelectItem value="gemini">Gemini</SelectItem>
                      <SelectItem value="claude">Claude</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <Input
                    type="text"
                    value={inputNote}
                    onChange={(e) => setInputNote(e.target.value)}
                    placeholder="备注（可选）"
                    className="h-8 min-w-0 flex-1 rounded-lg text-xs"
                  />
                  <Button
                    type="submit"
                    size="sm"
                    disabled={submitting}
                    className="h-8 shrink-0 rounded-lg px-3.5 text-xs"
                  >
                    <Plus className="size-3.5" />
                    {submitting ? "保存中" : "登记"}
                  </Button>
                </div>
              </form>
            </CardContent>
          </Card>

          {/* 月历视图：同时标注实际重置与 +7 天自然重置 */}
          <Card className="gap-3 py-4">
            <CardHeader className="px-5 pb-0">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2.5">
                  <CalendarDays className="theme-accent-icon size-4" />
                  <CardTitle className="text-[13px] font-semibold tracking-tight text-[var(--theme-text)] tabular-nums">
                    {viewYear} 年 {viewMonth + 1} 月
                  </CardTitle>
                  <div className="flex items-center gap-1">
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      aria-label="上一月"
                      onClick={() => shiftMonth(-1)}
                      className="h-7 w-7 rounded-md p-0"
                    >
                      <ChevronLeft className="size-3.5" />
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      onClick={() => {
                        const t = new Date();
                        setViewYear(t.getFullYear());
                        setViewMonth(t.getMonth());
                      }}
                      className="h-7 rounded-md px-2.5 text-[11px]"
                    >
                      今天
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      aria-label="下一月"
                      onClick={() => shiftMonth(1)}
                      className="h-7 w-7 rounded-md p-0"
                    >
                      <ChevronRight className="size-3.5" />
                    </Button>
                  </div>
                </div>

                {/* 直观图例：分池实底（实际重置）+ 三态虚线（预计 / 已满 / 已提前重置覆盖） */}
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[11px] text-[var(--theme-text-muted)]">
                  <span className="inline-flex items-center gap-1.5">
                    <span className="inline-block size-2 rounded-full bg-sky-600" />
                    Gem
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="inline-block size-2 rounded-full bg-violet-600" />
                    Cla
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="inline-block size-2 rounded-full bg-emerald-600" />
                    双池
                  </span>
                  <span aria-hidden="true" className="text-[var(--theme-border-strong)]">|</span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="inline-block size-2 rounded-xs border border-dashed border-amber-500 bg-amber-500/15" />
                    待到期 +7d
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="inline-block size-2 rounded-xs border border-dashed border-[var(--theme-border-strong)] bg-[var(--theme-surface-muted)]" />
                    已满 7d
                  </span>
                  <span className="inline-flex items-center gap-1 rounded border border-dashed border-[var(--theme-border)] bg-[var(--theme-surface-muted)]/50 px-1.5 py-px text-[10px] line-through opacity-75">
                    被提前重置
                  </span>
                </div>
              </div>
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

                      {/* 移动端（<640px）：色点/短条指示器，避免截成 0… 1… 残字，点击下方展开当日完整明细 */}
                      {hasItems && (
                        <div className="flex flex-wrap items-center justify-center gap-1 pt-0.5 sm:hidden">
                          {dayItems.map((it) => {
                            const meta = resolveResetCalendarItemMeta(it, nowMs);
                            const dotCls =
                              meta.state === "actual"
                                ? ACTUAL_POOL_BG[it.pool]
                                : NATURAL_DOT_CLS[meta.state];
                            return (
                              <span
                                key={it.key}
                                className={`inline-block h-2 w-2 rounded-full ${dotCls}`}
                                aria-label={`${meta.pillLabel} ${meta.statusLabel}`}
                              />
                            );
                          })}
                        </div>
                      )}

                      {/* 桌面端（>=640px）：完整时间胶囊 + 悬浮明细 */}
                      <div className="hidden space-y-1 sm:block">
                        {dayItems.map((it) => {
                          const meta = resolveResetCalendarItemMeta(it, nowMs);
                          const pillCls =
                            meta.state === "actual"
                              ? `${ACTUAL_POOL_BG[it.pool]} text-white`
                              : NATURAL_PILL_CLS[meta.state];

                          const pillTitle = [
                            `${meta.statusLabel} · ${POOL_LABEL[it.pool]}`,
                            formatDateTime(new Date(it.timestampMs).toISOString()),
                            meta.originTimeText ? `源自 ${meta.originTimeText} 重置 +7 天` : "",
                            meta.supersededTimeText ? `已于 ${meta.supersededTimeText} 提前重置` : "",
                            it.note || "",
                          ]
                            .filter(Boolean)
                            .join("\n");

                          return (
                            <div
                              key={it.key}
                              title={pillTitle}
                              className={`cursor-pointer truncate rounded-md px-1.5 py-0.5 font-mono text-[10px] leading-tight tabular-nums ${pillCls}`}
                            >
                              {meta.pillLabel}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* 点击月历中有事件的日期后，在下方即刻展示当日重置详情（手机端点击色点秒读具体时刻） */}
              {selectedDayKey && (itemsByDay.get(selectedDayKey)?.length ?? 0) > 0 && (
                <div className="mt-3 rounded-xl border border-[var(--theme-border)] bg-[var(--theme-surface-muted)]/45 p-3 text-xs">
                  <div className="mb-2 flex items-center justify-between gap-2">
                    <span className="font-mono font-semibold text-[var(--theme-text)] tabular-nums">
                      {selectedDayKey}
                    </span>
                    <button
                      type="button"
                      onClick={() => setSelectedDayKey(null)}
                      className="cursor-pointer text-[11px] text-[var(--theme-text-muted)] hover:text-[var(--theme-text)]"
                    >
                      关闭
                    </button>
                  </div>
                  <div className="space-y-1.5">
                    {(itemsByDay.get(selectedDayKey) ?? []).map((it) => {
                      const meta = resolveResetCalendarItemMeta(it, nowMs);
                      const dotCls =
                        meta.state === "actual"
                          ? ACTUAL_POOL_BG[it.pool]
                          : NATURAL_DETAIL_DOT_CLS[meta.state];
                      return (
                        <div
                          key={it.key}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--theme-border)] bg-[var(--theme-surface-solid)] px-2.5 py-1.5"
                        >
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                            <span className={`inline-block size-2 shrink-0 rounded-full ${dotCls}`} />
                            <span
                              className={`font-mono font-semibold text-[var(--theme-text)] tabular-nums ${
                                meta.state === "superseded" ? "line-through opacity-70" : ""
                              }`}
                            >
                              {it.timeText}
                            </span>
                            <Badge variant="secondary" className="h-4.5 px-1.5 text-[10px]">
                              {meta.statusLabel} · {POOL_LABEL[it.pool]}
                            </Badge>
                            {meta.supersededTimeText && (
                              <span className="text-[10.5px] text-[var(--theme-text-muted)]">
                                已于 {meta.supersededTimeText} 提前重置
                                {meta.originTimeText ? `（源自 ${meta.originTimeText}）` : ""}
                              </span>
                            )}
                            {!meta.supersededTimeText && meta.originTimeText && (
                              <span className="text-[10.5px] text-[var(--theme-text-muted)]">
                                源自 {meta.originTimeText} 重置
                              </span>
                            )}
                            {it.note && (
                              <span className="truncate text-[11px] text-[var(--theme-text-muted)]">
                                {it.note}
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </CardContent>
          </Card>

          {/* 极简记录清单 */}
          <Card className="gap-3 py-4">
            <CardHeader className="px-5 pb-0">
              <div className="flex items-center gap-2">
                <CardTitle className="text-[13px] font-semibold tracking-tight text-[var(--theme-text)]">
                  重置记录
                </CardTitle>
                <Badge
                  variant="secondary"
                  className="theme-accent-pill h-5 rounded-full border px-2 font-mono text-[11px] tabular-nums"
                >
                  {resets.length}
                </Badge>
              </div>
            </CardHeader>
            <CardContent className="px-5">
              {loading ? (
                <div className="py-6 text-center text-xs text-[var(--theme-text-muted)]">
                  加载中...
                </div>
              ) : pairedRows.length === 0 ? (
                <div className="rounded-xl border border-dashed border-[var(--theme-border)] py-6 text-center text-xs text-[var(--theme-text-muted)]">
                  暂无记录
                </div>
              ) : (
                <div className="divide-y divide-[var(--theme-border)]">
                  {pairedRows.map(({ reset, actual, natural }) => {
                    const startText = formatDateTime(reset.timestamp).slice(0, 11);
                    const natText = natural
                      ? formatDateTime(new Date(natural.timestampMs).toISOString()).slice(0, 11)
                      : "-";
                    const superseded = natural?.supersededByMs != null;
                    const remMs = natural ? Math.max(0, natural.timestampMs - nowMs) : 0;
                    return (
                      <div
                        key={reset.id}
                        className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-xs"
                      >
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          <span className="font-mono font-semibold text-[var(--theme-text)] tabular-nums">
                            {startText}
                          </span>
                          <Badge variant="secondary" className="h-5 rounded-md px-1.5 text-[10px]">
                            {POOL_LABEL[reset.pool]}
                          </Badge>
                          {reset.source === "shared" && (
                            <Badge
                              variant="outline"
                              className="theme-accent-pill h-5 rounded-md px-1.5 text-[10px]"
                            >
                              公共
                            </Badge>
                          )}
                          <span className="font-mono text-[11px] text-[var(--theme-text-muted)] tabular-nums">
                            → {natText}
                          </span>
                          {superseded && actual?.actualDurationMs ? (
                            <Badge
                              variant="outline"
                              className="h-5 rounded-md border-amber-500/40 px-1.5 text-[10px] text-amber-700 tabular-nums dark:text-amber-300"
                            >
                              提前 · {formatCycleCountdown(actual.actualDurationMs)}
                            </Badge>
                          ) : remMs > 0 ? (
                            <Badge className="h-5 rounded-md bg-emerald-600 px-1.5 text-[10px] text-white tabular-nums">
                              剩余 {formatCycleCountdown(remMs)}
                            </Badge>
                          ) : (
                            <Badge
                              variant="outline"
                              className="h-5 rounded-md px-1.5 text-[10px] text-[var(--theme-text-muted)]"
                            >
                              满 7d
                            </Badge>
                          )}
                          {reset.note && (
                            <span className="truncate text-[var(--theme-text-muted)]">
                              {reset.note}
                            </span>
                          )}
                        </div>
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          aria-label={reset.source === "shared" ? "隐藏公共记录" : "删除记录"}
                          title={reset.source === "shared" ? "仅本机隐藏此公共记录" : "删除记录"}
                          onClick={() => void handleDeleteReset(reset.id)}
                          className="h-7 w-7 rounded-md p-0 text-[var(--theme-text-muted)] hover:text-rose-600"
                        >
                          <Trash2 className="size-3.5" />
                        </Button>
                      </div>
                    );
                  })}
                </div>
              )}
            </CardContent>
          </Card>
        </main>
      </div>
    </TooltipProvider>
  );
}
