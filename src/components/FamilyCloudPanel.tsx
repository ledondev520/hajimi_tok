/**
 * Input: FamilyCloudState、FamilyDashboardPayload 类型、SourceSwitcherBar 共享的账号别名/邮箱打码工具与 Radix Button/Input/Switch 原语。
 * Output: 导出 FamilyCloudSetupForm 与 FamilyCloudPanel，承载通用 Supabase/BaaS 服务连接、OAuth/SSO/邮箱登录、8 位邀请码建组/入组、切组重置与换码二次确认、花名/校准回车直提、家庭车多选账号合并上报及自愿上榜开关。
 * Pos: 家庭拼车弹窗云端同步面板子组件（src/components/FamilyCloudPanel.tsx）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { useEffect, useRef, useState } from "react";
import { Check, Cloud, Copy, ExternalLink, Eye, EyeOff, LogIn, LogOut, RefreshCw, SlidersHorizontal, Trophy } from "lucide-react";
import type { FamilyCloudState, FamilyDashboardPayload } from "@/types/telemetry";
import { buildArenaTabUrl } from "@/arena/arenaApi";
import {
  maskAccountEmail,
  maskEmailInLabel,
  readStoredShowEmail,
  readStoredSourceAliases,
  SOURCE_PREFS_EVENT,
  writeStoredShowEmail,
} from "@/components/SourceSwitcherBar";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";

export interface FamilyCloudSetupFormProps {
  cloud?: FamilyCloudState;
  busy: boolean;
  onSave: (body: Record<string, unknown>, okMsg: string) => Promise<void>;
  onCancel: () => void;
}

export function FamilyCloudSetupForm({ cloud, busy, onSave, onCancel }: FamilyCloudSetupFormProps) {
  const [urlInput, setUrlInput] = useState(cloud?.url || "");
  const [keyInput, setKeyInput] = useState("");
  const [providerInput, setProviderInput] = useState(cloud?.authProvider || "");
  const [labelInput, setLabelInput] = useState(cloud?.providerLabel || "");

  return (
    <div className="space-y-2 rounded-xl border border-[var(--theme-border)] bg-[var(--theme-surface-elevated)]/40 p-3">
      <div className="flex items-center justify-between text-xs font-medium text-[var(--theme-text)]">
        <span className="flex items-center gap-1.5">
          <Cloud className="size-3.5 text-[var(--theme-accent)]" />
          Supabase / 兼容云同步服务
        </span>
        {cloud?.configured && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void onSave({ url: "", anonKey: "" }, "已断开云同步，恢复本机模式。").then(onCancel)}
            className="cursor-pointer text-[11px] text-rose-600 hover:underline dark:text-rose-400"
          >
            断开云同步
          </button>
        )}
      </div>
      <Input value={urlInput} onChange={(e) => setUrlInput(e.target.value)} placeholder="Supabase 项目地址（https://xxx.supabase.co）" className="h-8 font-mono text-xs" />
      <Input type="password" value={keyInput} onChange={(e) => setKeyInput(e.target.value)} placeholder="公开 Anon Key（非 service_role）" className="h-8 font-mono text-xs" />
      <div className="grid grid-cols-2 gap-2">
        <Input value={providerInput} onChange={(e) => setProviderInput(e.target.value)} placeholder="OAuth Provider（可选，如 github）" className="h-8 text-xs" />
        <Input value={labelInput} onChange={(e) => setLabelInput(e.target.value)} placeholder="按钮名（默认 云端账号）" className="h-8 text-xs" />
      </div>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" size="xs" onClick={onCancel}>取消</Button>
        <Button
          type="button"
          size="xs"
          disabled={busy || !urlInput.trim() || !keyInput.trim()}
          onClick={() =>
            void onSave(
              { url: urlInput.trim(), anonKey: keyInput.trim(), authProvider: providerInput.trim(), providerLabel: labelInput.trim() || "云端账号" },
              "已保存云同步服务，请登录账号创建或加入家庭车。"
            ).then(onCancel)
          }
        >
          保存并连接
        </Button>
      </div>
    </div>
  );
}

export interface FamilyCloudPanelProps {
  cloud: FamilyCloudState;
  data: FamilyDashboardPayload;
  busy: boolean;
  onCall: (url: string, body: Record<string, unknown>, okMsg?: string, method?: string) => Promise<void>;
  onClose: () => void;
}

export function FamilyCloudPanel({ cloud, data, busy, onCall, onClose }: FamilyCloudPanelProps) {
  const [createSeats, setCreateSeats] = useState(5);
  const [joinCode, setJoinCode] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [copied, setCopied] = useState(false);
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [confirmRotate, setConfirmRotate] = useState(false);
  const rotateTimerRef = useRef<number | null>(null);
  const [showSetup, setShowSetup] = useState(false);
  const [arenaAnon, setArenaAnon] = useState(cloud.arenaAnonymous !== false);
  const [arenaAlias, setArenaAlias] = useState(cloud.arenaAlias || "");
  const [calOpen, setCalOpen] = useState(false);
  const [calInput, setCalInput] = useState("");
  const [sourceAliases, setSourceAliases] = useState<Record<string, string>>(() => readStoredSourceAliases());
  const [showSourceEmail, setShowSourceEmail] = useState<boolean>(() => readStoredShowEmail());

  useEffect(() => {
    setConfirmLeave(false);
    setConfirmRotate(false);
    setCalOpen(false);
    if (rotateTimerRef.current !== null) { window.clearTimeout(rotateTimerRef.current); rotateTimerRef.current = null; }
  }, [cloud.activeGroupId]);
  useEffect(() => {
    setArenaAnon(cloud.arenaAnonymous !== false);
    setArenaAlias(cloud.arenaAlias || "");
  }, [cloud.arenaAnonymous, cloud.arenaAlias]);
  useEffect(() => () => { if (rotateTimerRef.current !== null) window.clearTimeout(rotateTimerRef.current); }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const syncPrefs = () => {
      setSourceAliases(readStoredSourceAliases());
      setShowSourceEmail(readStoredShowEmail());
    };
    window.addEventListener(SOURCE_PREFS_EVENT, syncPrefs);
    window.addEventListener("storage", syncPrefs);
    return () => {
      window.removeEventListener(SOURCE_PREFS_EVENT, syncPrefs);
      window.removeEventListener("storage", syncPrefs);
    };
  }, []);

  const renderArenaOptInCard = () => {
    const optIn = Boolean(cloud.arenaOptIn);
    const submitArena = (nextOptIn: boolean, nextAnon = arenaAnon, nextAlias = arenaAlias) =>
      void onCall(
        "/api/family/cloud/arena",
        { optIn: nextOptIn, anonymous: nextAnon, alias: nextAlias.trim() },
        nextOptIn ? "已开启并同步周期汇总至 Token 榜单竞技台。" : "已关闭并从榜单竞技台撤下记录。"
      );

    return (
      <div className="space-y-2 rounded-xl border border-[var(--theme-border)] bg-[var(--theme-surface-elevated)]/35 p-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--theme-text)]">
            <Trophy className="size-3.5 text-amber-500" />
            <span>同步到 Token 榜单竞技台</span>
            {cloud.arenaUrl && (
              <a href={buildArenaTabUrl(cloud.arenaUrl, "arena")} target="_blank" rel="noreferrer" className="ml-1 inline-flex items-center gap-0.5 text-[11px] font-normal text-[var(--theme-accent)] hover:underline">
                打开榜单
                <ExternalLink className="size-2.5" />
              </a>
            )}
          </div>
          <Switch disabled={busy} checked={optIn} onCheckedChange={(checked) => submitArena(checked)} aria-label="同步到 Token 榜单竞技台" />
        </div>
        <p className="text-[11px] text-[var(--theme-text-muted)]">
          默认不上榜；开启后仅上传脱敏周期总值（Token、缓存率、TPS），与家庭车数据隔离。
        </p>
        {optIn && (
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            <div className="inline-flex rounded-lg border border-[var(--theme-border)] bg-[var(--theme-surface)] p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => { setArenaAnon(true); }}
                className={`cursor-pointer rounded-md px-2 py-0.5 ${arenaAnon ? "bg-[var(--theme-accent)] text-white" : "text-[var(--theme-text-secondary)]"}`}
              >
                花名
              </button>
              <button
                type="button"
                onClick={() => { setArenaAnon(false); setArenaAlias(""); submitArena(true, false, ""); }}
                className={`cursor-pointer rounded-md px-2 py-0.5 ${!arenaAnon ? "bg-[var(--theme-accent)] text-white" : "text-[var(--theme-text-secondary)]"}`}
              >
                SSO 名称
              </button>
            </div>
            {arenaAnon && (
              <>
                <Input
                  value={arenaAlias}
                  onChange={(e) => setArenaAlias(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter" && !busy) { e.preventDefault(); submitArena(true, true, arenaAlias); } }}
                  placeholder="输入花名，留空自动分配"
                  className="h-7 min-w-0 flex-1 text-xs"
                />
                <Button type="button" size="xs" disabled={busy} onClick={() => submitArena(true, true, arenaAlias)} className="h-7 px-2.5 text-xs">
                  保存
                </Button>
              </>
            )}
          </div>
        )}
      </div>
    );
  };

  const handleOAuthLogin = () => {
    if (!cloud.url || !cloud.authProvider || typeof window === "undefined") return;
    const redirectTo = `${window.location.origin}/`;
    window.location.href = `${cloud.url}/auth/v1/authorize?provider=${encodeURIComponent(cloud.authProvider)}&redirect_to=${encodeURIComponent(redirectTo)}`;
  };

  const handleCopyInvite = async () => {
    if (!cloud.inviteCode) return;
    try {
      await navigator.clipboard.writeText(cloud.inviteCode);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch { /* ignore */ }
  };

  if (!cloud.loggedIn) {
    return (
      <div className="space-y-3">
        {cloud.authProvider ? (
          <div className="space-y-2.5 rounded-xl border border-[var(--theme-border)] bg-[var(--theme-surface-elevated)]/40 p-4 text-center">
            <Button type="button" size="sm" onClick={handleOAuthLogin} className="w-full gap-1.5">
              <LogIn className="size-4" />
              使用 {cloud.providerLabel} 登录
            </Button>
            <p className="text-[11px] text-[var(--theme-text-muted)]">
              登录后即可创建家庭车或输入邀请码加入，仅同组成员可见各自 7d 匿名统计。
            </p>
          </div>
        ) : (
          <div className="space-y-2 rounded-xl border border-[var(--theme-border)] p-3">
            <Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="邮箱地址" className="h-8 text-xs" />
            <Input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && email && password.length >= 6) void onCall("/api/family/cloud/login", { email: email.trim(), password }, "登录成功。"); }}
              placeholder="密码（至少 6 位）"
              className="h-8 text-xs"
            />
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" size="xs" disabled={busy || !email.trim() || password.length < 6} onClick={() => void onCall("/api/family/cloud/login", { email: email.trim(), password, signup: true }, "注册并登录成功。")}>注册</Button>
              <Button type="button" size="xs" disabled={busy || !email.trim() || password.length < 6} onClick={() => void onCall("/api/family/cloud/login", { email: email.trim(), password }, "登录成功。")}>登录</Button>
            </div>
          </div>
        )}

        {showSetup ? (
          <FamilyCloudSetupForm cloud={cloud} busy={busy} onSave={(body, msg) => onCall("/api/family/cloud/config", body, msg, "PUT")} onCancel={() => setShowSetup(false)} />
        ) : (
          <div className="flex justify-between gap-2 text-[11px] text-[var(--theme-text-muted)]">
            <span className="truncate font-mono">{cloud.url}</span>
            <button type="button" onClick={() => setShowSetup(true)} className="shrink-0 cursor-pointer hover:text-[var(--theme-text)]">修改服务</button>
          </div>
        )}
      </div>
    );
  }

  if (!cloud.activeGroupId) {
    return (
      <div className="space-y-3">
        <div className="flex items-center justify-between text-xs text-[var(--theme-text-secondary)]">
          <span>当前账号：<strong className="text-[var(--theme-text)]">{cloud.userLabel}</strong></span>
          <button type="button" disabled={busy} onClick={() => void onCall("/api/family/cloud/logout", {}, "已退出云端账号。")} className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-[var(--theme-text-muted)] hover:text-[var(--theme-text)]">
            <LogOut className="size-3" />
            退出登录
          </button>
        </div>

        <div className="space-y-2 rounded-xl border border-[var(--theme-border)] p-3">
          <div className="text-xs font-medium text-[var(--theme-text)]">我是车主 · 创建家庭车</div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              {[2, 3, 4, 5, 6].map((n) => (
                <Button key={n} type="button" variant={createSeats === n ? "default" : "outline"} size="xs" onClick={() => setCreateSeats(n)} className="h-7 px-2.5 text-xs tabular-nums">
                  {n} 人
                </Button>
              ))}
            </div>
            <Button type="button" size="xs" disabled={busy} onClick={() => void onCall("/api/family/cloud/groups", { seatCount: createSeats, name: `${createSeats} 人家庭车` }, "已创建家庭车，复制邀请码发给成员即可。")} className="h-7 px-3 text-xs">
              创建（每人 {Math.round((100 / createSeats) * 10) / 10}%）
            </Button>
          </div>
        </div>

        <div className="space-y-2 rounded-xl border border-[var(--theme-border)] p-3">
          <div className="text-xs font-medium text-[var(--theme-text)]">我是成员 · 输入邀请码上车</div>
          <div className="flex gap-2">
            <Input
              value={joinCode}
              onChange={(e) => setJoinCode(e.target.value.toUpperCase())}
              onKeyDown={(e) => { if (e.key === "Enter" && joinCode.trim().length >= 6) void onCall("/api/family/cloud/join", { inviteCode: joinCode.trim() }, "已加入家庭车，本机统计将自动同步。"); }}
              placeholder="输入车主发来的 8 位邀请码"
              className="h-8 font-mono text-xs uppercase tracking-wider"
            />
            <Button type="button" size="sm" disabled={busy || joinCode.trim().length < 6} onClick={() => void onCall("/api/family/cloud/join", { inviteCode: joinCode.trim() }, "已加入家庭车，本机统计将自动同步。")} className="h-8 shrink-0 px-3 text-xs">
              加入
            </Button>
          </div>
        </div>

        {renderArenaOptInCard()}
      </div>
    );
  }

  const seatCount = cloud.seatCount || data.pool.memberCount || 5;
  const joinedMembers = data.members || [];
  const emptySeats = Math.max(0, seatCount - joinedMembers.length);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--theme-text-secondary)]">
        <span>当前账号：<strong className="text-[var(--theme-text)]">{cloud.userLabel}</strong></span>
        <div className="flex items-center gap-3">
          {cloud.groups.length > 1 && (
            <select value={cloud.activeGroupId} onChange={(e) => void onCall("/api/family/cloud/select", { groupId: e.target.value })} className="h-6 rounded border border-[var(--theme-border)] bg-transparent px-1.5 text-[11px]" aria-label="切换家庭组">
              {cloud.groups.map((g) => (<option key={g.id} value={g.id}>{g.name}（{g.seatCount}人）</option>))}
            </select>
          )}
          <button type="button" disabled={busy} onClick={() => void onCall("/api/family/cloud/logout", {}, "已退出云端账号。")} className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-[var(--theme-text-muted)] hover:text-[var(--theme-text)]">
            <LogOut className="size-3" />
            退出登录
          </button>
        </div>
      </div>

      {cloud.inviteCode && (
        <div className="flex items-center justify-between gap-2 rounded-xl border border-[var(--theme-accent-border)] bg-[var(--theme-accent-soft)]/50 px-3 py-2">
          <div className="min-w-0">
            <div className="text-[11px] text-[var(--theme-text-muted)]">发给成员登录后输入即可自动上车</div>
            <div className="font-mono text-sm font-semibold tracking-widest text-[var(--theme-text)]">{cloud.inviteCode}</div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button type="button" variant="outline" size="xs" onClick={() => void handleCopyInvite()} className="h-7 gap-1 px-2.5 text-xs">
              {copied ? <Check className="size-3 text-emerald-500" /> : <Copy className="size-3" />}
              {copied ? "已复制" : "复制邀请码"}
            </Button>
            {cloud.isGroupOwner && (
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
                  void onCall("/api/family/cloud/rotate-invite", {}, "已更换邀请码，旧码立即失效。");
                }}
                className={confirmRotate ? "h-7 gap-1 border-amber-500/45 px-2 text-[11px] text-amber-700 dark:text-amber-300" : "h-7 w-7 p-0 text-[var(--theme-text-muted)]"}
                title={confirmRotate ? "再点一次确认更换邀请码（旧码立刻失效）" : "更换邀请码（旧码失效）"}
              >
                <RefreshCw className={`size-3.5 ${busy ? "animate-spin" : ""}`} />
                {confirmRotate && <span>确认换码</span>}
              </Button>
            )}
          </div>
        </div>
      )}

      {cloud.isGroupOwner && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-[var(--theme-text-secondary)]">总席位（每人 {Math.round((100 / seatCount) * 10) / 10}%）</span>
          <div className="flex items-center gap-1">
            {[2, 3, 4, 5, 6].map((n) => (
              <Button key={n} type="button" disabled={busy} variant={seatCount === n ? "default" : "outline"} size="xs" onClick={() => void onCall("/api/family/cloud/seats", { seatCount: n }, `已调整为 ${n} 人平分。`)} className="h-7 px-2.5 text-xs tabular-nums">
                {n} 人
              </Button>
            ))}
          </div>
        </div>
      )}

      {(cloud.availableSources?.length || 0) > 1 && (() => {
        const sources = cloud.availableSources || [];
        const selectedIds = Array.isArray(cloud.familySourceIds)
          ? cloud.familySourceIds.filter((id) => id && id !== "all")
          : cloud.familySourceId && cloud.familySourceId !== "all"
            ? cloud.familySourceId.split(",").map((s) => s.trim()).filter(Boolean)
            : [];
        const selectedSet = new Set(selectedIds);
        const isAll = selectedIds.length === 0;
        const hasAnyEmail = sources.some((s) => Boolean(s.accountEmail));
        const toggleSource = (id: string) => {
          const next = selectedSet.has(id)
            ? selectedIds.filter((x) => x !== id)
            : [...selectedIds, id];
          void onCall(
            "/api/family/cloud/source",
            { sourceIds: next },
            next.length ? `已绑定 ${next.length} 个家庭车统计账号并重新同步。` : "已切换为汇总全部账号并重新同步。"
          );
        };
        return (
          <div className="space-y-2 rounded-xl border border-[var(--theme-border)] bg-[var(--theme-surface-elevated)]/35 px-3 py-2 text-xs">
            <div className="flex items-center justify-between gap-2">
              <div>
                <div className="flex items-center gap-1.5 font-medium text-[var(--theme-text)]">
                  <span>家庭车统计账号</span>
                  <span className="font-mono text-[10.5px] font-normal text-[var(--theme-text-muted)]">
                    {isAll ? "全部汇总" : `已选 ${selectedIds.length}/${sources.length}`}
                  </span>
                </div>
                <div className="text-[11px] text-[var(--theme-text-muted)]">可多选同一家庭车的账号合并上报；榜单竞技台仍汇总全部账号</div>
              </div>
              {hasAnyEmail && (
                <button
                  type="button"
                  aria-pressed={showSourceEmail}
                  aria-label={showSourceEmail ? "隐藏并打码邮箱" : "显示完整邮箱"}
                  title={showSourceEmail ? "点击隐藏并打码邮箱" : "点击显示完整邮箱"}
                  onClick={() => {
                    const next = !showSourceEmail;
                    setShowSourceEmail(next);
                    writeStoredShowEmail(next);
                  }}
                  className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md border border-[var(--theme-border)] bg-[var(--theme-surface)] text-[var(--theme-text-muted)] hover:text-[var(--theme-text)]"
                >
                  {showSourceEmail ? <Eye className="size-3.5" /> : <EyeOff className="size-3.5" />}
                </button>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="选择家庭车统计账号">
              <button
                type="button"
                disabled={busy}
                aria-pressed={isAll}
                onClick={() => void onCall("/api/family/cloud/source", { sourceIds: [] }, "已切换为汇总全部账号并重新同步。")}
                className={`inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border px-2 text-xs transition-colors ${
                  isAll
                    ? "border-[var(--theme-accent-border)] bg-[var(--theme-accent-soft)] font-semibold text-[var(--theme-text)]"
                    : "border-[var(--theme-border)] bg-[var(--theme-surface)] text-[var(--theme-text-secondary)] hover:text-[var(--theme-text)]"
                }`}
              >
                {isAll && <Check className="size-3 text-[var(--theme-accent)]" />}
                <span>全部账号</span>
              </button>
              {sources.map((s) => {
                const checked = selectedSet.has(s.id);
                const customAlias = sourceAliases[s.id];
                const rawName = customAlias || s.label;
                const displayName = showSourceEmail ? rawName : maskEmailInLabel(rawName, s.accountEmail);
                const emailDistinct = Boolean(s.accountEmail && !rawName.toLowerCase().includes(s.accountEmail.toLowerCase()));
                const emailText = s.accountEmail ? (showSourceEmail ? s.accountEmail : maskAccountEmail(s.accountEmail)) : "";
                return (
                  <button
                    key={s.id}
                    type="button"
                    disabled={busy}
                    aria-pressed={checked}
                    title={emailText && emailDistinct ? `${displayName} · ${emailText}` : displayName}
                    onClick={() => toggleSource(s.id)}
                    className={`inline-flex h-7 max-w-full cursor-pointer items-center gap-1 rounded-md border px-2 text-xs transition-colors ${
                      checked
                        ? "border-[var(--theme-accent-border)] bg-[var(--theme-accent-soft)] font-semibold text-[var(--theme-text)]"
                        : "border-[var(--theme-border)] bg-[var(--theme-surface)] text-[var(--theme-text-secondary)] hover:text-[var(--theme-text)]"
                    }`}
                  >
                    {checked && <Check className="size-3 shrink-0 text-[var(--theme-accent)]" />}
                    <span className="max-w-[140px] truncate">{displayName}</span>
                    {emailDistinct && emailText && (!customAlias || showSourceEmail) && (
                      <span className="max-w-[140px] truncate font-mono text-[10.5px] font-normal text-[var(--theme-text-muted)]">
                        {emailText}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        );
      })()}

      <div className="space-y-2 rounded-xl border border-[var(--theme-border)] px-3 py-2 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-mono text-[11.5px] text-[var(--theme-text-secondary)] tabular-nums">
            {data.pool.officialRemainingPct !== null
              ? `7d 总池剩 ${data.pool.officialRemainingPct}%${data.pool.estimatedPoolCapUsd ? ` · 推演满额 ≈ $${data.pool.estimatedPoolCapUsd}` : ""}`
              : "未获取总池剩余 %（车内任意 1 人填一次即可推演全车额度）"}
          </span>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setCalInput(data.pool.officialRemainingPct !== null ? String(data.pool.officialRemainingPct) : "");
              setCalOpen((v) => !v);
            }}
            className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-[var(--theme-border)] px-2 py-0.5 text-[11px] text-[var(--theme-text-secondary)] hover:bg-[var(--theme-surface-elevated)]"
          >
            <SlidersHorizontal className="size-3" />
            {data.pool.officialRemainingPct !== null ? "校准余量" : "填余量推演额度"}
          </button>
        </div>
        {calOpen && (() => {
          const calValid = calInput.trim() !== "" && Number.isFinite(Number(calInput)) && Number(calInput) >= 0 && Number(calInput) <= 100;
          const submitCal = () => {
            if (busy || !calValid) return;
            const pct = Number(calInput);
            setCalOpen(false);
            void onCall("/api/family/cloud/calibrate", { remainingPct: pct }, `已上报总池剩余 ${pct}%，全车额度已刷新。`);
          };
          return (
          <div className="flex items-center gap-1.5">
            <Input
              type="number"
              min={0}
              max={100}
              step={0.1}
              value={calInput}
              onChange={(e) => setCalInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); submitCal(); } }}
              placeholder="输入当前总池剩余 %（如 45）"
              className="h-7 min-w-0 flex-1 font-mono text-xs"
            />
            <Button type="button" size="xs" disabled={busy || !calValid} onClick={submitCal} className="h-7 px-2.5 text-xs">
              上报
            </Button>
          </div>
          );
        })()}
      </div>

      <div className="space-y-1.5 rounded-xl border border-[var(--theme-border)] p-3">
        <div className="flex items-center justify-between gap-2 text-xs font-medium text-[var(--theme-text)]">
          <span>已加入成员（{joinedMembers.length}/{seatCount} 人）</span>
          {cloud.arenaUrl && (
            <a href={buildArenaTabUrl(cloud.arenaUrl, "family")} target="_blank" rel="noreferrer" className="inline-flex items-center gap-0.5 text-[11px] font-normal text-[var(--theme-accent)] hover:underline">
              线上家庭车
              <ExternalLink className="size-2.5" />
            </a>
          )}
        </div>
        {joinedMembers.map((m) => (
          <div key={m.id} className="flex items-center justify-between gap-2 rounded-lg bg-[var(--theme-surface-elevated)]/55 px-2.5 py-1.5 text-xs">
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="truncate font-medium text-[var(--theme-text)]">{m.label}</span>
              {m.isOwner && <span className="text-[10.5px] text-[var(--theme-text-muted)]">车主</span>}
              {m.id === cloud.userUid && <span className="text-[10.5px] text-[var(--theme-accent)]">我</span>}
            </div>
            <span className="shrink-0 font-mono text-[11.5px] text-[var(--theme-text-secondary)] tabular-nums">应得 {m.effectiveSharePct}%</span>
          </div>
        ))}
        {emptySeats > 0 && (
          <p className="pt-1 text-[11px] text-[var(--theme-text-muted)]">尚有 {emptySeats} 个空席位，成员复制上方邀请码即可加入。</p>
        )}
      </div>

      {renderArenaOptInCard()}

      <div className="flex items-center justify-between pt-1">
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            if (!confirmLeave) { setConfirmLeave(true); return; }
            setConfirmLeave(false);
            void onCall("/api/family/cloud/leave", { deleteGroup: Boolean(cloud.isGroupOwner) }, cloud.isGroupOwner ? "已解散家庭组。" : "已退出家庭组。");
          }}
          className="cursor-pointer text-xs text-rose-600 hover:underline dark:text-rose-400"
        >
          {confirmLeave ? `再点一次确认${cloud.isGroupOwner ? "解散" : "退出"}` : cloud.isGroupOwner ? "解散家庭组" : "退出家庭组"}
        </button>
        <Button type="button" variant="outline" size="sm" onClick={onClose}>关闭</Button>
      </div>
    </div>
  );
}
