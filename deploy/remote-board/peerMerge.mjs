/**
 * Input: ./peerStore.mjs 副机存储层、主快照单视图对象与各副机上报的脱敏 PeerLedgerPayload 集合。
 * Output: 导出 buildEmptyPeerViewShell、mergePeerLedgersIntoSummary、mergePeerLedgersIntoSources，并透传导出 peerStore.mjs 的 sanitizePeerId、createPeerLedgerStore、handlePeerLedgerRoute 与 findPeerConversationDetail。
 * Pos: GCP Cloud Run 与自有 VPS 远程看板的跨机云端实时合并引擎（deploy/remote-board/peerMerge.mjs）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
export {
  sanitizePeerId,
  createPeerLedgerStore,
  handlePeerLedgerRoute,
  findPeerConversationDetail,
} from "./peerStore.mjs";

const BJ_OFFSET_MS = 8 * 3600_000;
const CLAUDE_TOKENS = ["claude", "anthropic", "opus", "sonnet", "haiku", "fable"];
const GEMINI_TOKENS = ["gemini", "neon", "hydrogen", "lithium", "pro", "flash"];

function isClaudeModel(name, id = "") {
  const hay = `${name || ""} ${id || ""}`.toLowerCase();
  return CLAUDE_TOKENS.some((t) => hay.includes(t));
}

function isGeminiModel(name, id = "") {
  const hay = `${name || ""} ${id || ""}`.toLowerCase();
  return !CLAUDE_TOKENS.some((t) => hay.includes(t)) && GEMINI_TOKENS.some((t) => hay.includes(t));
}

function matchesModelFilter(step, modelQuery) {
  const q = (modelQuery || "").trim().toLowerCase();
  if (!q) return true;
  if (q === "pool:claude") return isClaudeModel(step.modelName, step.modelId);
  if (q === "pool:gemini") return isGeminiModel(step.modelName, step.modelId);
  return `${step.modelName || ""} ${step.modelId || ""}`.toLowerCase().includes(q);
}

function toBjDayKey(ms) {
  const d = new Date(ms + BJ_OFFSET_MS);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function formatBjClock(iso) {
  const ms = Date.parse(iso || "");
  const bj = new Date((Number.isFinite(ms) ? ms : Date.now()) + BJ_OFFSET_MS);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(bj.getUTCHours())}:${p(bj.getUTCMinutes())}:${p(bj.getUTCSeconds())}`;
}

function buildAccountKeyIndex(sources = []) {
  const keyToSource = new Map();
  const sourceById = new Map();
  for (const s of sources || []) {
    if (!s || !s.id) continue;
    sourceById.set(s.id, s);
    if (typeof s.accountKey === "string" && s.accountKey.trim()) {
      keyToSource.set(s.accountKey.trim(), s);
    }
  }
  return { keyToSource, sourceById };
}

function resolveTargetSource(acc, peer, { keyToSource, sourceById }) {
  if (acc.accountKey && keyToSource.has(acc.accountKey)) return keyToSource.get(acc.accountKey);
  if (acc.targetSourceId && sourceById.has(acc.targetSourceId)) return sourceById.get(acc.targetSourceId);
  if (!acc.accountKey && acc.sourceId && sourceById.has(acc.sourceId)) return sourceById.get(acc.sourceId);
  return {
    id: `peer:${peer.peerId}:${acc.sourceId || "default"}`,
    label: acc.label ? `${acc.label} (${peer.label || peer.peerId})` : peer.label || peer.peerId,
    kind: "custom",
    accountKey: acc.accountKey || undefined,
    isSyntheticPeer: true,
  };
}

function projectPeerConv(conv, startMs, endMs, modelQuery) {
  const steps = Array.isArray(conv.steps) ? conv.steps : [];
  const kept = [];
  for (const s of steps) {
    const ts = Date.parse(s.timestamp || "");
    if (!Number.isFinite(ts)) continue;
    if (Number.isFinite(startMs) && ts < startMs) continue;
    if (Number.isFinite(endMs) && ts >= endMs) continue;
    if (!matchesModelFilter(s, modelQuery)) continue;
    kept.push({ ...s, _ts: ts });
  }
  if (kept.length === 0) return null;
  kept.sort((a, b) => a._ts - b._ts || (Number(a.callIndex) || 0) - (Number(b.callIndex) || 0));

  let inputTokens = 0, cacheReadTokens = 0, outputTokens = 0, thinkingTokens = 0, responseTokens = 0;
  let totalLatencyMs = 0, estimatedCostUsd = 0, cacheSavedUsd = 0, peakContextUsed = 0, contextLimit = 0;
  const modelTotals = new Map();
  for (const s of kept) {
    const inp = Number(s.inputTokens) || 0;
    const cr = Number(s.cacheReadTokens) || 0;
    const out = Number(s.outputTokens) || 0;
    const th = Number(s.thinkingTokens) || 0;
    const resp = Number(s.responseTokens) || (th > 0 ? Math.max(0, out - th) : out);
    inputTokens += inp; cacheReadTokens += cr; outputTokens += out; thinkingTokens += th; responseTokens += resp;
    totalLatencyMs += Number(s.latencyMs) || 0;
    estimatedCostUsd += Number(s.estimatedCostUsd) || 0;
    cacheSavedUsd += Number(s.cacheSavedUsd) || 0;
    if ((Number(s.contextUsed) || 0) > peakContextUsed) peakContextUsed = Number(s.contextUsed) || 0;
    if ((Number(s.contextLimit) || 0) > contextLimit) contextLimit = Number(s.contextLimit) || 0;
    const mn = s.modelName || conv.primaryModel || "Unknown Model";
    modelTotals.set(mn, (modelTotals.get(mn) || 0) + (Number(s.totalTokens) || inp + cr + out));
  }
  const totalTokens = inputTokens + cacheReadTokens + outputTokens;
  const promptSum = inputTokens + cacheReadTokens;
  const models = [...modelTotals.entries()].sort((a, b) => b[1] - a[1]).map(([m]) => m);
  const lastStep = kept[kept.length - 1];
  return {
    summary: {
      ...conv,
      _seq: undefined,
      _sig: undefined,
      steps: undefined,
      toolUsageCounts: undefined,
      firstPromptPreview: "",
      workspacePath: "",
      workspaceUri: "",
      models,
      primaryModel: models[0] || conv.primaryModel || "Unknown Model",
      callCount: kept.length,
      inputTokens, cacheReadTokens, outputTokens, thinkingTokens, responseTokens, totalTokens,
      cacheHitRate: promptSum > 0 ? cacheReadTokens / promptSum : 0,
      peakContextUsed,
      latestContextUsed: Number(lastStep?.contextUsed) || (Number(lastStep?.inputTokens) || 0) + (Number(lastStep?.cacheReadTokens) || 0),
      contextLimit: contextLimit || Number(conv.contextLimit) || 0,
      totalLatencyMs, estimatedCostUsd, cacheSavedUsd,
      lastModifiedAt: lastStep?.timestamp || conv.lastModifiedAt,
    },
    steps: kept,
  };
}

function pickFresherQuotaBadge(a, b) {
  if (!a) return b;
  if (!b) return a;
  const ta = Date.parse(a.updatedAt || "") || 0;
  const tb = Date.parse(b.updatedAt || "") || 0;
  return tb > ta ? b : a;
}

/** 将全部副机中尚未合入主快照的增量实时直合到单个视图（按 conversationId 严格去重，零双算） */
export function mergePeerLedgersIntoSummary(baseView, peerState, opts = {}) {
  const peers = peerState?.peers ? Object.values(peerState.peers) : [];
  if (!baseView || peers.length === 0) return baseView;

  const sourceParam = (opts.sourceParam || "all").trim() || "all";
  const modelQuery = (opts.model || "").trim();
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const todayKey = toBjDayKey(nowMs);
  const baseSources = Array.isArray(baseView.sources) ? baseView.sources : [];
  const keyIdx = buildAccountKeyIndex(baseSources);

  const qwMode = String(baseView.quotaWindow?.mode || "all").trim();
  let winStartMs = baseView.quotaWindow?.windowStart ? Date.parse(baseView.quotaWindow.windowStart) : NaN;
  let winEndMs = baseView.quotaWindow?.windowEnd ? Date.parse(baseView.quotaWindow.windowEnd) : NaN;
  let skipPeerSteps = false;
  let usedIdleFallbackWindow = false;
  if (baseView.quotaWindow && qwMode !== "all" && !Number.isFinite(winStartMs) && !Number.isFinite(winEndMs)) {
    if (qwMode === "7d") {
      winStartMs = nowMs - 7 * 86_400_000;
      winEndMs = nowMs;
      usedIdleFallbackWindow = true;
    } else {
      skipPeerSteps = true;
    }
  }

  const baseStepKeysByConv = new Map();
  for (const n of baseView.callTimeline || []) {
    if (!n || !n.conversationId) continue;
    let set = baseStepKeysByConv.get(n.conversationId);
    if (!set) { set = new Set(); baseStepKeysByConv.set(n.conversationId, set); }
    set.add(`${Number(n.callIndex) || 0}|${n.timestamp || ""}`);
  }

  const existingById = new Map((baseView.conversations || []).map((c) => [c.conversationId, c]));
  const additions = []; // { target, prev, projected, deltaSteps, isNew }
  let mergedLiveQuota = baseView.liveQuota ? { ...baseView.liveQuota } : undefined;
  let hasLiveQuotaUpdates = false;
  const peerQuotaBySource = new Map();
  let latestPeerSync = "";

  for (const peer of peers) {
    if (!peer || !Array.isArray(peer.accounts)) continue;
    if (peer.syncedAt && peer.syncedAt > latestPeerSync) latestPeerSync = peer.syncedAt;
    for (const acc of peer.accounts) {
      if (!acc || !Array.isArray(acc.conversations)) continue;
      const target = resolveTargetSource(acc, peer, keyIdx);
      if (sourceParam !== "all" && target.id !== sourceParam) continue;

      if (acc.weeklyQuota) {
        const curQ = peerQuotaBySource.get(target.id) || {};
        peerQuotaBySource.set(target.id, {
          ...(curQ.gemini || acc.weeklyQuota.gemini ? { gemini: pickFresherQuotaBadge(curQ.gemini, acc.weeklyQuota.gemini) } : {}),
          ...(curQ.claude || acc.weeklyQuota.claude ? { claude: pickFresherQuotaBadge(curQ.claude, acc.weeklyQuota.claude) } : {}),
        });
      }
      if (acc.liveQuota && (sourceParam !== "all" || baseSources.length <= 1)) {
        if (!mergedLiveQuota) mergedLiveQuota = {};
        for (const [pk, lq] of Object.entries(acc.liveQuota)) {
          mergedLiveQuota[pk] = pickFresherQuotaBadge(mergedLiveQuota[pk], lq);
          hasLiveQuotaUpdates = true;
        }
      }

      if (skipPeerSteps) continue;
      for (const rawConv of acc.conversations) {
        if (!rawConv || !rawConv.conversationId) continue;
        const proj = projectPeerConv(rawConv, winStartMs, winEndMs, modelQuery);
        if (!proj) continue;
        const prev = existingById.get(rawConv.conversationId);
        if (prev && (prev.callCount || 0) >= proj.summary.callCount && (prev.totalTokens || 0) >= proj.summary.totalTokens) {
          continue; // 主快照已含相同或更新版本，跳过防双算
        }
        let deltaSteps = proj.steps;
        let seenKeys = baseStepKeysByConv.get(rawConv.conversationId);
        if (prev) {
          if (seenKeys && seenKeys.size > 0) {
            deltaSteps = proj.steps.filter((s) => !seenKeys.has(`${Number(s.callIndex) || 0}|${s.timestamp || ""}`));
          } else {
            const prevCalls = Number(prev.callCount) || 0;
            const prevLastMs = Date.parse(prev.lastModifiedAt || "") || 0;
            deltaSteps = proj.steps.filter((s, idx) => idx >= prevCalls || s._ts > prevLastMs);
          }
          if (deltaSteps.length === 0) continue;
        }
        if (!seenKeys) { seenKeys = new Set(); baseStepKeysByConv.set(rawConv.conversationId, seenKeys); }
        for (const s of deltaSteps) seenKeys.add(`${Number(s.callIndex) || 0}|${s.timestamp || ""}`);
        const taggedSummary = {
          ...proj.summary,
          sourceId: target.id,
          sourceLabel: target.label,
        };
        existingById.set(rawConv.conversationId, taggedSummary);
        additions.push({ target, prev, projected: taggedSummary, deltaSteps, isNew: !prev });
      }
    }
  }

  const hasQuotaUpdates = peerQuotaBySource.size > 0 || hasLiveQuotaUpdates;
  if (additions.length === 0 && !hasQuotaUpdates) return baseView;

  // 1. 合并 conversations、totals、byModel、byWorkspace、dailyTrend、callTimeline 与 sources
  const totals = { ...(baseView.totals || {}) };
  const byModelMap = new Map((baseView.byModel || []).map((m) => [m.modelName, { ...m }]));
  const byWsMap = new Map((baseView.byWorkspace || []).map((w) => [w.workspaceName, { ...w }]));
  const dayMap = new Map((baseView.dailyTrend || []).map((b) => [b.bucketKey, { ...b, models: (b.models || []).map((x) => ({ ...x })) }]));
  const sourcesMap = new Map(baseSources.map((s) => [s.id, { ...s }]));
  const convMap = new Map((baseView.conversations || []).map((c) => [c.conversationId, c]));
  const availWs = new Set(baseView.availableWorkspaces || []);
  const availModels = new Set(baseView.availableModels || []);
  const extraTimeline = [];

  for (const [sid, wq] of peerQuotaBySource.entries()) {
    const existingSrc = sourcesMap.get(sid);
    if (existingSrc) {
      const mergedWq = {
        ...(existingSrc.weeklyQuota?.gemini || wq.gemini ? { gemini: pickFresherQuotaBadge(existingSrc.weeklyQuota?.gemini, wq.gemini) } : {}),
        ...(existingSrc.weeklyQuota?.claude || wq.claude ? { claude: pickFresherQuotaBadge(existingSrc.weeklyQuota?.claude, wq.claude) } : {}),
      };
      sourcesMap.set(sid, { ...existingSrc, weeklyQuota: mergedWq });
    }
  }

  for (const { target, prev, projected, deltaSteps, isNew } of additions) {
    convMap.set(projected.conversationId, projected);
    if (projected.workspaceName) availWs.add(projected.workspaceName);
    for (const mn of projected.models || []) availModels.add(mn);

    if (isNew) {
      totals.conversationCount = (totals.conversationCount || 0) + 1;
      if (projected.parentConversationId) totals.subagentCount = (totals.subagentCount || 0) + 1;
    }

    let dCalls = 0, dInp = 0, dCr = 0, dOut = 0, dTh = 0, dResp = 0, dTot = 0, dCost = 0, dSaved = 0;
    let dTodayTok = 0, dTodayCost = 0;
    const prevModels = new Set(isNew ? [] : Array.isArray(prev?.models) ? prev.models : prev?.primaryModel ? [prev.primaryModel] : []);
    const seenModels = new Set();

    for (const s of deltaSteps) {
      const inp = Number(s.inputTokens) || 0;
      const cr = Number(s.cacheReadTokens) || 0;
      const out = Number(s.outputTokens) || 0;
      const th = Number(s.thinkingTokens) || 0;
      const resp = Number(s.responseTokens) || (th > 0 ? Math.max(0, out - th) : out);
      const tot = Number(s.totalTokens) || inp + cr + out;
      const cost = Number(s.estimatedCostUsd) || 0;
      const saved = Number(s.cacheSavedUsd) || 0;
      const mn = s.modelName || projected.primaryModel || "Unknown Model";
      const dayKey = toBjDayKey(s._ts);

      dCalls += 1; dInp += inp; dCr += cr; dOut += out; dTh += th; dResp += resp; dTot += tot; dCost += cost; dSaved += saved;
      if (dayKey === todayKey) { dTodayTok += tot; dTodayCost += cost; }

      // byModel
      let mb = byModelMap.get(mn);
      if (!mb) {
        mb = {
          modelName: mn, modelId: s.modelId || mn, conversationCount: 0, callCount: 0,
          inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, thinkingTokens: 0, responseTokens: 0, totalTokens: 0,
          cacheHitRate: 0, avgLatencyMs: 0, avgOutputTps: 0, avgStreamingTps: 0,
          estimatedCostUsd: 0, cacheSavedUsd: 0, shareOfTotalTokens: 0,
        };
        byModelMap.set(mn, mb);
      }
      if (!prevModels.has(mn) && !seenModels.has(mn)) { mb.conversationCount += 1; seenModels.add(mn); }
      mb.callCount += 1; mb.inputTokens += inp; mb.cacheReadTokens += cr; mb.outputTokens += out;
      mb.thinkingTokens += th; mb.responseTokens += resp; mb.totalTokens += tot;
      mb.estimatedCostUsd += cost; mb.cacheSavedUsd += saved;

      // dailyTrend
      let db = dayMap.get(dayKey);
      if (!db) {
        db = {
          bucketKey: dayKey, label: dayKey.slice(5), callCount: 0,
          inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, thinkingTokens: 0, totalTokens: 0,
          estimatedCostUsd: 0, models: [],
        };
        dayMap.set(dayKey, db);
      }
      db.callCount += 1; db.inputTokens += inp; db.cacheReadTokens += cr; db.outputTokens += out;
      db.thinkingTokens += th; db.totalTokens += tot; db.estimatedCostUsd += cost;
      let dm = db.models.find((x) => x.modelName === mn);
      if (!dm) {
        dm = { modelName: mn, modelId: s.modelId || mn, callCount: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostUsd: 0 };
        db.models.push(dm);
      }
      dm.callCount += 1; dm.inputTokens += inp; dm.cacheReadTokens += cr; dm.outputTokens += out; dm.totalTokens += tot; dm.estimatedCostUsd += cost;

      extraTimeline.push({
        seq: 0,
        conversationId: projected.conversationId,
        conversationTitle: projected.title,
        rootConversationId: projected.parentConversationId || projected.conversationId,
        rootConversationTitle: projected.title,
        callIndex: Number(s.callIndex) || 0,
        timestamp: s.timestamp,
        modelName: mn,
        inputTokens: inp, cacheReadTokens: cr, outputTokens: out, totalTokens: tot,
        cumulativeTokens: 0, modelCumulativeTokens: 0,
        latencyMs: Number(s.latencyMs) || 0, ttftMs: Number(s.ttftMs) || 0, outputTps: 0,
        estimatedCostUsd: cost,
      });
    }

    totals.callCount = (totals.callCount || 0) + dCalls;
    totals.inputTokens = (totals.inputTokens || 0) + dInp;
    totals.cacheReadTokens = (totals.cacheReadTokens || 0) + dCr;
    totals.outputTokens = (totals.outputTokens || 0) + dOut;
    totals.thinkingTokens = (totals.thinkingTokens || 0) + dTh;
    totals.responseTokens = (totals.responseTokens || 0) + dResp;
    totals.totalTokens = (totals.totalTokens || 0) + dTot;
    totals.estimatedCostUsd = (totals.estimatedCostUsd || 0) + dCost;
    totals.cacheSavedUsd = (totals.cacheSavedUsd || 0) + dSaved;
    totals.todayTotalTokens = (totals.todayTotalTokens || 0) + dTodayTok;
    totals.todayEstimatedCostUsd = (totals.todayEstimatedCostUsd || 0) + dTodayCost;

    // byWorkspace
    const wsName = projected.workspaceName || "未归类";
    const prevWsName = !isNew && prev ? (prev.workspaceName || "未归类") : null;
    let wb = byWsMap.get(wsName);
    if (!wb) {
      wb = {
        workspaceName: wsName, workspacePath: "", conversationCount: 0, subagentCount: 0, callCount: 0,
        inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, totalTokens: 0, cacheHitRate: 0,
        estimatedCostUsd: 0, lastActiveAt: projected.lastModifiedAt || "", shareOfTotalTokens: 0,
      };
      byWsMap.set(wsName, wb);
    }
    if (isNew || prevWsName !== wsName) {
      wb.conversationCount += 1;
      if (projected.parentConversationId) wb.subagentCount += 1;
    }
    wb.callCount += dCalls; wb.inputTokens += dInp; wb.cacheReadTokens += dCr; wb.outputTokens += dOut;
    wb.totalTokens += dTot; wb.estimatedCostUsd += dCost;
    if ((projected.lastModifiedAt || "") > (wb.lastActiveAt || "")) wb.lastActiveAt = projected.lastModifiedAt;

    // sources card
    let srcCard = sourcesMap.get(target.id);
    if (!srcCard) {
      srcCard = {
        id: target.id, label: target.label, kind: target.kind || "custom", dataDir: "", exists: true,
        conversationCount: 0, callCount: 0, totalTokens: 0, todayTotalTokens: 0, todayEstimatedCostUsd: 0,
        estimatedCostUsd: 0, cacheHitRate: 0, lastActiveAt: "",
        ...(target.accountKey ? { accountKey: target.accountKey } : {}),
        ...(peerQuotaBySource.get(target.id) ? { weeklyQuota: peerQuotaBySource.get(target.id) } : {}),
      };
      sourcesMap.set(target.id, srcCard);
    }
    if (isNew) srcCard.conversationCount = (srcCard.conversationCount || 0) + 1;
    srcCard.callCount = (srcCard.callCount || 0) + dCalls;
    srcCard.totalTokens = (srcCard.totalTokens || 0) + dTot;
    srcCard.todayTotalTokens = (srcCard.todayTotalTokens || 0) + dTodayTok;
    srcCard.todayEstimatedCostUsd = (srcCard.todayEstimatedCostUsd || 0) + dTodayCost;
    srcCard.estimatedCostUsd = (srcCard.estimatedCostUsd || 0) + dCost;
    if ((projected.lastModifiedAt || "") > (srcCard.lastActiveAt || "")) srcCard.lastActiveAt = projected.lastModifiedAt;
  }

  const grandPrompt = (totals.inputTokens || 0) + (totals.cacheReadTokens || 0);
  totals.cacheHitRate = grandPrompt > 0 ? (totals.cacheReadTokens || 0) / grandPrompt : 0;
  const grandTotal = totals.totalTokens || 0;

  const byModel = [...byModelMap.values()]
    .map((m) => {
      const p = m.inputTokens + m.cacheReadTokens;
      return { ...m, cacheHitRate: p > 0 ? m.cacheReadTokens / p : 0, shareOfTotalTokens: grandTotal > 0 ? m.totalTokens / grandTotal : 0 };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens);

  const byWorkspace = [...byWsMap.values()]
    .map((w) => {
      const p = w.inputTokens + w.cacheReadTokens;
      return { ...w, cacheHitRate: p > 0 ? w.cacheReadTokens / p : 0, shareOfTotalTokens: grandTotal > 0 ? w.totalTokens / grandTotal : 0 };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens);

  const dailyTrend = [...dayMap.values()]
    .map((b) => ({ ...b, models: b.models.sort((a, c) => c.estimatedCostUsd - a.estimatedCostUsd) }))
    .sort((a, b) => a.bucketKey.localeCompare(b.bucketKey));

  const conversations = [...convMap.values()].sort((a, b) => (b.lastModifiedAt || "").localeCompare(a.lastModifiedAt || ""));

  let callTimeline = baseView.callTimeline || [];
  if (extraTimeline.length > 0) {
    const mergedTl = [...callTimeline, ...extraTimeline].sort((a, b) => (a.timestamp || "").localeCompare(b.timestamp || ""));
    let cum = 0;
    const perModel = new Map();
    callTimeline = mergedTl.map((n, i) => {
      const t = Number(n.totalTokens) || 0;
      cum += t;
      const mc = (perModel.get(n.modelName) || 0) + t;
      perModel.set(n.modelName, mc);
      return { ...n, seq: i + 1, cumulativeTokens: cum, modelCumulativeTokens: mc };
    });
  }

  const sources = [...sourcesMap.values()].sort((a, b) => (b.estimatedCostUsd || 0) - (a.estimatedCostUsd || 0) || (b.totalTokens || 0) - (a.totalTokens || 0));
  const peerSuffix = latestPeerSync ? ` · +${peers.length}台副机 (${formatBjClock(latestPeerSync)})` : ` · +${peers.length}台副机`;
  const nextHealth = baseView.health
    ? { ...baseView.health, dataDir: `${baseView.health.dataDir || "云端直合镜像"}${peerSuffix}` }
    : baseView.health;

  const nextQuotaWindow = usedIdleFallbackWindow && additions.length > 0 && baseView.quotaWindow
    ? { ...baseView.quotaWindow, isIdleReset: false }
    : baseView.quotaWindow;

  return {
    ...baseView,
    ...(nextQuotaWindow !== baseView.quotaWindow ? { quotaWindow: nextQuotaWindow } : {}),
    health: nextHealth,
    totals,
    byModel,
    byWorkspace,
    dailyTrend,
    conversations,
    callTimeline,
    availableWorkspaces: [...availWs].sort(),
    availableModels: [...availModels].sort(),
    sources,
    ...(mergedLiveQuota ? { liveQuota: mergedLiveQuota } : {}),
  };
}

/** 为副机独有账号构造空视图壳，保留主视图周期边界与全量账号卡片列表 */
export function buildEmptyPeerViewShell(templateView, allSources, syncLabel) {
  const out = {
    ...templateView,
    health: { ...(templateView?.health || {}), dataDir: syncLabel },
    ...(templateView?.quotaWindow
      ? { quotaWindow: { ...templateView.quotaWindow, active5hTokens: 0, active7dTokens: 0 } }
      : {}),
    totals: {
      conversationCount: 0, subagentCount: 0, callCount: 0,
      inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, thinkingTokens: 0, responseTokens: 0, totalTokens: 0,
      cacheHitRate: 0, avgLatencyMs: 0, avgTtftMs: 0, avgOutputTps: 0, avgStreamingTps: 0,
      estimatedCostUsd: 0, cacheSavedUsd: 0, todayTotalTokens: 0, todayEstimatedCostUsd: 0,
    },
    callTimeline: [], dailyTrend: [], byModel: [], byWorkspace: [], conversations: [],
    availableWorkspaces: [], availableModels: [],
    sources: allSources || [],
  };
  delete out.liveQuota;
  return out;
}

/** 合并副机账号状态到 /api/sources 列表（补充独有账号卡片并择新合并 weeklyQuota） */
export function mergePeerLedgersIntoSources(baseSources, peerState) {
  const peers = peerState?.peers ? Object.values(peerState.peers) : [];
  if (peers.length === 0) return baseSources || [];
  const list = (baseSources || []).map((s) => ({ ...s }));
  const keyIdx = buildAccountKeyIndex(list);
  const byId = new Map(list.map((s) => [s.id, s]));
  for (const peer of peers) {
    for (const acc of peer?.accounts || []) {
      const target = resolveTargetSource(acc, peer, keyIdx);
      let card = byId.get(target.id);
      if (!card) {
        const totalTokens = (acc.conversations || []).reduce((a, c) => a + (Number(c.totalTokens) || 0), 0);
        const estimatedCostUsd = (acc.conversations || []).reduce((a, c) => a + (Number(c.estimatedCostUsd) || 0), 0);
        const callCount = (acc.conversations || []).reduce((a, c) => a + (Number(c.callCount) || 0), 0);
        card = {
          id: target.id, label: target.label, kind: target.kind || "custom", dataDir: "", exists: true,
          conversationCount: (acc.conversations || []).length, callCount, totalTokens,
          todayTotalTokens: 0, todayEstimatedCostUsd: 0, estimatedCostUsd, cacheHitRate: 0, lastActiveAt: peer.syncedAt || "",
          ...(target.accountKey ? { accountKey: target.accountKey } : {}),
        };
        byId.set(target.id, card);
      }
      if (acc.weeklyQuota) {
        card.weeklyQuota = {
          ...(card.weeklyQuota?.gemini || acc.weeklyQuota.gemini ? { gemini: pickFresherQuotaBadge(card.weeklyQuota?.gemini, acc.weeklyQuota.gemini) } : {}),
          ...(card.weeklyQuota?.claude || acc.weeklyQuota.claude ? { claude: pickFresherQuotaBadge(card.weeklyQuota?.claude, acc.weeklyQuota.claude) } : {}),
        };
      }
    }
  }
  return [...byId.values()].sort((a, b) => (b.estimatedCostUsd || 0) - (a.estimatedCostUsd || 0) || (b.totalTokens || 0) - (a.totalTokens || 0));
}
