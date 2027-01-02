/**
 * Input: ./peerStore.mjs 副机存储层、./claudePool.mjs 独立 Claude 池隔离引擎、主快照单视图对象与各副机上报的脱敏 PeerLedgerPayload 集合。
 * Output: 导出 buildEmptyPeerViewShell、mergePeerLedgersIntoSummary、mergePeerLedgersIntoSources，并透传导出 peerStore.mjs 的 sanitizePeerId、createPeerLedgerStore、handlePeerLedgerRoute 与 findPeerConversationDetail。
 * Pos: GCP Cloud Run 与自有 VPS 远程看板的跨机云端实时合并引擎（deploy/remote-board/peerMerge.mjs，严格隔离独立 Claude 订阅池与 Antigravity / Gemini 池）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { findUniquePreSubset, computePeerAnchoredWindow, computePeerPerPool5h, resolveLiveQuotaResetMs } from "./peerStore.mjs";
import { buildPeerCyclesAndActive, getPeerConvIndex } from "./snapshotOps.mjs";
import { isClaudeModel, isGeminiModel, matchesModelQuery } from "./modelPools.mjs";
import { aggregateClaudePoolQuota, buildClaudeAccountSummaryCards, buildClaudeViewExtras, isClaudePeerAcc, isClaudeSourceId, resolveClaudeAccountLabel, resolveClaudeAccountSourceId, resolveClaudeCycleWindow, resolveEffectiveClaudeSource } from "./claudePool.mjs";
export { sanitizePeerId, createPeerLedgerStore, handlePeerLedgerRoute, findPeerConversationDetail } from "./peerStore.mjs";
export { buildEmptyPeerViewShell } from "./snapshotOps.mjs";

const BJ_OFFSET_MS = 8 * 3600_000;
const FIVE_HOURS_MS = 5 * 3600_000;
const SEVEN_DAYS_MS = 7 * 86_400_000;

function matchesModelFilter(step, modelQuery) {
  return matchesModelQuery(step?.modelName || "", step?.modelId || "", modelQuery || "");
}

function toBjDayKey(ms) {
  const d = new Date(ms + BJ_OFFSET_MS);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

function formatBjClock(iso) {
  const ms = Date.parse(iso || "");
  const bj = new Date((Number.isFinite(ms) ? ms : Date.now()) + BJ_OFFSET_MS);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(bj.getUTCHours())}:${p(bj.getUTCMinutes())}:${p(bj.getUTCSeconds())}`;
}

const compareCanonicalSource = (a, b) => (a.id === b.id ? 0 : a.id === "native" ? -1 : b.id === "native" ? 1 : a.id.localeCompare(b.id));

function buildAccountKeyIndex(sources = []) {
  const keyToSource = new Map();
  const sourceById = new Map();
  for (const s of sources || []) {
    if (!s || !s.id) continue;
    sourceById.set(s.id, s);
    const ak = typeof s.accountKey === "string" ? s.accountKey.trim() : "";
    if (!ak) continue;
    const prev = keyToSource.get(ak);
    if (!prev || compareCanonicalSource(s, prev) < 0) {
      keyToSource.set(ak, s);
    }
  }
  return { keyToSource, sourceById };
}

function makePeerSourceCard(target, wq, init = {}) {
  return { id: target.id, label: target.label, kind: target.kind || "custom", dataDir: "", exists: true, conversationCount: 0, callCount: 0, totalTokens: 0, todayTotalTokens: 0, todayEstimatedCostUsd: 0, estimatedCostUsd: 0, cacheHitRate: 0, lastActiveAt: "", ...init, ...(target.accountKey ? { accountKey: target.accountKey } : {}), ...(wq ? { weeklyQuota: wq } : {}) };
}

const isPiPeerAcc = (acc) => acc?.kind === "pi" || String(acc?.sourceId || "").startsWith("pi:");

function resolveTargetSource(acc, peer, { keyToSource, sourceById }) {
  if (isClaudePeerAcc(acc)) return { id: resolveClaudeAccountSourceId(acc, peer), label: resolveClaudeAccountLabel(acc, peer), kind: "claude", isSyntheticPeer: true };
  if (isPiPeerAcc(acc)) {
    if (acc.sourceId && sourceById.has(acc.sourceId)) return sourceById.get(acc.sourceId);
    return { id: `peer:${peer.peerId}:${acc.sourceId || "pi:google-ai-ultra"}`, label: acc.label ? `${acc.label} (${peer.label || peer.peerId})` : peer.label || peer.peerId, kind: "pi", isSyntheticPeer: true };
  }
  const ak = typeof acc.accountKey === "string" ? acc.accountKey.trim() : "";
  if (ak) { if (keyToSource.has(ak)) return keyToSource.get(ak); }
  else { if (acc.targetSourceId && sourceById.has(acc.targetSourceId)) return sourceById.get(acc.targetSourceId); if (acc.sourceId && sourceById.has(acc.sourceId)) return sourceById.get(acc.sourceId); }
  return { id: `peer:${peer.peerId}:${acc.sourceId || "default"}`, label: acc.label ? `${acc.label} (${peer.label || peer.peerId})` : peer.label || peer.peerId, kind: "custom", accountKey: ak || undefined, isSyntheticPeer: true };
}

function projectPeerConv(conv, startMs, endMs, modelQuery) {
  const idx = getPeerConvIndex(conv);
  if (idx.steps.length === 0) return null;
  if (Number.isFinite(startMs) && idx.maxTs < startMs) return null;
  if (Number.isFinite(endMs) && idx.minTs >= endMs) return null;
  const kept = [];
  for (const s of idx.steps) {
    if (Number.isFinite(startMs) && s._ts < startMs) continue;
    if (Number.isFinite(endMs) && s._ts >= endMs) continue;
    if (!matchesModelFilter(s, modelQuery)) continue;
    kept.push(s);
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
      _seq: undefined, _sig: undefined, steps: undefined, toolUsageCounts: undefined,
      firstPromptPreview: "", workspacePath: "", workspaceUri: "",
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
      sourceUpdatedAt: conv.lastModifiedAt || lastStep?.timestamp || "",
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

function stepTotalTokens(s) {
  return Number(s.totalTokens) || (Number(s.inputTokens) || 0) + (Number(s.cacheReadTokens) || 0) + (Number(s.outputTokens) || 0);
}

// 用内容指纹而非位置 callIndex 匹配时间线步；有完整分项字段时一并纳入 input/cacheRead/cost 以识别同总量的重分修订
function stepFingerprint(s, fallbackModel = "", withDetail = false) {
  const mn = s.modelName || fallbackModel || "";
  const base = `${s.timestamp || ""}|${mn}|${stepTotalTokens(s)}|${Number(s.outputTokens) || 0}`;
  if (!withDetail) return base;
  return `${base}|${Number(s.inputTokens) || 0}|${Number(s.cacheReadTokens) || 0}|${(Number(s.estimatedCostUsd) || 0).toFixed(6)}`;
}

function clampWindowStartByKeepEndResets(startMs, endMs, resets, modelQuery) {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || !Array.isArray(resets) || resets.length === 0) return startMs;
  const q = String(modelQuery || "").trim().toLowerCase(), targetPool = q === "pool:gemini" ? "gemini" : q === "pool:claude" ? "claude" : "";
  let next = startMs;
  for (const r of resets) {
    if (!r?.keepCycleEnd || (targetPool && r.pool !== "all" && r.pool !== targetPool)) continue;
    const ts = Date.parse(r.timestamp || "");
    if (Number.isFinite(ts) && ts > next && ts < endMs) next = ts;
  }
  return next;
}

/** 将全部副机中尚未合入主快照的增量实时直合到单个视图（按 conversationId 严格去重，零双算） */
export function mergePeerLedgersIntoSummary(baseView, peerState, opts = {}) {
  const peers = peerState?.peers ? Object.values(peerState.peers) : [];
  if (!baseView || peers.length === 0) return baseView;

  const rawSourceParam = (opts.sourceParam || "all").trim() || "all";
  const sourceParam = resolveEffectiveClaudeSource(rawSourceParam, peerState);
  const isClaudeView = isClaudeSourceId(sourceParam);
  const modelQuery = (opts.model || "").trim();
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const todayKey = toBjDayKey(nowMs);
  const baseSources = Array.isArray(baseView.sources) ? baseView.sources : [];
  const keyIdx = buildAccountKeyIndex(baseSources);
  const qwMode = String(baseView.quotaWindow?.mode || "all").trim();
  const claudeQuota = isClaudeView ? aggregateClaudePoolQuota(peerState, nowMs, sourceParam, { getConvIndex: getPeerConvIndex }) : null;
  const claudeCards = buildClaudeAccountSummaryCards(peerState, { qwMode, nowMs, getConvIndex: getPeerConvIndex, matchesModel: modelQuery ? (mn, mi) => matchesModelQuery(mn, mi, modelQuery) : null });

  // 预扫描匹配副机的配额快照，以便在过滤步明细前就确定唯一权威 7d 窗口边界
  let mergedLiveQuota = baseView.liveQuota ? { ...baseView.liveQuota } : undefined;
  let hasLiveQuotaUpdates = false;
  const peerQuotaBySource = new Map();
  let latestPeerSync = "";
  let matchedPeerIds = new Set();
  const matchedAccounts = [];
  const otherSyntheticPeers = [];

  for (const peer of peers) {
    if (!peer || !Array.isArray(peer.accounts)) continue;
    for (const acc of peer.accounts) {
      if (!acc || !Array.isArray(acc.conversations)) continue;
      const claudeAcc = isClaudePeerAcc(acc);
      if (claudeAcc !== isClaudeView) continue; // 独立 Claude 池与 Antigravity / Gemini 池严格隔离，绝不互相混账
      matchedPeerIds.add(peer.peerId || "");
      if (peer.syncedAt && peer.syncedAt > latestPeerSync) latestPeerSync = peer.syncedAt;
      const target = resolveTargetSource(acc, peer, keyIdx);
      const piAcc = isPiPeerAcc(acc);
      if (!piAcc && !claudeAcc && acc.weeklyQuota) {
        const curQ = peerQuotaBySource.get(target.id) || {};
        peerQuotaBySource.set(target.id, {
          ...(curQ.gemini || acc.weeklyQuota.gemini ? { gemini: pickFresherQuotaBadge(curQ.gemini, acc.weeklyQuota.gemini) } : {}),
          ...(curQ.claude || acc.weeklyQuota.claude ? { claude: pickFresherQuotaBadge(curQ.claude, acc.weeklyQuota.claude) } : {}),
        });
      }
      if (sourceParam !== "all" && target.id !== sourceParam) {
        if (target.isSyntheticPeer && !claudeAcc) otherSyntheticPeers.push({ acc, target });
        continue;
      }
      matchedAccounts.push({ acc, target, peer });
      if (!piAcc && !claudeAcc && acc.liveQuota && (sourceParam !== "all" || baseSources.length <= 1)) {
        if (!mergedLiveQuota) mergedLiveQuota = {};
        for (const [pk, lq] of Object.entries(acc.liveQuota)) {
          mergedLiveQuota[pk] = pickFresherQuotaBadge(mergedLiveQuota[pk], lq);
          hasLiveQuotaUpdates = true;
        }
      }
    }
  }

  const isPeerOnlyShell = sourceParam.startsWith("peer:") || isClaudeView;
  let winStartMs = baseView.quotaWindow?.windowStart ? Date.parse(baseView.quotaWindow.windowStart) : NaN;
  let winEndMs = baseView.quotaWindow?.windowEnd ? Date.parse(baseView.quotaWindow.windowEnd) : NaN;
  const active5hResetParsed = baseView.quotaWindow?.active5hResetsAt ? Date.parse(baseView.quotaWindow.active5hResetsAt) : NaN;
  const hasBase5h = Number.isFinite(active5hResetParsed) && active5hResetParsed > nowMs;
  const peerStepsForModel = [];
  if (isPeerOnlyShell || (Boolean(baseView.quotaWindow) && qwMode !== "all" && !Number.isFinite(winStartMs) && !Number.isFinite(winEndMs)) || !hasBase5h) {
    for (const { acc } of matchedAccounts) {
      for (const c of acc.conversations || []) {
        for (const s of getPeerConvIndex(c).steps) {
          const mn = s.modelName || c?.primaryModel || "", mi = s.modelId || "";
          if (!matchesModelFilter({ modelName: mn, modelId: mi }, modelQuery)) continue;
          if (s._ts > 0 && s._ts <= nowMs) {
            peerStepsForModel.push({ ts: s._ts, tok: stepTotalTokens(s), cost: Number(s.estimatedCostUsd) || 0, pool: isClaudeModel(mn, mi) ? "claude" : isGeminiModel(mn, mi) ? "gemini" : "other" });
          }
        }
      }
    }
    peerStepsForModel.sort((a, b) => a.ts - b.ts);
  }
  const peer5h = peerStepsForModel.length > 0 ? computePeerPerPool5h(peerStepsForModel, modelQuery, nowMs) : { activeTokens: 0, resetsAtIso: "", active: null, prev: null };
  const anchored7d = peerStepsForModel.length > 0 ? computePeerAnchoredWindow(peerStepsForModel.map((s) => s.ts), SEVEN_DAYS_MS, nowMs) : { active: null, prev: null, cycles: [] };
  const liveResetMs = resolveLiveQuotaResetMs(mergedLiveQuota, modelQuery, nowMs);

  let skipPeerSteps = false, usedIdleFallbackWindow = false, usedOfficialResetMs = NaN;
  if (isClaudeView && baseView.quotaWindow && qwMode !== "all" && !Number.isFinite(winStartMs) && !Number.isFinite(winEndMs)) {
    const cw = resolveClaudeCycleWindow(qwMode, nowMs, claudeQuota);
    if (cw.hasWindow) { winStartMs = cw.startMs; winEndMs = cw.endMs; usedIdleFallbackWindow = true; }
  } else if (baseView.quotaWindow && qwMode !== "all" && !Number.isFinite(winStartMs) && !Number.isFinite(winEndMs)) {
    if (qwMode === "7d") {
      if (Number.isFinite(liveResetMs)) {
        winStartMs = clampWindowStartByKeepEndResets(liveResetMs - SEVEN_DAYS_MS, liveResetMs, opts.resets, modelQuery); winEndMs = liveResetMs; usedOfficialResetMs = liveResetMs; usedIdleFallbackWindow = true;
      } else if (anchored7d.active) {
        winStartMs = clampWindowStartByKeepEndResets(anchored7d.active.start, anchored7d.active.end, opts.resets, modelQuery); winEndMs = anchored7d.active.end; usedIdleFallbackWindow = true;
      } else {
        skipPeerSteps = true; // 历史 7d 已过期且无新调用，保持空闲态
      }
    } else if (qwMode === "prev-7d" && isPeerOnlyShell) {
      if (Number.isFinite(liveResetMs)) { winStartMs = liveResetMs - 2 * SEVEN_DAYS_MS; winEndMs = liveResetMs - SEVEN_DAYS_MS; usedIdleFallbackWindow = true; }
      else if (anchored7d.prev) { winStartMs = anchored7d.prev.start; winEndMs = anchored7d.prev.end; usedIdleFallbackWindow = true; }
      else skipPeerSteps = true;
    } else if (qwMode === "5h" && isPeerOnlyShell) {
      if (peer5h.active) { winStartMs = peer5h.active.start; winEndMs = peer5h.active.end; usedIdleFallbackWindow = true; }
      else skipPeerSteps = true;
    } else if (qwMode === "prev-5h" && isPeerOnlyShell) {
      if (peer5h.prev) { winStartMs = peer5h.prev.start; winEndMs = peer5h.prev.end; usedIdleFallbackWindow = true; }
      else skipPeerSteps = true;
    } else {
      skipPeerSteps = true;
    }
  }

  const existingStepsByConv = new Map();
  for (const n of baseView.callTimeline || []) {
    if (!n || !n.conversationId) continue;
    let entry = existingStepsByConv.get(n.conversationId);
    if (!entry) { entry = { nodes: [], totalKept: 0, minTs: Infinity, hasDetail: false }; existingStepsByConv.set(n.conversationId, entry); }
    entry.nodes.push(n);
    entry.totalKept += 1;
    if (n.inputTokens !== undefined || n.cacheReadTokens !== undefined || n.estimatedCostUsd !== undefined) entry.hasDetail = true;
    const ts = Date.parse(n.timestamp || "");
    if (Number.isFinite(ts) && ts < entry.minTs) entry.minTs = ts;
  }

  const existingById = new Map((baseView.conversations || []).map((c) => [c.conversationId, c]));
  const versionBumps = new Map();
  const removedTimelineNodes = new Set();
  const additions = []; // { target, prev, projected, deltaSteps, removedSteps, signedReconcile, isNew }

  if (!skipPeerSteps) {
    for (const { acc, target, peer } of matchedAccounts) {
      const sw = opts.sourceWindows?.[target.id];
      const baseStart = sw && Number.isFinite(sw.startMs) ? sw.startMs : winStartMs;
      const baseEnd = sw && Number.isFinite(sw.endMs) ? sw.endMs : winEndMs;
      const accReset = sourceParam === "all" && qwMode === "7d" ? resolveLiveQuotaResetMs(acc.liveQuota, modelQuery, nowMs) : NaN;
      // 仅对副机独有账号、无基线窗口，或副机已先于主机感知到更新一轮重置时采用 accReset；严禁离线副机陈旧配额把主机新周期拉回旧窗口
      const usePeerReset = Number.isFinite(accReset) && (target.isSyntheticPeer || !Number.isFinite(baseStart) || (Number.isFinite(baseEnd) && accReset > baseEnd + 30 * 60_000));
      const accStart = usePeerReset ? clampWindowStartByKeepEndResets(accReset - SEVEN_DAYS_MS, accReset, opts.resets, modelQuery) : baseStart;
      const accEnd = usePeerReset ? accReset : baseEnd;
      for (const rawConv of acc.conversations) {
        if (!rawConv || !rawConv.conversationId) continue;
        const proj = projectPeerConv(rawConv, accStart, accEnd, modelQuery);
        if (!proj) continue;
        const prev = existingById.get(rawConv.conversationId);
        let sameCountNewerVer = "";
        if (prev) {
          const prevC = Number(prev.callCount) || 0, prevT = Number(prev.totalTokens) || 0;
          if (proj.summary.callCount < prevC) continue; // 较短副机记录绝不冲掉更完整主机记录
          if (proj.summary.callCount === prevC) {
            const peerVer = proj.summary.sourceUpdatedAt || proj.summary.lastModifiedAt || "";
            const prevVer = prev.sourceUpdatedAt || prev.lastModifiedAt || "";
            const pMs = Date.parse(peerVer), hMs = Date.parse(prevVer);
            const verCmp = Number.isFinite(pMs) && Number.isFinite(hMs) ? Math.sign(pMs - hMs)
              : peerVer && prevVer ? (peerVer < prevVer ? -1 : peerVer > prevVer ? 1 : 0) : 0;
            if (verCmp < 0) continue;
            const changed = proj.summary.totalTokens !== prevT
              || (Number(proj.summary.inputTokens) || 0) !== (Number(prev.inputTokens) || 0)
              || (Number(proj.summary.cacheReadTokens) || 0) !== (Number(prev.cacheReadTokens) || 0)
              || Math.abs((Number(proj.summary.estimatedCostUsd) || 0) - (Number(prev.estimatedCostUsd) || 0)) > 1e-6;
            if (!changed) {
              if (verCmp > 0) { existingById.set(rawConv.conversationId, { ...prev, sourceUpdatedAt: peerVer }); versionBumps.set(rawConv.conversationId, peerVer); }
              continue;
            }
            if (verCmp <= 0 && proj.summary.totalTokens <= prevT) continue;
            if (verCmp > 0) sameCountNewerVer = peerVer;
          }
        }
        let deltaSteps = proj.steps;
        let removedSteps = [];
        let signedReconcile = null;
        let kept = existingStepsByConv.get(rawConv.conversationId);
        if (prev) {
          const prevCalls = Number(prev.callCount) || 0;
          const prevLastMs = Date.parse(prev.lastModifiedAt || "") || 0;
          const useDetail = Boolean(kept?.hasDetail);
          const availByFp = new Map();
          for (const n of kept?.nodes || []) {
            const fp = stepFingerprint(n, prev.primaryModel || "", useDetail);
            let arr = availByFp.get(fp);
            if (!arr) { arr = []; availByFp.set(fp, arr); }
            arr.push(n);
          }
          const unmatched = [];
          let matchedKept = 0;
          for (const s of proj.steps) {
            const fp = stepFingerprint(s, proj.summary.primaryModel, useDetail);
            const arr = availByFp.get(fp);
            if (arr && arr.length > 0) {
              arr.pop();
              matchedKept += 1;
            } else {
              unmatched.push(s);
            }
          }
          const leftoverOld = [];
          for (const arr of availByFp.values()) for (const n of arr) leftoverOld.push(n);
          if (kept && kept.totalKept === prevCalls) {
            // 完整时间线可得：按精确步级替换，同步更新图表、活跃 5h/7d 与输入/缓存/费用分项
            removedSteps = leftoverOld.map((n) => ({ ...n, _ts: Date.parse(n.timestamp || "") || 0 }));
            for (const n of leftoverOld) removedTimelineNodes.add(n);
            deltaSteps = unmatched;
          } else if (Math.max(0, prevCalls - matchedKept) === 0) {
            deltaSteps = unmatched;
          } else {
            const pre = [];
            const post = [];
            for (const s of unmatched) {
              if (s._ts <= prevLastMs) pre.push(s);
              else post.push(s);
            }
            const postTokens = post.reduce((sum, s) => sum + stepTotalTokens(s), 0);
            const postCost = post.reduce((sum, s) => sum + (Number(s.estimatedCostUsd) || 0), 0);
            const remCalls = proj.summary.callCount - prevCalls - post.length;
            const remTot = proj.summary.totalTokens - (Number(prev.totalTokens) || 0) - postTokens;
            const hasPrevCost = typeof prev.estimatedCostUsd === "number" && Number.isFinite(prev.estimatedCostUsd);
            const remCost = hasPrevCost ? (Number(proj.summary.estimatedCostUsd) || 0) - prev.estimatedCostUsd - postCost : null;
            let deltaPre = [];
            if (remCalls > 0 || remTot !== 0 || (remCost !== null && Math.abs(remCost) > 1e-6)) {
              const picked = remCalls > 0 && remTot >= 0
                ? findUniquePreSubset(pre, remCalls, remTot, remCost, toBjDayKey, stepTotalTokens)
                : null;
              if (picked) {
                deltaPre = picked;
              } else {
                const sumF = (arr, k) => arr.reduce((sum, s) => sum + (Number(s[k]) || 0), 0);
                const hasPrevF = (k) => typeof prev[k] === "number" && Number.isFinite(prev[k]);
                const remOut = hasPrevF("outputTokens") ? (Number(proj.summary.outputTokens) || 0) - prev.outputTokens - sumF(post, "outputTokens") : 0;
                const remTh = hasPrevF("thinkingTokens") ? (Number(proj.summary.thinkingTokens) || 0) - prev.thinkingTokens - sumF(post, "thinkingTokens") : 0;
                const stepDays = new Set(proj.steps.map((s) => toBjDayKey(s._ts)));
                if (prevLastMs > 0) stepDays.add(toBjDayKey(prevLastMs));
                const onlyDayKey = stepDays.size === 1 ? [...stepDays][0] : null;
                const projModels = proj.summary.models || [];
                const prevModelsList = Array.isArray(prev.models) && prev.models.length > 0 ? prev.models : prev.primaryModel ? [prev.primaryModel] : [];
                const onlyModel = projModels.length === 1 && prevModelsList.length <= 1 && (!prevModelsList[0] || prevModelsList[0] === projModels[0]) ? projModels[0] : null;
                signedReconcile = {
                  calls: remCalls,
                  inp: hasPrevF("inputTokens") ? (Number(proj.summary.inputTokens) || 0) - prev.inputTokens - sumF(post, "inputTokens") : remTot,
                  cr: hasPrevF("cacheReadTokens") ? (Number(proj.summary.cacheReadTokens) || 0) - prev.cacheReadTokens - sumF(post, "cacheReadTokens") : 0,
                  out: remOut, th: remTh, resp: remOut - remTh, tot: remTot, cost: remCost ?? 0,
                  saved: hasPrevF("cacheSavedUsd") ? (Number(proj.summary.cacheSavedUsd) || 0) - prev.cacheSavedUsd - sumF(post, "cacheSavedUsd") : 0,
                  onlyDayKey, onlyModel,
                  minTs: proj.steps[0]?._ts ?? 0, maxTs: proj.steps[proj.steps.length - 1]?._ts ?? 0, prevLastMs,
                };
              }
            }
            deltaSteps = [...deltaPre, ...post];
          }
          if (deltaSteps.length === 0 && removedSteps.length === 0 && !signedReconcile) {
            if (sameCountNewerVer) { existingById.set(rawConv.conversationId, { ...prev, sourceUpdatedAt: sameCountNewerVer }); versionBumps.set(rawConv.conversationId, sameCountNewerVer); }
            continue;
          }
        }
        if (!kept) { kept = { nodes: [], totalKept: 0, minTs: Infinity, hasDetail: true }; existingStepsByConv.set(rawConv.conversationId, kept); }
        if (removedSteps.length > 0) { kept.nodes = kept.nodes.filter((n) => !removedTimelineNodes.has(n)); kept.totalKept = kept.nodes.length; }
        for (const s of deltaSteps) { kept.nodes.push(s); kept.totalKept += 1; if (s._ts < kept.minTs) kept.minTs = s._ts; }
        const preserveHomeWs = Boolean(prev?.workspaceName && (!proj.summary.workspaceName || proj.summary.workspaceName === peer.label));
        const taggedSummary = { ...proj.summary, ...(preserveHomeWs ? { workspaceName: prev.workspaceName } : {}), sourceId: target.id, sourceLabel: target.label, peerId: peer.peerId };
        existingById.set(rawConv.conversationId, taggedSummary);
        versionBumps.delete(rawConv.conversationId);
        additions.push({ target, prev, projected: taggedSummary, deltaSteps, removedSteps, signedReconcile, isNew: !prev });
      }
    }
  }

  const getPeerCyclesAndActive = () => buildPeerCyclesAndActive(peerStepsForModel, liveResetMs, anchored7d, nowMs);

  let reportedPeerLifetime = 0;
  for (const peer of peers) for (const acc of peer?.accounts || []) {
    const isC = isClaudePeerAcc(acc);
    if (isC !== isClaudeView) continue;
    if (isC && resolveClaudeAccountSourceId(acc, peer) !== sourceParam) continue;
    const winSum = (acc?.conversations || []).reduce((s, c) => s + (Number(c?.totalTokens) || 0), 0);
    reportedPeerLifetime += Math.max(Number(acc?.lifetimeTotalTokens) || 0, winSum);
  }
  const baseLb = baseView.lifetimeBreakdown;
  const resolveLifetimePatch = (peerDelta = 0) => {
    if (isClaudeView) return reportedPeerLifetime > 0 ? { lifetimeTotalTokens: reportedPeerLifetime } : {};
    if (baseLb) {
      const peerTokens = Math.max((Number(baseLb.peerTokens) || 0) + Math.max(0, peerDelta), reportedPeerLifetime);
      const localTokens = Number(baseLb.localTokens) || 0, archivedTokens = Number(baseLb.archivedTokens) || 0;
      return { lifetimeTotalTokens: Math.max(Number(baseView.lifetimeTotalTokens) || 0, localTokens + peerTokens + archivedTokens), lifetimeBreakdown: { localTokens, peerTokens, ...(archivedTokens > 0 ? { archivedTokens } : {}) } };
    }
    return peerDelta > 0 && Number.isFinite(Number(baseView.lifetimeTotalTokens)) ? { lifetimeTotalTokens: Number(baseView.lifetimeTotalTokens) + peerDelta } : {};
  };
  const ltPatch0 = !isClaudeView && baseLb && reportedPeerLifetime > (Number(baseLb.peerTokens) || 0) ? resolveLifetimePatch(0) : null;
  const hasQuotaUpdates = peerQuotaBySource.size > 0 || hasLiveQuotaUpdates || otherSyntheticPeers.length > 0;
  if (additions.length === 0 && !hasQuotaUpdates) {
    const bumpedConvs = versionBumps.size > 0 ? (baseView.conversations || []).map((c) => (versionBumps.has(c.conversationId) ? { ...c, sourceUpdatedAt: versionBumps.get(c.conversationId) } : c)) : null;
    const nextSrcs = claudeCards.length > 0 ? [...baseSources.filter((s) => s.kind !== "claude" && !isClaudeSourceId(s.id)), ...claudeCards] : null;
    if (isClaudeView) {
      const extras = buildClaudeViewExtras({ activeSource: sourceParam, baseQuotaWindow: baseView.quotaWindow, qwMode, winStartMs, winEndMs, peerSteps: peerStepsForModel, stepLists: [], claudeQuota, nowMs });
      return { ...baseView, ...(nextSrcs ? { sources: nextSrcs } : {}), ...(ltPatch0 || {}), ...extras };
    }
    if (!isPeerOnlyShell || !baseView.quotaWindow) return bumpedConvs || ltPatch0 || nextSrcs ? { ...baseView, ...(bumpedConvs ? { conversations: bumpedConvs } : {}), ...(nextSrcs ? { sources: nextSrcs } : {}), ...(ltPatch0 || {}) } : baseView;
    const pMeta = getPeerCyclesAndActive();
    return { ...baseView, ...(bumpedConvs ? { conversations: bumpedConvs } : {}), ...(nextSrcs ? { sources: nextSrcs } : {}), ...(ltPatch0 || {}), quotaWindow: { ...baseView.quotaWindow, active7dTokens: pMeta.cur7dTok, ...(pMeta.cur7dEndIso ? { active7dResetsAt: pMeta.cur7dEndIso } : {}), active5hTokens: peer5h.activeTokens, ...(peer5h.resetsAtIso ? { active5hResetsAt: peer5h.resetsAtIso } : {}), available7dCycles: pMeta.rows } };
  }

  // 1. 合并 conversations、totals、byModel、byWorkspace、dailyTrend、callTimeline 与 sources
  const totals = { ...(baseView.totals || {}) };
  const byModelMap = new Map((baseView.byModel || []).map((m) => [m.modelName, { ...m }]));
  const byWsMap = new Map((baseView.byWorkspace || []).map((w) => [w.workspaceName, { ...w }]));
  const dayMap = new Map((baseView.dailyTrend || []).map((b) => [b.bucketKey, { ...b, models: (b.models || []).map((x) => ({ ...x })) }]));
  const sourcesMap = new Map(baseSources.map((s) => [s.id, { ...s }]));
  const convMap = new Map((baseView.conversations || []).map((c) => [c.conversationId, versionBumps.has(c.conversationId) ? { ...c, sourceUpdatedAt: versionBumps.get(c.conversationId) } : c]));
  const availWs = new Set(baseView.availableWorkspaces || []);
  const availModels = new Set(baseView.availableModels || []);
  const extraTimeline = [];
  const active7dResetParsed = baseView.quotaWindow?.active7dResetsAt ? Date.parse(baseView.quotaWindow.active7dResetsAt) : NaN;
  const active7dEndMs = qwMode === "7d" && Number.isFinite(winEndMs) ? winEndMs
    : Number.isFinite(active7dResetParsed) && active7dResetParsed > nowMs ? active7dResetParsed
    : Number.isFinite(liveResetMs) ? liveResetMs : (anchored7d.active ? anchored7d.active.end : 0);
  const active7dStartMs = qwMode === "7d" && Number.isFinite(winStartMs) ? winStartMs : (active7dEndMs > 0 ? active7dEndMs - SEVEN_DAYS_MS : 0);
  const active5hEndMs = hasBase5h ? active5hResetParsed : (peer5h.active ? peer5h.active.end : 0);
  const active5hStartMs = hasBase5h ? active5hEndMs - FIVE_HOURS_MS : (peer5h.active ? peer5h.active.start : 0);
  let dActive7dTok = 0, dActive5hTok = 0, totalPeerDelta = 0;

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
  for (const { acc, target } of otherSyntheticPeers) {
    let card = sourcesMap.get(target.id);
    if (!card) { card = makePeerSourceCard(target, peerQuotaBySource.get(target.id)); sourcesMap.set(target.id, card); }
    const pReset = qwMode === "7d" ? resolveLiveQuotaResetMs(acc.liveQuota, modelQuery, nowMs) : NaN;
    const pStart = Number.isFinite(pReset) ? pReset - SEVEN_DAYS_MS : winStartMs, pEnd = Number.isFinite(pReset) ? pReset : winEndMs;
    for (const rc of acc.conversations || []) {
      const pr = rc?.conversationId ? projectPeerConv(rc, pStart, pEnd, modelQuery) : null;
      if (!pr) continue;
      card.conversationCount += 1; card.callCount += pr.summary.callCount; card.totalTokens += pr.summary.totalTokens; card.estimatedCostUsd += pr.summary.estimatedCostUsd;
      if ((pr.summary.lastModifiedAt || "") > card.lastActiveAt) card.lastActiveAt = pr.summary.lastModifiedAt;
      for (const st of pr.steps) if (toBjDayKey(st._ts) === todayKey) { card.todayTotalTokens += stepTotalTokens(st); card.todayEstimatedCostUsd += Number(st.estimatedCostUsd) || 0; }
    }
  }

  for (const { target, prev, projected, deltaSteps, removedSteps = [], signedReconcile, isNew } of additions) {
    convMap.set(projected.conversationId, projected);
    if (projected.workspaceName) availWs.add(projected.workspaceName);
    for (const mn of projected.models || []) availModels.add(mn);
    if (isNew) {
      totals.conversationCount = (totals.conversationCount || 0) + 1;
      if (projected.parentConversationId) totals.subagentCount = (totals.subagentCount || 0) + 1;
    }

    let dCalls = 0, dInp = 0, dCr = 0, dOut = 0, dTh = 0, dResp = 0, dTot = 0, dCost = 0, dSaved = 0, dTodayTok = 0, dTodayCost = 0;
    const prevModels = new Set(isNew ? [] : Array.isArray(prev?.models) ? prev.models : prev?.primaryModel ? [prev.primaryModel] : []);
    const seenModels = new Set();
    const hasStepMeta = removedSteps.length === 0 || removedSteps.every((x) => x.thinkingTokens !== undefined);

    const applyStep = (s, sign) => {
      const inp = Number(s.inputTokens) || 0, cr = Number(s.cacheReadTokens) || 0, out = Number(s.outputTokens) || 0;
      const th = hasStepMeta ? (Number(s.thinkingTokens) || 0) : 0;
      const resp = hasStepMeta ? (Number(s.responseTokens) || (th > 0 ? Math.max(0, out - th) : out)) : 0;
      const tot = Number(s.totalTokens) || inp + cr + out;
      const cost = Number(s.estimatedCostUsd) || 0, saved = hasStepMeta ? (Number(s.cacheSavedUsd) || 0) : 0;
      const mn = s.modelName || projected.primaryModel || "Unknown Model", dayKey = toBjDayKey(s._ts);

      dCalls += sign; dInp += sign * inp; dCr += sign * cr; dOut += sign * out;
      dTh += sign * th; dResp += sign * resp; dTot += sign * tot; dCost += sign * cost; dSaved += sign * saved;
      if (dayKey === todayKey) { dTodayTok += sign * tot; dTodayCost += sign * cost; }
      if (s._ts >= active7dStartMs && s._ts < active7dEndMs) dActive7dTok += sign * tot;
      if (s._ts >= active5hStartMs && s._ts < active5hEndMs) dActive5hTok += sign * tot;

      let mb = byModelMap.get(mn);
      if (!mb && sign > 0) {
        mb = { modelName: mn, modelId: s.modelId || mn, conversationCount: 0, callCount: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, thinkingTokens: 0, responseTokens: 0, totalTokens: 0, cacheHitRate: 0, avgLatencyMs: 0, avgOutputTps: 0, avgStreamingTps: 0, estimatedCostUsd: 0, cacheSavedUsd: 0, shareOfTotalTokens: 0 };
        byModelMap.set(mn, mb);
      }
      if (mb) {
        if (sign > 0 && !prevModels.has(mn) && !seenModels.has(mn)) { mb.conversationCount += 1; seenModels.add(mn); }
        mb.callCount += sign; mb.inputTokens += sign * inp; mb.cacheReadTokens += sign * cr; mb.outputTokens += sign * out;
        mb.thinkingTokens += sign * th; mb.responseTokens += sign * resp; mb.totalTokens += sign * tot;
        mb.estimatedCostUsd += sign * cost; mb.cacheSavedUsd += sign * saved;
      }

      let db = dayMap.get(dayKey);
      if (!db && sign > 0) {
        db = { bucketKey: dayKey, label: dayKey.slice(5), callCount: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, thinkingTokens: 0, totalTokens: 0, estimatedCostUsd: 0, models: [] };
        dayMap.set(dayKey, db);
      }
      if (db) {
        db.callCount += sign; db.inputTokens += sign * inp; db.cacheReadTokens += sign * cr; db.outputTokens += sign * out;
        db.thinkingTokens += sign * th; db.totalTokens += sign * tot; db.estimatedCostUsd += sign * cost;
        let dm = db.models.find((x) => x.modelName === mn);
        if (!dm && sign > 0) {
          dm = { modelName: mn, modelId: s.modelId || mn, callCount: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostUsd: 0 };
          db.models.push(dm);
        }
        if (dm) { dm.callCount += sign; dm.inputTokens += sign * inp; dm.cacheReadTokens += sign * cr; dm.outputTokens += sign * out; dm.totalTokens += sign * tot; dm.estimatedCostUsd += sign * cost; }
      }

      if (sign > 0 && !removedTimelineNodes.has(s)) {
        const lat = Number(s.latencyMs) || 0;
        const outputTps = Number(s.outputTps) > 0 ? Number(s.outputTps) : (lat > 0 && out > 0 ? Number((out / (lat / 1000)).toFixed(1)) : 0);
        extraTimeline.push({
          seq: 0, conversationId: projected.conversationId, conversationTitle: projected.title,
          rootConversationId: projected.parentConversationId || projected.conversationId, rootConversationTitle: projected.title,
          callIndex: Number(s.callIndex) || 0, timestamp: s.timestamp, modelName: mn,
          inputTokens: inp, cacheReadTokens: cr, outputTokens: out, totalTokens: tot, cumulativeTokens: 0, modelCumulativeTokens: 0,
          latencyMs: lat, ttftMs: Number(s.ttftMs) || 0, outputTps, estimatedCostUsd: cost,
        });
      }
    };
    for (const s of removedSteps) applyStep(s, -1);
    for (const s of deltaSteps) applyStep(s, 1);
    if (!hasStepMeta && prev) {
      dTh = typeof prev.thinkingTokens === "number" ? (Number(projected.thinkingTokens) || 0) - prev.thinkingTokens : 0;
      dResp = dOut - dTh;
      dSaved = typeof prev.cacheSavedUsd === "number" ? (Number(projected.cacheSavedUsd) || 0) - prev.cacheSavedUsd : 0;
      const onlyM = projected.models?.length === 1 && (!prev.models?.length || (prev.models.length === 1 && prev.models[0] === projected.models[0])) ? projected.models[0] : null;
      const mb = onlyM ? byModelMap.get(onlyM) : null;
      if (mb) { mb.thinkingTokens += dTh; mb.responseTokens += dResp; mb.cacheSavedUsd += dSaved; }
    }
    if (signedReconcile) {
      const r = signedReconcile;
      dCalls += r.calls; dInp += r.inp; dCr += r.cr; dOut += r.out; dTh += r.th; dResp += r.resp;
      dTot += r.tot; dCost += r.cost; dSaved += r.saved;
      if (r.onlyDayKey === todayKey) { dTodayTok += r.tot; dTodayCost += r.cost; }
      const inRange = (sMs, eMs) => eMs > sMs && r.minTs >= sMs && r.maxTs < eMs && (!r.prevLastMs || (r.prevLastMs >= sMs && r.prevLastMs < eMs));
      if (inRange(active7dStartMs, active7dEndMs)) dActive7dTok += r.tot;
      if (inRange(active5hStartMs, active5hEndMs)) dActive5hTok += r.tot;
      if (r.onlyDayKey) {
        const db = dayMap.get(r.onlyDayKey);
        if (db) {
          db.callCount += r.calls; db.inputTokens += r.inp; db.cacheReadTokens += r.cr; db.outputTokens += r.out;
          db.thinkingTokens += r.th; db.totalTokens += r.tot; db.estimatedCostUsd += r.cost;
          if (r.onlyModel) {
            const dm = db.models.find((x) => x.modelName === r.onlyModel);
            if (dm) { dm.callCount += r.calls; dm.inputTokens += r.inp; dm.cacheReadTokens += r.cr; dm.outputTokens += r.out; dm.totalTokens += r.tot; dm.estimatedCostUsd += r.cost; }
          }
        }
      }
      if (r.onlyModel) {
        const mb = byModelMap.get(r.onlyModel);
        if (mb) {
          mb.callCount += r.calls; mb.inputTokens += r.inp; mb.cacheReadTokens += r.cr; mb.outputTokens += r.out;
          mb.thinkingTokens += r.th; mb.responseTokens += r.resp; mb.totalTokens += r.tot; mb.estimatedCostUsd += r.cost; mb.cacheSavedUsd += r.saved;
        }
      }
    }

    totals.callCount = (totals.callCount || 0) + dCalls; totals.inputTokens = (totals.inputTokens || 0) + dInp; totals.cacheReadTokens = (totals.cacheReadTokens || 0) + dCr;
    totals.outputTokens = (totals.outputTokens || 0) + dOut; totals.thinkingTokens = (totals.thinkingTokens || 0) + dTh; totals.responseTokens = (totals.responseTokens || 0) + dResp;
    totals.totalTokens = (totals.totalTokens || 0) + dTot; totalPeerDelta += dTot; totals.estimatedCostUsd = (totals.estimatedCostUsd || 0) + dCost; totals.cacheSavedUsd = (totals.cacheSavedUsd || 0) + dSaved;
    totals.todayTotalTokens = (totals.todayTotalTokens || 0) + dTodayTok; totals.todayEstimatedCostUsd = (totals.todayEstimatedCostUsd || 0) + dTodayCost;

    // byWorkspace（工作区改名/迁移时从旧桶扣除 prev 并向新桶入账完整 projected，绝不产生负数工作区）
    const wsName = projected.workspaceName || "未归类";
    const prevWsName = !isNew && prev ? (prev.workspaceName || "未归类") : null;
    const movedWs = Boolean(prevWsName && prevWsName !== wsName);
    if (movedWs) {
      const oldWb = byWsMap.get(prevWsName);
      if (oldWb) {
        oldWb.conversationCount = Math.max(0, oldWb.conversationCount - 1);
        if (prev.parentConversationId) oldWb.subagentCount = Math.max(0, oldWb.subagentCount - 1);
        oldWb.callCount = Math.max(0, oldWb.callCount - (Number(prev.callCount) || 0)); oldWb.inputTokens = Math.max(0, oldWb.inputTokens - (Number(prev.inputTokens) || 0));
        oldWb.cacheReadTokens = Math.max(0, oldWb.cacheReadTokens - (Number(prev.cacheReadTokens) || 0)); oldWb.outputTokens = Math.max(0, oldWb.outputTokens - (Number(prev.outputTokens) || 0));
        oldWb.totalTokens = Math.max(0, oldWb.totalTokens - (Number(prev.totalTokens) || 0)); oldWb.estimatedCostUsd = Math.max(0, oldWb.estimatedCostUsd - (Number(prev.estimatedCostUsd) || 0));
        if (oldWb.conversationCount === 0 && oldWb.callCount === 0) byWsMap.delete(prevWsName);
      }
    }
    let wb = byWsMap.get(wsName);
    if (!wb) {
      wb = { workspaceName: wsName, workspacePath: "", conversationCount: 0, subagentCount: 0, callCount: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, totalTokens: 0, cacheHitRate: 0, estimatedCostUsd: 0, lastActiveAt: projected.lastModifiedAt || "", shareOfTotalTokens: 0 };
      byWsMap.set(wsName, wb);
    }
    if (isNew || movedWs) { wb.conversationCount += 1; if (projected.parentConversationId) wb.subagentCount += 1; }
    if (movedWs) {
      wb.callCount += Number(projected.callCount) || 0; wb.inputTokens += Number(projected.inputTokens) || 0;
      wb.cacheReadTokens += Number(projected.cacheReadTokens) || 0; wb.outputTokens += Number(projected.outputTokens) || 0;
      wb.totalTokens += Number(projected.totalTokens) || 0; wb.estimatedCostUsd += Number(projected.estimatedCostUsd) || 0;
    } else {
      wb.callCount += dCalls; wb.inputTokens += dInp; wb.cacheReadTokens += dCr; wb.outputTokens += dOut;
      wb.totalTokens += dTot; wb.estimatedCostUsd += dCost;
    }
    if ((projected.lastModifiedAt || "") > (wb.lastActiveAt || "")) wb.lastActiveAt = projected.lastModifiedAt;

    // sources card
    let srcCard = sourcesMap.get(target.id);
    if (!srcCard) { srcCard = makePeerSourceCard(target, peerQuotaBySource.get(target.id)); sourcesMap.set(target.id, srcCard); }
    if (isNew) srcCard.conversationCount = (srcCard.conversationCount || 0) + 1;
    srcCard.callCount = (srcCard.callCount || 0) + dCalls; srcCard.totalTokens = (srcCard.totalTokens || 0) + dTot;
    srcCard.todayTotalTokens = (srcCard.todayTotalTokens || 0) + dTodayTok; srcCard.todayEstimatedCostUsd = (srcCard.todayEstimatedCostUsd || 0) + dTodayCost;
    srcCard.estimatedCostUsd = (srcCard.estimatedCostUsd || 0) + dCost;
    if ((projected.lastModifiedAt || "") > (srcCard.lastActiveAt || "")) srcCard.lastActiveAt = projected.lastModifiedAt;
  }

  if (isPeerOnlyShell) { totals.peerTotalTokens = totals.totalTokens || 0; totals.localTotalTokens = 0; }
  else if (totals.peerTotalTokens !== undefined || totalPeerDelta > 0) {
    totals.peerTotalTokens = Math.max(0, (Number(totals.peerTotalTokens) || 0) + totalPeerDelta);
    totals.localTotalTokens = Math.max(0, (totals.totalTokens || 0) - totals.peerTotalTokens);
  }
  const grandPrompt = (totals.inputTokens || 0) + (totals.cacheReadTokens || 0);
  totals.cacheHitRate = grandPrompt > 0 ? (totals.cacheReadTokens || 0) / grandPrompt : 0;
  const grandTotal = totals.totalTokens || 0;
  const byModel = [...byModelMap.values()].filter((m) => m.callCount > 0 || m.totalTokens > 0).map((m) => { const p = m.inputTokens + m.cacheReadTokens; return { ...m, cacheHitRate: p > 0 ? m.cacheReadTokens / p : 0, shareOfTotalTokens: grandTotal > 0 ? m.totalTokens / grandTotal : 0 }; }).sort((a, b) => b.totalTokens - a.totalTokens);
  const byWorkspace = [...byWsMap.values()].map((w) => { const p = w.inputTokens + w.cacheReadTokens; return { ...w, cacheHitRate: p > 0 ? w.cacheReadTokens / p : 0, shareOfTotalTokens: grandTotal > 0 ? w.totalTokens / grandTotal : 0 }; }).sort((a, b) => b.totalTokens - a.totalTokens);

  const dailyTrend = [...dayMap.values()]
    .map((b) => ({ ...b, models: b.models.filter((x) => x.callCount > 0 || x.totalTokens > 0).sort((a, c) => c.estimatedCostUsd - a.estimatedCostUsd) }))
    .filter((b) => b.callCount > 0 || b.totalTokens > 0)
    .sort((a, b) => a.bucketKey.localeCompare(b.bucketKey));

  const conversations = [...convMap.values()].sort((a, b) => (b.lastModifiedAt || "").localeCompare(a.lastModifiedAt || ""));

  let callTimeline = baseView.callTimeline || [];
  if (extraTimeline.length > 0 || removedTimelineNodes.size > 0) {
    const firstBase = callTimeline[0];
    const seqOffset = firstBase && Number(firstBase.seq) > 1 ? Number(firstBase.seq) - 1 : 0;
    const baseCum0 = Number(firstBase?.cumulativeTokens) || 0, baseTok0 = Number(firstBase?.totalTokens) || 0;
    const cumOffset = firstBase && baseCum0 > baseTok0 ? baseCum0 - baseTok0 : 0;
    const familyKey = (mn) => String(mn || "Unknown Model").replace(/\s*\([^)]*\)\s*$/g, "").trim().toLowerCase();
    const perModel = new Map();
    for (const n of callTimeline) {
      const fk = familyKey(n.modelName);
      if (perModel.has(fk)) continue;
      const mc = Number(n.modelCumulativeTokens) || 0, nt = Number(n.totalTokens) || 0;
      perModel.set(fk, mc > nt ? mc - nt : 0);
    }
    if (seqOffset > 0) {
      const seenInTl = new Set(perModel.keys());
      for (const m of baseView.byModel || []) {
        const fk = familyKey(m.modelName);
        if (!seenInTl.has(fk)) perModel.set(fk, (perModel.get(fk) || 0) + (Number(m.totalTokens) || 0));
      }
    }
    const keptTl = removedTimelineNodes.size > 0 ? callTimeline.filter((n) => !removedTimelineNodes.has(n)) : callTimeline;
    const mergedTl = [...keptTl, ...extraTimeline].sort((a, b) => (a.timestamp || "").localeCompare(b.timestamp || "") || (a.conversationId || "").localeCompare(b.conversationId || "") || (Number(a.callIndex) || 0) - (Number(b.callIndex) || 0));
    let cum = cumOffset;
    callTimeline = mergedTl.map((n, i) => {
      const t = Number(n.totalTokens) || 0, fk = familyKey(n.modelName);
      cum += t;
      const mc = (perModel.get(fk) || 0) + t;
      perModel.set(fk, mc);
      return { ...n, seq: seqOffset + i + 1, cumulativeTokens: cum, modelCumulativeTokens: mc };
    });
  }

  for (const k of [...sourcesMap.keys()]) if (isClaudeSourceId(k)) sourcesMap.delete(k);
  for (const card of claudeCards) sourcesMap.set(card.id, card);
  const sources = [...sourcesMap.values()].sort((a, b) => (a.kind === "claude" ? 1 : 0) - (b.kind === "claude" ? 1 : 0) || (a.kind === "claude" ? a.id.localeCompare(b.id) : (b.estimatedCostUsd || 0) - (a.estimatedCostUsd || 0) || (b.totalTokens || 0) - (a.totalTokens || 0)));
  const peerCountForLabel = matchedPeerIds.size || peers.length;
  const activeClaudeLabel = isClaudeView ? (claudeCards.find((c) => c.id === sourceParam)?.label || "独立 Claude") : "";
  const peerSuffix = isClaudeView ? `${activeClaudeLabel} (${formatBjClock(latestPeerSync)})` : `${baseView.health?.dataDir || "云端直合镜像"}${latestPeerSync ? ` · +${peerCountForLabel}台副机 (${formatBjClock(latestPeerSync)})` : ` · +${peerCountForLabel}台副机`}`;
  const nextHealth = baseView.health ? { ...baseView.health, dataDir: peerSuffix } : baseView.health;

  let nextQuotaWindow = baseView.quotaWindow;
  if (baseView.quotaWindow) {
    const patch = {};
    if (isPeerOnlyShell) {
      const pMeta = getPeerCyclesAndActive();
      patch.active7dTokens = pMeta.cur7dTok;
      if (pMeta.cur7dEndIso) patch.active7dResetsAt = pMeta.cur7dEndIso;
      patch.active5hTokens = peer5h.activeTokens;
      if (peer5h.resetsAtIso) patch.active5hResetsAt = peer5h.resetsAtIso;
      patch.available7dCycles = pMeta.rows;
    } else {
      if (dActive7dTok !== 0) patch.active7dTokens = Math.max(0, (Number(baseView.quotaWindow.active7dTokens) || 0) + dActive7dTok);
      if (hasBase5h && dActive5hTok !== 0) patch.active5hTokens = Math.max(0, (Number(baseView.quotaWindow.active5hTokens) || 0) + dActive5hTok);
      else if (!hasBase5h && peer5h.activeTokens > 0) {
        patch.active5hTokens = (Number(baseView.quotaWindow.active5hTokens) || 0) + peer5h.activeTokens;
        if (peer5h.resetsAtIso) patch.active5hResetsAt = peer5h.resetsAtIso;
      }
    }
    if (usedIdleFallbackWindow && (additions.length > 0 || hasLiveQuotaUpdates)) {
      if (Number.isFinite(usedOfficialResetMs)) {
        patch.windowStart = new Date(Number.isFinite(winStartMs) ? winStartMs : usedOfficialResetMs - SEVEN_DAYS_MS).toISOString();
        patch.windowEnd = new Date(usedOfficialResetMs).toISOString();
        patch.resetsInMs = Math.max(0, usedOfficialResetMs - nowMs);
        patch.active7dResetsAt = patch.windowEnd;
      } else if (additions.length > 0 && Number.isFinite(winStartMs) && Number.isFinite(winEndMs)) {
        patch.windowStart = new Date(winStartMs).toISOString(); patch.windowEnd = new Date(winEndMs).toISOString();
        if (qwMode === "5h" || qwMode === "7d") patch.resetsInMs = Math.max(0, winEndMs - nowMs);
      }
      if (additions.length > 0) { patch.isIdleReset = false; patch.hasWindow = true; }
      else if (patch.windowStart) patch.hasWindow = true;
    }
    if (Object.keys(patch).length > 0) nextQuotaWindow = { ...baseView.quotaWindow, ...patch };
  }

  const prevCmp = baseView.prevCycleComparison;
  const nextPrevCmp = prevCmp ? {
    ...prevCmp,
    tokensDeltaPct: prevCmp.prevTotalTokens > 0 ? Math.round((((totals.totalTokens || 0) - prevCmp.prevTotalTokens) / prevCmp.prevTotalTokens) * 1000) / 10 : null,
    costDeltaPct: prevCmp.prevEstimatedCostUsd > 0 ? Math.round((((totals.estimatedCostUsd || 0) - prevCmp.prevEstimatedCostUsd) / prevCmp.prevEstimatedCostUsd) * 1000) / 10 : null,
    cacheHitRateDeltaPp: prevCmp.prevCallCount > 0 ? Math.round(((totals.cacheHitRate || 0) - prevCmp.prevCacheHitRate) * 1000) / 10 : null,
    callsDeltaPct: prevCmp.prevCallCount > 0 ? Math.round((((totals.callCount || 0) - prevCmp.prevCallCount) / prevCmp.prevCallCount) * 1000) / 10 : null,
  } : undefined;

  const claudeExtras = isClaudeView
    ? buildClaudeViewExtras({ activeSource: sourceParam, baseQuotaWindow: baseView.quotaWindow, qwMode, winStartMs, winEndMs, peerSteps: peerStepsForModel, stepLists: [...existingStepsByConv.values()].map((e) => e.nodes), claudeQuota, nowMs })
    : null;

  return {
    ...baseView, ...resolveLifetimePatch(totalPeerDelta),
    ...(nextPrevCmp ? { prevCycleComparison: nextPrevCmp } : {}),
    ...(nextQuotaWindow !== baseView.quotaWindow ? { quotaWindow: nextQuotaWindow } : {}),
    health: nextHealth, totals, byModel, byWorkspace, dailyTrend, conversations, callTimeline,
    availableWorkspaces: [...availWs].sort(), availableModels: [...availModels].sort(), sources,
    ...(mergedLiveQuota && !isClaudeView ? { liveQuota: mergedLiveQuota } : {}),
    ...(claudeExtras || {}),
  };
}

/** 合并副机账号状态到 /api/sources 列表（补充独有账号卡片、合并独立 Claude 池单卡片并择新合并 weeklyQuota） */
export function mergePeerLedgersIntoSources(baseSources, peerState) {
  const peers = peerState?.peers ? Object.values(peerState.peers) : [];
  if (peers.length === 0) return baseSources || [];
  const list = (baseSources || []).map((s) => ({ ...s }));
  const keyIdx = buildAccountKeyIndex(list);
  const byId = new Map(list.map((s) => [s.id, s]));
  for (const peer of peers) {
    for (const acc of peer?.accounts || []) {
      if (isClaudePeerAcc(acc)) continue;
      const target = resolveTargetSource(acc, peer, keyIdx);
      let card = byId.get(target.id);
      if (!card) {
        const totalTokens = (acc.conversations || []).reduce((a, c) => a + (Number(c.totalTokens) || 0), 0);
        const estimatedCostUsd = (acc.conversations || []).reduce((a, c) => a + (Number(c.estimatedCostUsd) || 0), 0);
        const callCount = (acc.conversations || []).reduce((a, c) => a + (Number(c.callCount) || 0), 0);
        card = makePeerSourceCard(target, undefined, { conversationCount: (acc.conversations || []).length, callCount, totalTokens, estimatedCostUsd, lastActiveAt: peer.syncedAt || "" });
        byId.set(target.id, card);
      }
      if (!isPiPeerAcc(acc) && acc.weeklyQuota) {
        card.weeklyQuota = {
          ...(card.weeklyQuota?.gemini || acc.weeklyQuota.gemini ? { gemini: pickFresherQuotaBadge(card.weeklyQuota?.gemini, acc.weeklyQuota.gemini) } : {}),
          ...(card.weeklyQuota?.claude || acc.weeklyQuota.claude ? { claude: pickFresherQuotaBadge(card.weeklyQuota?.claude, acc.weeklyQuota.claude) } : {}),
        };
      }
    }
  }
  for (const card of buildClaudeAccountSummaryCards(peerState, { qwMode: "7d", nowMs: Date.now(), getConvIndex: getPeerConvIndex })) byId.set(card.id, card);
  return [...byId.values()].sort((a, b) => (a.kind === "claude" ? 1 : 0) - (b.kind === "claude" ? 1 : 0) || (a.kind === "claude" ? a.id.localeCompare(b.id) : (b.estimatedCostUsd || 0) - (a.estimatedCostUsd || 0) || (b.totalTokens || 0) - (a.totalTokens || 0)));
}
