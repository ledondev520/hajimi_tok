/**
 * Input: ./snapshotOps.mjs 的 getPeerConvIndex、./claudePool.mjs 的 buildClaudeAccountSummaryCards/isClaudeSourceId 与 ./modelPools.mjs 的 matchesModelQuery，以及远程快照视图对象与副机账本状态。
 * Output: 导出 buildLocalScopedView（云端 ?peer=local 本机独立视角裁剪，无损保留大账期 dailyTrend/byModel）、attachClaudeSourceCards（单设备视角保留独立 Claude 账号卡片）与 computeHostDeviceSummary（提取本机在窗消耗供多机设备栏展示）。
 * Pos: 远程只读镜像的本机单设备视角裁剪与宿主消耗汇总叶模块（deploy/remote-board/localPeerScope.mjs）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { getPeerConvIndex } from "./snapshotOps.mjs";
import { buildClaudeAccountSummaryCards, isClaudeSourceId } from "./claudePool.mjs";
import { matchesModelQuery } from "./modelPools.mjs";

const BJ_OFFSET_MS = 8 * 3_600_000;
const roundUsd = (v) => Math.round(Math.max(0, Number(v) || 0) * 10000) / 10000;

function toBjDayKey(ms) {
  const d = new Date(ms + BJ_OFFSET_MS);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

function resolvePeerStepsByConvId(peerState, removedIdSet, opts = {}) {
  const out = new Map();
  if (!peerState?.peers || removedIdSet.size === 0) return out;
  const modelQuery = String(opts.model || "").trim();
  const baseStartMs = opts.windowStart ? Date.parse(opts.windowStart) : NaN;
  const baseEndMs = opts.windowEnd ? Date.parse(opts.windowEnd) : NaN;
  const sourceWindows = opts.sourceWindows || {};
  const convSourceMap = opts.convSourceMap || new Map();

  for (const peer of Object.values(peerState.peers)) {
    for (const acc of peer?.accounts || []) {
      for (const conv of acc?.conversations || []) {
        if (!conv?.conversationId || !removedIdSet.has(conv.conversationId)) continue;
        const idx = getPeerConvIndex(conv);
        if (idx.steps.length === 0) continue;
        const srcId = convSourceMap.get(conv.conversationId) || "";
        const sw = srcId ? sourceWindows[srcId] : null;
        const sMs = sw && Number.isFinite(sw.startMs) ? sw.startMs : baseStartMs;
        const eMs = sw && Number.isFinite(sw.endMs) ? sw.endMs : baseEndMs;
        const matched = [];
        for (const st of idx.steps) {
          if (Number.isFinite(sMs) && st._ts < sMs) continue;
          if (Number.isFinite(eMs) && st._ts >= eMs) continue;
          if (!matchesModelQuery(st.modelName || conv.primaryModel || "", st.modelId || "", modelQuery)) continue;
          matched.push(st);
        }
        const prev = out.get(conv.conversationId);
        if (!prev || matched.length > prev.length) out.set(conv.conversationId, matched);
      }
    }
  }
  return out;
}

/** 构造云端 ?peer=local 本机独立视角：剔除已混入主快照的副机会话并按步级精准回扣各维度聚合，避免受 callTimeline 截断失真 */
export function buildLocalScopedView(hydrated, peerState, opts = {}) {
  if (!hydrated || typeof hydrated !== "object") return hydrated;
  const allConvs = Array.isArray(hydrated.conversations) ? hydrated.conversations : [];
  const removedConvs = allConvs.filter((c) => Boolean(c?.peerId));

  // 若主快照视图内本就不含副机会话，直接剥离冗余多机字段与整池配额，100% 无损返回
  if (removedConvs.length === 0) {
    const nextTotals = { ...(hydrated.totals || {}) };
    delete nextTotals.localTotalTokens;
    delete nextTotals.peerTotalTokens;
    delete nextTotals.localEstimatedCostUsd;
    delete nextTotals.peerEstimatedCostUsd;
    const out = { ...hydrated, totals: nextTotals };
    delete out.liveQuota;
    delete out.prevCycleComparison;
    return out;
  }

  const localConvs = allConvs.filter((c) => !c?.peerId);
  const removedIdSet = new Set(removedConvs.map((c) => c.conversationId));
  const convSourceMap = new Map(removedConvs.map((c) => [c.conversationId, c.sourceId || ""]));
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const todayKey = toBjDayKey(nowMs);
  const timeline = Array.isArray(hydrated.callTimeline) ? hydrated.callTimeline : [];
  const keptTimeline = timeline.filter((n) => !removedIdSet.has(n.conversationId));

  const peerStepsMap = resolvePeerStepsByConvId(peerState, removedIdSet, {
    model: opts.model,
    windowStart: hydrated.quotaWindow?.windowStart,
    windowEnd: hydrated.quotaWindow?.windowEnd,
    sourceWindows: opts.sourceWindows,
    convSourceMap,
  });
  const tlStepsByConv = new Map();
  for (const n of timeline) {
    if (!removedIdSet.has(n.conversationId)) continue;
    let list = tlStepsByConv.get(n.conversationId);
    if (!list) {
      list = [];
      tlStepsByConv.set(n.conversationId, list);
    }
    const ts = Date.parse(n.timestamp || "");
    list.push({ ...n, _ts: Number.isFinite(ts) ? ts : NaN });
  }

  const totals = { ...(hydrated.totals || {}) };
  const byModelMap = new Map((hydrated.byModel || []).map((m) => [m.modelName, { ...m }]));
  const byWsMap = new Map((hydrated.byWorkspace || []).map((w) => [w.workspaceName, { ...w }]));
  const dayMap = new Map(
    (hydrated.dailyTrend || []).map((b) => [b.bucketKey, { ...b, models: (b.models || []).map((x) => ({ ...x })) }])
  );

  let subCalls = 0, subIn = 0, subCr = 0, subOut = 0, subTh = 0, subResp = 0, subTot = 0, subCost = 0, subSaved = 0;
  let subTodayTok = 0, subTodayCost = 0, subSubagents = 0;

  const deductStep = (s, fallbackModel) => {
    const inp = Number(s.inputTokens) || 0;
    const cr = Number(s.cacheReadTokens) || 0;
    const out = Number(s.outputTokens) || 0;
    const th = Number(s.thinkingTokens) || 0;
    const resp = Number(s.responseTokens) || (th > 0 ? Math.max(0, out - th) : out);
    const tot = Number(s.totalTokens) || inp + cr + out;
    const cost = Number(s.estimatedCostUsd) || 0;
    const saved = Number(s.cacheSavedUsd) || 0;
    const mn = s.modelName || fallbackModel || "";
    const mb = mn ? byModelMap.get(mn) : null;
    if (mb) {
      mb.callCount = Math.max(0, (mb.callCount || 0) - 1);
      mb.inputTokens = Math.max(0, (mb.inputTokens || 0) - inp);
      mb.cacheReadTokens = Math.max(0, (mb.cacheReadTokens || 0) - cr);
      mb.outputTokens = Math.max(0, (mb.outputTokens || 0) - out);
      mb.thinkingTokens = Math.max(0, (mb.thinkingTokens || 0) - th);
      mb.responseTokens = Math.max(0, (mb.responseTokens || 0) - resp);
      mb.totalTokens = Math.max(0, (mb.totalTokens || 0) - tot);
      mb.estimatedCostUsd = Math.max(0, (mb.estimatedCostUsd || 0) - cost);
      mb.cacheSavedUsd = Math.max(0, (mb.cacheSavedUsd || 0) - saved);
    }
    const ts = Number.isFinite(s._ts) ? s._ts : Date.parse(s.timestamp || "");
    if (Number.isFinite(ts)) {
      const dk = toBjDayKey(ts);
      if (dk === todayKey) {
        subTodayTok += tot;
        subTodayCost += cost;
      }
      const db = dayMap.get(dk);
      if (db) {
        db.callCount = Math.max(0, (db.callCount || 0) - 1);
        db.inputTokens = Math.max(0, (db.inputTokens || 0) - inp);
        db.cacheReadTokens = Math.max(0, (db.cacheReadTokens || 0) - cr);
        db.outputTokens = Math.max(0, (db.outputTokens || 0) - out);
        db.thinkingTokens = Math.max(0, (db.thinkingTokens || 0) - th);
        db.totalTokens = Math.max(0, (db.totalTokens || 0) - tot);
        db.estimatedCostUsd = Math.max(0, (db.estimatedCostUsd || 0) - cost);
        const dm = mn ? db.models.find((x) => x.modelName === mn) : null;
        if (dm) {
          dm.callCount = Math.max(0, (dm.callCount || 0) - 1);
          dm.inputTokens = Math.max(0, (dm.inputTokens || 0) - inp);
          dm.cacheReadTokens = Math.max(0, (dm.cacheReadTokens || 0) - cr);
          dm.outputTokens = Math.max(0, (dm.outputTokens || 0) - out);
          dm.totalTokens = Math.max(0, (dm.totalTokens || 0) - tot);
          dm.estimatedCostUsd = Math.max(0, (dm.estimatedCostUsd || 0) - cost);
        }
      }
    }
  };

  for (const rc of removedConvs) {
    const cCalls = Number(rc.callCount) || 0;
    const cIn = Number(rc.inputTokens) || 0;
    const cCr = Number(rc.cacheReadTokens) || 0;
    const cOut = Number(rc.outputTokens) || 0;
    const cTh = Number(rc.thinkingTokens) || 0;
    const cResp = Number(rc.responseTokens) || (cTh > 0 ? Math.max(0, cOut - cTh) : cOut);
    const cTot = Number(rc.totalTokens) || cIn + cCr + cOut;
    const cCost = Number(rc.estimatedCostUsd) || 0;
    const cSaved = Number(rc.cacheSavedUsd) || 0;
    if (rc.parentConversationId) subSubagents += 1;
    subCalls += cCalls; subIn += cIn; subCr += cCr; subOut += cOut; subTh += cTh; subResp += cResp;
    subTot += cTot; subCost += cCost; subSaved += cSaved;

    const wsName = rc.workspaceName || "未归类";
    const wb = byWsMap.get(wsName);
    if (wb) {
      wb.conversationCount = Math.max(0, (wb.conversationCount || 0) - 1);
      if (rc.parentConversationId) wb.subagentCount = Math.max(0, (wb.subagentCount || 0) - 1);
      wb.callCount = Math.max(0, (wb.callCount || 0) - cCalls);
      wb.inputTokens = Math.max(0, (wb.inputTokens || 0) - cIn);
      wb.cacheReadTokens = Math.max(0, (wb.cacheReadTokens || 0) - cCr);
      wb.outputTokens = Math.max(0, (wb.outputTokens || 0) - cOut);
      wb.totalTokens = Math.max(0, (wb.totalTokens || 0) - cTot);
      wb.estimatedCostUsd = Math.max(0, (wb.estimatedCostUsd || 0) - cCost);
      if (wb.conversationCount === 0 && wb.callCount === 0) byWsMap.delete(wsName);
    }

    const peerSteps = peerStepsMap.get(rc.conversationId);
    const tlSteps = tlStepsByConv.get(rc.conversationId);
    const steps =
      peerSteps && peerSteps.length >= cCalls && peerSteps.length > 0
        ? peerSteps
        : tlSteps && tlSteps.length >= cCalls && tlSteps.length > 0
          ? tlSteps
          : null;
    if (steps) {
      for (const st of steps) deductStep(st, rc.primaryModel);
    } else {
      const mb = rc.primaryModel ? byModelMap.get(rc.primaryModel) : null;
      if (mb) {
        mb.callCount = Math.max(0, (mb.callCount || 0) - cCalls);
        mb.inputTokens = Math.max(0, (mb.inputTokens || 0) - cIn);
        mb.cacheReadTokens = Math.max(0, (mb.cacheReadTokens || 0) - cCr);
        mb.outputTokens = Math.max(0, (mb.outputTokens || 0) - cOut);
        mb.totalTokens = Math.max(0, (mb.totalTokens || 0) - cTot);
        mb.estimatedCostUsd = Math.max(0, (mb.estimatedCostUsd || 0) - cCost);
        mb.cacheSavedUsd = Math.max(0, (mb.cacheSavedUsd || 0) - cSaved);
      }
      const lmMs = Date.parse(rc.lastModifiedAt || "");
      if (Number.isFinite(lmMs)) {
        const dk = toBjDayKey(lmMs);
        if (dk === todayKey) { subTodayTok += cTot; subTodayCost += cCost; }
        const db = dayMap.get(dk);
        if (db) {
          db.callCount = Math.max(0, (db.callCount || 0) - cCalls);
          db.inputTokens = Math.max(0, (db.inputTokens || 0) - cIn);
          db.cacheReadTokens = Math.max(0, (db.cacheReadTokens || 0) - cCr);
          db.outputTokens = Math.max(0, (db.outputTokens || 0) - cOut);
          db.thinkingTokens = Math.max(0, (db.thinkingTokens || 0) - cTh);
          db.totalTokens = Math.max(0, (db.totalTokens || 0) - cTot);
          db.estimatedCostUsd = Math.max(0, (db.estimatedCostUsd || 0) - cCost);
          const dm = rc.primaryModel ? db.models.find((x) => x.modelName === rc.primaryModel) : null;
          if (dm) {
            dm.callCount = Math.max(0, (dm.callCount || 0) - cCalls);
            dm.inputTokens = Math.max(0, (dm.inputTokens || 0) - cIn);
            dm.cacheReadTokens = Math.max(0, (dm.cacheReadTokens || 0) - cCr);
            dm.outputTokens = Math.max(0, (dm.outputTokens || 0) - cOut);
            dm.totalTokens = Math.max(0, (dm.totalTokens || 0) - cTot);
            dm.estimatedCostUsd = Math.max(0, (dm.estimatedCostUsd || 0) - cCost);
          }
        }
      }
    }
  }

  totals.conversationCount = localConvs.length;
  totals.subagentCount = Math.max(0, (totals.subagentCount || 0) - subSubagents);
  totals.callCount = Math.max(0, (totals.callCount || 0) - subCalls);
  totals.inputTokens = Math.max(0, (totals.inputTokens || 0) - subIn);
  totals.cacheReadTokens = Math.max(0, (totals.cacheReadTokens || 0) - subCr);
  totals.outputTokens = Math.max(0, (totals.outputTokens || 0) - subOut);
  totals.thinkingTokens = Math.max(0, (totals.thinkingTokens || 0) - subTh);
  totals.responseTokens = Math.max(0, (totals.responseTokens || 0) - subResp);
  totals.totalTokens = Math.max(0, (totals.totalTokens || 0) - subTot);
  totals.estimatedCostUsd = Math.max(0, (totals.estimatedCostUsd || 0) - subCost);
  totals.cacheSavedUsd = Math.max(0, (totals.cacheSavedUsd || 0) - subSaved);
  totals.todayTotalTokens = Math.max(0, (totals.todayTotalTokens || 0) - subTodayTok);
  totals.todayEstimatedCostUsd = Math.max(0, (totals.todayEstimatedCostUsd || 0) - subTodayCost);
  const promptSum = totals.inputTokens + totals.cacheReadTokens;
  totals.cacheHitRate = promptSum > 0 ? totals.cacheReadTokens / promptSum : 0;
  delete totals.localTotalTokens;
  delete totals.peerTotalTokens;
  delete totals.localEstimatedCostUsd;
  delete totals.peerEstimatedCostUsd;

  const grandTotal = totals.totalTokens || 0;
  const byModel = [...byModelMap.values()]
    .filter((m) => m.callCount > 0 || m.totalTokens > 0)
    .map((m) => {
      const p = m.inputTokens + m.cacheReadTokens;
      return { ...m, cacheHitRate: p > 0 ? m.cacheReadTokens / p : 0, shareOfTotalTokens: grandTotal > 0 ? m.totalTokens / grandTotal : 0 };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens);
  const byWorkspace = [...byWsMap.values()]
    .filter((w) => w.conversationCount > 0 || w.totalTokens > 0)
    .map((w) => {
      const p = w.inputTokens + w.cacheReadTokens;
      return { ...w, cacheHitRate: p > 0 ? w.cacheReadTokens / p : 0, shareOfTotalTokens: grandTotal > 0 ? w.totalTokens / grandTotal : 0 };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens);
  const dailyTrend = [...dayMap.values()]
    .map((b) => ({ ...b, models: b.models.filter((x) => x.callCount > 0 || x.totalTokens > 0).sort((a, c) => c.estimatedCostUsd - a.estimatedCostUsd) }))
    .filter((b) => b.callCount > 0 || b.totalTokens > 0)
    .sort((a, b) => a.bucketKey.localeCompare(b.bucketKey));

  const out = { ...hydrated, totals, byModel, byWorkspace, dailyTrend, conversations: localConvs, callTimeline: keptTimeline };
  delete out.liveQuota;
  delete out.prevCycleComparison;
  return out;
}

/** 从未按副机裁剪的主快照/合并视图提取本机（宿主主机）在窗汇总，供多机设备栏拆显「本机」消耗 */
export function computeHostDeviceSummary(baseView, peerStatuses = []) {
  if (!baseView || typeof baseView !== "object") return { conversationCount: 0, totalTokens: 0, estimatedCostUsd: 0 };
  const convs = Array.isArray(baseView.conversations) ? baseView.conversations : [];
  let count = 0;
  let totalTokens = 0;
  let estimatedCostUsd = 0;
  let hasPeerConv = false;
  for (const c of convs) {
    if (!c) continue;
    if (c.peerId) {
      hasPeerConv = true;
      continue;
    }
    const tok = Number(c.totalTokens) || 0;
    const calls = Number(c.callCount) || 0;
    if (tok <= 0 && calls <= 0) continue;
    count += 1;
    totalTokens += tok;
    estimatedCostUsd += Number(c.estimatedCostUsd) || 0;
  }
  if (count > 0) {
    return { conversationCount: count, totalTokens, estimatedCostUsd: roundUsd(estimatedCostUsd) };
  }
  // 兼容极简合成视图（conversations 为空但 totals 含本机消耗）
  const baseTot = baseView.totals || {};
  const peerCostSum = (peerStatuses || []).reduce((s, p) => s + (Number(p?.estimatedCostUsd) || 0), 0);
  const peerTokSum = (peerStatuses || []).reduce((s, p) => s + (Number(p?.totalTokens) || 0), 0);
  const localTok = Number.isFinite(Number(baseTot.localTotalTokens))
    ? Math.max(0, Number(baseTot.localTotalTokens))
    : !hasPeerConv
      ? Math.max(0, (Number(baseTot.totalTokens) || 0) - peerTokSum)
      : 0;
  const localCost = Number.isFinite(Number(baseTot.localEstimatedCostUsd))
    ? Math.max(0, Number(baseTot.localEstimatedCostUsd))
    : !hasPeerConv
      ? Math.max(0, (Number(baseTot.estimatedCostUsd) || 0) - peerCostSum)
      : 0;
  return {
    conversationCount: localTok > 0 ? Math.max(1, Number(baseTot.conversationCount) || 0) : 0,
    totalTokens: localTok,
    estimatedCostUsd: roundUsd(localCost),
  };
}

/** 在单设备视角（?peer=local 或 ?peer=<id>）下补齐独立 Claude 账号卡片，避免切换单机后顶栏切回全部/Claude 时独立账号消失 */
export function attachClaudeSourceCards(view, peerState, { qwMode = "7d", model = "", nowMs = Date.now() } = {}) {
  if (!view || !peerState?.peers) return view;
  const modelQuery = String(model || "").trim();
  const claudeCards = buildClaudeAccountSummaryCards(peerState, {
    qwMode,
    nowMs,
    getConvIndex: getPeerConvIndex,
    matchesModel: modelQuery ? (mn, mi) => matchesModelQuery(mn, mi, modelQuery) : null,
  });
  if (claudeCards.length === 0) return view;
  const baseSrcs = (Array.isArray(view.sources) ? view.sources : []).filter(
    (s) => s && s.kind !== "claude" && !isClaudeSourceId(s.id)
  );
  return { ...view, sources: [...baseSrcs, ...claudeCards] };
}
