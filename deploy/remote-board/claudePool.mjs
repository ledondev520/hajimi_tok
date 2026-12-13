/**
 * Input: 副机账本状态 peerState、可选步预索引函数 getConvIndex 与周期参数。
 * Output: 导出 CLAUDE_POOL_SOURCE_ID、CLAUDE_POOL_LABEL、isClaudeSourceId、isClaudePeerAcc、isClaudeOnlyPeer、normalizeClaudeAccountQuota、aggregateClaudePoolQuota、resolveClaudeCycleWindow、buildClaudeAvailable7dCycles、buildClaudePoolSummaryCard、computeClaudePoolCacheTtl 与 buildClaudeViewExtras。
 * Pos: 零外部依赖的独立 Claude 订阅池隔离、A+B 合并聚合、5h+7d 双窗口限额汇总与实测缓存 TTL 反推叶模块（deploy/remote-board/claudePool.mjs），彻底隔离于 Antigravity / Gemini 池。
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

/** 汇总所有独立 Claude 副机的 5h + 7d 双窗口限额状态（A + B 合并均值为总池余量，同时保留逐账号明细供底栏与悬浮查看） */
export function aggregateClaudePoolQuota(peerState, nowMs = Date.now()) {
  const peers = peerState?.peers && typeof peerState.peers === "object" ? Object.values(peerState.peers) : [];
  const byHost = new Map();
  for (const peer of peers) {
    if (!peer || !Array.isArray(peer.accounts)) continue;
    for (const acc of peer.accounts) {
      if (!isClaudePeerAcc(acc) || !acc.claudeQuota) continue;
      const norm = normalizeClaudeAccountQuota(acc.claudeQuota, peer, nowMs);
      if (!norm) continue;
      const prev = byHost.get(norm.host);
      const prevMs = prev ? Date.parse(prev.updatedAt) || 0 : -1;
      const curMs = Date.parse(norm.updatedAt) || 0;
      if (!prev || curMs >= prevMs) byHost.set(norm.host, norm);
    }
  }
  if (byHost.size === 0) return null;

  const accounts = [...byHost.values()].sort((a, b) => a.host.localeCompare(b.host));
  const avg = (vals) => (vals.length > 0 ? Math.round((vals.reduce((s, n) => s + n, 0) / vals.length) * 10) / 10 : null);
  const sRems = accounts.map((a) => a.sessionRemainingPct).filter((v) => v !== null);
  const wRems = accounts.map((a) => a.weekRemainingPct).filter((v) => v !== null);
  const sessionRemainingPct = avg(sRems);
  const weekRemainingPct = avg(wRems);
  const sessionUsedPct = sessionRemainingPct !== null ? clampPct(100 - sessionRemainingPct) : null;
  const weekUsedPct = weekRemainingPct !== null ? clampPct(100 - weekRemainingPct) : null;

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
    anyLimitHit: accounts.some((a) => Boolean(a.limitHit)),
    allLimitHit: accounts.length > 0 && accounts.every((a) => Boolean(a.limitHit)),
    ...(Number.isFinite(earliestSessionMs) ? { earliestSessionResetAt: new Date(earliestSessionMs).toISOString() } : {}),
    ...(Number.isFinite(earliestWeekMs) ? { earliestWeekResetAt: new Date(earliestWeekMs).toISOString() } : {}),
    updatedAt: latestUpdatedIso || new Date(nowMs).toISOString(),
    accounts,
  };
}

/** 计算独立 Claude 合并池的周期窗口边界（采用滑动 7d / 5h / 今日 / 显式 window，避免 A/B 独立重置时间错位截断数据） */
export function resolveClaudeCycleWindow(qwMode, nowMs = Date.now()) {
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
  if (mode === "5h") return { startMs: nowMs - FIVE_HOURS_MS, endMs: nowMs + 60_000, hasWindow: true, label: "近 5 小时" };
  if (mode === "prev-5h") return { startMs: nowMs - 2 * FIVE_HOURS_MS, endMs: nowMs - FIVE_HOURS_MS, hasWindow: true, label: "上 5 小时" };
  if (mode === "prev-7d") return { startMs: nowMs - 2 * SEVEN_DAYS_MS, endMs: nowMs - SEVEN_DAYS_MS, hasWindow: true, label: "上 7 天" };
  return { startMs: nowMs - SEVEN_DAYS_MS, endMs: nowMs + 60_000, hasWindow: true, label: "近 7 天" };
}

/** 为独立 Claude 合并池构造可选历史 7d 窗口下拉列表（近 7 天 + 有数据的历史 7 天桶） */
export function buildClaudeAvailable7dCycles(peerSteps, nowMs = Date.now()) {
  const rows = [];
  const minTs = peerSteps.length > 0 ? peerSteps[0].ts : nowMs - SEVEN_DAYS_MS;
  for (let i = 0; i < 6; i += 1) {
    const end = nowMs - i * SEVEN_DAYS_MS;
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

/** 构造独立 Claude 合并池的顶部 SourceSwitcher 卡片（尊重顶栏模型池筛选：选 Gemini 时流量归零供前端自动隐藏） */
export function buildClaudePoolSummaryCard(peerState, { qwMode = "7d", nowMs = Date.now(), claudeQuota = null, getConvIndex = fallbackConvIndex, matchesModel = null } = {}) {
  const peers = peerState?.peers && typeof peerState.peers === "object" ? Object.values(peerState.peers) : [];
  const claudeAccs = [];
  for (const peer of peers) {
    if (!peer || !Array.isArray(peer.accounts)) continue;
    for (const acc of peer.accounts) {
      if (isClaudePeerAcc(acc)) claudeAccs.push({ acc, peer });
    }
  }
  if (claudeAccs.length === 0) return null;

  const win = resolveClaudeCycleWindow(qwMode, nowMs);
  const todayKey = toBjDayKey(nowMs);
  const bestConvById = new Map();
  let latestSynced = "";
  for (const { acc, peer } of claudeAccs) {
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
  const resolvedQuota = claudeQuota ?? aggregateClaudePoolQuota(peerState, nowMs);
  return {
    id: CLAUDE_POOL_SOURCE_ID,
    label: CLAUDE_POOL_LABEL,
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
    ...(resolvedQuota ? { claudeQuota: resolvedQuota } : {}),
  };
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

/** 构造独立 Claude 池视图的周期窗口、缓存 TTL 与双窗限额扩展字段 */
export function buildClaudeViewExtras({ baseQuotaWindow, qwMode, winStartMs, winEndMs, peerSteps, stepLists, claudeQuota, nowMs = Date.now() }) {
  const cw = resolveClaudeCycleWindow(qwMode, nowMs);
  const sMs = Number.isFinite(winStartMs) ? winStartMs : cw.startMs;
  const eMs = Number.isFinite(winEndMs) ? winEndMs : cw.endMs;
  let active7dTokens = 0;
  let active5hTokens = 0;
  const cut7d = nowMs - SEVEN_DAYS_MS;
  const cut5h = nowMs - FIVE_HOURS_MS;
  for (const s of peerSteps || []) {
    if (s.ts >= cut7d && s.ts <= nowMs) active7dTokens += s.tok;
    if (s.ts >= cut5h && s.ts <= nowMs) active5hTokens += s.tok;
  }
  const available7dCycles = buildClaudeAvailable7dCycles(peerSteps || [], nowMs);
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
    activeSource: CLAUDE_POOL_SOURCE_ID,
    ...(quotaWindow ? { quotaWindow } : {}),
    ...(claudeQuota ? { claudeQuota } : {}),
    ...(cacheTtl ? { cacheTtl } : {}),
  };
}
