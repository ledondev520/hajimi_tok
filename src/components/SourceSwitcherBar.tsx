/**
 * Input: DataSourceInfo、SourcePoolQuotaBadge、ClaudePoolQuotaStatus 与 PeerSyncStatus 类型、@/lib/format 与 @/lib/quotaForecast 格式化工具、@/components/KpiWeeklyQuotaBar 固定周期格式化函数、@/components/ui/tooltip 与 lucide-react 图标。
 * Output: 导出 SourceSwitcherBar 单行横滑极简多账号切换条与多机设备切换条（账号条采用统一横滑交互承载全部、Antigravity、Pi Ultra 与独立分开的各 Claude 账号胶囊，支持邮箱打码/开闭眼切换、就地自定义账号别名持久化、5h/7d 双窗余量直览，且独立 Claude 账号与“全部”总账严格隔离）及可复用的别名/邮箱脱敏读写工具。
 * Pos: 看板顶部紧凑账号与多机双层状态条层（src/components/SourceSwitcherBar.tsx），与家庭车账号选择器共享自定义短名与邮箱隐私开关。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { memo, useEffect, useRef, useState } from "react";
import { Check, CloudDownload, Eye, EyeOff, Laptop, Layers, Monitor, Pencil, Terminal, Users, X } from "lucide-react";
import type { DataSourceInfo, PeerSyncStatus, SourcePoolQuotaBadge } from "@/types/telemetry";
import { formatDateTime, formatPercent, formatTokens, formatUsd } from "@/lib/format";
import { formatPeerAgeShort } from "@/lib/quotaForecast";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { formatThirdPartyWindowLabel } from "@/components/KpiWeeklyQuotaBar";

/** SourceSwitcherBar 组件入参 */
export interface SourceSwitcherBarProps {
  sources: DataSourceInfo[]; // 本机发现的全部数据源及各自当前筛选下的消耗
  activeSource: string; // 当前选中源 ID（"all" 或具体 sourceId）
  onSelectSource: (sourceId: string) => void; // 切换数据源回调
  activeModel?: string; // 可选：顶栏当前激活的模型/配额池筛选（非空时隐藏当前筛选下零流量的非选中账号）
  peerStatuses?: PeerSyncStatus[]; // 可选：远端副机实时同步健康状态清单
  activePeer?: string; // 可选：当前单独聚焦查看的远端副机 peerId（空串表示全部设备汇总）
  onSelectPeer?: (peerId: string) => void; // 可选：点击副机徽标切换单机视角或再次点击返回全部汇总
  localTotalTokens?: number; // 可选：当前视图主看板本机消耗 Token（用于多机条悬浮提示本机已计入）
}

const SOURCE_ALIAS_STORAGE_KEY = "mitok_source_aliases_v1";
const SOURCE_EMAIL_VISIBLE_KEY = "mitok_source_show_email_v1";
export const SOURCE_PREFS_EVENT = "mitok-source-prefs-changed";

/** 对邮箱执行隐私打码（如 alice123456@example.com -> al***@example.com） */
export function maskAccountEmail(email: string): string {
  const trimmed = String(email || "").trim();
  const at = trimmed.indexOf("@");
  if (at <= 0) return trimmed;
  const local = trimmed.slice(0, at);
  const domain = trimmed.slice(at);
  const keep = local.length <= 2 ? 1 : 2;
  return `${local.slice(0, keep)}***${domain}`;
}

/** 替换标签内嵌的明文邮箱为打码格式 */
export function maskEmailInLabel(label: string, email?: string): string {
  const rawEmail = String(email || "").trim();
  if (!rawEmail) return label;
  const idx = label.toLowerCase().indexOf(rawEmail.toLowerCase());
  if (idx < 0) return label;
  return `${label.slice(0, idx)}${maskAccountEmail(rawEmail)}${label.slice(idx + rawEmail.length)}`;
}

export function readStoredSourceAliases(): Record<string, string> {
  if (typeof window === "undefined") return {};
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(SOURCE_ALIAS_STORAGE_KEY) || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string" && v.trim()) out[k] = v.trim().slice(0, 24);
    }
    return out;
  } catch {
    return {};
  }
}

export function readStoredShowEmail(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(SOURCE_EMAIL_VISIBLE_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeStoredShowEmail(next: boolean): void {
  if (typeof window === "undefined") return;
  try { window.localStorage.setItem(SOURCE_EMAIL_VISIBLE_KEY, next ? "1" : "0"); } catch { /* ignore */ }
  window.dispatchEvent(new Event(SOURCE_PREFS_EVENT));
}

/** 将周剩余百分比格式化为紧凑文本（整数去 .0，小数保留 1 位） */
function formatQuotaPct(pct: number): string {
  if (!Number.isFinite(pct)) return "--";
  const clamped = Math.max(0, Math.min(100, pct));
  return `${clamped.toFixed(1).replace(/\.0$/, "")}%`;
}

/** 按剩余配额比例选择语义色调（>=50% 绿、20~50% 琥珀、<20% 红） */
function quotaToneText(pct: number): string {
  if (pct >= 50) return "text-emerald-600 dark:text-emerald-400";
  if (pct >= 20) return "text-amber-600 dark:text-amber-400";
  return "text-rose-600 dark:text-rose-400";
}

/** 构造单池配额详细悬浮文案 */
function formatQuotaTooltipLine(poolLabel: string, badge: SourcePoolQuotaBadge): string {
  const srcText = badge.source === "live" ? "实时" : "校准";
  const resetText = badge.resetTime ? ` · 重置 ${formatDateTime(badge.resetTime).slice(0, 11)}` : "";
  return `${poolLabel} ${formatQuotaPct(badge.remainingPct)}（${srcText}${resetText}）`;
}

/** Google 四色 G 品牌标识（替代抽象字母 G 与色块，移动端与桌面端一眼可辨） */
export function GoogleMark({ className = "size-3 shrink-0" }: { className?: string } = {}) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden="true">
      <path
        fill="#EA4335"
        d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"
      />
      <path
        fill="#4285F4"
        d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
      />
      <path
        fill="#34A853"
        d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
      />
      <path
        fill="#FBBC05"
        d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"
      />
    </svg>
  );
}

/** Claude 星芒品牌标识（替代抽象字母 C 与色块，移动端与桌面端一眼可辨） */
export function ClaudeMark({ className = "size-3 shrink-0" }: { className?: string } = {}) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden="true">
      <path
        fill="#D97757"
        d="M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z"
      />
    </svg>
  );
}

/** 紧凑内联周剩余百分比标记（以 Google / Claude 品牌 Logo 直览配额） */
function InlineQuotaBadge({
  provider,
  badge,
}: {
  provider: "google" | "claude";
  badge: SourcePoolQuotaBadge;
}) {
  const providerName = provider === "google" ? "Google Gemini" : "Claude";
  return (
    <span
      className="inline-flex items-center gap-1 font-mono text-[10.5px] tabular-nums"
      aria-label={`${providerName} 周剩余 ${formatQuotaPct(badge.remainingPct)}`}
    >
      {provider === "google" ? <GoogleMark /> : <ClaudeMark />}
      <span className={`font-medium ${quotaToneText(badge.remainingPct)}`}>
        {badge.source === "calibrated" ? "~" : ""}
        {formatQuotaPct(badge.remainingPct)}
      </span>
    </span>
  );
}

/** 单个远端副机同步健康与单机视角切换徽标（常态线性图标、选中态加粗高亮，再次点击退出单机视角） */
function PeerStatusChip({
  peer,
  active = false,
  onToggle,
}: {
  peer: PeerSyncStatus;
  active?: boolean;
  onToggle?: () => void;
}) {
  const dotCls =
    peer.status === "online"
      ? "bg-emerald-500"
      : peer.status === "stale"
        ? "bg-amber-500"
        : "bg-slate-400 dark:bg-slate-500";
  const statusText =
    peer.status === "online" ? "在线" : peer.status === "stale" ? "同步滞后" : "离线";
  const chipCls = active
    ? "border-[var(--theme-accent-border)] bg-[var(--theme-accent-soft)] text-[var(--theme-text)] shadow-[0_1px_2px_rgba(0,0,0,0.04)]"
    : "border-[var(--theme-border)] bg-[var(--theme-surface-solid)] text-[var(--theme-text-secondary)] hover:border-[var(--theme-border-strong)] hover:bg-[var(--theme-surface-elevated)]";
  const content = (
    <>
      <span className={`size-1.5 shrink-0 rounded-full ${dotCls}`} />
      <CloudDownload
        className={`size-3 shrink-0 ${active ? "text-[var(--theme-accent-ink)]" : "text-[var(--theme-text-muted)]"}`}
        strokeWidth={active ? 2.3 : 1.75}
      />
      <span className={`max-w-[96px] truncate font-sans text-[11px] ${active ? "font-semibold" : "font-medium"} text-[var(--theme-text)]`}>
        {peer.label}
      </span>
      <span className="shrink-0 text-[10px] text-[var(--theme-text-muted)]">
        {formatPeerAgeShort(peer.ageMs).replace(/前$/, "")}
      </span>
      {active && <X className="size-2.5 shrink-0 text-[var(--theme-accent-ink)] opacity-75" strokeWidth={2.2} />}
    </>
  );
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {onToggle ? (
          <button
            type="button"
            aria-pressed={active}
            aria-label={active ? `退出 ${peer.label} 独立视图` : `查看 ${peer.label} 独立数据`}
            onClick={onToggle}
            className={`inline-flex h-7 max-w-full cursor-pointer items-center gap-1.5 rounded-lg border px-2 font-mono text-[10.5px] transition-colors tabular-nums ${chipCls}`}
          >
            {content}
          </button>
        ) : (
          <span className={`inline-flex h-7 max-w-full cursor-default items-center gap-1.5 rounded-lg border px-2 font-mono text-[10.5px] tabular-nums ${chipCls}`}>
            {content}
          </span>
        )}
      </TooltipTrigger>
      <TooltipContent className="space-y-1 p-2.5 text-[11px] tabular-nums">
        <div className="flex items-center justify-between gap-4 font-semibold">
          <span>{peer.label}（{peer.peerId}）</span>
          <span className="font-mono text-[10px] opacity-80">{statusText}</span>
        </div>
        <div className="font-mono text-[10.5px]">
          最近同步：{peer.syncedAt ? formatDateTime(peer.syncedAt) : "未知"}（{formatPeerAgeShort(peer.ageMs)}）
        </div>
        <div className="text-[10.5px] opacity-85">
          在窗会话 {peer.conversationCount} 条 ·{" "}
          {peer.hasLifetimeBaseline ? "已同步全历史基线" : "待补充全历史基线（副机拉最新代码推一次即可）"}
        </div>
        {onToggle && (
          <div className="border-t border-white/15 pt-1 text-[10px] opacity-80">
            {active ? "当前仅显示该设备 · 再次点击返回全部汇总" : "点击单独查看该设备数据"}
          </div>
        )}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * 职责：渲染上下分离的多账号切换条与多机设备切换条（账号与设备解耦，各自独享整行横滑宽度，绝不互相挤压）。
 * 参数：props — sources 数据源清单、activeSource 当前选中项、onSelectSource 切换回调、可选 peerStatuses 副机状态、activePeer/onSelectPeer 单机切换回调与 localTotalTokens。
 * 返回值：紧凑双层账号/多机状态条节点（单源且无副机时返回 null）。
 */
export const SourceSwitcherBar = memo(function SourceSwitcherBar({
  sources,
  activeSource,
  onSelectSource,
  activeModel = "",
  peerStatuses = [],
  activePeer = "",
  onSelectPeer,
  localTotalTokens,
}: SourceSwitcherBarProps) {
  const [aliases, setAliases] = useState<Record<string, string>>(() => readStoredSourceAliases());
  const [showEmail, setShowEmail] = useState<boolean>(() => readStoredShowEmail());
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState("");
  const [scrollFade, setScrollFade] = useState<{ left: boolean; right: boolean }>({ left: false, right: false });
  const railTrackRef = useRef<HTMLDivElement | null>(null);
  const pillNodesRef = useRef<Record<string, HTMLDivElement | null>>({});

  useEffect(() => {
    const el = railTrackRef.current;
    if (!el) return;
    const syncFade = () => {
      const left = el.scrollLeft > 4;
      const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 4;
      setScrollFade((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
    };
    syncFade();
    el.addEventListener("scroll", syncFade, { passive: true });
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(syncFade);
      ro.observe(el);
    }
    window.addEventListener("resize", syncFade);
    return () => {
      el.removeEventListener("scroll", syncFade);
      window.removeEventListener("resize", syncFade);
      ro?.disconnect();
    };
  }, [sources.length, activeModel, showEmail]);

  useEffect(() => {
    if (!activeSource || activeSource === "all") {
      const track = railTrackRef.current;
      if (track && typeof track.scrollTo === "function") {
        track.scrollTo({ left: 0, behavior: "smooth" });
      }
      return;
    }
    const el = pillNodesRef.current[activeSource];
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ behavior: "smooth", inline: "nearest", block: "nearest" });
    }
  }, [activeSource]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const syncPrefs = () => {
      setAliases(readStoredSourceAliases());
      setShowEmail(readStoredShowEmail());
    };
    window.addEventListener(SOURCE_PREFS_EVENT, syncPrefs);
    window.addEventListener("storage", syncPrefs);
    return () => {
      window.removeEventListener(SOURCE_PREFS_EVENT, syncPrefs);
      window.removeEventListener("storage", syncPrefs);
    };
  }, []);

  const activeModelKey = (activeModel || "").trim();
  const hasTraffic = (s: DataSourceInfo) =>
    s.totalTokens > 0 || s.callCount > 0 || s.estimatedCostUsd > 0;
  const visibleSources = activeModelKey
    ? (sources || []).filter((s) => {
        if (s.id === activeSource) return true;
        if (activeModelKey === "pool:claude") {
          return s.kind === "claude" || hasTraffic(s) || Boolean(s.weeklyQuota?.claude);
        }
        if (activeModelKey === "pool:gemini") {
          if (s.kind === "claude") return false;
          return hasTraffic(s) || Boolean(s.weeklyQuota?.gemini) || (s.kind === "pi" && Boolean(s.thirdPartyQuota));
        }
        return hasTraffic(s);
      })
    : (sources || []);
  const hasMultiSources = Boolean(visibleSources.length > 1 || (activeSource && activeSource !== "all" && visibleSources.length > 0));
  const hasPeers = peerStatuses.length > 0;
  if (!hasMultiSources && !hasPeers) return null;

  const toggleShowEmail = () => {
    setShowEmail((prev) => {
      const next = !prev;
      writeStoredShowEmail(next);
      return next;
    });
  };

  const commitAlias = (sourceId: string) => {
    const cleaned = draftName.trim().slice(0, 24);
    setAliases((prev) => {
      const next = { ...prev };
      if (cleaned) next[sourceId] = cleaned;
      else delete next[sourceId];
      try { window.localStorage.setItem(SOURCE_ALIAS_STORAGE_KEY, JSON.stringify(next)); } catch { /* ignore */ }
      if (typeof window !== "undefined") window.dispatchEvent(new Event(SOURCE_PREFS_EVENT));
      return next;
    });
    setEditingId(null);
  };

  const startEdit = (src: DataSourceInfo) => {
    setEditingId(src.id);
    setDraftName(aliases[src.id] || src.label);
  };

  const renderPeerRow = () => {
    const isAllDevices = !activePeer;
    return (
      <section
        aria-label="多机设备切换"
        className="theme-account-rail flex flex-nowrap items-center gap-1 overflow-x-auto rounded-xl border px-1.5 py-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              aria-pressed={isAllDevices}
              onClick={onSelectPeer ? () => onSelectPeer("") : undefined}
              className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg border px-2 text-xs whitespace-nowrap transition-all tabular-nums ${
                onSelectPeer ? "cursor-pointer" : "cursor-default"
              } ${
                isAllDevices
                  ? "border-[var(--theme-accent-border)] bg-[var(--theme-accent-soft)] font-semibold text-[var(--theme-text)] shadow-[0_1px_2px_rgba(0,0,0,0.04)]"
                  : "border-transparent text-[var(--theme-text-secondary)] hover:bg-[var(--theme-surface-elevated)] hover:text-[var(--theme-text)]"
              }`}
            >
              <span className={`size-1.5 shrink-0 rounded-full ${isAllDevices ? "bg-[var(--theme-accent)]" : "bg-[var(--theme-border-strong)]"}`} />
              <Laptop className="size-3.5 shrink-0 text-[var(--theme-text-muted)]" />
              <span>全部</span>
            </button>
          </TooltipTrigger>
          <TooltipContent className="space-y-1 p-2.5 text-[11px] tabular-nums">
            <div className="font-semibold">全部设备（本机 + {peerStatuses.length} 台副机）</div>
            {typeof localTotalTokens === "number" && localTotalTokens > 0 && (
              <div className="font-mono text-[10.5px]">本机已计入：{formatTokens(localTotalTokens)}</div>
            )}
            <div className="text-[10.5px] opacity-80">点副机单看该设备</div>
          </TooltipContent>
        </Tooltip>

        <span className="mx-0.5 h-3.5 w-px shrink-0 bg-[var(--theme-border)]" />

        {peerStatuses.map((p) => {
          const isActive = Boolean(activePeer && activePeer === p.peerId);
          return (
            <PeerStatusChip
              key={p.peerId}
              peer={p}
              active={isActive}
              onToggle={onSelectPeer ? () => onSelectPeer(isActive ? "" : p.peerId) : undefined}
            />
          );
        })}
      </section>
    );
  };

  if (!hasMultiSources) {
    return renderPeerRow();
  }

  const mainSources = visibleSources.filter((s) => s.kind !== "claude");
  const claudeSources = visibleSources.filter((s) => s.kind === "claude");
  const allCostUsd = mainSources.reduce((sum, s) => sum + s.estimatedCostUsd, 0);
  const allTokens = mainSources.reduce((sum, s) => sum + s.totalTokens, 0);
  const allTodayCostUsd = mainSources.reduce((sum, s) => sum + s.todayEstimatedCostUsd, 0);
  const allCalls = mainSources.reduce((sum, s) => sum + s.callCount, 0);
  const isAllActive = !activeSource || activeSource === "all";
  const hasMergedAccount = mainSources.some((s) => s.mergedKinds && s.mergedKinds.length > 1);
  const hasAnyEmail = mainSources.some((s) => Boolean(s.accountEmail));

  const renderSourcePill = (src: DataSourceInfo) => {
    const active = activeSource === src.id;
    const isEditing = editingId === src.id;
    const isClaudePool = src.kind === "claude";
    const customAlias = aliases[src.id];
    const compactDefaultLabel = src.kind === "pi" ? src.label.replace(/\s*·\s*Google AI Ultra\b/i, " Ultra") : src.label;
    const rawDisplayLabel = customAlias || compactDefaultLabel;
    const displayLabel = showEmail ? rawDisplayLabel : maskEmailInLabel(rawDisplayLabel, src.accountEmail);
    const isMergedT3Native = Boolean(src.mergedKinds?.includes("t3") && src.mergedKinds?.includes("native"));
    const kindLabel = isClaudePool
      ? "独立 Claude 账号"
      : isMergedT3Native
        ? "T3+原生"
        : src.kind === "t3"
          ? "T3"
          : src.kind === "native"
            ? "原生"
            : src.kind === "pi"
              ? src.id.includes("opencode")
                ? "OpenCode"
                : src.id.includes(":omp")
                  ? "omp"
                  : "Pi"
              : "目录";
    const gQuota = src.weeklyQuota?.gemini;
    const cQuota = src.weeklyQuota?.claude;
    const tpQuota = src.kind === "pi" ? src.thirdPartyQuota : undefined;
    const claudeQ = isClaudePool ? src.claudeQuota : undefined;
    const emailDistinct = Boolean(src.accountEmail && !displayLabel.toLowerCase().includes(src.accountEmail.toLowerCase()));
    const tooltipEmail = src.accountEmail ? (showEmail ? src.accountEmail : maskAccountEmail(src.accountEmail)) : "";

    if (isEditing) {
      return (
        <div
          key={src.id}
          className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-[var(--theme-accent-border)] bg-[var(--theme-surface)] px-1.5 text-xs"
        >
          <input
            type="text"
            autoFocus
            maxLength={24}
            value={draftName}
            placeholder={src.label}
            aria-label={`自定义 ${src.label} 名称`}
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => setDraftName(e.target.value)}
            onBlur={() => commitAlias(src.id)}
            onKeyDown={(e) => {
              if (e.key === "Enter") commitAlias(src.id);
              else if (e.key === "Escape") setEditingId(null);
            }}
            className="h-5 w-24 bg-transparent text-xs text-[var(--theme-text)] outline-none placeholder:text-[var(--theme-text-muted)]"
          />
          <button
            type="button"
            aria-label="保存自定义名称"
            onMouseDown={(e) => { e.preventDefault(); commitAlias(src.id); }}
            className="inline-flex size-4 cursor-pointer items-center justify-center rounded text-[var(--theme-accent)] hover:bg-[var(--theme-accent-soft)]"
          >
            <Check className="size-3" />
          </button>
        </div>
      );
    }

    return (
      <Tooltip key={src.id}>
        <TooltipTrigger asChild>
          <div
            ref={(el) => { pillNodesRef.current[src.id] = el; }}
            className={`group inline-flex h-7 shrink-0 items-center rounded-lg border text-xs whitespace-nowrap transition-all tabular-nums ${
              active
                ? "border-[var(--theme-accent-border)] bg-[var(--theme-accent-soft)] font-semibold text-[var(--theme-text)] shadow-[0_1px_2px_rgba(0,0,0,0.04)]"
                : "border-transparent text-[var(--theme-text-secondary)] hover:bg-[var(--theme-surface-elevated)] hover:text-[var(--theme-text)]"
            }`}
          >
            <button
              type="button"
              aria-pressed={active}
              onClick={() => onSelectSource(src.id)}
              onDoubleClick={() => startEdit(src)}
              className="inline-flex h-full cursor-pointer items-center gap-1.5 pl-2 pr-1.5"
            >
              <span className={`size-1.5 shrink-0 rounded-full ${active ? "bg-[var(--theme-accent)]" : "bg-[var(--theme-border-strong)]"}`} />
              {isClaudePool ? (
                <ClaudeMark />
              ) : src.kind === "t3" ? (
                <Layers className="size-3.5 shrink-0 text-[var(--theme-text-muted)]" strokeWidth={active ? 2.25 : 1.75} />
              ) : src.kind === "pi" ? (
                <Terminal className="size-3.5 shrink-0 text-[var(--theme-text-muted)]" strokeWidth={active ? 2.25 : 1.75} />
              ) : (
                <Monitor className="size-3.5 shrink-0 text-[var(--theme-text-muted)]" strokeWidth={active ? 2.25 : 1.75} />
              )}
              <span className="max-w-[136px] truncate">{displayLabel}</span>
              {showEmail && emailDistinct && src.accountEmail && (
                <span className="max-w-[160px] truncate font-mono text-[10.5px] font-normal text-[var(--theme-text-muted)]">
                  {src.accountEmail}
                </span>
              )}
              <span className="font-mono text-[11px] font-medium text-[var(--theme-text)]">
                {formatUsd(src.estimatedCostUsd)}
              </span>
              {(gQuota || cQuota) && (
                <span className="inline-flex shrink-0 items-center gap-1.5 border-l border-[var(--theme-border)] pl-1.5">
                  {gQuota && <InlineQuotaBadge provider="google" badge={gQuota} />}
                  {cQuota && <InlineQuotaBadge provider="claude" badge={cQuota} />}
                </span>
              )}
              {tpQuota && (
                <span className="inline-flex shrink-0 items-center border-l border-[var(--theme-border)] pl-1.5 font-mono text-[10.5px] tabular-nums">
                  <span
                    className={`font-medium ${
                      tpQuota.limitReached
                        ? "text-rose-600 dark:text-rose-400"
                        : quotaToneText(tpQuota.remainingPct)
                    }`}
                  >
                    {tpQuota.limitReached
                      ? tpQuota.limitReason === "429"
                        ? "429上限"
                        : "已达上限"
                      : formatQuotaPct(tpQuota.remainingPct)}
                  </span>
                </span>
              )}
              {claudeQ && (
                <span className="inline-flex shrink-0 items-center gap-1 border-l border-[var(--theme-border)] pl-1.5 font-mono text-[10.5px] tabular-nums">
                  {claudeQ.allLimitHit ? (
                    <span className="font-medium text-rose-600 dark:text-rose-400">触顶</span>
                  ) : (
                    <>
                      <span className={`font-medium ${claudeQ.sessionRemainingPct !== null ? quotaToneText(claudeQ.sessionRemainingPct) : "text-[var(--theme-text-muted)]"}`}>
                        5h {claudeQ.sessionRemainingPct !== null ? formatQuotaPct(claudeQ.sessionRemainingPct) : "--"}
                      </span>
                      <span className="opacity-35">·</span>
                      <span className={`font-medium ${claudeQ.weekRemainingPct !== null ? quotaToneText(claudeQ.weekRemainingPct) : "text-[var(--theme-text-muted)]"}`}>
                        7d {claudeQ.weekRemainingPct !== null ? formatQuotaPct(claudeQ.weekRemainingPct) : "--"}
                      </span>
                    </>
                  )}
                </span>
              )}
            </button>
            <button
              type="button"
              aria-label={`修改 ${displayLabel} 名称`}
              title="自定义名称（清空恢复默认）"
              onClick={() => startEdit(src)}
              className={`mr-1 inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded text-[var(--theme-text-muted)] transition-opacity hover:bg-[var(--theme-surface)] hover:text-[var(--theme-text)] ${
                active ? "opacity-65 hover:opacity-100" : "opacity-0 group-hover:opacity-75 hover:!opacity-100"
              }`}
            >
              <Pencil className="size-2.5" />
            </button>
          </div>
        </TooltipTrigger>
        <TooltipContent className="space-y-1 p-2.5 text-[11px] tabular-nums">
          <div className="flex items-center justify-between gap-4 font-semibold">
            <span>{displayLabel}</span>
            <span className="font-mono text-[10px] opacity-75">{kindLabel}</span>
          </div>
          {customAlias && customAlias !== src.label && (
            <div className="text-[10px] opacity-70">默认名：{src.label}</div>
          )}
          {tooltipEmail && (
            <div className="font-mono text-[10.5px] opacity-85">{tooltipEmail}</div>
          )}
          <div className="font-mono">
            {formatUsd(src.estimatedCostUsd)} · {formatTokens(src.totalTokens)} · 今日{" "}
            {formatUsd(src.todayEstimatedCostUsd)}
          </div>
          <div className="text-[10.5px] opacity-85">
            缓存命中 {formatPercent(src.cacheHitRate)} · {src.callCount.toLocaleString("en-US")} 轮调用
          </div>
          {(gQuota || cQuota) && (
            <div className="space-y-0.5 border-t border-white/15 pt-1 font-mono text-[10px] opacity-90">
              {gQuota && <div>{formatQuotaTooltipLine("Gemini 7d", gQuota)}</div>}
              {cQuota && <div>{formatQuotaTooltipLine("Claude 7d", cQuota)}</div>}
            </div>
          )}
          {src.kind === "pi" && (
            <div className="space-y-0.5 border-t border-white/15 pt-1 text-[10px] opacity-90">
              {tpQuota ? (
                <>
                  <div className="font-mono">
                    三方池 {formatThirdPartyWindowLabel(tpQuota.windowStart, tpQuota.windowEnd)}（{tpQuota.tier ?? (tpQuota.capUsd <= 100 ? "5x" : "20x")}）：{formatUsd(tpQuota.usedUsd)} / {formatUsd(tpQuota.capUsd)}
                    {tpQuota.limitReached
                      ? `（${tpQuota.limitReason === "429" ? "429 触发上限" : "已达上限"}）`
                      : `（余 ${formatQuotaPct(tpQuota.remainingPct)}）`}
                  </div>
                  {tpQuota.rateLimit429Count > 0 && (
                    <div className="font-mono text-rose-300">
                      429 限流报错 {tpQuota.rateLimit429Count} 次
                      {tpQuota.lastRateLimit429At ? ` · 最近 ${formatDateTime(tpQuota.lastRateLimit429At).slice(0, 11)}` : ""}
                    </div>
                  )}
                </>
              ) : (
                <div className="opacity-85">独立固定周期池（不计入 Antigravity 周配额）</div>
              )}
            </div>
          )}
          {isClaudePool && (
            <div className="space-y-0.5 border-t border-white/15 pt-1 font-mono text-[10px] opacity-90">
              {claudeQ?.accounts?.length ? (
                claudeQ.accounts.map((acc) => (
                  <div key={acc.host}>
                    {claudeQ.accounts.length > 1 ? `${acc.label}：` : ""}5h 余 {acc.sessionRemainingPct !== null ? formatQuotaPct(acc.sessionRemainingPct) : "--"}
                    {acc.sessionResetsAt ? ` (${formatDateTime(acc.sessionResetsAt).slice(6, 11)})` : ""} · 7d 余 {acc.weekRemainingPct !== null ? formatQuotaPct(acc.weekRemainingPct) : "--"}
                    {acc.weekResetsAt ? ` (重置 ${formatDateTime(acc.weekResetsAt).slice(0, 11)})` : ""}
                  </div>
                ))
              ) : (
                <div>独立 Claude 订阅账号（等待限额同步）</div>
              )}
              <div className="font-sans opacity-75">不计入“全部”总账，与 Gemini 池彻底隔离</div>
            </div>
          )}
          <div className="border-t border-white/15 pt-1 text-[10px] opacity-70">点铅笔或双击可自定义名称</div>
        </TooltipContent>
      </Tooltip>
    );
  };

  return (
    <div className="space-y-1.5">
      <section
        aria-label="多账号数据源切换"
        className="theme-account-rail flex items-center justify-between gap-1.5 rounded-xl border px-1.5 py-1"
      >
        <div className="relative min-w-0 flex-1">
          <div
            ref={railTrackRef}
            className="flex min-w-0 flex-nowrap items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
          {/* 全部账号汇总切换项（仅汇总 Antigravity / Pi 池，严格不含独立 Claude 账号） */}
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                aria-pressed={isAllActive}
                onClick={() => onSelectSource("all")}
                className={`inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border px-2 text-xs whitespace-nowrap transition-all tabular-nums sm:h-7 ${
                  isAllActive
                    ? "border-[var(--theme-accent-border)] bg-[var(--theme-accent-soft)] font-semibold text-[var(--theme-text)] shadow-[0_1px_2px_rgba(0,0,0,0.04)]"
                    : "border-transparent text-[var(--theme-text-secondary)] hover:bg-[var(--theme-surface-elevated)] hover:text-[var(--theme-text)]"
                }`}
              >
                <span className={`size-1.5 shrink-0 rounded-full ${isAllActive ? "bg-[var(--theme-accent)]" : "bg-[var(--theme-border-strong)]"}`} />
                <Users className="size-3.5 shrink-0 text-[var(--theme-text-muted)]" strokeWidth={isAllActive ? 2.25 : 1.75} />
                <span>全部</span>
                {!isAllActive && (
                  <span className="font-mono text-[11px] font-medium text-[var(--theme-text-secondary)]">
                    {formatUsd(allCostUsd)}
                  </span>
                )}
              </button>
            </TooltipTrigger>
            <TooltipContent className="space-y-1 p-2.5 text-[11px] tabular-nums">
              <div className="font-semibold">
                全部账号汇总（{mainSources.length} 个数据源{claudeSources.length > 0 ? " · 不含独立 Claude 账号" : ""}）
              </div>
              <div className="font-mono">
                总计 {formatUsd(allCostUsd)} · {formatTokens(allTokens)} · {allCalls.toLocaleString("en-US")} 轮
              </div>
              <div className="text-[10.5px] opacity-80">
                今日 {formatUsd(allTodayCostUsd)}
                {hasMergedAccount ? " · 同账号 T3 与原生目录已自动归并" : ""}
              </div>
            </TooltipContent>
          </Tooltip>

          <span className="mx-0.5 h-3.5 w-px shrink-0 bg-[var(--theme-border)]" />

          {mainSources.map(renderSourcePill)}

          {claudeSources.length > 0 && mainSources.length > 0 && (
            <span className="mx-1 inline-flex shrink-0 items-center gap-1 border-l border-[var(--theme-border)] pl-2 text-[10px] font-medium text-[var(--theme-text-muted)] select-none">
              独立池
            </span>
          )}

          {claudeSources.map(renderSourcePill)}
          </div>
          {scrollFade.left && (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute inset-y-0 left-0 w-7 bg-gradient-to-r from-[var(--theme-surface)] via-[var(--theme-surface)]/80 to-transparent"
            />
          )}
          {scrollFade.right && (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute inset-y-0 right-0 w-7 bg-gradient-to-l from-[var(--theme-surface)] via-[var(--theme-surface)]/80 to-transparent"
            />
          )}
        </div>

        {hasAnyEmail && (
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                aria-pressed={showEmail}
                aria-label={showEmail ? "隐藏并打码邮箱" : "显示完整邮箱"}
                onClick={toggleShowEmail}
                className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-transparent text-[var(--theme-text-muted)] transition-colors hover:border-[var(--theme-border)] hover:bg-[var(--theme-surface-elevated)] hover:text-[var(--theme-text)]"
              >
                {showEmail ? <Eye className="size-3.5" /> : <EyeOff className="size-3.5" />}
              </button>
            </TooltipTrigger>
            <TooltipContent className="text-[11px]">
              {showEmail ? "点击隐藏并打码邮箱" : "点击显示完整邮箱"}
            </TooltipContent>
          </Tooltip>
        )}
      </section>
      {hasPeers && renderPeerRow()}
    </div>
  );
});
