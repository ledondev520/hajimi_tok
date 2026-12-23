/**
 * Input: Node 22 内置 crypto 模块、./peerStore.mjs 的 sanitizePeerId、./modelPools.mjs 的 matchesModelQuery/isClaudeOnlyUsage/pickPrimaryPoolQuota、./claudePool.mjs 隔离守卫、主快照与副机/成员账本。
 * Output: 导出 generateMemberToken、sanitizeMemberId、defaultFamilyConfig、normalizeFamilyConfig、redactFamilyConfig、sanitizeMemberPeerPayload、resolvePeerMemberId、computeFamilyDashboard、buildMemberBudgetStatus 与 safeEqual/clampNum/toBjDayKey 辅助原语。
 * Pos: 家庭拼车共享配额池纯百分比平分与配置校验核心层（deploy/remote-board/familyCore.mjs），由远程与本地看板共享为唯一事实源；自动隔离独立 Claude 订阅池并在未指定池时优先主配额池 Gemini。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import crypto from "node:crypto";
import { isClaudeOnlyPeer, isClaudePeerAcc } from "./claudePool.mjs";
import { isClaudeOnlyUsage, matchesModelQuery, pickPrimaryPoolQuota } from "./modelPools.mjs";
import { sanitizePeerId } from "./peerStore.mjs";

const SEVEN_DAYS_MS = 7 * 86_400_000;
const FIVE_HOURS_MS = 5 * 3600_000;
const BJ_OFFSET_MS = 8 * 3600_000;
const HIGH_CONTEXT_THRESHOLD = 400_000;

const matchesModelFilter = (step, modelQuery) => matchesModelQuery(step.modelName, step.modelId, modelQuery);

export function safeEqual(a, b) {
  const ha = crypto.createHash("sha256").update(String(a || "")).digest();
  const hb = crypto.createHash("sha256").update(String(b || "")).digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function clampNum(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function toBjDayKey(ms) {
  const d = new Date(ms + BJ_OFFSET_MS);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

export function generateMemberToken() {
  return `mtk_${crypto.randomBytes(16).toString("hex")}`;
}

export function sanitizeMemberId(raw) {
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return cleaned || `m-${crypto.randomBytes(3).toString("hex")}`;
}

export function defaultFamilyConfig() {
  return {
    schemaVersion: 1,
    enabled: false,
    updatedAt: "",
    rules: {
      poolName: "家庭拼车",
      warnPct: 80,
      limitPct: 100,
      graceHoursBeforeReset: 24,
      graceMinPoolRemainingPct: 40,
    },
    members: [],
  };
}

export function normalizeFamilyConfig(input, prevConfig = null) {
  const base = defaultFamilyConfig();
  const prevMembers = new Map((Array.isArray(prevConfig?.members) ? prevConfig.members : []).map((m) => [m.id, m]));
  const rawRules = input?.rules && typeof input.rules === "object" ? input.rules : {};
  const prevRules = prevConfig?.rules || base.rules;
  const warnPct = Math.round(clampNum(rawRules.warnPct, 10, 150, prevRules.warnPct ?? 80));
  const limitPct = Math.round(clampNum(rawRules.limitPct, Math.max(warnPct, 20), 200, prevRules.limitPct ?? 100));
  const rules = {
    poolName: String(rawRules.poolName ?? prevRules.poolName ?? base.rules.poolName).trim().slice(0, 48) || base.rules.poolName,
    warnPct,
    limitPct,
    graceHoursBeforeReset: Math.round(clampNum(rawRules.graceHoursBeforeReset, 0, 72, prevRules.graceHoursBeforeReset ?? 24)),
    graceMinPoolRemainingPct: Math.round(clampNum(rawRules.graceMinPoolRemainingPct, 0, 100, prevRules.graceMinPoolRemainingPct ?? 40)),
  };

  const rawMembers = Array.isArray(input?.members) ? input.members : [];
  if (rawMembers.length > 32) throw new Error("单组最多支持 32 名成员");
  const seenIds = new Set();
  let ownerAssigned = false;
  const members = [];
  for (let i = 0; i < rawMembers.length; i += 1) {
    const m = rawMembers[i];
    if (!m || typeof m !== "object") continue;
    let id = sanitizeMemberId(m.id || (m.isOwner ? "owner" : `m-${i + 1}`));
    while (seenIds.has(id)) id = `${id.slice(0, 26)}-${crypto.randomBytes(2).toString("hex")}`;
    seenIds.add(id);
    const prev = prevMembers.get(id);
    const label = String(m.label || prev?.label || `成员 ${i + 1}`).trim().slice(0, 32) || `成员 ${i + 1}`;
    const weight = Math.round(clampNum(m.weight, 0.1, 100, prev?.weight ?? 1) * 100) / 100;
    const bonusPct = Math.round(clampNum(m.bonusPct, -50, 200, prev?.bonusPct ?? 0));
    const action = m.action === "pause" || m.action === "warn" ? m.action : "normal";
    const isOwner = Boolean(m.isOwner) && !ownerAssigned;
    if (isOwner) ownerAssigned = true;
    const token = typeof prev?.token === "string" && prev.token.length >= 16
      ? prev.token
      : typeof m.token === "string" && m.token.startsWith("mtk_") && m.token.length >= 20
        ? m.token
        : generateMemberToken();
    members.push({
      id,
      label,
      weight,
      bonusPct,
      action,
      ...(isOwner ? { isOwner: true } : {}),
      token,
      createdAt: prev?.createdAt || new Date().toISOString(),
    });
  }

  return {
    schemaVersion: 1,
    enabled: Boolean(input?.enabled) && members.length > 0,
    updatedAt: new Date().toISOString(),
    rules,
    members,
  };
}

/** 构造面向前端的配置视图：非管理员严禁下发成员 Token 明文 */
export function redactFamilyConfig(cfg, canManage) {
  const safeCfg = cfg || defaultFamilyConfig();
  return {
    enabled: Boolean(safeCfg.enabled),
    rules: {
      poolName: safeCfg.rules.poolName,
      warnPct: safeCfg.rules.warnPct,
      limitPct: safeCfg.rules.limitPct,
      graceHoursBeforeReset: safeCfg.rules.graceHoursBeforeReset,
      graceMinPoolRemainingPct: safeCfg.rules.graceMinPoolRemainingPct,
    },
    members: (safeCfg.members || []).map((m) => ({
      id: m.id,
      label: m.label,
      weight: m.weight,
      bonusPct: m.bonusPct || 0,
      action: m.action || "normal",
      ...(m.isOwner ? { isOwner: true } : {}),
      hasToken: Boolean(m.token),
      ...(canManage ? { token: m.token } : {}),
      createdAt: m.createdAt,
    })),
  };
}

/** 强制锁定成员 peerId 归属并彻底剥离敏感正文/路径/标题/工具名 */
export function sanitizeMemberPeerPayload(payload, member) {
  const rawDev = sanitizePeerId(payload?.peerId || "device");
  const prefix = `${member.id}__`;
  const lockedPeerId = rawDev.startsWith(prefix) ? rawDev.slice(0, 48) : `${prefix}${rawDev}`.slice(0, 48);
  const devLabel = String(payload?.label || "").trim().slice(0, 24);
  const lockedLabel = devLabel && devLabel !== member.label ? `${member.label} (${devLabel})` : member.label;

  const cleanConv = (c) => {
    if (!c || typeof c !== "object") return c;
    const shortId = String(c.conversationId || "").slice(0, 6) || "000000";
    return {
      ...c,
      title: `${member.label} ${c.parentConversationId ? "子代理" : "会话"} (${shortId})`,
      runTitle: undefined,
      agentName: "",
      firstPromptPreview: "",
      workspaceUri: "",
      workspacePath: "",
      workspaceName: member.label,
      toolUsageCounts: {},
      steps: Array.isArray(c.steps) ? c.steps.map((s) => ({ ...s, toolNames: [] })) : [],
    };
  };

  const accounts = Array.isArray(payload?.accounts)
    ? payload.accounts.map((acc) => {
        if (!acc || typeof acc !== "object") return acc;
        if (payload.mode === "delta") {
          return { ...acc, label: member.label, upsert: Array.isArray(acc.upsert) ? acc.upsert.map(cleanConv) : [] };
        }
        return { ...acc, label: member.label, conversations: Array.isArray(acc.conversations) ? acc.conversations.map(cleanConv) : [] };
      })
    : [];

  return { ...payload, peerId: lockedPeerId, label: lockedLabel, accounts };
}

/** 判定单条 peer 归属哪个成员 ID（精确 id 或 `${memberId}__` 前缀；多个命中时取最长 id，避免短 id 抢走子成员） */
export function resolvePeerMemberId(peerId, members) {
  const pid = String(peerId || "");
  let best = null;
  let bestLen = -1;
  for (const m of members || []) {
    const id = String(m?.id || "");
    if (!id || (pid !== id && !pid.startsWith(`${id}__`))) continue;
    if (id.length > bestLen) {
      best = id;
      bestLen = id.length;
    }
  }
  return best;
}

function resolveOfficialLiveQuota(snap, peerState, modelQuery, nowMs, ownerFallbackSummary = null) {
  const cutoff = nowMs - SEVEN_DAYS_MS;
  const q = String(modelQuery || "").trim().toLowerCase();
  const wantKeys = q === "pool:gemini" ? ["pool:gemini"] : q === "pool:claude" ? ["pool:claude"] : ["pool:gemini", "pool:claude"];
  const bestByPool = {};

  const consider = (lqMap) => {
    if (!lqMap || typeof lqMap !== "object") return;
    for (const pk of wantKeys) {
      const item = lqMap[pk];
      if (!item || typeof item !== "object") continue;
      const pct = Number(item.remainingPct);
      const updMs = Date.parse(item.updatedAt || "");
      if (!Number.isFinite(pct) || pct < 0 || pct > 100 || !Number.isFinite(updMs) || updMs < cutoff) continue;
      const prev = bestByPool[pk];
      if (!prev || updMs > prev.updMs) {
        bestByPool[pk] = { remainingPct: Math.round(pct * 10) / 10, resetTime: String(item.resetTime || ""), updMs };
      }
    }
  };

  for (const v of Object.values(snap?.summaries || {})) consider(v?.liveQuota);
  for (const peer of Object.values(peerState?.peers || {})) {
    for (const acc of peer?.accounts || []) {
      if (!isClaudePeerAcc(acc)) consider(acc?.liveQuota);
    }
  }

  const byModel =
    ownerFallbackSummary?.byModel ||
    snap?.summaries?.["all|7d|"]?.byModel ||
    snap?.summaries?.[`all|7d|${modelQuery}`]?.byModel ||
    [];
  const chosen = pickPrimaryPoolQuota(bestByPool, isClaudeOnlyUsage(byModel));
  if (!chosen) return { remainingPct: null, resetTime: "", resetInHours: null, poolKey: "" };
  const top = chosen.item;
  const resetMs = Date.parse(top.resetTime || "");
  const resetInHours = Number.isFinite(resetMs) && resetMs > nowMs ? Math.round(((resetMs - nowMs) / 3600_000) * 10) / 10 : null;
  return { remainingPct: top.remainingPct, resetTime: top.resetTime, resetInHours, poolKey: chosen.poolKey };
}

function resolveWindowBounds(snap, cycle, modelQuery, officialResetTime, nowMs) {
  const c = String(cycle || "7d").trim() || "7d";
  if (c === "all") return { startMs: -Infinity, endMs: Infinity };
  if (c.startsWith("window:")) {
    const [, s, e] = c.split(":");
    const startMs = Number(s);
    const endMs = Number(e);
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) return { startMs, endMs };
  }
  const summaries = snap?.summaries || {};
  const view =
    summaries[`all|${c}|${modelQuery}`] ||
    summaries[`all|${c}|`] ||
    summaries[`native|${c}|${modelQuery}`] ||
    summaries[`native|${c}|`];
  const ws = Date.parse(view?.quotaWindow?.windowStart || "");
  const we = Date.parse(view?.quotaWindow?.windowEnd || "");
  if (Number.isFinite(ws) && Number.isFinite(we) && we > ws) return { startMs: ws, endMs: we };

  const resetMs = Date.parse(officialResetTime || "");
  if (c === "5h") return { startMs: nowMs - FIVE_HOURS_MS, endMs: nowMs + 60_000 };
  if (c === "prev-7d") {
    if (Number.isFinite(resetMs) && resetMs > nowMs) return { startMs: resetMs - 2 * SEVEN_DAYS_MS, endMs: resetMs - SEVEN_DAYS_MS };
    return { startMs: nowMs - 2 * SEVEN_DAYS_MS, endMs: nowMs - SEVEN_DAYS_MS };
  }
  if (Number.isFinite(resetMs) && resetMs > nowMs) return { startMs: resetMs - SEVEN_DAYS_MS, endMs: resetMs };
  return { startMs: nowMs - SEVEN_DAYS_MS, endMs: nowMs + 60_000 };
}

function resolveCalibratedCapUsd(snap, modelQuery, preferredPool = "") {
  const calMap = snap?.calibrations?.all?.calibrations || {};
  const q = String(modelQuery || "").trim().toLowerCase();
  const pref = String(preferredPool || "pool:gemini").trim().toLowerCase();
  const matchesPoolKey = (k, p) => {
    const lower = k.toLowerCase();
    return lower.startsWith(`${p}|`) || lower.startsWith(`${p}:`);
  };
  let best = null;
  for (const [k, item] of Object.entries(calMap)) {
    if (!item || typeof item !== "object") continue;
    if (q && !matchesPoolKey(k, q)) continue;
    const rem = Number(item.remainingPct);
    const cost = Number(item.calibratedCostUsd);
    const atMs = Date.parse(item.calibratedAt || "") || 0;
    if (!Number.isFinite(rem) || rem < 0 || rem >= 95 || !Number.isFinite(cost) || cost <= 0) continue;
    const cap = cost / ((100 - rem) / 100);
    const rank = q ? 1 : matchesPoolKey(k, pref) ? 1 : 0;
    if (!best || rank > best.rank || (rank === best.rank && atMs > best.atMs)) {
      best = { cap: Math.round(cap * 100) / 100, atMs, rank };
    }
  }
  return best ? best.cap : null;
}

/** 聚合 1~N 人家庭车全员分摊指标、官方总池水位与未归因黑洞差值 */
export function computeFamilyDashboard({
  config,
  snap,
  peerState,
  cycle = "7d",
  model = "",
  canManage = false,
  mode = "remote",
  requiresAdminUnlock = false,
  remoteUrl = "",
  localMemberBudget = null,
  ownerFallbackSummary = null,
  nowMs = Date.now(),
}) {
  const safeCfg = config || defaultFamilyConfig();
  const rules = safeCfg.rules || defaultFamilyConfig().rules;
  const members = Array.isArray(safeCfg.members) ? safeCfg.members : [];
  const todayKey = toBjDayKey(nowMs);
  const official = resolveOfficialLiveQuota(snap, peerState, model, nowMs, ownerFallbackSummary);
  const { startMs, endMs } = resolveWindowBounds(snap, cycle, model, official.resetTime, nowMs);

  const memberBuckets = new Map();
  for (const m of members) {
    memberBuckets.set(m.id, {
      member: m,
      convById: new Map(),
      devices: new Set(),
      lastSeenMs: 0,
      ownerFallbackCost: 0,
      ownerFallbackTodayCost: 0,
      ownerFallbackTokens: 0,
      ownerFallbackCalls: 0,
      ownerFallbackInput: 0,
      ownerFallbackCacheRead: 0,
      ownerFallbackHighCtx: 0,
    });
  }

  const nonOwnerPeerConvIds = new Set();
  const ownerMember = members.find((m) => m.isOwner) || null;
  const peers = Object.values(peerState?.peers || {});

  for (const peer of peers) {
    if (!peer || !Array.isArray(peer.accounts) || isClaudeOnlyPeer(peer)) continue;
    let mid = resolvePeerMemberId(peer.peerId, members);
    if (!mid && ownerMember && members.length === 1) mid = ownerMember.id;
    if (!mid || !memberBuckets.has(mid)) continue;
    const bucket = memberBuckets.get(mid);
    bucket.devices.add(peer.peerId || "device");
    const seenMs = Math.max(Date.parse(peer.receivedAt || "") || 0, Date.parse(peer.syncedAt || "") || 0);
    if (seenMs > bucket.lastSeenMs) bucket.lastSeenMs = seenMs;
    for (const acc of peer.accounts) {
      if (isClaudePeerAcc(acc)) continue;
      for (const conv of acc?.conversations || []) {
        if (!conv?.conversationId) continue;
        if (!ownerMember || mid !== ownerMember.id) nonOwnerPeerConvIds.add(conv.conversationId);
        const prev = bucket.convById.get(conv.conversationId);
        if (!prev || (conv.steps?.length || 0) > (prev.steps?.length || 0)) {
          bucket.convById.set(conv.conversationId, conv);
        }
      }
    }
  }

  if (ownerMember && memberBuckets.has(ownerMember.id)) {
    const ob = memberBuckets.get(ownerMember.id);
    const ownerView =
      ownerFallbackSummary ||
      snap?.summaries?.[`all|${cycle}|${model}`] ||
      snap?.summaries?.[`all|${cycle}|`] ||
      snap?.summaries?.[`all|all|${model}`] ||
      snap?.summaries?.["all|all|"];
    if (ownerView) {
      ob.devices.add("host");
      const snapSeen = Math.max(
        Date.parse(snap?.receivedAt || "") || 0,
        Date.parse(snap?.syncedAt || "") || 0,
        Date.parse(ownerView?.health?.scannedAt || "") || 0
      );
      if (snapSeen > ob.lastSeenMs) ob.lastSeenMs = snapSeen;
      const convs = Array.isArray(ownerView.conversations) ? ownerView.conversations : [];
      const nodes = Array.isArray(ownerView.callTimeline) ? ownerView.callTimeline : [];
      const peerOwnedIds = new Set(ob.convById.keys());
      for (const c of convs) {
        if (!c?.conversationId || nonOwnerPeerConvIds.has(c.conversationId) || peerOwnedIds.has(c.conversationId)) continue;
        const tMs = Date.parse(c.lastModifiedAt || "");
        if (cycle !== "all" && !ownerFallbackSummary && !snap?.summaries?.[`all|${cycle}|${model}`] && Number.isFinite(tMs) && (tMs < startMs || tMs >= endMs)) {
          continue;
        }
        ob.ownerFallbackCost += Number(c.estimatedCostUsd) || 0;
        ob.ownerFallbackTokens += Number(c.totalTokens) || 0;
        ob.ownerFallbackCalls += Number(c.callCount) || 0;
        ob.ownerFallbackInput += Number(c.inputTokens) || 0;
        ob.ownerFallbackCacheRead += Number(c.cacheReadTokens) || 0;
        if ((Number(c.peakContextUsed) || 0) >= HIGH_CONTEXT_THRESHOLD) ob.ownerFallbackHighCtx += 1;
      }
      if (nodes.length === 0 && nonOwnerPeerConvIds.size === 0 && peerOwnedIds.size === 0) {
        ob.ownerFallbackTodayCost += Number(ownerView?.totals?.todayEstimatedCostUsd) || 0;
      } else {
        for (const n of nodes) {
          if (!n || nonOwnerPeerConvIds.has(n.conversationId) || peerOwnedIds.has(n.conversationId)) continue;
          const ts = Date.parse(n.timestamp || "");
          if (!Number.isFinite(ts) || ts < startMs || ts >= endMs) continue;
          if (!matchesModelFilter(n, model)) continue;
          if (toBjDayKey(ts) === todayKey) ob.ownerFallbackTodayCost += Number(n.estimatedCostUsd) || 0;
        }
      }
    }
  }

  const totalWeight = members.reduce((acc, m) => acc + (Number(m.weight) > 0 ? Number(m.weight) : 1), 0) || 1;
  const rawRows = [];
  let reportedTotalCostUsd = 0;
  let reportedTotalTokens = 0;
  let reportedCallCount = 0;

  for (const m of members) {
    const b = memberBuckets.get(m.id);
    let costUsd = b.ownerFallbackCost;
    let todayCostUsd = b.ownerFallbackTodayCost;
    let totalTokens = b.ownerFallbackTokens;
    let callCount = b.ownerFallbackCalls;
    let inputTokens = b.ownerFallbackInput;
    let cacheReadTokens = b.ownerFallbackCacheRead;
    let highContextCalls = b.ownerFallbackHighCtx;

    for (const conv of b.convById.values()) {
      for (const s of conv.steps || []) {
        const ts = Date.parse(s.timestamp || "");
        if (!Number.isFinite(ts) || ts < startMs || ts >= endMs) continue;
        if (!matchesModelFilter({ modelName: s.modelName || conv.primaryModel, modelId: s.modelId || "" }, model)) continue;
        const inp = Number(s.inputTokens) || 0;
        const cr = Number(s.cacheReadTokens) || 0;
        const out = Number(s.outputTokens) || 0;
        const tot = Number(s.totalTokens) || inp + cr + out;
        const usd = Number(s.estimatedCostUsd) || 0;
        costUsd += usd;
        totalTokens += tot;
        callCount += 1;
        inputTokens += inp;
        cacheReadTokens += cr;
        if (toBjDayKey(ts) === todayKey) todayCostUsd += usd;
        if (inp + cr >= HIGH_CONTEXT_THRESHOLD || (Number(s.contextUsed) || 0) >= HIGH_CONTEXT_THRESHOLD) {
          highContextCalls += 1;
        }
      }
    }

    reportedTotalCostUsd += costUsd;
    reportedTotalTokens += totalTokens;
    reportedCallCount += callCount;
    const promptDenom = inputTokens + cacheReadTokens;
    const offlineHours = b.lastSeenMs > 0 ? Math.max(0, Math.round(((nowMs - b.lastSeenMs) / 3600_000) * 10) / 10) : null;
    rawRows.push({
      member: m,
      costUsd: Math.round(costUsd * 10000) / 10000,
      todayCostUsd: Math.round(todayCostUsd * 10000) / 10000,
      totalTokens,
      callCount,
      cacheHitRate: promptDenom > 0 ? cacheReadTokens / promptDenom : 0,
      highContextCalls,
      deviceCount: b.devices.size,
      lastSeenAt: b.lastSeenMs > 0 ? new Date(b.lastSeenMs).toISOString() : "",
      offlineHours,
    });
  }

  let estimatedPoolCapUsd = null;
  let capSource = "none";
  const calCap = resolveCalibratedCapUsd(snap, model, official.poolKey);
  if (calCap && calCap > 0) {
    estimatedPoolCapUsd = calCap;
    capSource = "calibrated";
  } else if (official.remainingPct !== null && official.remainingPct <= 95 && reportedTotalCostUsd > 0) {
    const usedFrac = (100 - official.remainingPct) / 100;
    if (usedFrac >= 0.05) {
      estimatedPoolCapUsd = Math.round((reportedTotalCostUsd / usedFrac) * 100) / 100;
      capSource = "official";
    }
  }

  let impliedPoolUsedUsd = null;
  let unattributedCostUsd = null;
  let unattributedPct = null;
  if (capSource === "calibrated" && estimatedPoolCapUsd && official.remainingPct !== null && official.remainingPct < 98 && cycle === "7d") {
    impliedPoolUsedUsd = Math.round(estimatedPoolCapUsd * ((100 - official.remainingPct) / 100) * 100) / 100;
    const diff = Math.max(0, impliedPoolUsedUsd - reportedTotalCostUsd);
    unattributedCostUsd = Math.round(diff * 100) / 100;
    unattributedPct = impliedPoolUsedUsd > 0 ? Math.round((diff / impliedPoolUsedUsd) * 1000) / 10 : 0;
  }

  const graceActive = Boolean(
    cycle === "7d" &&
      rules.graceHoursBeforeReset > 0 &&
      official.resetInHours !== null &&
      official.resetInHours > 0 &&
      official.resetInHours <= rules.graceHoursBeforeReset &&
      official.remainingPct !== null &&
      official.remainingPct >= rules.graceMinPoolRemainingPct
  );
  const officialPoolUsedPct = official.remainingPct !== null ? Math.max(0, Math.round((100 - official.remainingPct) * 10) / 10) : null;

  const memberSummaries = rawRows.map((row) => {
    const m = row.member;
    const w = Number(m.weight) > 0 ? Number(m.weight) : 1;
    const bonusPct = Number(m.bonusPct) || 0;
    const baseSharePct = Math.round((w / totalWeight) * 1000) / 10;
    const effectiveSharePct = Math.max(1, Math.round(baseSharePct * (1 + bonusPct / 100) * 10) / 10);
    const shareOfReportedPct = reportedTotalCostUsd > 0 ? Math.round((row.costUsd / reportedTotalCostUsd) * 1000) / 10 : 0;
    const budgetUsd = estimatedPoolCapUsd ? Math.round(estimatedPoolCapUsd * (effectiveSharePct / 100) * 100) / 100 : null;
    // 纯百分比自动平分总池：优先用已校准总池算真实占比，无校准时直接用官方总池已用% × 个人占全车已报比例
    let usedPoolPct = null;
    if (capSource === "calibrated" && estimatedPoolCapUsd > 0) {
      usedPoolPct = Math.round((row.costUsd / estimatedPoolCapUsd) * 1000) / 10;
    } else if (officialPoolUsedPct !== null && reportedTotalCostUsd > 0) {
      usedPoolPct = Math.round(officialPoolUsedPct * (row.costUsd / reportedTotalCostUsd) * 10) / 10;
    } else if (officialPoolUsedPct !== null && row.costUsd === 0) {
      usedPoolPct = 0;
    }
    const usedPctOfFairShare = usedPoolPct !== null ? Math.round((usedPoolPct / effectiveSharePct) * 1000) / 10 : null;
    const action = m.action === "pause" || m.action === "warn" ? m.action : "normal";

    let status = "ok";
    if (action === "pause") status = "paused";
    else if (graceActive) status = "grace";
    else if (usedPctOfFairShare !== null && usedPctOfFairShare >= rules.limitPct) status = "over";
    else if (action === "warn" || (usedPctOfFairShare !== null && usedPctOfFairShare >= rules.warnPct)) status = "warn";

    return {
      id: m.id,
      label: m.label,
      ...(m.isOwner ? { isOwner: true } : {}),
      weight: w,
      bonusPct,
      baseSharePct,
      effectiveSharePct,
      action,
      costUsd: row.costUsd,
      todayCostUsd: row.todayCostUsd,
      totalTokens: row.totalTokens,
      callCount: row.callCount,
      cacheHitRate: row.cacheHitRate,
      highContextCalls: row.highContextCalls,
      shareOfReportedPct,
      usedPoolPct,
      usedPctOfFairShare,
      budgetUsd,
      status,
      deviceCount: row.deviceCount,
      lastSeenAt: row.lastSeenAt,
      offlineHours: row.offlineHours,
    };
  });

  memberSummaries.sort((a, b) => b.costUsd - a.costUsd || a.label.localeCompare(b.label));

  return {
    mode,
    configured: Boolean(safeCfg.enabled && members.length > 0),
    canManage,
    requiresAdminUnlock,
    ...(remoteUrl ? { remoteUrl } : {}),
    ...(localMemberBudget ? { localMemberBudget } : {}),
    config: redactFamilyConfig(safeCfg, canManage),
    pool: {
      cycle,
      model,
      reportedTotalCostUsd: Math.round(reportedTotalCostUsd * 10000) / 10000,
      reportedTotalTokens,
      reportedCallCount,
      officialRemainingPct: official.remainingPct,
      officialResetTime: official.resetTime,
      officialResetInHours: official.resetInHours,
      estimatedPoolCapUsd,
      capSource,
      impliedPoolUsedUsd,
      unattributedCostUsd,
      unattributedPct,
      graceActive,
      memberCount: members.length,
      activeMemberCount: memberSummaries.filter((m) => m.callCount > 0 || m.deviceCount > 0).length,
      syncedAt: snap?.syncedAt || snap?.receivedAt || new Date(nowMs).toISOString(),
    },
    members: memberSummaries,
  };
}

/** 从完整家庭车聚合结果中提取单个成员的轻量预算状态（下发给本机 Hook 使用） */
export function buildMemberBudgetStatus(dashboard, memberId, remoteUrl = "") {
  if (!dashboard?.configured) return null;
  const row = (dashboard.members || []).find((m) => m.id === memberId);
  if (!row) return null;
  const rules = dashboard.config.rules;
  return {
    poolName: rules.poolName,
    memberId: row.id,
    memberLabel: row.label,
    cycle: dashboard.pool.cycle,
    usedCostUsd: row.costUsd,
    usedPoolPct: row.usedPoolPct,
    fairSharePct: row.effectiveSharePct,
    usedPctOfShare: row.usedPctOfFairShare,
    shareOfReportedPct: row.shareOfReportedPct,
    poolRemainingPct: dashboard.pool.officialRemainingPct,
    resetTime: dashboard.pool.officialResetTime,
    resetInHours: dashboard.pool.officialResetInHours,
    warnPct: rules.warnPct,
    limitPct: rules.limitPct,
    graceActive: dashboard.pool.graceActive,
    ownerAction: row.action,
    bonusPct: row.bonusPct,
    status: row.status,
    ...(remoteUrl ? { remoteUrl } : {}),
    updatedAt: dashboard.pool.syncedAt,
  };
}
