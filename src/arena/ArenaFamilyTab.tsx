/**
 * Input: OnlineFamilyGroup、OnlineFamilyDetail 类型、formatPercent/formatTokens/formatUsd 与 Radix UI 原语。
 * Output: 导出 ArenaFamilyTab，在线上统一网页内按 RLS 严格隔离展示登录用户所属家庭车的 7d 百分比进度、成员在线心跳点、单处展开校准（回车提交）、邀请码建组/入组、切组状态重置与车主停手/二次确认换码/调席位。
 * Pos: 线上「Token 竞技台 & 家庭车」的私密家庭车管理标签页（src/arena/ArenaFamilyTab.tsx）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { useEffect, useRef, useState } from "react";
import { Check, Copy, PauseCircle, PlayCircle, RefreshCw, Shield, SlidersHorizontal, Sparkles, Trash2, UserPlus, Users } from "lucide-react";
import type { AdminFamilyOverview, OnlineFamilyDetail, OnlineFamilyGroup } from "@/arena/arenaApi";
import { formatPercent, formatTokens, formatUsd } from "@/lib/format";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export interface ArenaFamilyTabProps {
  groups: OnlineFamilyGroup[];
  detail: OnlineFamilyDetail | null;
  adminOverview?: AdminFamilyOverview | null;
  busy: boolean;
  onSelectGroup: (groupId: string) => void;
  onCreateGroup: (seatCount: number) => Promise<void>;
  onJoinGroup: (inviteCode: string) => Promise<void>;
  onRotateInvite: (groupId: string) => Promise<void>;
  onUpdateSeats: (groupId: string, seatCount: number) => Promise<void>;
  onMemberAction: (groupId: string, memberUid: string, action: "normal" | "pause") => Promise<void>;
  onCalibrateRemaining: (groupId: string, remainingPct: number) => Promise<void>;
  onManageAdminRole?: (targetUid: string, grant: boolean, displayName?: string) => Promise<void>;
  onLeaveGroup: (groupId: string, deleteGroup: boolean) => Promise<void>;
}

function toneForStatus(status: string, pct: number | null) {
  if (status === "paused" || status === "over" || (pct !== null && pct >= 100)) {
    return { bar: "bg-rose-500", text: "text-rose-600 dark:text-rose-400" };
  }
  if (status === "grace") return { bar: "bg-sky-500", text: "text-sky-600 dark:text-sky-400" };
  if (status === "warn" || (pct !== null && pct >= 80)) {
    return { bar: "bg-amber-500", text: "text-amber-600 dark:text-amber-400" };
  }
  return { bar: "bg-emerald-500", text: "text-emerald-600 dark:text-emerald-400" };
}

function formatReset(hours: number | null): string {
  if (hours === null || !Number.isFinite(hours) || hours <= 0) return "";
  return hours >= 24 ? `${(hours / 24).toFixed(1).replace(/\.0$/, "")} 天后重置` : `${Math.max(1, Math.round(hours))} 小时后重置`;
}

function heartbeatVisual(offlineHours: number | null): { dotCls: string; text: string } {
  if (offlineHours === null || !Number.isFinite(offlineHours)) return { dotCls: "bg-zinc-400", text: "尚未上报" };
  const dotCls = offlineHours <= 1 ? "bg-emerald-500" : offlineHours <= 24 ? "bg-amber-400" : "bg-zinc-400";
  if (offlineHours < 0.1) return { dotCls, text: "刚刚同步" };
  if (offlineHours < 1) return { dotCls, text: `${Math.max(1, Math.round(offlineHours * 60))} 分钟前同步` };
  if (offlineHours < 24) return { dotCls, text: `${offlineHours.toFixed(1).replace(/\.0$/, "")} 小时前同步` };
  return { dotCls, text: `${(offlineHours / 24).toFixed(1).replace(/\.0$/, "")} 天前同步` };
}

export function ArenaFamilyTab({
  groups,
  detail,
  adminOverview,
  busy,
  onSelectGroup,
  onCreateGroup,
  onJoinGroup,
  onRotateInvite,
  onUpdateSeats,
  onMemberAction,
  onCalibrateRemaining,
  onManageAdminRole,
  onLeaveGroup,
}: ArenaFamilyTabProps) {
  const [seats, setSeats] = useState(5);
  const [code, setCode] = useState("");
  const [copied, setCopied] = useState(false);
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [confirmRotate, setConfirmRotate] = useState(false);
  const rotateTimerRef = useRef<number | null>(null);
  const [calOpen, setCalOpen] = useState(false);
  const [calInput, setCalInput] = useState("");
  const [viewMode, setViewMode] = useState<"mine" | "all" | null>(null);
  const [permOpen, setPermOpen] = useState(false);
  const [grantUid, setGrantUid] = useState("");
  const [grantCustomUid, setGrantCustomUid] = useState("");

  const activeGroupId = detail?.group.id ?? "";
  useEffect(() => {
    setConfirmLeave(false);
    setConfirmRotate(false);
    setCalOpen(false);
    if (rotateTimerRef.current !== null) { window.clearTimeout(rotateTimerRef.current); rotateTimerRef.current = null; }
  }, [activeGroupId]);
  useEffect(() => () => { if (rotateTimerRef.current !== null) window.clearTimeout(rotateTimerRef.current); }, []);

  const isAdmin = Boolean(adminOverview?.isAdmin);
  const effectiveView: "mine" | "all" = isAdmin ? (viewMode ?? (detail ? "mine" : "all")) : "mine";

  const handleCopy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch { /* ignore */ }
  };

  const renderAdminSwitcher = () => {
    if (!isAdmin || !adminOverview) return null;
    return (
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex rounded-xl border border-[var(--theme-border)] bg-[var(--theme-surface)] p-0.5 text-xs">
          <button
            type="button"
            onClick={() => setViewMode("mine")}
            className={`inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-3 py-1 font-medium transition-colors ${
              effectiveView === "mine" ? "bg-[var(--theme-accent)] text-white" : "text-[var(--theme-text-secondary)] hover:text-[var(--theme-text)]"
            }`}
          >
            <Users className="size-3.5" />
            我的家庭车
          </button>
          <button
            type="button"
            onClick={() => setViewMode("all")}
            className={`inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-3 py-1 font-medium transition-colors ${
              effectiveView === "all" ? "bg-[var(--theme-accent)] text-white" : "text-[var(--theme-text-secondary)] hover:text-[var(--theme-text)]"
            }`}
          >
            <Shield className="size-3.5" />
            全量车队总览（{adminOverview.groups.length}）
          </button>
        </div>
        {effectiveView === "all" && adminOverview.isOwner && onManageAdminRole && (
          <Button type="button" variant={permOpen ? "default" : "outline"} size="xs" disabled={busy} onClick={() => setPermOpen((v) => !v)} className="h-7 gap-1 px-2.5 text-xs">
            <UserPlus className="size-3.5" />
            管理权限（{adminOverview.admins.length}）
          </Button>
        )}
      </div>
    );
  };

  const renderAdminAllGroups = () => {
    if (!adminOverview) return null;
    const allGroups = adminOverview.groups;
    const totalMembers = allGroups.reduce((s, g) => s + g.member_count, 0);
    const totalCost = allGroups.reduce((s, g) => s + Number(g.reported_total_cost_usd || 0), 0);
    const totalTokens = allGroups.reduce((s, g) => s + Number(g.reported_total_tokens || 0), 0);
    const existingAdminUids = new Set(adminOverview.admins.map((a) => a.user_uid));
    const candidates = adminOverview.knownUsers.filter((u) => !existingAdminUids.has(u.user_uid));
    const pickedUser = candidates.find((u) => u.user_uid === grantUid);
    const resolvedUid = (grantUid || grantCustomUid).trim();

    return (
      <div className="space-y-4">
        {renderAdminSwitcher()}

        {permOpen && adminOverview.isOwner && onManageAdminRole && (
          <section className="theme-card space-y-3 rounded-2xl border border-[var(--theme-accent-border)] bg-[var(--theme-accent-soft)]/30 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--theme-text)]">
                <Shield className="size-3.5 text-[var(--theme-accent)]" />
                全量车队查看权限管理（仅产品 Owner 可授权）
              </div>
              <span className="text-[11px] text-[var(--theme-text-muted)]">被授权人可同时查看「我的家庭车」与「全量车队总览」</span>
            </div>

            <div className="flex flex-wrap gap-1.5">
              {adminOverview.admins.map((a) => (
                <div key={a.user_uid} className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--theme-border)] bg-[var(--theme-surface)] px-2.5 py-1 text-xs">
                  <span className="font-medium text-[var(--theme-text)]">{a.display_name || a.user_uid.slice(0, 8)}</span>
                  <Badge variant={a.role === "owner" ? "default" : "secondary"} className="h-4 px-1.5 text-[10px]">
                    {a.role === "owner" ? "Owner" : "管理员"}
                  </Badge>
                  {a.role === "admin" && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void onManageAdminRole(a.user_uid, false, a.display_name)}
                      className="ml-0.5 cursor-pointer text-[var(--theme-text-muted)] hover:text-rose-600"
                      title="撤销全量查看权限"
                    >
                      <Trash2 className="size-3" />
                    </button>
                  )}
                </div>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {candidates.length > 0 && (
                <select
                  value={grantUid}
                  onChange={(e) => { setGrantUid(e.target.value); if (e.target.value) setGrantCustomUid(""); }}
                  className="h-8 min-w-[180px] rounded-lg border border-[var(--theme-border)] bg-[var(--theme-surface)] px-2.5 text-xs text-[var(--theme-text)]"
                  aria-label="选择要授权的用户"
                >
                  <option value="">从已知成员中选择授权...</option>
                  {candidates.map((u) => (
                    <option key={u.user_uid} value={u.user_uid}>{u.display_name}（{u.user_uid.slice(0, 8)}）</option>
                  ))}
                </select>
              )}
              <Input
                value={grantCustomUid}
                onChange={(e) => { setGrantCustomUid(e.target.value); if (e.target.value) setGrantUid(""); }}
                placeholder="或输入用户 UUID"
                className="h-8 w-56 font-mono text-xs"
              />
              <Button
                type="button"
                size="xs"
                disabled={busy || !/^[0-9a-f-]{36}$/i.test(resolvedUid)}
                onClick={() => {
                  void onManageAdminRole(resolvedUid, true, pickedUser?.display_name || "").then(() => {
                    setGrantUid("");
                    setGrantCustomUid("");
                  });
                }}
                className="h-8 gap-1 px-3 text-xs"
              >
                <UserPlus className="size-3.5" />
                授予权限
              </Button>
            </div>
          </section>
        )}

        <div className="grid grid-cols-3 gap-2.5">
          <div className="theme-card rounded-2xl border p-3">
            <div className="text-[11px] text-[var(--theme-text-muted)]">全网家庭车</div>
            <div className="mt-1 font-mono text-lg font-bold text-[var(--theme-text)] tabular-nums">{allGroups.length} <span className="text-xs font-normal text-[var(--theme-text-muted)]">辆</span></div>
          </div>
          <div className="theme-card rounded-2xl border p-3">
            <div className="text-[11px] text-[var(--theme-text-muted)]">已上车成员</div>
            <div className="mt-1 font-mono text-lg font-bold text-[var(--theme-text)] tabular-nums">{totalMembers} <span className="text-xs font-normal text-[var(--theme-text-muted)]">人</span></div>
          </div>
          <div className="theme-card rounded-2xl border p-3">
            <div className="text-[11px] text-[var(--theme-text-muted)]">全网 7d 汇总</div>
            <div className="mt-1 font-mono text-lg font-bold text-[var(--theme-text)] tabular-nums">{formatUsd(totalCost)}</div>
            <div className="font-mono text-[10.5px] text-[var(--theme-text-muted)] tabular-nums">{formatTokens(totalTokens)}</div>
          </div>
        </div>

        {allGroups.length === 0 ? (
          <div className="theme-card rounded-2xl border p-8 text-center text-xs text-[var(--theme-text-muted)]">暂无家庭车记录。</div>
        ) : (
          <div className="space-y-3">
            {allGroups.map((g) => (
              <section key={g.id} className="theme-card space-y-2.5 rounded-2xl border p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Users className="size-4 text-[var(--theme-accent)]" />
                    <span className="text-sm font-semibold text-[var(--theme-text)]">{g.name}</span>
                    <Badge variant="secondary" className="h-5 font-mono text-[10.5px] tabular-nums">
                      {g.member_count}/{g.seat_count} 人
                    </Badge>
                    <span className="text-xs text-[var(--theme-text-muted)]">车主：{g.owner_label}</span>
                    {g.official_remaining_pct !== null && (
                      <Badge variant="outline" className="h-5 font-mono text-[10.5px] tabular-nums">
                        剩 {g.official_remaining_pct}%{g.estimated_pool_cap_usd ? ` · 满额 ≈ ${formatUsd(g.estimated_pool_cap_usd)}` : ""}
                      </Badge>
                    )}
                  </div>
                  <div className="font-mono text-xs text-[var(--theme-text-secondary)] tabular-nums">
                    全车 {formatUsd(Number(g.reported_total_cost_usd || 0))} · {formatTokens(Number(g.reported_total_tokens || 0))}
                  </div>
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                  {g.members.map((m) => {
                    const usedPctOfShare = m.used_pool_pct !== null && m.effective_share_pct > 0
                      ? Math.round((m.used_pool_pct / m.effective_share_pct) * 1000) / 10
                      : null;
                    const tone = toneForStatus(m.action === "pause" ? "paused" : usedPctOfShare !== null && usedPctOfShare >= 100 ? "over" : "ok", usedPctOfShare);
                    const width = Math.min(100, Math.max(0, usedPctOfShare ?? m.share_of_reported_pct));
                    const seenMs = m.last_seen_at ? Date.parse(m.last_seen_at) : NaN;
                    const hb = heartbeatVisual(Number.isFinite(seenMs) ? Math.max(0, (Date.now() - seenMs) / 3_600_000) : null);
                    return (
                      <div key={m.user_uid} className="space-y-1.5 rounded-xl border border-[var(--theme-border)] bg-[var(--theme-surface-elevated)]/40 p-2.5">
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <div className="flex min-w-0 items-center gap-1.5">
                            <span className={`size-2 shrink-0 rounded-full ${hb.dotCls}`} title={`心跳：${hb.text}`} aria-label={hb.text} />
                            <span className="truncate font-semibold text-[var(--theme-text)]">{m.display_name}</span>
                            {m.role === "owner" && <Badge variant="secondary" className="h-4 px-1 text-[10px]">车主</Badge>}
                          </div>
                          <span className="font-mono text-[11px] text-[var(--theme-text-muted)] tabular-nums">{formatUsd(Number(m.cost_usd || 0))}</span>
                        </div>
                        <div className="flex items-baseline justify-between font-mono text-[11px] tabular-nums">
                          <span className={`font-semibold ${tone.text}`}>
                            {m.used_pool_pct !== null ? `已用 ${m.used_pool_pct}% / ${m.effective_share_pct}%` : `占全车 ${m.share_of_reported_pct}% · 应得 ${m.effective_share_pct}%`}
                          </span>
                          {usedPctOfShare !== null && <span className={tone.text}>{usedPctOfShare}%</span>}
                        </div>
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--theme-border)]/70">
                          <div className={`h-full rounded-full ${tone.bar}`} style={{ width: `${width}%` }} />
                        </div>
                        <div className="font-mono text-[10.5px] text-[var(--theme-text-muted)] tabular-nums">
                          {formatTokens(Number(m.total_tokens || 0))} · 缓存 {formatPercent(Number(m.cache_hit_rate || 0))}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            ))}
          </div>
        )}
      </div>
    );
  };

  if (effectiveView === "all" && isAdmin) {
    return renderAdminAllGroups();
  }

  if (!detail) {
    return (
      <div className="space-y-4">
        {renderAdminSwitcher()}
        <div className="mx-auto max-w-xl space-y-4">
        <div className="theme-card space-y-3 rounded-2xl border p-4">
          <div className="text-sm font-semibold text-[var(--theme-text)]">我是车主 · 创建私密家庭车</div>
          <p className="text-xs text-[var(--theme-text-muted)]">
            家庭车数据与榜单竞技台完全隔离，仅本组成员可见各自 7d 总池百分比分摊进度。
          </p>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap gap-1.5">
              {[2, 3, 4, 5, 6].map((n) => (
                <Button key={n} type="button" size="xs" variant={seats === n ? "default" : "outline"} onClick={() => setSeats(n)} className="h-7 px-2.5 text-xs tabular-nums">
                  {n} 人
                </Button>
              ))}
            </div>
            <Button type="button" size="sm" disabled={busy} onClick={() => void onCreateGroup(seats)} className="h-8 text-xs">
              创建（每人 {Math.round((100 / seats) * 10) / 10}%）
            </Button>
          </div>
        </div>

        <div className="theme-card space-y-3 rounded-2xl border p-4">
          <div className="text-sm font-semibold text-[var(--theme-text)]">我是成员 · 输入邀请码加入</div>
          <div className="flex gap-2">
            <Input
              value={code}
              onChange={(e) => setCode(e.target.value.toUpperCase())}
              onKeyDown={(e) => { if (e.key === "Enter" && code.trim().length >= 6) void onJoinGroup(code.trim()); }}
              placeholder="输入车主发来的 8 位邀请码"
              className="h-8 font-mono text-xs uppercase tracking-wider"
            />
            <Button type="button" size="sm" disabled={busy || code.trim().length < 6} onClick={() => void onJoinGroup(code.trim())} className="h-8 shrink-0 px-4 text-xs">
              加入
            </Button>
          </div>
        </div>
        </div>
      </div>
    );
  }

  const { group, isOwner, officialRemainingPct, officialResetInHours, estimatedPoolCapUsd, graceActive, members } = detail;
  const resetHint = formatReset(officialResetInHours);
  const emptySeats = Math.max(0, group.seat_count - members.length);

  return (
    <div className="space-y-4">
      {renderAdminSwitcher()}
      <section className="theme-card space-y-3 rounded-2xl border p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Users className="size-4 text-[var(--theme-accent)]" />
            <h2 className="text-sm font-semibold text-[var(--theme-text)]">{group.name}</h2>
            <Badge variant="secondary" className="h-5 font-mono text-[10.5px] tabular-nums">
              {members.length < group.seat_count ? `${members.length}/${group.seat_count} 人` : `${group.seat_count} 人共享`}
            </Badge>
            {officialRemainingPct !== null && (
              <Badge variant="outline" className="h-5 font-mono text-[10.5px] tabular-nums">
                7d 总池剩 {officialRemainingPct}%{estimatedPoolCapUsd ? ` · 推演满额 ≈ ${formatUsd(estimatedPoolCapUsd)}` : ""}{resetHint ? ` · ${resetHint}` : ""}
              </Badge>
            )}
            {graceActive && (
              <Badge variant="outline" className="h-5 gap-1 border-sky-500/40 bg-sky-500/10 text-[10.5px] text-sky-700 dark:text-sky-300">
                <Sparkles className="size-3" />
                重置前余量放开
              </Badge>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {groups.length > 1 && (
              <select
                value={group.id}
                onChange={(e) => onSelectGroup(e.target.value)}
                className="h-7 rounded-lg border border-[var(--theme-border)] bg-transparent px-2 text-xs"
                aria-label="切换家庭组"
              >
                {groups.map((g) => (<option key={g.id} value={g.id}>{g.name}（{g.seat_count}人）</option>))}
              </select>
            )}
            <Button
              type="button"
              variant={officialRemainingPct === null ? "default" : "outline"}
              size="xs"
              disabled={busy}
              onClick={() => {
                setCalInput(officialRemainingPct !== null ? String(officialRemainingPct) : "");
                setCalOpen((v) => !v);
              }}
              className="h-7 gap-1 px-2 text-xs"
            >
              <SlidersHorizontal className="size-3" />
              {officialRemainingPct === null ? "填余量推演额度" : "校准余量"}
            </Button>
            <Button type="button" variant="outline" size="xs" onClick={() => void handleCopy(group.invite_code)} className="h-7 gap-1 font-mono text-xs">
              {copied ? <Check className="size-3 text-emerald-500" /> : <Copy className="size-3" />}
              {copied ? "已复制" : `邀请码 ${group.invite_code}`}
            </Button>
            {isOwner && (
              <Button
                type="button"
                variant={confirmRotate ? "outline" : "ghost"}
                size="xs"
                disabled={busy}
                onClick={() => {
                  if (!confirmRotate) {
                    setConfirmRotate(true);
                    if (rotateTimerRef.current !== null) window.clearTimeout(rotateTimerRef.current);
                    rotateTimerRef.current = window.setTimeout(() => setConfirmRotate(false), 3000);
                    return;
                  }
                  setConfirmRotate(false);
                  if (rotateTimerRef.current !== null) { window.clearTimeout(rotateTimerRef.current); rotateTimerRef.current = null; }
                  void onRotateInvite(group.id);
                }}
                className={confirmRotate ? "h-7 gap-1 border-amber-500/45 px-2 text-[11px] text-amber-700 dark:text-amber-300" : "h-7 w-7 p-0 text-[var(--theme-text-muted)]"}
                title={confirmRotate ? "再点一次确认更换邀请码（旧码立刻失效）" : "重置邀请码（旧码失效）"}
              >
                <RefreshCw className={`size-3.5 ${busy ? "animate-spin" : ""}`} />
                {confirmRotate && <span>确认换码</span>}
              </Button>
            )}
          </div>
        </div>

        {calOpen && (() => {
          const calValid = calInput.trim() !== "" && Number.isFinite(Number(calInput)) && Number(calInput) >= 0 && Number(calInput) <= 100;
          const submitCal = () => {
            if (busy || !calValid) return;
            void onCalibrateRemaining(group.id, Number(calInput)).then(() => setCalOpen(false));
          };
          return (
          <div className="flex flex-wrap items-center gap-2 rounded-xl border border-[var(--theme-accent-border)] bg-[var(--theme-accent-soft)]/35 px-3 py-2 text-xs">
            <span className="text-[var(--theme-text-secondary)]">主动上报当前总池剩余 %（全车共享，按等效美元动态推演满额）：</span>
            <div className="flex items-center gap-1.5">
              <Input
                type="number"
                min={0}
                max={100}
                step={0.1}
                value={calInput}
                onChange={(e) => setCalInput(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); submitCal(); } }}
                placeholder="如 45"
                className="h-7 w-24 font-mono text-xs"
              />
              <Button type="button" size="xs" disabled={busy || !calValid} onClick={submitCal} className="h-7 px-2.5 text-xs">
                保存
              </Button>
              <Button type="button" variant="ghost" size="xs" onClick={() => setCalOpen(false)} className="h-7 text-xs">
                取消
              </Button>
            </div>
          </div>
          );
        })()}

        {isOwner && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--theme-border)]/70 pt-2.5 text-xs">
            <span className="text-[var(--theme-text-muted)]">调整席位数（当前每人 {Math.round((100 / group.seat_count) * 10) / 10}%）：</span>
            <div className="flex items-center gap-1">
              {[2, 3, 4, 5, 6].map((n) => (
                <Button key={n} type="button" size="xs" disabled={busy} variant={group.seat_count === n ? "default" : "outline"} onClick={() => void onUpdateSeats(group.id, n)} className="h-6 px-2 text-[11px] tabular-nums">
                  {n} 人
                </Button>
              ))}
            </div>
          </div>
        )}

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
          {members.map((m) => {
            const tone = toneForStatus(m.status, m.usedPctOfFairShare);
            const width = Math.min(100, Math.max(0, m.usedPctOfFairShare ?? m.shareOfReportedPct));
            const hb = heartbeatVisual(m.offlineHours);
            return (
              <div key={m.id} className="flex flex-col justify-between gap-2 rounded-xl border border-[var(--theme-border)] bg-[var(--theme-surface-elevated)]/45 p-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className={`size-2 shrink-0 rounded-full ${hb.dotCls}`} title={`心跳：${hb.text}`} aria-label={hb.text} />
                    <span className="truncate text-xs font-semibold text-[var(--theme-text)]">{m.label}</span>
                    {m.isOwner && <Badge variant="secondary" className="h-4 px-1 text-[10px]">车主</Badge>}
                    {m.isSelf && <Badge variant="outline" className="h-4 px-1 text-[10px]">我</Badge>}
                    {m.status === "paused" && <Badge variant="outline" className="h-4 border-rose-500/40 px-1 text-[10px] text-rose-600">已暂停</Badge>}
                    {m.status === "over" && <Badge variant="outline" className="h-4 border-rose-500/40 px-1 text-[10px] text-rose-600">已超份额</Badge>}
                  </div>
                  <span className="font-mono text-[11px] text-[var(--theme-text-muted)] tabular-nums">{formatUsd(m.costUsd)}</span>
                </div>

                <div>
                  <div className="mb-1 flex items-baseline justify-between font-mono text-xs tabular-nums">
                    <span className={`font-semibold ${tone.text}`}>
                      {m.usedPoolPct !== null ? `已用 ${m.usedPoolPct}% / ${m.effectiveSharePct}%` : `占全车 ${m.shareOfReportedPct}% · 应得 ${m.effectiveSharePct}%`}
                    </span>
                    {m.usedPctOfFairShare !== null && <span className={`text-[11px] ${tone.text}`}>{m.usedPctOfFairShare}%</span>}
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--theme-border)]/70">
                    <div className={`h-full rounded-full transition-all ${tone.bar}`} style={{ width: `${width}%` }} />
                  </div>
                </div>

                <div className="flex items-center justify-between text-[11px] text-[var(--theme-text-muted)]">
                  <span className="font-mono tabular-nums">{formatTokens(m.totalTokens)} · 缓存 {formatPercent(m.cacheHitRate)}</span>
                  {isOwner && !m.isOwner && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void onMemberAction(group.id, m.id, m.action === "pause" ? "normal" : "pause")}
                      className={`inline-flex h-5 cursor-pointer items-center gap-0.5 rounded border px-1.5 text-[10px] ${
                        m.action === "pause" ? "border-emerald-500/40 text-emerald-600" : "border-rose-500/40 text-rose-600"
                      }`}
                    >
                      {m.action === "pause" ? <PlayCircle className="size-2.5" /> : <PauseCircle className="size-2.5" />}
                      {m.action === "pause" ? "恢复" : "停手"}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-xs">
          <span className="text-[11px] text-[var(--theme-text-muted)]">
            {emptySeats > 0 ? `尚有 ${emptySeats} 个空席位，成员在本机 MiTok 或本页输入邀请码即可加入。` : "全车成员已齐备，各人本机 MiTok 后台自动同步统计。"}
          </span>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              if (!confirmLeave) { setConfirmLeave(true); return; }
              setConfirmLeave(false);
              void onLeaveGroup(group.id, isOwner);
            }}
            className="cursor-pointer text-[11px] text-rose-600 hover:underline dark:text-rose-400"
          >
            {confirmLeave ? `再点一次确认${isOwner ? "解散" : "退出"}` : isOwner ? "解散家庭组" : "退出家庭组"}
          </button>
        </div>
      </section>
    </div>
  );
}
