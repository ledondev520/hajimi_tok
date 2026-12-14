/**
 * Input: FamilyDashboardPayload、FamilyMemberAction、FamilyMemberSummary 类型、@/lib/format 格式化函数、@/lib/summaryCache 本机环回判定与现有 Radix UI 原语。
 * Output: 导出 buildMemberJoinCommand、useFamilyPoolState、FamilyHeaderButton、FamilyPoolCard 与 FamilyPoolSection，支持 OAuth/SSO 回调接管、ETag/304 协商、未启用零轮询、远程镜像首探延迟 600ms 避让首屏 /api/summary、收起态展示总池余量与重置倒计时并持久化折叠偏好、纯 7d 总池百分比平分进度展示与云端邀请码一键复制。
 * Pos: 主看板顶部家庭拼车状态钩子、顶栏入口按钮与极简百分比分摊卡片（src/components/FamilyPoolCard.tsx）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  ExternalLink,
  PauseCircle,
  PlayCircle,
  Settings2,
  ShieldAlert,
  Sparkles,
  Users,
} from "lucide-react";
import type {
  FamilyDashboardPayload,
  FamilyMemberAction,
  FamilyMemberSummary,
} from "@/types/telemetry";
import { decodeConnectArenaHash, type ArenaConnectPayload } from "@/arena/arenaApi";
import { formatPercent, formatTokens, formatUsd } from "@/lib/format";
import { isLoopbackOrigin } from "@/lib/summaryCache";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

const FamilyConfigDialog = lazy(() =>
  import("@/components/FamilyConfigDialog").then((m) => ({ default: m.FamilyConfigDialog }))
);

export interface FamilyPoolCardProps {
  data: FamilyDashboardPayload | null;
  onOpenConfig: () => void;
  onQuickAction: (memberId: string, patch: { action?: FamilyMemberAction; bonusPct?: number }) => Promise<void>;
}

/** 托管家庭拼车数据拉取（含 ETag/304 与未启用零轮询）、OAuth 回调接管、定时同步与快捷操作 */
export function useFamilyPoolState(cycle: string, selectedModel: string, active: boolean) {
  const [data, setDataRaw] = useState<FamilyDashboardPayload | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [pendingConnect, setPendingConnect] = useState<ArenaConnectPayload | null>(null);
  const [connectingArena, setConnectingArena] = useState(false);
  const [connectError, setConnectError] = useState("");
  const isCloudGroupRef = useRef(false);
  const etagRef = useRef<string | null>(null);
  const lastQueryRef = useRef("");
  const probedRef = useRef(false);
  isCloudGroupRef.current = Boolean(data?.cloud?.activeGroupId);

  const isFamilyActive = Boolean(
    data?.configured || data?.cloud?.activeGroupId || (data?.members?.length ?? 0) > 0
  );
  const isArenaOnlySync = Boolean(
    !isFamilyActive && isLoopbackOrigin() && data?.cloud?.loggedIn && data?.cloud?.arenaOptIn
  );
  const isCloudGroup = Boolean(data?.cloud?.activeGroupId);
  const params = new URLSearchParams({ cycle: isCloudGroup ? "7d" : cycle });
  if (!isCloudGroup && selectedModel) params.set("model", selectedModel);
  const queryStr = params.toString();

  const setData = useCallback((next: FamilyDashboardPayload | null) => {
    etagRef.current = null;
    setDataRaw(next);
  }, []);

  const refresh = useCallback(async () => {
    try {
      const headers: HeadersInit = {};
      if (etagRef.current && lastQueryRef.current === queryStr) {
        headers["If-None-Match"] = etagRef.current;
      }
      const res = await fetch(`/api/family?${queryStr}`, { headers });
      if (res.status === 304) return;
      if (res.ok) {
        lastQueryRef.current = queryStr;
        etagRef.current = res.headers.get("ETag");
        setDataRaw((await res.json()) as FamilyDashboardPayload);
      }
    } catch { /* 旧版后端无此接口或网络抖动时静默降级 */ }
  }, [queryStr]);

  const quickAction = useCallback(async (memberId: string, patch: { action?: FamilyMemberAction; bonusPct?: number }) => {
    const endpoint = isCloudGroupRef.current
      ? `/api/family/cloud/members/${encodeURIComponent(memberId)}/action`
      : `/api/family/members/${encodeURIComponent(memberId)}/action`;
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    if (res.ok) {
      etagRef.current = null;
      const json = (await res.json()) as Partial<FamilyDashboardPayload>;
      if (json && typeof json === "object" && "pool" in json && "members" in json) {
        setDataRaw(json as FamilyDashboardPayload);
      } else {
        await refresh();
      }
    }
  }, [refresh]);

  // 接管 Supabase / 兼容 BaaS OAuth 回调的 #access_token=...，写回本机后端并立即清除地址栏 Token
  useEffect(() => {
    if (!active || typeof window === "undefined") return;
    const rawHash = window.location.hash || "";
    if (!rawHash.includes("access_token=")) return;
    const hashParams = new URLSearchParams(rawHash.replace(/^#/, ""));
    const accessToken = hashParams.get("access_token")?.trim() || "";
    const refreshToken = hashParams.get("refresh_token")?.trim() || "";
    if (!accessToken) return;
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
    void (async () => {
      try {
        const res = await fetch("/api/family/cloud/session", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ accessToken, refreshToken }),
        });
        const json = res.ok ? ((await res.json()) as { dashboard?: FamilyDashboardPayload | null }) : null;
        if (json?.dashboard) {
          setData(json.dashboard);
        } else {
          await refresh();
          setDialogOpen(true);
        }
      } catch {
        await refresh();
      }
    })();
  }, [active, refresh, setData]);

  // 接管来自线上竞技台的 #connect_arena=... 一键直连请求（仅本机环回生效，必须用户点一次确认）
  useEffect(() => {
    if (!active || typeof window === "undefined" || !isLoopbackOrigin()) return;
    const decoded = decodeConnectArenaHash(window.location.hash || "");
    if (!decoded) return;
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
    setConnectError("");
    setPendingConnect(decoded);
  }, [active]);

  const confirmPendingConnect = useCallback(async () => {
    if (!pendingConnect) return;
    setConnectingArena(true);
    setConnectError("");
    try {
      const res = await fetch("/api/family/cloud/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...pendingConnect, arenaOptIn: true }),
      });
      const json = (await res.json()) as { error?: string; cloud?: { loggedIn?: boolean; url?: string; authProvider?: string } };
      if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
      const target = pendingConnect;
      setPendingConnect(null);
      await refresh();
      if (!json.cloud?.loggedIn && target.authProvider && typeof window !== "undefined") {
        const redirectTo = `${window.location.origin}/`;
        window.location.href = `${target.url}/auth/v1/authorize?provider=${encodeURIComponent(target.authProvider)}&redirect_to=${encodeURIComponent(redirectTo)}`;
        return;
      }
      setDialogOpen(true);
    } catch (err) {
      setConnectError(err instanceof Error ? err.message : "接入失败");
    } finally {
      setConnectingArena(false);
    }
  }, [pendingConnect, refresh]);

  const dismissPendingConnect = useCallback(() => {
    setPendingConnect(null);
    setConnectError("");
  }, []);

  // 首屏仅探测一次（未启用家庭车时切换周期/模型零请求、后台零轮询）；远程镜像延迟 600ms 避让首屏 /api/summary 的 H2 连接争用
  useEffect(() => {
    if (!active || probedRef.current) return;
    if (isLoopbackOrigin()) {
      probedRef.current = true;
      void refresh();
      return;
    }
    const timer = window.setTimeout(() => {
      if (!probedRef.current) {
        probedRef.current = true;
        void refresh();
      }
    }, 600);
    return () => window.clearTimeout(timer);
  }, [active, dialogOpen, refresh]);

  // 打开配置弹窗时刷新一次最新状态（带 If-None-Match，未变仅返回 304）并接管首探机会防重复请求
  useEffect(() => {
    if (!active || !dialogOpen) return;
    probedRef.current = true;
    void refresh();
  }, [active, dialogOpen, refresh]);

  // 仅开启榜单（未加家庭车）时，在本机首页保持超轻量 60s 可见页心跳（服务端带指纹去重，无变化零上传）
  useEffect(() => {
    if (!active || !isArenaOnlySync) return;
    let lastWakeMs = Date.now();
    const tick = () => {
      if (document.visibilityState !== "visible") return;
      lastWakeMs = Date.now();
      void refresh();
    };
    const onVis = () => {
      if (document.visibilityState === "visible" && Date.now() - lastWakeMs >= 30_000) tick();
    };
    const timer = window.setInterval(tick, 60_000);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [active, isArenaOnlySync, refresh]);

  // 仅在家庭车已启用或已建组时跟随周期/模型重拉并开启可见页轮询（统一 30s，对齐服务端缓存与 ETag 304）
  useEffect(() => {
    if (!active || !isFamilyActive) return;
    if (lastQueryRef.current !== queryStr) void refresh();
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") void refresh(); }, 30_000);
    return () => window.clearInterval(timer);
  }, [active, isFamilyActive, queryStr, refresh]);

  const openConfig = useCallback(() => setDialogOpen(true), []);

  return useMemo(() => ({
    data,
    setData,
    refresh,
    dialogOpen,
    setDialogOpen,
    openConfig,
    quickAction,
    pendingConnect,
    connectingArena,
    connectError,
    confirmPendingConnect,
    dismissPendingConnect,
  }), [
    data, refresh, dialogOpen, openConfig, quickAction,
    pendingConnect, connectingArena, connectError, confirmPendingConnect, dismissPendingConnect,
  ]);
}

/** 顶栏右上角紧凑「家庭车」配置入口按钮 */
export const FamilyHeaderButton = memo(function FamilyHeaderButton({
  data,
  onClick,
}: {
  data: FamilyDashboardPayload | null;
  onClick: () => void;
}) {
  if (!data) return null;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="outline"
          size="xs"
          onClick={onClick}
          aria-label="家庭拼车设置"
          className={`h-7 shrink-0 gap-1 rounded-lg px-2 text-[11px] font-medium tabular-nums sm:h-8 ${
            data.configured
              ? "border-[var(--theme-accent-border)] bg-[var(--theme-accent-soft)] text-[var(--theme-text)]"
              : "text-[var(--theme-text-secondary)]"
          }`}
        >
          <Users className="size-3.5 shrink-0" />
          <span className="hidden sm:inline">
            {data.configured ? `家庭车 ${data.pool.memberCount}人` : "家庭车"}
          </span>
        </Button>
      </TooltipTrigger>
      <TooltipContent>
        {data.configured ? `家庭拼车（${data.pool.memberCount} 人共享，点击管理）` : "开启家庭拼车平分 7d 总池"}
      </TooltipContent>
    </Tooltip>
  );
});

/** 一站式渲染家庭车分摊卡片、一键直连确认条与按需懒加载配置弹窗 */
export const FamilyPoolSection = memo(function FamilyPoolSection({ family }: { family: ReturnType<typeof useFamilyPoolState> }) {
  const pending = family.pendingConnect;
  let pendingHost = "";
  if (pending) {
    try { pendingHost = new URL(pending.url).host; } catch { pendingHost = pending.url; }
  }
  return (
    <>
      {pending && (
        <section
          role="dialog"
          aria-label="确认接入 Token 榜单竞技台"
          className="theme-card flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--theme-accent-border)] bg-[var(--theme-accent-soft)]/55 px-4 py-3 text-xs"
        >
          <div className="min-w-0 space-y-0.5">
            <div className="font-semibold text-[var(--theme-text)]">
              确认接入 Token 榜单竞技台（<span className="font-mono">{pendingHost}</span>）？
            </div>
            <p className="text-[11px] text-[var(--theme-text-muted)]">
              仅上传周期脱敏汇总（Token、缓存率、TPS），绝不上传对话或目录；随时可在「家庭车」改匿名花名或关闭。
            </p>
            {family.connectError && (
              <p className="text-[11px] text-rose-600 dark:text-rose-400">{family.connectError}</p>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Button type="button" variant="ghost" size="xs" disabled={family.connectingArena} onClick={family.dismissPendingConnect} className="h-7 px-2.5 text-xs">
              取消
            </Button>
            <Button type="button" size="xs" disabled={family.connectingArena} onClick={() => void family.confirmPendingConnect()} className="h-7 px-3 text-xs">
              {family.connectingArena ? "接入中..." : `确认接入并${pending.authProvider ? `前往 ${pending.providerLabel} 登录` : "开启同步"}`}
            </Button>
          </div>
        </section>
      )}
      <FamilyPoolCard data={family.data} onOpenConfig={family.openConfig} onQuickAction={family.quickAction} />
      {family.dialogOpen && (
        <Suspense fallback={null}>
          <FamilyConfigDialog
            open={family.dialogOpen}
            onOpenChange={family.setDialogOpen}
            data={family.data}
            onUpdated={family.setData}
            onRefresh={family.refresh}
          />
        </Suspense>
      )}
    </>
  );
});

/** 构造发给拼车成员的一键匿名接入命令 */
export function buildMemberJoinCommand(remoteUrl: string, token: string, label: string): string {
  const cleanUrl = (remoteUrl || "https://你的远程看板地址").trim().replace(/\/+$/, "");
  const safeName = (label || "我的设备").replace(/["$`\\]/g, "").trim() || "我的设备";
  return `npm run family:join -- --url ${cleanUrl} --token ${token} --name "${safeName}"`;
}

function formatHoursShort(hours: number | null): string {
  if (hours === null || !Number.isFinite(hours)) return "尚未上报";
  if (hours < 0.1) return "刚刚同步";
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))} 分钟前`;
  if (hours < 24) return `${hours.toFixed(1).replace(/\.0$/, "")} 小时前`;
  return `${(hours / 24).toFixed(1).replace(/\.0$/, "")} 天前`;
}

function formatResetShort(hours: number | null): string {
  if (hours === null || !Number.isFinite(hours) || hours <= 0) return "";
  if (hours >= 24) return `${(hours / 24).toFixed(1).replace(/\.0$/, "")} 天后重置`;
  return `${Math.max(1, Math.round(hours))} 小时后重置`;
}

function progressTone(status: FamilyMemberSummary["status"], pct: number | null, warnPct: number, limitPct: number) {
  if (status === "paused" || status === "over" || (pct !== null && pct >= limitPct)) {
    return { bar: "bg-rose-500", text: "text-rose-600 dark:text-rose-400" };
  }
  if (status === "grace") return { bar: "bg-sky-500", text: "text-sky-600 dark:text-sky-400" };
  if (status === "warn" || (pct !== null && pct >= warnPct)) {
    return { bar: "bg-amber-500", text: "text-amber-600 dark:text-amber-400" };
  }
  return { bar: "bg-emerald-500", text: "text-emerald-600 dark:text-emerald-400" };
}

function statusBadge(status: FamilyMemberSummary["status"]) {
  const map: Record<string, { label: string; cls: string }> = {
    paused: { label: "已暂停", cls: "border-rose-500/40 bg-rose-500/10 text-rose-700 dark:text-rose-300" },
    over: { label: "已超份额", cls: "border-rose-500/40 bg-rose-500/10 text-rose-700 dark:text-rose-300" },
    warn: { label: "接近份额", cls: "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300" },
    grace: { label: "余量放开", cls: "border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-300" },
  };
  const hit = map[status];
  return hit ? <Badge variant="outline" className={`h-4 px-1.5 text-[10px] ${hit.cls}`}>{hit.label}</Badge> : null;
}

const FAMILY_EXPANDED_KEY = "mitok_family_card_expanded_v1";

export const FamilyPoolCard = memo(function FamilyPoolCard({
  data,
  onOpenConfig,
  onQuickAction,
}: FamilyPoolCardProps) {
  const [expanded, setExpanded] = useState(() => {
    try { return typeof window !== "undefined" && window.localStorage.getItem(FAMILY_EXPANDED_KEY) === "1"; }
    catch { return false; }
  });
  const toggleExpanded = () => setExpanded((prev) => {
    const next = !prev;
    try { window.localStorage.setItem(FAMILY_EXPANDED_KEY, next ? "1" : "0"); } catch { /* ignore */ }
    return next;
  });
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  if (!data) return null;

  // 乘客本机视图：展示本人占总池百分比进度条
  if (!data.configured && data.localMemberBudget) {
    const b = data.localMemberBudget;
    const tone = progressTone(b.status, b.usedPctOfShare, b.warnPct, b.limitPct);
    const barWidth = Math.min(100, Math.max(0, b.usedPctOfShare ?? b.shareOfReportedPct));
    const resetHint = formatResetShort(b.resetInHours);
    return (
      <section aria-label="我的家庭拼车配额" className="theme-card rounded-2xl border px-3.5 py-2.5 sm:px-4">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <Users className="size-3.5 text-[var(--theme-accent)]" />
            <span className="font-semibold text-[var(--theme-text)]">{b.poolName}</span>
            <span className="text-[var(--theme-text-muted)]">· {b.memberLabel}</span>
            {statusBadge(b.status)}
            {b.poolRemainingPct !== null && (
              <span className="font-mono text-[11px] text-[var(--theme-text-secondary)] tabular-nums">
                总池剩 {b.poolRemainingPct}%{resetHint ? ` · ${resetHint}` : ""}
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <span className={`font-mono font-semibold tabular-nums ${tone.text}`}>
              {b.usedPoolPct !== null ? `已用总池 ${b.usedPoolPct}% / ${b.fairSharePct}%` : `占全车 ${b.shareOfReportedPct}% · 应得 ${b.fairSharePct}%`}
            </span>
            {b.remoteUrl && (
              <Button variant="outline" size="xs" asChild className="h-6 gap-1 rounded-md px-2 text-[11px]">
                <a href={b.remoteUrl} target="_blank" rel="noreferrer">
                  车队看板
                  <ExternalLink className="size-3" />
                </a>
              </Button>
            )}
          </div>
        </div>
        <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[var(--theme-surface-elevated)]">
          <div className={`h-full rounded-full transition-all ${tone.bar}`} style={{ width: `${barWidth}%` }} />
        </div>
      </section>
    );
  }

  if (!data.configured) return null;

  const { pool, config, members, canManage, mode, remoteUrl, cloud } = data;
  const isCloudGroup = Boolean(cloud?.activeGroupId);
  const rules = config.rules;
  const tokenMap = new Map((config.members || []).map((m) => [m.id, m.token || ""]));
  const shareUrl = mode === "remote" && typeof window !== "undefined" ? window.location.origin : remoteUrl || "";
  const showHoleAlert =
    pool.unattributedCostUsd !== null &&
    pool.unattributedPct !== null &&
    pool.unattributedCostUsd >= 2 &&
    pool.unattributedPct >= 15;

  const handleCopyInvite = async () => {
    if (!cloud?.inviteCode) return;
    try {
      await navigator.clipboard.writeText(cloud.inviteCode);
      setCopiedId("__invite__");
      setTimeout(() => setCopiedId((prev) => (prev === "__invite__" ? null : prev)), 2000);
    } catch { /* ignore */ }
  };

  const handleCopy = async (member: FamilyMemberSummary) => {
    const tok = tokenMap.get(member.id);
    if (!tok) return;
    try {
      await navigator.clipboard.writeText(buildMemberJoinCommand(shareUrl, tok, member.label));
      setCopiedId(member.id);
      setTimeout(() => setCopiedId((prev) => (prev === member.id ? null : prev)), 2000);
    } catch { /* ignore */ }
  };

  const handleAction = async (memberId: string, patch: { action?: FamilyMemberAction }) => {
    setBusyId(memberId);
    try { await onQuickAction(memberId, patch); } finally { setBusyId(null); }
  };

  const gridCols =
    members.length <= 1
      ? "grid-cols-1"
      : members.length === 2 || members.length === 4
        ? "grid-cols-1 sm:grid-cols-2"
        : "grid-cols-1 sm:grid-cols-2 lg:grid-cols-3";

  const selfMember = (cloud?.userUid ? members.find((m) => m.id === cloud.userUid) : null) || members.find((m) => m.isOwner) || members[0];
  const overCount = members.filter((m) => m.status === "over" || m.status === "paused").length;
  const selfTone = selfMember ? progressTone(selfMember.status, selfMember.usedPctOfFairShare, rules.warnPct, rules.limitPct) : null;
  const poolResetHint = formatResetShort(pool.officialResetInHours);

  return (
    <section aria-label="家庭拼车配额分摊" className="theme-card rounded-xl border px-3.5 py-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          onClick={toggleExpanded}
          aria-expanded={expanded}
          className="flex min-w-0 flex-1 cursor-pointer flex-wrap items-center gap-2 text-left"
        >
          <Users className="size-3.5 shrink-0 text-[var(--theme-accent)]" />
          <span className="truncate text-xs font-semibold text-[var(--theme-text)]">{rules.poolName}</span>
          {selfMember && (
            <span className={`font-mono text-xs tabular-nums ${selfTone?.text || "text-[var(--theme-text-secondary)]"}`}>
              {selfMember.usedPoolPct !== null
                ? `我已用 ${selfMember.usedPoolPct}% / ${selfMember.effectiveSharePct}%`
                : `占全车 ${selfMember.shareOfReportedPct}% · 份额 ${selfMember.effectiveSharePct}%`}
            </span>
          )}
          {pool.officialRemainingPct !== null && (
            <span className="font-mono text-[11px] text-[var(--theme-text-muted)] tabular-nums">
              总池剩 {pool.officialRemainingPct}%{poolResetHint ? ` · ${poolResetHint}` : ""}
            </span>
          )}
          {overCount > 0 && (
            <Badge variant="outline" className="h-4 border-rose-500/40 bg-rose-500/10 px-1.5 text-[10px] text-rose-700 dark:text-rose-300">
              {overCount} 人超额/暂停
            </Badge>
          )}
          {pool.graceActive && (
            <Badge variant="outline" className="h-4 gap-0.5 border-sky-500/40 bg-sky-500/10 px-1.5 text-[10px] text-sky-700 dark:text-sky-300">
              <Sparkles className="size-2.5" />
              余量放开
            </Badge>
          )}
        </button>

        <div className="flex shrink-0 items-center gap-1.5">
          {isCloudGroup && cloud?.inviteCode && (
            <button
              type="button"
              onClick={() => void handleCopyInvite()}
              className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md border border-[var(--theme-border)] px-2 font-mono text-[10.5px] text-[var(--theme-text-secondary)] hover:bg-[var(--theme-surface-elevated)]"
              title="复制 8 位邀请码发给成员"
            >
              {copiedId === "__invite__" ? <Check className="size-2.5 text-emerald-500" /> : <Copy className="size-2.5" />}
              <span>{copiedId === "__invite__" ? "已复制" : cloud.inviteCode}</span>
            </button>
          )}
          <Button variant="ghost" size="xs" onClick={onOpenConfig} className="h-6 gap-1 rounded-md px-2 text-[11px] text-[var(--theme-text-secondary)]">
            <Settings2 className="size-3" />
            <span>{isCloudGroup || canManage ? "设置" : "解锁"}</span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={toggleExpanded}
            className="h-6 gap-0.5 rounded-md px-1.5 text-[11px] text-[var(--theme-text-muted)]"
            aria-label={expanded ? "收起家庭车详情" : "展开家庭车详情"}
          >
            {expanded ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
            <span>{expanded ? "收起" : "展开"}</span>
          </Button>
        </div>
      </div>

      {expanded && showHoleAlert && (
        <div role="status" className="mt-2.5 flex items-center gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-800 dark:text-amber-200">
          <ShieldAlert className="size-4 shrink-0" />
          <span>检测到约 <strong className="font-mono">{pool.unattributedPct}%</strong> 未归因消耗，请核对下方未同步成员。</span>
        </div>
      )}

      {expanded && <div className={`mt-2.5 grid gap-2.5 ${gridCols}`}>
        {members.map((m) => {
          const pct = m.usedPctOfFairShare;
          const tone = progressTone(m.status, pct, rules.warnPct, rules.limitPct);
          const barWidth = Math.min(100, Math.max(0, pct ?? m.shareOfReportedPct));
          const dotColor = m.offlineHours === null ? "bg-zinc-400" : m.offlineHours <= 1 ? "bg-emerald-500" : m.offlineHours <= 24 ? "bg-amber-400" : "bg-zinc-400";
          const hasToken = !m.isOwner && Boolean(tokenMap.get(m.id));
          const busy = busyId === m.id;

          return (
            <div key={m.id} className="flex flex-col justify-between gap-2 rounded-xl border border-[var(--theme-border)] bg-[var(--theme-surface-elevated)]/45 p-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1.5">
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <span className={`size-2 shrink-0 rounded-full ${dotColor}`} aria-label={formatHoursShort(m.offlineHours)} />
                    </TooltipTrigger>
                    <TooltipContent className="text-[11px]">
                      心跳：{formatHoursShort(m.offlineHours)}{m.deviceCount > 0 ? ` · ${m.deviceCount} 台设备` : ""}
                    </TooltipContent>
                  </Tooltip>
                  <span className="truncate text-xs font-semibold text-[var(--theme-text)]">{m.label}</span>
                  {statusBadge(m.status)}
                </div>
                <span className="shrink-0 font-mono text-[11px] text-[var(--theme-text-muted)] tabular-nums">
                  {formatUsd(m.costUsd)}
                </span>
              </div>

              <div>
                <div className="mb-1 flex items-baseline justify-between gap-2 font-mono text-xs tabular-nums">
                  <span className={`font-semibold ${tone.text}`}>
                    {m.usedPoolPct !== null ? (
                      <>已用 {m.usedPoolPct}% <span className="font-normal text-[var(--theme-text-muted)]">/ {m.effectiveSharePct}%</span></>
                    ) : (
                      <>占全车 {m.shareOfReportedPct}% <span className="font-normal text-[var(--theme-text-muted)]">· 应得 {m.effectiveSharePct}%</span></>
                    )}
                  </span>
                  {pct !== null && <span className={`text-[11px] font-medium ${tone.text}`}>{pct}%</span>}
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--theme-border)]/70">
                  <div className={`h-full rounded-full transition-all ${tone.bar}`} style={{ width: `${barWidth}%` }} />
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-1.5 text-[10.5px] text-[var(--theme-text-muted)] tabular-nums">
                <span className="flex items-center gap-1.5 font-mono">
                  <span>{formatTokens(m.totalTokens)}</span>
                  <span>· 缓存 {formatPercent(m.cacheHitRate)}</span>
                </span>

                {canManage && !m.isOwner && (
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleAction(m.id, { action: m.action === "pause" ? "normal" : "pause" })}
                      className={`inline-flex h-5 cursor-pointer items-center gap-0.5 rounded border px-1.5 text-[10px] disabled:opacity-50 ${
                        m.action === "pause"
                          ? "border-emerald-500/40 text-emerald-700 hover:bg-emerald-500/10 dark:text-emerald-300"
                          : "border-rose-500/35 text-rose-700 hover:bg-rose-500/10 dark:text-rose-300"
                      }`}
                    >
                      {m.action === "pause" ? <PlayCircle className="size-2.5" /> : <PauseCircle className="size-2.5" />}
                      {m.action === "pause" ? "恢复" : "停手"}
                    </button>
                    {hasToken && (
                      <button
                        type="button"
                        onClick={() => void handleCopy(m)}
                        className="inline-flex h-5 cursor-pointer items-center gap-0.5 rounded border border-[var(--theme-border)] px-1.5 text-[10px] text-[var(--theme-text-secondary)] hover:bg-[var(--theme-surface-elevated)]"
                      >
                        {copiedId === m.id ? <Check className="size-2.5 text-emerald-500" /> : <Copy className="size-2.5" />}
                        {copiedId === m.id ? "已复制" : "上车码"}
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>}
    </section>
  );
});
