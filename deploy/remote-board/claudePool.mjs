/**
 * Input: 副机账本状态 peerState、可选步预索引函数 getConvIndex 与周期参数。
 * Output: 导出 CLAUDE_POOL_SOURCE_ID、CLAUDE_POOL_LABEL、isClaudeSourceId、isClaudePeerAcc、isClaudeOnlyPeer、resolveClaudeAccountSourceId、resolveClaudeAccountLabel、resolveEffectiveClaudeSource、normalizeClaudeAccountQuota、aggregateClaudePoolQuota、resolveClaudeCycleWindow、buildClaudeAvailable7dCycles、buildClaudeAccountSummaryCards、buildClaudePoolSummaryCard、computeClaudePoolCacheTtl 与 buildClaudeViewExtras。
 * Pos: 零外部依赖的独立 Claude 账号隔离、逐账号独立聚合、5h+7d 双窗口限额与窗口消耗反算及实测缓存 TTL 反推叶模块（deploy/remote-board/claudePool.mjs），彻底隔离于 Antigravity / Gemini 池及“全部”总账。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */

export const CLAUDE_POOL_SOURCE_ID = "claude:pool";
export const CLAUDE_POOL_LABEL = "Claude";

const BJ_OFFSET_MS = 8 * 3600_000;
const FIVE_HOURS_MS = 5 * 3600_000;
const SEVEN_DAYS_MS = 7 * 86_400_000;
const DAY_MS = 86_400_000;

const MIN_SAMPLE_GAP_MS = 30_000;
const EVENT_REPORT_GAP_MS = 120_000;
const MIN_PREV_PROMPT_TOKENS = 10_000;
const COMPACT_SHRINK_RATIO = 0.6;
const KEPT_HIT_THRESHOLD = 0.5;
const EXPIRED_HIT_THRESHOLD = 0.3;

const TTL_BUCKETS = [
  { key: "<2m", label: "<2m", minMs: 0, maxMs: 2 * 60_000 },
  { key: "2-5m", label: "2~5m", minMs: 2 * 60_000, maxMs: 5 * 60_000 },
  { key: "5-10m", label: "5~10m", minMs: 5 * 60_000, maxMs: 10 * 60_000 },
  { key: "10-30m", label: "10~30m", minMs: 10 * 60_000, maxMs: 30 * 60_000 },
  { key: "30-60m", label: "30~60m", minMs: 30 * 60_000, maxMs: 60 * 60_000 },
  { key: ">60m", label: ">60m", minMs: 60 * 60_000, maxMs: Number.POSITIVE_INFINITY },
];

export function isClaudeSourceId(id) {
  const s = String(id || "").trim();
  return s === CLAUDE_POOL_SOURCE_ID || s.startsWith("claude:");
}

export function isClaudePeerAcc(acc) {
  return Boolean(acc && (acc.kind === "claude" || isClaudeSourceId(acc.sourceId)));
}

export function isClaudeOnlyPeer(peer) {
  return Boolean(
    peer &&
      Array.isArray(peer.accounts) &&
      peer.accounts.length > 0 &&
      peer.accounts.every((a) => isClaudePeerAcc(a))
  );
}

/** 为单台/单账号独立 Claude 副机派生稳定唯一数据源 ID（如 claude-a -> claude:a、claude-b -> claude:b，兼容旧版 sourceId="claude:pool"） */
export function resolveClaudeAccountSourceId(acc, peer) {
  const rawId = String(acc?.sourceId || "").trim().toLowerCase();
  if (rawId.startsWith("claude:") && rawId !== CLAUDE_POOL_SOURCE_ID) return rawId;
  const rawSlug = String(acc?.claudeQuota?.host || peer?.peerId || "a")
    .trim()
    .toLowerCase()
    .replace(/^claude[-:]+/, "")
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  return `claude:${rawSlug || "a"}`;
}

/** 为单台独立 Claude 账号解析展示名称（优先服务端 peer.label / PEER_LABEL_OVERRIDES，如 Claude A / Claude B） */
export function resolveClaudeAccountLabel(acc, peer) {
  const peerLabel = String(peer?.label || "").trim();
  if (peerLabel && peerLabel.toLowerCase() !== "claude") return peerLabel.slice(0, 24);
  const accLabel = String(acc?.label || "").trim();
  if (accLabel && accLabel.toLowerCase() !== "claude") return accLabel.slice(0, 24);
  const hostLabel = String(acc?.claudeQuota?.label || acc?.claudeQuota?.host || "").trim();
  if (hostLabel) return `Claude ${hostLabel}`.slice(0, 24);
  return CLAUDE_POOL_LABEL;
}

function groupClaudeAccounts(peerState) {
  const peers = peerState?.peers && typeof peerState.peers === "object" ? Object.values(peerState.peers) : [];
  const groups = new Map();
  for (const peer of peers) {
    if (!peer || !Array.isArray(peer.accounts)) continue;
    for (const acc of peer.accounts) {
      if (!isClaudePeerAcc(acc)) continue;
      const sourceId = resolveClaudeAccountSourceId(acc, peer);
      const label = resolveClaudeAccountLabel(acc, peer);
      let g = groups.get(sourceId);
      if (!g) {
        g = { sourceId, label, entries: [] };
        groups.set(sourceId, g);
      }
      g.entries.push({ acc, peer });
    }
  }
  return [...groups.values()].sort((a, b) => a.sourceId.localeCompare(b.sourceId));
}

/** 解析请求的目标 Claude 源 ID（兼容旧版缓存的 claude:pool，自动落到首个独立 Claude 账号） */
export function resolveEffectiveClaudeSource(sourceParam, peerState) {
  const s = String(sourceParam || "").trim();
  if (!isClaudeSourceId(s)) return s;
  const groups = groupClaudeAccounts(peerState);
  if (groups.some((g) => g.sourceId === s)) return s;
  if (s === CLAUDE_POOL_SOURCE_ID && groups.length > 0) return groups[0].sourceId;
  return s;
}

function clampPct(v) {
  const n = Number(v);
  if (v === null || v === undefined || v === "" || !Number.isFinite(n)) return null;
  return Math.round(Math.max(0, Math.min(100, n)) * 10) / 10;
}

function cleanIso(raw) {
  if (typeof raw !== "string" || !raw.trim()) return "";
  const ms = Date.parse(raw.trim());
  return Number.isFinite(ms) ? new Date(ms).toISOString() : "";
}

function toBjDayKey(ms) {
  const d = new Date(ms + BJ_OFFSET_MS);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

function toBjDayStartMs(ms) {
  const bj = new Date(ms + BJ_OFFSET_MS);
  return Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate()) - BJ_OFFSET_MS;
}

/** 规范化单台独立 Claude 账号的 5h + 7d 限额快照（兼容已用%或剩余%输入，并处理活跃限流触顶态） */
export function normalizeClaudeAccountQuota(raw, peer, nowMs = Date.now()) {
  if (!raw || typeof raw !== "object") return null;
  const host = String(raw.host || peer?.peerId || "claude").trim().slice(0, 24) || "claude";
  const label = String(raw.label || host).trim().slice(0, 24) || host;
  const updatedAt = cleanIso(raw.updatedAt) || cleanIso(peer?.syncedAt) || new Date(nowMs).toISOString();
  const sessionResetsAt = cleanIso(raw.sessionResetsAt);
  const weekResetsAt = cleanIso(raw.weekResetsAt);
  const limitResetsAt = cleanIso(raw.limitResetsAt);

  let sessionUsedPct = clampPct(raw.sessionUsedPct);
  let sessionRemainingPct = clampPct(raw.sessionRemainingPct);
  if (sessionUsedPct === null && sessionRemainingPct !== null) sessionUsedPct = clampPct(100 - sessionRemainingPct);
  if (sessionRemainingPct === null && sessionUsedPct !== null) sessionRemainingPct = clampPct(100 - sessionUsedPct);

  let weekUsedPct = clampPct(raw.weekUsedPct);
  let weekRemainingPct = clampPct(raw.weekRemainingPct);
  if (weekUsedPct === null && weekRemainingPct !== null) weekUsedPct = clampPct(100 - weekRemainingPct);
  if (weekRemainingPct === null && weekUsedPct !== null) weekRemainingPct = clampPct(100 - weekUsedPct);

  const rawHit = raw.limitHit === "session" || raw.limitHit === "week" ? raw.limitHit : null;
  const limitResetMs = limitResetsAt ? Date.parse(limitResetsAt) : NaN;
  const limitActive = Boolean(rawHit && (!Number.isFinite(limitResetMs) || limitResetMs > nowMs));
  const limitHit = limitActive ? rawHit : null;
  if (limitHit === "session") {
    sessionUsedPct = 100;
    sessionRemainingPct = 0;
  } else if (limitHit === "week") {
    weekUsedPct = 100;
    weekRemainingPct = 0;
  }

  // 若已知 5h/7d 重置时刻已过，避免陈旧触顶或已过期窗口误导
  const sResetMs = sessionResetsAt ? Date.parse(sessionResetsAt) : NaN;
  if (Number.isFinite(sResetMs) && sResetMs <= nowMs && sessionUsedPct !== null && sessionUsedPct > 0 && !limitHit) {
    sessionUsedPct = 0;
    sessionRemainingPct = 100;
  }
  const source = raw.source === "claude-usage" || raw.source === "ccusage-fallback" ? raw.source : undefined;

  return {
    host,
    label,
    sessionUsedPct,
    sessionRemainingPct,
    ...(sessionResetsAt ? { sessionResetsAt } : {}),
    weekUsedPct,
    weekRemainingPct,
    ...(weekResetsAt ? { weekResetsAt } : {}),
    limitHit,
    ...(limitHit && limitResetsAt ? { limitResetsAt } : {}),
    ...(source ? { source } : {}),
    updatedAt,
  };
}

/** 汇总目标独立 Claude 账号（或指定 targetSourceId）的 5h + 7d 双窗口限额状态及对应活跃窗口消耗（供反算 5h/7d 预计满额） */
export function aggregateClaudePoolQuota(peerState, nowMs = Date.now(), targetSourceId = "", opts = {}) {
  const peers = peerState?.peers && typeof peerState.peers === "object" ? Object.values(peerState.peers) : [];
  const filterId = String(targetSourceId || "").trim();
  const useFilter = Boolean(filterId && filterId !== CLAUDE_POOL_SOURCE_ID);
  const getConvIndex = typeof opts?.getConvIndex === "function" ? opts.getConvIndex : fallbackConvIndex;
  const byHost = new Map();
  const convsByHost = new Map();
  for (const peer of peers) {
    if (!peer || !Array.isArray(peer.accounts)) continue;
    for (const acc of peer.accounts) {
      if (!isClaudePeerAcc(acc)) continue;
      if (useFilter && resolveClaudeAccountSourceId(acc, peer) !== filterId) continue;
      const host = String(acc.claudeQuota?.host || peer?.peerId || "claude").trim().slice(0, 24) || "claude";
      let convMap = convsByHost.get(host);
      if (!convMap) {
        convMap = new Map();
        convsByHost.set(host, convMap);
      }
      for (const conv of acc.conversations || []) {
        if (!conv?.conversationId) continue;
        const prevConv = convMap.get(conv.conversationId);
        if (!prevConv || (conv.steps?.length || 0) > (prevConv.steps?.length || 0)) {
          convMap.set(conv.conversationId, conv);
        }
      }
      if (!acc.claudeQuota) continue;
      const norm = normalizeClaudeAccountQuota(acc.claudeQuota, peer, nowMs);
      if (!norm) continue;
      const prev = byHost.get(norm.host);
      const prevMs = prev ? Date.parse(prev.updatedAt) || 0 : -1;
      const curMs = Date.parse(norm.updatedAt) || 0;
      if (!prev || curMs >= prevMs) byHost.set(norm.host, norm);
    }
  }
  if (byHost.size === 0) return null;

  const roundUsd = (v) => Math.round(v * 10000) / 10000;
  const accounts = [...byHost.values()]
    .sort((a, b) => a.host.localeCompare(b.host))
    .map((acc) => {
      const convMap = convsByHost.get(acc.host);
      const singleQ = {
        accounts: [acc],
        ...(acc.sessionResetsAt ? { earliestSessionResetAt: acc.sessionResetsAt } : {}),
        ...(acc.weekResetsAt ? { earliestWeekResetAt: acc.weekResetsAt } : {}),
      };
      const w5 = resolveClaudeCycleWindow("5h", nowMs, singleQ);
      const w7 = resolveClaudeCycleWindow("7d", nowMs, singleQ);
      let sCost = 0;
      let sTok = 0;
      let wCost = 0;
      let wTok = 0;
      if (convMap && convMap.size > 0) {
        for (const conv of convMap.values()) {
          const idx = getConvIndex(conv);
          for (const s of idx.steps) {
            const inp = Number(s.inputTokens) || 0;
            const cr = Number(s.cacheReadTokens) || 0;
            const out = Number(s.outputTokens) || 0;
            const tok = Number(s.totalTokens) || inp + cr + out;
            const cost = Number(s.estimatedCostUsd) || 0;
            if (Number.isFinite(w5.startMs) && Number.isFinite(w5.endMs) && s._ts >= w5.startMs && s._ts < w5.endMs) {
              sCost += cost;
              sTok += tok;
            }
            if (Number.isFinite(w7.startMs) && Number.isFinite(w7.endMs) && s._ts >= w7.startMs && s._ts < w7.endMs) {
              wCost += cost;
              wTok += tok;
            }
          }
        }
      }
      return {
        ...acc,
        sessionWindowCostUsd: roundUsd(sCost),
        sessionWindowTokens: sTok,
        weekWindowCostUsd: roundUsd(wCost),
        weekWindowTokens: wTok,
      };
    });
  const avg = (vals) => (vals.length > 0 ? Math.round((vals.reduce((s, n) => s + n, 0) / vals.length) * 10) / 10 : null);
  const sAccs = accounts.filter((a) => a.sessionRemainingPct !== null);
  const wAccs = accounts.filter((a) => a.weekRemainingPct !== null);
  const sessionRemainingPct = avg(sAccs.map((a) => a.sessionRemainingPct));
  const weekRemainingPct = avg(wAccs.map((a) => a.weekRemainingPct));
  const sessionUsedPct = sessionRemainingPct !== null ? clampPct(100 - sessionRemainingPct) : null;
  const weekUsedPct = weekRemainingPct !== null ? clampPct(100 - weekRemainingPct) : null;
  const sessionWindowCostUsd = sAccs.length > 0 ? roundUsd(sAccs.reduce((sum, a) => sum + (a.sessionWindowCostUsd || 0), 0)) : undefined;
  const sessionWindowTokens = sAccs.length > 0 ? sAccs.reduce((sum, a) => sum + (a.sessionWindowTokens || 0), 0) : undefined;
  const weekWindowCostUsd = wAccs.length > 0 ? roundUsd(wAccs.reduce((sum, a) => sum + (a.weekWindowCostUsd || 0), 0)) : undefined;
  const weekWindowTokens = wAccs.length > 0 ? wAccs.reduce((sum, a) => sum + (a.weekWindowTokens || 0), 0) : undefined;

  let earliestSessionMs = Infinity;
  let earliestWeekMs = Infinity;
  let latestUpdatedMs = 0;
  let latestUpdatedIso = "";
  for (const a of accounts) {
    const sm = a.sessionResetsAt ? Date.parse(a.sessionResetsAt) : NaN;
    if (Number.isFinite(sm) && sm > nowMs && sm < earliestSessionMs) earliestSessionMs = sm;
    const wm = a.weekResetsAt ? Date.parse(a.weekResetsAt) : NaN;
    if (Number.isFinite(wm) && wm > nowMs && wm < earliestWeekMs) earliestWeekMs = wm;
    const um = Date.parse(a.updatedAt) || 0;
    if (um >= latestUpdatedMs) {
      latestUpdatedMs = um;
      latestUpdatedIso = a.updatedAt;
    }
  }

  return {
    sessionRemainingPct,
    weekRemainingPct,
    sessionUsedPct,
    weekUsedPct,
    ...(sessionWindowCostUsd !== undefined ? { sessionWindowCostUsd, sessionWindowTokens } : {}),
    ...(weekWindowCostUsd !== undefined ? { weekWindowCostUsd, weekWindowTokens } : {}),
    anyLimitHit: accounts.some((a) => Boolean(a.limitHit)),
    allLimitHit: accounts.length > 0 && accounts.every((a) => Boolean(a.limitHit)),
    ...(Number.isFinite(earliestSessionMs) ? { earliestSessionResetAt: new Date(earliestSessionMs).toISOString() } : {}),
    ...(Number.isFinite(earliestWeekMs) ? { earliestWeekResetAt: new Date(earliestWeekMs).toISOString() } : {}),
    updatedAt: latestUpdatedIso || new Date(nowMs).toISOString(),
    accounts,
  };
}

function resolveSingleAccountResetMs(claudeQuota, field, maxSpanMs, nowMs) {
  if (!claudeQuota || !Array.isArray(claudeQuota.accounts) || claudeQuota.accounts.length !== 1) return NaN;
  const iso = claudeQuota[field];
  const ms = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(ms) && ms > nowMs && ms <= nowMs + maxSpanMs ? ms : NaN;
}

/** 计算独立 Claude 账号的周期窗口边界（单账号优先对齐官方 weekResetsAt / sessionResetsAt，缺失时回退滑动 7d / 5h） */
export function resolveClaudeCycleWindow(qwMode, nowMs = Date.now(), claudeQuota = null) {
  const mode = String(qwMode || "7d").trim() || "7d";
  if (mode === "all") return { startMs: NaN, endMs: NaN, hasWindow: false, label: "全部时间" };
  const winMatch = /^window:(\d+):(\d+)$/.exec(mode);
  if (winMatch) {
    const startMs = Number(winMatch[1]);
    const endMs = Number(winMatch[2]);
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
      return { startMs, endMs, hasWindow: true, label: "历史 7d 周期" };
    }
  }
  if (mode === "today") {
    const startMs = toBjDayStartMs(nowMs);
    return { startMs, endMs: startMs + DAY_MS, hasWindow: true, label: "今日" };
  }
  const sessionResetMs = resolveSingleAccountResetMs(claudeQuota, "earliestSessionResetAt", FIVE_HOURS_MS + 3600_000, nowMs);
  const weekResetMs = resolveSingleAccountResetMs(claudeQuota, "earliestWeekResetAt", SEVEN_DAYS_MS + 6 * 3600_000, nowMs);
  if (mode === "5h") {
    return Number.isFinite(sessionResetMs)
      ? { startMs: sessionResetMs - FIVE_HOURS_MS, endMs: sessionResetMs, hasWindow: true, label: "当前 5h" }
      : { startMs: nowMs - FIVE_HOURS_MS, endMs: nowMs + 60_000, hasWindow: true, label: "近 5 小时" };
  }
  if (mode === "prev-5h") {
    return Number.isFinite(sessionResetMs)
      ? { startMs: sessionResetMs - 2 * FIVE_HOURS_MS, endMs: sessionResetMs - FIVE_HOURS_MS, hasWindow: true, label: "上一 5h" }
      : { startMs: nowMs - 2 * FIVE_HOURS_MS, endMs: nowMs - FIVE_HOURS_MS, hasWindow: true, label: "上 5 小时" };
  }
  if (mode === "prev-7d") {
    return Number.isFinite(weekResetMs)
      ? { startMs: weekResetMs - 2 * SEVEN_DAYS_MS, endMs: weekResetMs - SEVEN_DAYS_MS, hasWindow: true, label: "上一 7d" }
      : { startMs: nowMs - 2 * SEVEN_DAYS_MS, endMs: nowMs - SEVEN_DAYS_MS, hasWindow: true, label: "上 7 天" };
  }
  return Number.isFinite(weekResetMs)
    ? { startMs: weekResetMs - SEVEN_DAYS_MS, endMs: weekResetMs, hasWindow: true, label: "当前 7d" }
    : { startMs: nowMs - SEVEN_DAYS_MS, endMs: nowMs + 60_000, hasWindow: true, label: "近 7 天" };
}

/** 为独立 Claude 账号构造可选历史 7d 窗口下拉列表（优先锚定官方 weekResetsAt，缺失时回退滑动 7d） */
export function buildClaudeAvailable7dCycles(peerSteps, nowMs = Date.now(), claudeQuota = null) {
  const rows = [];
  const weekResetMs = resolveSingleAccountResetMs(claudeQuota, "earliestWeekResetAt", SEVEN_DAYS_MS + 6 * 3600_000, nowMs);
  const anchorEnd = Number.isFinite(weekResetMs) ? weekResetMs : nowMs;
  const minTs = peerSteps.length > 0 ? peerSteps[0].ts : anchorEnd - SEVEN_DAYS_MS;
  for (let i = 0; i < 6; i += 1) {
    const end = anchorEnd - i * SEVEN_DAYS_MS;
    const start = end - SEVEN_DAYS_MS;
    let tok = 0;
    for (const s of peerSteps) if (s.ts >= start && s.ts < end) tok += s.tok;
    if (i === 0 || tok > 0) {
      rows.push({
        key: i === 0 ? "7d" : `window:${start}:${end}`,
        startMs: start,
        endMs: end,
        totalTokens: tok,
        isCurrent: i === 0,
      });
    }
    if (start <= minTs) break;
  }
  return rows;
}

function fallbackConvIndex(conv) {
  const steps = [];
  for (const s of Array.isArray(conv?.steps) ? conv.steps : []) {
    if (!s) continue;
    const ts = Number.isFinite(s._ts) ? s._ts : Date.parse(s.timestamp || "");
    if (!Number.isFinite(ts)) continue;
    steps.push({ ...s, _ts: ts });
  }
  return { steps };
}

function summarizeClaudeEntries(entries, { sourceId, label, qwMode = "7d", nowMs = Date.now(), claudeQuota = null, getConvIndex = fallbackConvIndex, matchesModel = null }) {
  const win = resolveClaudeCycleWindow(qwMode, nowMs, claudeQuota);
  const todayKey = toBjDayKey(nowMs);
  const bestConvById = new Map();
  let latestSynced = "";
  for (const { acc, peer } of entries) {
    if (peer.syncedAt && peer.syncedAt > latestSynced) latestSynced = peer.syncedAt;
    for (const conv of acc.conversations || []) {
      if (!conv?.conversationId) continue;
      const prev = bestConvById.get(conv.conversationId);
      if (!prev || (conv.steps?.length || 0) > (prev.steps?.length || 0)) {
        bestConvById.set(conv.conversationId, conv);
      }
    }
  }

  let conversationCount = 0;
  let callCount = 0;
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let totalTokens = 0;
  let estimatedCostUsd = 0;
  let todayTotalTokens = 0;
  let todayEstimatedCostUsd = 0;
  let lastActiveAt = latestSynced;

  for (const conv of bestConvById.values()) {
    const idx = getConvIndex(conv);
    let convHits = 0;
    for (const s of idx.steps) {
      if (matchesModel && !matchesModel(s.modelName || conv.primaryModel || "", s.modelId || "")) continue;
      const inp = Number(s.inputTokens) || 0;
      const cr = Number(s.cacheReadTokens) || 0;
      const out = Number(s.outputTokens) || 0;
      const tot = Number(s.totalTokens) || inp + cr + out;
      const cost = Number(s.estimatedCostUsd) || 0;
      if (toBjDayKey(s._ts) === todayKey) {
        todayTotalTokens += tot;
        todayEstimatedCostUsd += cost;
      }
      if (Number.isFinite(win.startMs) && s._ts < win.startMs) continue;
      if (Number.isFinite(win.endMs) && s._ts >= win.endMs) continue;
      convHits += 1;
      callCount += 1;
      inputTokens += inp;
      cacheReadTokens += cr;
      totalTokens += tot;
      estimatedCostUsd += cost;
      if (s.timestamp && s.timestamp > lastActiveAt) lastActiveAt = s.timestamp;
    }
    if (convHits > 0) conversationCount += 1;
  }

  const promptSum = inputTokens + cacheReadTokens;
  return {
    id: sourceId,
    label,
    kind: "claude",
    dataDir: "",
    exists: true,
    conversationCount,
    callCount,
    totalTokens,
    todayTotalTokens,
    todayEstimatedCostUsd,
    estimatedCostUsd,
    cacheHitRate: promptSum > 0 ? cacheReadTokens / promptSum : 0,
    lastActiveAt,
    ...(claudeQuota ? { claudeQuota } : {}),
  };
}

/** 为每台独立 Claude 账号分别构造顶部 SourceSwitcher 卡片（A/B 分开独立展示，尊重顶栏模型池筛选） */
export function buildClaudeAccountSummaryCards(peerState, { qwMode = "7d", nowMs = Date.now(), getConvIndex = fallbackConvIndex, matchesModel = null } = {}) {
  const groups = groupClaudeAccounts(peerState);
  return groups.map((g) => {
    const accQuota = aggregateClaudePoolQuota(peerState, nowMs, g.sourceId, { getConvIndex });
    return summarizeClaudeEntries(g.entries, {
      sourceId: g.sourceId,
      label: g.label,
      qwMode,
      nowMs,
      claudeQuota: accQuota,
      getConvIndex,
      matchesModel,
    });
  });
}

/** 兼容入口：构造单个汇总或首个独立 Claude 账号卡片 */
export function buildClaudePoolSummaryCard(peerState, opts = {}) {
  const cards = buildClaudeAccountSummaryCards(peerState, opts);
  return cards[0] ?? null;
}

/** 对合并后的 Claude 会话单步序列执行实测 Prompt 缓存 TTL 衰减反推（与 src/lib/cacheTtl.ts 口径完全对齐） */
export function computeClaudePoolCacheTtl(stepLists) {
  const obs = [];
  for (const steps of stepLists || []) {
    if (!Array.isArray(steps) || steps.length < 2) continue;
    let prev = null;
    for (const s of steps) {
      const ts = Number.isFinite(s._ts) ? s._ts : Date.parse(s.timestamp || "");
      if (!Number.isFinite(ts) || ts <= 0) continue;
      const inp = Number(s.inputTokens) || 0;
      const cr = Number(s.cacheReadTokens) || 0;
      const prompt = inp + cr;
      const modelKey = String(s.modelName || s.modelId || "").replace(/\s+/g, " ").trim().toLowerCase();
      if (prev && prev.modelKey === modelKey && prev.prompt >= MIN_PREV_PROMPT_TOKENS && prompt > 0) {
        const gapMs = ts - prev.ts;
        const compacted = prompt < prev.prompt * COMPACT_SHRINK_RATIO;
        if (gapMs >= MIN_SAMPLE_GAP_MS && !compacted) {
          const hitRate = cr / prompt;
          obs.push({
            gapMs,
            hitRate,
            kept: hitRate >= KEPT_HIT_THRESHOLD,
            expired: hitRate < EXPIRED_HIT_THRESHOLD,
            ts,
            timestamp: s.timestamp || new Date(ts).toISOString(),
          });
        }
      }
      prev = { ts, prompt, modelKey };
    }
  }
  if (obs.length === 0) return undefined;

  let expiredCount = 0;
  let maxKeptGapMs = null;
  let minExpiredGapMs = null;
  const expiredGaps = [];
  let lastEventKind = null;
  let lastEventGapMs = null;
  let lastEventAt = "";
  let lastEventMs = -1;
  const buckets = TTL_BUCKETS.map((b) => ({
    key: b.key,
    label: b.label,
    sampleCount: 0,
    keptCount: 0,
    expiredCount: 0,
    hitRateSum: 0,
  }));

  for (const o of obs) {
    if (o.kept && (maxKeptGapMs === null || o.gapMs > maxKeptGapMs)) maxKeptGapMs = o.gapMs;
    if (o.expired) {
      expiredCount += 1;
      expiredGaps.push(o.gapMs);
      if (minExpiredGapMs === null || o.gapMs < minExpiredGapMs) minExpiredGapMs = o.gapMs;
    }
    if (o.expired || (o.kept && o.gapMs >= EVENT_REPORT_GAP_MS)) {
      if (o.ts >= lastEventMs) {
        lastEventMs = o.ts;
        lastEventKind = o.expired ? "expired" : "kept";
        lastEventGapMs = o.gapMs;
        lastEventAt = o.timestamp;
      }
    }
    for (let i = 0; i < TTL_BUCKETS.length; i += 1) {
      const def = TTL_BUCKETS[i];
      if (o.gapMs >= def.minMs && o.gapMs < def.maxMs) {
        buckets[i].sampleCount += 1;
        if (o.kept) buckets[i].keptCount += 1;
        if (o.expired) buckets[i].expiredCount += 1;
        buckets[i].hitRateSum += o.hitRate;
        break;
      }
    }
  }

  let medianExpiredGapMs = null;
  if (expiredGaps.length > 0) {
    expiredGaps.sort((a, b) => a - b);
    const mid = Math.floor(expiredGaps.length / 2);
    medianExpiredGapMs =
      expiredGaps.length % 2 === 1 ? expiredGaps[mid] : Math.round((expiredGaps[mid - 1] + expiredGaps[mid]) / 2);
  }

  return {
    sampleCount: obs.length,
    expiredCount,
    maxKeptGapMs,
    minExpiredGapMs,
    medianExpiredGapMs,
    lastEventKind,
    lastEventGapMs,
    lastEventAt,
    buckets: buckets.map((b) => ({
      key: b.key,
      label: b.label,
      sampleCount: b.sampleCount,
      keptCount: b.keptCount,
      expiredCount: b.expiredCount,
      avgHitRate: b.sampleCount > 0 ? b.hitRateSum / b.sampleCount : 0,
    })),
  };
}

/** 构造独立 Claude 账号视图的周期窗口、缓存 TTL 与双窗限额扩展字段 */
export function buildClaudeViewExtras({ activeSource = CLAUDE_POOL_SOURCE_ID, baseQuotaWindow, qwMode, winStartMs, winEndMs, peerSteps, stepLists, claudeQuota, nowMs = Date.now() }) {
  const cw = resolveClaudeCycleWindow(qwMode, nowMs, claudeQuota);
  const sMs = Number.isFinite(winStartMs) ? winStartMs : cw.startMs;
  const eMs = Number.isFinite(winEndMs) ? winEndMs : cw.endMs;
  let active7dTokens = 0;
  let active5hTokens = 0;
  const w7 = resolveClaudeCycleWindow("7d", nowMs, claudeQuota);
  const w5 = resolveClaudeCycleWindow("5h", nowMs, claudeQuota);
  for (const s of peerSteps || []) {
    if (s.ts >= w7.startMs && s.ts < w7.endMs) active7dTokens += s.tok;
    if (s.ts >= w5.startMs && s.ts < w5.endMs) active5hTokens += s.tok;
  }
  const available7dCycles = buildClaudeAvailable7dCycles(peerSteps || [], nowMs, claudeQuota);
  const resetMs = claudeQuota?.earliestWeekResetAt ? Date.parse(claudeQuota.earliestWeekResetAt) : NaN;
  const quotaWindow = baseQuotaWindow
    ? {
        ...baseQuotaWindow,
        mode: qwMode || "7d",
        label: cw.label,
        windowStart: Number.isFinite(sMs) ? new Date(sMs).toISOString() : "",
        windowEnd: Number.isFinite(eMs) ? new Date(eMs).toISOString() : "",
        hasWindow: cw.hasWindow,
        isIdleReset: false,
        resetsInMs: Number.isFinite(resetMs) && resetMs > nowMs ? resetMs - nowMs : 0,
        active5hTokens,
        active5hResetsAt: claudeQuota?.earliestSessionResetAt || "",
        active7dTokens,
        active7dResetsAt: claudeQuota?.earliestWeekResetAt || "",
        available7dCycles,
      }
    : undefined;
  const cacheTtl = computeClaudePoolCacheTtl(stepLists);
  return {
    activeSource,
    ...(quotaWindow ? { quotaWindow } : {}),
    ...(claudeQuota ? { claudeQuota } : {}),
    ...(cacheTtl ? { cacheTtl } : {}),
  };
}
