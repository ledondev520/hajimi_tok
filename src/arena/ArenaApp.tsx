/**
 * Input: arenaApi、ArenaLeaderboardTab、ArenaFamilyTab、virtual:arena-assets（MiTok 冠军奖杯与领奖台 IP 资产）及 Radix Button/Input/Dialog 原语。
 * Output: 导出 ArenaApp，提供带 MiTok 捧杯像素徽标与 ?tab=arena|family 网址直达定位的「Token 竞技台 / 我的家庭车」双标签应用，内置一条命令免读文档极省 Token 的加入榜单弹窗。
 * Pos: 独立线上静态站点主应用组件（src/arena/ArenaApp.tsx）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, Copy, ExternalLink, LogIn, Moon, Plus, RefreshCw, Sparkles, Sun, Trophy, Users, X, Zap } from "lucide-react";
import { ARENA_LOGO_SRC, PODIUM_AVATARS } from "virtual:arena-assets";
import {
  ARENA_ENTRIES_QUERY,
  buildJoinCommandFromConfig,
  computeArenaBoard,
  consumeOAuthHashIfPresent,
  emailPasswordAuth,
  encodeConnectArenaUrl,
  ensureFreshSession,
  fetchAdminFamilyOverview,
  fetchOnlineFamilyDetail,
  loadArenaConfig,
  loadStoredSession,
  managePlatformAdminRole,
  parseArenaTabFromLocation,
  pgCall,
  pgPublicSelect,
  saveCustomArenaConfig,
  submitOnlineFamilyCalibration,
  type AdminFamilyOverview,
  type ArenaClientConfig,
  type ArenaPeriod,
  type ArenaRawEntry,
  type ArenaSession,
  type ArenaSortKey,
  type ArenaTab,
  type OnlineFamilyDetail,
  type OnlineFamilyGroup,
} from "@/arena/arenaApi";
import { ArenaFamilyTab } from "@/arena/ArenaFamilyTab";
import { ArenaLeaderboardTab } from "@/arena/ArenaLeaderboardTab";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

const RETURN_TAB_KEY = "mitok_arena_return_tab_v1";
const ARENA_SNAP_KEY = "mitok_arena_board_snap_v1";
const ARENA_SNAP_TTL_MS = 24 * 60 * 60 * 1000;

function readStoredArenaEntries(url: string): ArenaRawEntry[] {
  if (!url || typeof window === "undefined") return [];
  try {
    const parsed = JSON.parse(window.localStorage.getItem(ARENA_SNAP_KEY) || "") as { url?: string; savedAt?: number; entries?: ArenaRawEntry[] };
    if (parsed?.url !== url || !Array.isArray(parsed.entries)) return [];
    if (typeof parsed.savedAt === "number" && Date.now() - parsed.savedAt > ARENA_SNAP_TTL_MS) return [];
    return parsed.entries;
  } catch {
    return [];
  }
}

function writeStoredArenaEntries(url: string, entries: ArenaRawEntry[]): void {
  if (!url || typeof window === "undefined") return;
  try {
    window.localStorage.setItem(ARENA_SNAP_KEY, JSON.stringify({ url, savedAt: Date.now(), entries }));
  } catch { /* ignore */ }
}

function readInitialTab(): ArenaTab {
  if (typeof window === "undefined") return "arena";
  const fromUrl = parseArenaTabFromLocation(window.location.search, window.location.hash);
  // 若从 OAuth 回调返回且网关清除了 ?tab=...，从 sessionStorage 恢复登录前所在标签
  if (window.location.hash.includes("access_token=")) {
    try {
      const saved = sessionStorage.getItem(RETURN_TAB_KEY);
      sessionStorage.removeItem(RETURN_TAB_KEY);
      if (saved === "family" || saved === "arena") return saved;
    } catch { /* ignore */ }
  }
  return fromUrl;
}

function syncUrlTab(nextTab: ArenaTab, mode: "push" | "replace"): void {
  if (typeof window === "undefined") return;
  const u = new URL(window.location.href);
  if (u.searchParams.get("tab") === nextTab && !u.hash) return;
  u.searchParams.set("tab", nextTab);
  if (!u.hash.includes("access_token=")) u.hash = "";
  const target = `${u.pathname}${u.search}${u.hash}`;
  if (mode === "push") window.history.pushState(null, "", target);
  else window.history.replaceState(null, "", target);
}

export function ArenaApp() {
  const [cfg, setCfg] = useState<ArenaClientConfig>(() => loadArenaConfig());
  const [session, setSession] = useState<ArenaSession | null>(() => loadStoredSession());
  const [tab, setTabState] = useState<ArenaTab>(() => readInitialTab());
  const tabRef = useRef<ArenaTab>(tab);
  tabRef.current = tab;
  const [period, setPeriod] = useState<ArenaPeriod>("7d");
  const [sortKey, setSortKey] = useState<ArenaSortKey>("tokens");
  const [modelFilter, setModelFilter] = useState<string>("");
  const [entries, setEntries] = useState<ArenaRawEntry[]>(() => readStoredArenaEntries(cfg.url));
  const [groups, setGroups] = useState<OnlineFamilyGroup[]>([]);
  const selectedGroupIdRef = useRef("");
  const mountedRef = useRef(true);
  const arenaSeqRef = useRef(0);
  const familySeqRef = useRef(0);
  const refreshAllSeqRef = useRef(0);
  const [familyDetail, setFamilyDetail] = useState<OnlineFamilyDetail | null>(null);
  const [adminOverview, setAdminOverview] = useState<AdminFamilyOverview | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [joinOpen, setJoinOpen] = useState(false);
  const [promptCopied, setPromptCopied] = useState(false);
  const [dark, setDark] = useState(() => typeof document !== "undefined" && document.documentElement.classList.contains("dark"));

  // 无环境变量时允许开源用户在线填入自己的 Supabase 地址与 Anon Key
  const [cfgUrl, setCfgUrl] = useState(cfg.url);
  const [cfgKey, setCfgKey] = useState(cfg.anonKey);
  const [cfgProvider, setCfgProvider] = useState(cfg.authProvider);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");

  const setTab = useCallback((nextTab: ArenaTab) => {
    setTabState(nextTab);
    syncUrlTab(nextTab, "push");
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", dark);
  }, [dark]);

  // 初始补齐 ?tab=arena|family 并在浏览器前进/后退时同步标签
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (!window.location.hash.includes("access_token=")) syncUrlTab(tab, "replace");
    document.title = tab === "family" ? "MiTok · 我的家庭车" : "MiTok · Token 竞技台";
  }, [tab]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onPopState = () => setTabState(parseArenaTabFromLocation(window.location.search, window.location.hash));
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  // 接管 OAuth / SSO 回调的 #access_token=...
  useEffect(() => {
    if (!cfg.url || !cfg.anonKey) return;
    let cancelled = false;
    void (async () => {
      const fromHash = await consumeOAuthHashIfPresent(cfg);
      if (cancelled) return;
      if (fromHash) {
        syncUrlTab(tabRef.current, "replace");
        setSession(fromHash);
        return;
      }
      const fresh = await ensureFreshSession(cfg, loadStoredSession());
      if (!cancelled) {
        setSession((prev) =>
          prev && fresh && prev.accessToken === fresh.accessToken && prev.userUid === fresh.userUid ? prev : fresh
        );
      }
    })();
    return () => { cancelled = true; };
  }, [cfg]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      arenaSeqRef.current += 1;
      familySeqRef.current += 1;
      refreshAllSeqRef.current += 1;
    };
  }, []);

  const syncRefreshedSession = useCallback((rawSession: ArenaSession | null, fresh: ArenaSession | null) => {
    if (!mountedRef.current) return;
    if (rawSession && !fresh) {
      setSession(null);
    } else if (rawSession && fresh && (fresh.accessToken !== rawSession.accessToken || fresh.expiresAtMs !== rawSession.expiresAtMs)) {
      setSession(fresh);
    }
  }, []);

  const refreshArena = useCallback(async (activeSession?: ArenaSession | null, opts?: { throwOnError?: boolean }) => {
    if (!cfg.url || !cfg.anonKey) return;
    const reqSeq = ++arenaSeqRef.current;
    const isStale = () => !mountedRef.current || arenaSeqRef.current !== reqSeq;
    const rawSession = activeSession === undefined ? session : activeSession;
    const fresh = rawSession ? await ensureFreshSession(cfg, rawSession) : null;
    if (isStale()) return;
    syncRefreshedSession(rawSession, fresh);
    try {
      const arenaRows = fresh
        ? await pgCall<ArenaRawEntry[]>(cfg, fresh, ARENA_ENTRIES_QUERY)
        : await pgPublicSelect<ArenaRawEntry[]>(cfg, ARENA_ENTRIES_QUERY);
      if (isStale()) return;
      if (Array.isArray(arenaRows)) {
        setEntries(arenaRows);
        writeStoredArenaEntries(cfg.url, arenaRows);
      }
    } catch (err) {
      if (opts?.throwOnError && !isStale()) throw err;
    }
  }, [cfg, session, syncRefreshedSession]);

  const refreshFamily = useCallback(async (activeSession?: ArenaSession | null, targetGroupId?: string, opts?: { throwOnError?: boolean }) => {
    if (!cfg.url || !cfg.anonKey) return;
    const reqSeq = ++familySeqRef.current;
    const isStale = () => !mountedRef.current || familySeqRef.current !== reqSeq;
    const rawSession = activeSession === undefined ? session : activeSession;
    const fresh = rawSession ? await ensureFreshSession(cfg, rawSession) : null;
    if (isStale()) return;
    syncRefreshedSession(rawSession, fresh);
    if (!fresh) {
      setGroups([]);
      selectedGroupIdRef.current = "";
      setFamilyDetail(null);
      setAdminOverview(null);
      return;
    }
    try {
      const [groupRows, overview] = await Promise.all([
        pgCall<OnlineFamilyGroup[]>(
          cfg, fresh, "mitok_family_groups?select=id,name,invite_code,seat_count,owner_uid,owner_label&order=created_at.desc"
        ),
        fetchAdminFamilyOverview(cfg, fresh).catch(() => null),
      ]);
      if (isStale()) return;
      if (overview !== null) setAdminOverview(overview);
      const gList = Array.isArray(groupRows) ? groupRows : [];
      setGroups(gList);
      const picked = gList.find((g) => g.id === (targetGroupId ?? selectedGroupIdRef.current)) || gList[0] || null;
      if (picked) {
        selectedGroupIdRef.current = picked.id;
        const detail = await fetchOnlineFamilyDetail(cfg, fresh, picked);
        if (!isStale()) setFamilyDetail(detail);
      } else {
        selectedGroupIdRef.current = "";
        setFamilyDetail(null);
      }
    } catch (err) {
      // 网络瞬断时不清空已加载的家庭车组视图，向上抛出以呈现真实错误提示
      if (opts?.throwOnError && !isStale()) throw err;
    }
  }, [cfg, session, syncRefreshedSession]);

  const refreshAll = useCallback(async (activeSession?: ArenaSession | null, targetGroupId?: string, scope: "current" | "both" = "current") => {
    if (!cfg.url || !cfg.anonKey) return;
    const reqSeq = ++refreshAllSeqRef.current;
    setLoading(true);
    try {
      const activeTab = tabRef.current;
      if (scope === "both") {
        await Promise.all([
          refreshArena(activeSession, { throwOnError: true }),
          refreshFamily(activeSession, targetGroupId, { throwOnError: true }),
        ]);
      } else if (activeTab === "family") {
        await refreshFamily(activeSession, targetGroupId, { throwOnError: true });
      } else {
        await refreshArena(activeSession, { throwOnError: true });
      }
      if (mountedRef.current && refreshAllSeqRef.current === reqSeq) {
        setNotice((prev) => (prev?.kind === "err" ? null : prev));
      }
    } catch (err) {
      if (mountedRef.current && refreshAllSeqRef.current === reqSeq) {
        setNotice({ kind: "err", text: err instanceof Error ? err.message : "加载失败" });
      }
    } finally {
      if (mountedRef.current && refreshAllSeqRef.current === reqSeq) {
        setLoading(false);
      }
    }
  }, [cfg, refreshArena, refreshFamily]);

  // 仅按当前所在标签拉取所需数据（消除登录首屏双倍请求与榜单页串行等待家庭车）
  useEffect(() => {
    if (cfg.url && cfg.anonKey) void refreshAll(session, undefined, "current");
  }, [cfg, session, tab, refreshAll]);

  // 榜单页开启可见态 60 秒轻量自动刷新，无需手工点刷新即可看到最新排名
  useEffect(() => {
    if (!cfg.url || !cfg.anonKey || tab !== "arena") return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refreshArena();
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [cfg, tab, refreshArena]);

  // 加入弹窗按 Esc 快捷关闭
  useEffect(() => {
    if (!joinOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setJoinOpen(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [joinOpen]);

  const board = useMemo(
    () => computeArenaBoard(entries, period, sortKey, session?.userUid || "", undefined, modelFilter),
    [entries, period, sortKey, session?.userUid, modelFilter]
  );

  const connectLocalUrl = useMemo(() => {
    if (!cfg.url || !cfg.anonKey || typeof window === "undefined") return "";
    return encodeConnectArenaUrl({
      url: cfg.url,
      anonKey: cfg.anonKey,
      authProvider: cfg.authProvider,
      providerLabel: cfg.providerLabel,
      arenaUrl: `${window.location.origin}${window.location.pathname}`,
    });
  }, [cfg]);

  const handleOAuthLogin = () => {
    if (!cfg.url || !cfg.authProvider) return;
    try { sessionStorage.setItem(RETURN_TAB_KEY, tab); } catch { /* ignore */ }
    const redirectTo = `${window.location.origin}${window.location.pathname}?tab=${tab}`;
    window.location.href = `${cfg.url}/auth/v1/authorize?provider=${encodeURIComponent(cfg.authProvider)}&redirect_to=${encodeURIComponent(redirectTo)}`;
  };

  const handleCopyPrompt = async () => {
    try {
      await navigator.clipboard.writeText(cfg.joinPrompt);
      setPromptCopied(true);
      setTimeout(() => setPromptCopied(false), 2500);
    } catch { /* ignore */ }
  };

  const runAction = async (fn: (s: ArenaSession) => Promise<void>, okText?: string) => {
    if (!session) return;
    setBusy(true);
    setNotice(null);
    try {
      const fresh = await ensureFreshSession(cfg, session);
      if (!fresh) { setSession(null); return; }
      await fn(fresh);
      await refreshAll(fresh);
      if (okText) setNotice({ kind: "ok", text: okText });
    } catch (err) {
      setNotice({ kind: "err", text: err instanceof Error ? err.message : "操作失败" });
    } finally {
      setBusy(false);
    }
  };

  const renderLoginCard = (heading: string, desc: string) => (
    <div className="theme-card mx-auto mt-6 max-w-md space-y-4 rounded-2xl border p-6 text-center">
      <div className="mx-auto inline-flex size-11 items-center justify-center rounded-2xl bg-[var(--theme-accent-soft)] text-[var(--theme-accent)]">
        <Users className="size-5" />
      </div>
      <div>
        <h1 className="text-base font-bold">{heading}</h1>
        <p className="mt-1 text-xs leading-relaxed text-[var(--theme-text-muted)]">{desc}</p>
      </div>
      {cfg.authProvider ? (
        <Button type="button" size="sm" onClick={handleOAuthLogin} className="h-9 w-full gap-1.5 text-sm">
          <LogIn className="size-4" />
          使用 {cfg.providerLabel} 登录
        </Button>
      ) : (
        <div className="space-y-2 text-left">
          <Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="邮箱" className="h-8 text-xs" />
          <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="密码（至少 6 位）" className="h-8 text-xs" />
          <div className="flex gap-2">
            <Button type="button" variant="outline" size="sm" className="flex-1" disabled={!email || password.length < 6} onClick={async () => {
              try { const r = await emailPasswordAuth(cfg, email.trim(), password, true); if (r.session) setSession(r.session); else if (r.message) setNotice({ kind: "ok", text: r.message }); } catch (e) { setNotice({ kind: "err", text: e instanceof Error ? e.message : "注册失败" }); }
            }}>注册</Button>
            <Button type="button" size="sm" className="flex-1" disabled={!email || password.length < 6} onClick={async () => {
              try { const r = await emailPasswordAuth(cfg, email.trim(), password, false); if (r.session) setSession(r.session); } catch (e) { setNotice({ kind: "err", text: e instanceof Error ? e.message : "登录失败" }); }
            }}>登录</Button>
          </div>
        </div>
      )}
    </div>
  );

  return (
    <div className="min-h-screen bg-[var(--theme-bg)] text-[var(--theme-text)]">
      <header className="sticky top-0 z-20 border-b border-[var(--theme-border)] bg-[var(--theme-surface)]/90 backdrop-blur">
        <div className="mx-auto flex max-w-5xl items-center justify-between gap-2 px-4 py-2.5">
          <div className="flex items-center gap-2">
            <img
              src={ARENA_LOGO_SRC}
              alt="MiTok 竞技台"
              width={36}
              height={36}
              draggable={false}
              className="size-8 shrink-0 select-none object-contain sm:size-9"
            />
            <span className="text-sm font-bold tracking-tight">MiTok 竞技台</span>
            {cfg.url && cfg.anonKey && (
              <nav className="ml-1.5 inline-flex rounded-xl border border-[var(--theme-border)] bg-[var(--theme-bg)] p-0.5 text-xs">
                <button
                  type="button"
                  onClick={() => setTab("arena")}
                  className={`inline-flex cursor-pointer items-center gap-1 rounded-lg px-2.5 py-1 font-medium ${tab === "arena" ? "bg-[var(--theme-accent)] text-white" : "text-[var(--theme-text-secondary)]"}`}
                >
                  <Trophy className="size-3.5" />
                  榜单竞技台
                </button>
                <button
                  type="button"
                  onClick={() => setTab("family")}
                  className={`inline-flex cursor-pointer items-center gap-1 rounded-lg px-2.5 py-1 font-medium ${tab === "family" ? "bg-[var(--theme-accent)] text-white" : "text-[var(--theme-text-secondary)]"}`}
                >
                  <Users className="size-3.5" />
                  我的家庭车
                </button>
              </nav>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            {cfg.url && cfg.anonKey && (
              <>
                <Button type="button" size="xs" onClick={() => { setPromptCopied(false); setJoinOpen(true); }} className="h-7 gap-1 px-2.5 text-xs">
                  <Plus className="size-3.5" />
                  加入榜单
                </Button>
                {session ? (
                  <span className="hidden rounded-md bg-[var(--theme-surface-elevated)] px-2 py-1 text-xs font-medium text-[var(--theme-text-secondary)] sm:inline">
                    {session.userLabel}
                  </span>
                ) : cfg.authProvider ? (
                  <Button type="button" variant="outline" size="xs" onClick={handleOAuthLogin} className="hidden h-7 gap-1 px-2 text-xs sm:inline-flex">
                    <LogIn className="size-3" />
                    登录
                  </Button>
                ) : null}
                <Button type="button" variant="ghost" size="xs" disabled={loading} onClick={() => void refreshAll()} className="h-7 w-7 p-0" title="刷新数据">
                  <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} />
                </Button>
              </>
            )}
            <Button type="button" variant="ghost" size="xs" onClick={() => setDark((d) => !d)} className="h-7 w-7 p-0" aria-label="切换明暗主题">
              {dark ? <Sun className="size-3.5" /> : <Moon className="size-3.5" />}
            </Button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-5xl px-4 py-6">
        {notice && (
          <div role="status" className={`mb-4 rounded-xl px-3.5 py-2 text-xs ${notice.kind === "ok" ? "border border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300" : "border border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300"}`}>
            {notice.text}
          </div>
        )}

        {!cfg.url || !cfg.anonKey ? (
          <div className="theme-card mx-auto max-w-md space-y-3 rounded-2xl border p-5">
            <h1 className="text-base font-semibold">连接 Supabase / 兼容云端服务</h1>
            <p className="text-xs text-[var(--theme-text-muted)]">填入项目地址与公开 Anon Key（非 service_role）即可启用线上竞技台与家庭车。</p>
            <Input value={cfgUrl} onChange={(e) => setCfgUrl(e.target.value)} placeholder="https://xxx.supabase.co" className="h-8 font-mono text-xs" />
            <Input type="password" value={cfgKey} onChange={(e) => setCfgKey(e.target.value)} placeholder="公开 Anon Key" className="h-8 font-mono text-xs" />
            <Input value={cfgProvider} onChange={(e) => setCfgProvider(e.target.value)} placeholder="OAuth Provider（可选，留空用邮箱密码）" className="h-8 text-xs" />
            <Button
              type="button"
              size="sm"
              className="w-full"
              disabled={!cfgUrl.trim() || cfgKey.trim().length < 20}
              onClick={() => {
                const arenaPageUrl = typeof window !== "undefined" ? `${window.location.origin}${window.location.pathname}` : "";
                const base = { url: cfgUrl.trim().replace(/\/+$/, ""), anonKey: cfgKey.trim(), authProvider: cfgProvider.trim(), providerLabel: cfgProvider.trim() || "云端账号" };
                const next: ArenaClientConfig = {
                  ...cfg,
                  ...base,
                  joinPrompt: buildJoinCommandFromConfig(base, arenaPageUrl, cfg.fallbackRepoUrl),
                };
                saveCustomArenaConfig(next);
                setCfg(next);
              }}
            >
              保存并进入
            </Button>
          </div>
        ) : tab === "arena" ? (
          <ArenaLeaderboardTab
            board={board}
            period={period}
            sortKey={sortKey}
            modelFilter={modelFilter}
            userLabel={session?.userLabel || ""}
            isLoggedIn={Boolean(session)}
            providerLabel={cfg.providerLabel}
            podiumAvatars={PODIUM_AVATARS}
            isDark={dark}
            busy={busy}
            onPeriodChange={(next) => { setPeriod(next); setModelFilter(""); }}
            onSortChange={setSortKey}
            onModelFilterChange={setModelFilter}
            onOpenJoinGuide={() => { setPromptCopied(false); setJoinOpen(true); }}
            onLoginClick={() => { if (cfg.authProvider) handleOAuthLogin(); else setTab("family"); }}
            onUpdateProfile={(displayName, isAnonymous) =>
              runAction(async (s) => {
                await pgCall(cfg, s, `mitok_arena_entries?user_uid=eq.${encodeURIComponent(s.userUid)}`, {
                  method: "PATCH", prefer: "return=minimal",
                  body: { display_name: displayName.slice(0, 32), is_anonymous: isAnonymous, updated_at: new Date().toISOString() },
                });
              }, "已更新榜单显示名称。")
            }
            onLeaveArena={() =>
              runAction(async (s) => {
                await pgCall(cfg, s, `mitok_arena_entries?user_uid=eq.${encodeURIComponent(s.userUid)}`, { method: "DELETE" });
              }, "已从榜单竞技台撤下你的记录。")
            }
          />
        ) : !session ? (
          renderLoginCard(
            "登录查看你的私密家庭车",
            "家庭车数据按行级隔离（RLS）严格保密，仅登录本人可见所属家庭组，与其他车队完全互不可见。"
          )
        ) : (
          <ArenaFamilyTab
            groups={groups}
            detail={familyDetail}
            adminOverview={adminOverview}
            busy={busy}
            onSelectGroup={(gid) => { selectedGroupIdRef.current = gid; void refreshAll(session, gid, "current"); }}
            onCreateGroup={(seatCount) =>
              runAction(async (s) => {
                await pgCall(cfg, s, "rpc/mitok_create_family_group", { method: "POST", body: { p_name: `${seatCount} 人家庭车`, p_seat_count: seatCount, p_owner_name: s.userLabel } });
              }, "已创建家庭车，复制邀请码发给成员即可。")
            }
            onJoinGroup={(inviteCode) =>
              runAction(async (s) => {
                await pgCall(cfg, s, "rpc/mitok_join_family_group", { method: "POST", body: { p_invite_code: inviteCode, p_display_name: s.userLabel } });
              }, "已加入家庭车。")
            }
            onRotateInvite={(gid) =>
              runAction(async (s) => {
                await pgCall(cfg, s, "rpc/mitok_rotate_invite_code", { method: "POST", body: { p_group_id: gid } });
              }, "已更换邀请码，旧码立即失效。")
            }
            onUpdateSeats={(gid, seatCount) =>
              runAction(async (s) => {
                await pgCall(cfg, s, `mitok_family_groups?id=eq.${encodeURIComponent(gid)}`, { method: "PATCH", prefer: "return=minimal", body: { seat_count: seatCount, updated_at: new Date().toISOString() } });
              }, `已调整为 ${seatCount} 人平分。`)
            }
            onMemberAction={(gid, uid, action) =>
              runAction(async (s) => {
                await pgCall(cfg, s, `mitok_family_members?group_id=eq.${encodeURIComponent(gid)}&user_uid=eq.${encodeURIComponent(uid)}`, { method: "PATCH", prefer: "return=minimal", body: { action } });
              }, action === "pause" ? "已下发暂停提醒。" : "已恢复该成员配额。")
            }
            onCalibrateRemaining={(gid, remainingPct) =>
              runAction(async (s) => {
                await submitOnlineFamilyCalibration(cfg, s, gid, remainingPct);
              }, `已上报总池剩余 ${remainingPct}%，全车额度推演已更新。`)
            }
            onManageAdminRole={(targetUid, grant, displayName) =>
              runAction(async (s) => {
                await managePlatformAdminRole(cfg, s, targetUid, grant, displayName);
              }, grant ? `已授予「${displayName || targetUid.slice(0, 8)}」全量车队查看权限。` : "已撤销该管理员的全量查看权限。")
            }
            onLeaveGroup={(gid, deleteGroup) =>
              runAction(async (s) => {
                if (deleteGroup) await pgCall(cfg, s, `mitok_family_groups?id=eq.${encodeURIComponent(gid)}`, { method: "DELETE" });
                else await pgCall(cfg, s, `mitok_family_members?group_id=eq.${encodeURIComponent(gid)}&user_uid=eq.${encodeURIComponent(s.userUid)}`, { method: "DELETE" });
              }, deleteGroup ? "已解散家庭组。" : "已退出家庭组。")
            }
          />
        )}
      </main>

      {joinOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="arena-join-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px]"
          onClick={(e) => { if (e.target === e.currentTarget) setJoinOpen(false); }}
        >
          <div className="theme-card relative w-full max-w-lg space-y-4 rounded-2xl border p-5 shadow-xl">
            <button
              type="button"
              aria-label="关闭弹窗"
              onClick={() => setJoinOpen(false)}
              className="absolute top-4 right-4 inline-flex size-7 items-center justify-center rounded-lg text-[var(--theme-text-muted)] transition-colors hover:bg-[var(--theme-surface-elevated)] hover:text-[var(--theme-text)]"
            >
              <X className="size-4" />
            </button>
            <div className="space-y-1 pr-8">
              <h2 id="arena-join-title" className="flex items-center gap-2 text-base font-semibold text-[var(--theme-text)]">
                <Sparkles className="size-4 text-[var(--theme-accent)]" />
                加入 Token 榜单竞技台
              </h2>
              <p className="text-xs text-[var(--theme-text-muted)]">
                已装过 GitHub 公开版 MiTok 可直接一键直连，免切分支、免配内网 SSH Key；未安装或版本较旧用下方一条命令即可。
              </p>
            </div>

            <div className="space-y-3">
              {connectLocalUrl && (
                <div className="space-y-1.5 rounded-xl border border-[var(--theme-accent-border)] bg-[var(--theme-accent-soft)]/35 p-3">
                  <div className="text-xs font-semibold text-[var(--theme-text)]">方式一：本机已装 MiTok（免命令行 / 0 Token）</div>
                  <Button type="button" size="sm" asChild className="h-9 w-full gap-1.5 text-xs">
                    <a href={connectLocalUrl} target="_blank" rel="noreferrer">
                      <Zap className="size-4" />
                      一键直连本机 MiTok 并上榜
                      <ExternalLink className="size-3.5 opacity-80" />
                    </a>
                  </Button>
                  <p className="text-[11px] text-[var(--theme-text-muted)]">
                    直接跳至本机 <span className="font-mono">127.0.0.1:4318</span> 确认接入并前往 {cfg.providerLabel} 登录，5 秒上榜。
                  </p>
                </div>
              )}

              <div className="space-y-2">
                <div className="text-xs font-semibold text-[var(--theme-text)]">方式二：未安装或需升级（终端 / Agent 一条命令直出）</div>
                <div className="rounded-xl border border-[var(--theme-border)] bg-[var(--theme-surface-elevated)]/45 p-3 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-all text-[var(--theme-text)] select-all">
                  {cfg.joinPrompt}
                </div>

                <Button type="button" variant="outline" size="sm" onClick={() => void handleCopyPrompt()} className="h-8 w-full gap-1.5 text-xs">
                  {promptCopied ? <Check className="size-3.5 text-emerald-500" /> : <Copy className="size-3.5" />}
                  {promptCopied ? "已复制命令" : "复制命令"}
                </Button>
              </div>

              <div className="rounded-xl border border-[var(--theme-border)] bg-[var(--theme-surface-elevated)]/30 px-3 py-2 text-[11px] leading-relaxed text-[var(--theme-text-muted)]">
                <strong className="text-[var(--theme-text-secondary)]">隐私承诺：</strong> 仅上报周期脱敏汇总数字（Token、缓存率、TPS），绝不上传对话内容或目录路径；支持自定义匿名花名，随时可下榜。
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
