/**
 * Input: Node 22 内置 crypto/fs/path/zlib、./modelPools.mjs、./claudePool.mjs、主快照视图对象、增量补丁 payload、副机账本状态、筛选参数与目标会话 ID。
 * Output: 导出 formatBeijingTime、applyViewPatch、applyDeltaSnapshot、applySyncLabel、stampFullViewRevs、parseSealedWindowBounds、resolveSummaryViewKey、getPeerConvIndex、buildEmptyPeerViewShell、buildPeerCyclesAndActive、buildPeerScopedViewShell、finalizePeerScopedView、filterSummaryInMemory、collapseConversationsForWire、slimSummaryForWire、optimizeAppHtml、extractEntryAssetUrls、sendCompressedHtml、overlayLiveCalibrations、buildRemotePeerSyncStatuses 与 buildSyntheticConversationDetail。
 * Pos: 远程只读镜像的纯函数快照增量合并、单视图指纹、副机步时间戳预索引、副机/独立 Claude 池视图壳构造、内存筛选、轻量 HTML 压缩直出、实时周校准叠加、副机健康状态汇总（隔离独立 Claude 池）与合成详情模块（deploy/remote-board/snapshotOps.mjs）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import crypto from "node:crypto";
import zlib from "node:zlib";
import { isClaudeOnlyPeer, isClaudePeerAcc, isClaudeSourceId } from "./claudePool.mjs";
import { matchesModelQuery } from "./modelPools.mjs";
import { collapseConversationsForWire } from "./summaryWire.mjs";
export { collapseConversationsForWire };

const SEALED_WINDOW_RE = /^window:(\d+):(\d+)$/;
const SEALED_GRACE_MS = 5 * 60_000;
const peerConvIndexCache = new WeakMap();

/** 解析 window:<start>:<end> 并判定是否为已封板历史周期（结束时间早于当前 5 分钟以上） */
export function parseSealedWindowBounds(cycle, nowMs = Date.now()) {
  const m = SEALED_WINDOW_RE.exec(String(cycle || "").trim());
  if (!m) return { startMs: NaN, endMs: NaN, isSealed: false };
  const startMs = Number(m[1]);
  const endMs = Number(m[2]);
  const valid = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs;
  return { startMs: valid ? startMs : NaN, endMs: valid ? endMs : NaN, isSealed: valid && endMs < nowMs - SEALED_GRACE_MS };
}

/** 按既有回退优先级定位快照中的目标视图键（不存在则返回 null） */
export function resolveSummaryViewKey(summaries, sourceParam, cycle, model) {
  if (!summaries || typeof summaries !== "object") return null;
  const candidates = [
    `${sourceParam}|${cycle}|${model}`,
    `${sourceParam}|${cycle}|`,
    `${sourceParam}|7d|${model}`,
    `${sourceParam}|7d|`,
    `all|${cycle}|${model}`,
    `all|${cycle}|`,
    "all|7d|",
  ];
  for (const key of candidates) {
    if (summaries[key]) return key;
  }
  return null;
}

/** 计算单视图稳定内容短指纹（剔除动态同步时间标签 health.dataDir，避免未变历史视图被误刷失效） */
function hashSummaryView(view) {
  if (!view || typeof view !== "object") return "empty";
  const stable = view.health ? { ...view, health: { ...view.health, dataDir: "" } } : view;
  return crypto.createHash("sha1").update(JSON.stringify(stable)).digest("hex").slice(0, 12);
}

/** 为全量快照补齐逐视图独立内容指纹 viewRevs，确保全量重推后未变历史视图的 ETag 仍保持稳定 */
export function stampFullViewRevs(snap) {
  if (!snap || typeof snap !== "object" || !snap.summaries) return snap;
  const viewRevs = {};
  for (const [k, v] of Object.entries(snap.summaries)) {
    viewRevs[k] = hashSummaryView(v);
  }
  snap.viewRevs = viewRevs;
  snap.sourcesRev = crypto.createHash("sha1").update(JSON.stringify(snap.sources || [])).digest("hex").slice(0, 10);
  return snap;
}

/** 为副机单会话构建并 WeakMap 缓存预解析时间戳与时间边界（零污染原始持久化 JSON） */
export function getPeerConvIndex(conv) {
  if (!conv || typeof conv !== "object") return { minTs: Infinity, maxTs: -Infinity, steps: [] };
  const hit = peerConvIndexCache.get(conv);
  if (hit) return hit;
  const rawSteps = Array.isArray(conv.steps) ? conv.steps : [];
  const steps = [];
  let minTs = Infinity;
  let maxTs = -Infinity;
  for (const s of rawSteps) {
    if (!s) continue;
    const ts = Date.parse(s.timestamp || "");
    if (!Number.isFinite(ts)) continue;
    if (ts < minTs) minTs = ts;
    if (ts > maxTs) maxTs = ts;
    steps.push({ ...s, _ts: ts });
  }
  const idx = { minTs, maxTs, steps };
  peerConvIndexCache.set(conv, idx);
  return idx;
}

const SEVEN_DAYS_MS = 7 * 86_400_000;

/** 为副机独有账号或独立 Claude 池构造空视图壳，剥离主机周期重置与 Antigravity 配额信息，支持显式 requestedCycle。 */
export function buildEmptyPeerViewShell(templateView, allSources, syncLabel, requestedCycle = "", activeSource = "") {
  const tplQw = templateView?.quotaWindow, mode = (requestedCycle || "").trim() || String(tplQw?.mode || "all").trim();
  const winMatch = /^window:(\d+):(\d+)$/.exec(mode), reqStart = winMatch ? Number(winMatch[1]) : NaN, reqEnd = winMatch ? Number(winMatch[2]) : NaN;
  const hasExplicitWin = Number.isFinite(reqStart) && Number.isFinite(reqEnd) && reqEnd > reqStart;
  const keepCal = !hasExplicitWin && (mode === "today" || mode.startsWith("window:"));
  const out = {
    ...templateView, ...(activeSource ? { activeSource } : {}), health: { ...(templateView?.health || {}), dataDir: syncLabel },
    ...(tplQw ? { quotaWindow: { ...tplQw, mode, windowStart: hasExplicitWin ? new Date(reqStart).toISOString() : (keepCal ? tplQw.windowStart || "" : ""), windowEnd: hasExplicitWin ? new Date(reqEnd).toISOString() : (keepCal ? tplQw.windowEnd || "" : ""), hasWindow: hasExplicitWin ? true : (keepCal ? Boolean(tplQw.hasWindow) : false), isIdleReset: hasExplicitWin ? false : (keepCal ? Boolean(tplQw.isIdleReset) : true), resetsInMs: 0, active5hTokens: 0, active5hResetsAt: "", active7dTokens: 0, active7dResetsAt: "", available7dCycles: [] } } : {}),
    totals: { conversationCount: 0, subagentCount: 0, callCount: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, thinkingTokens: 0, responseTokens: 0, totalTokens: 0, localTotalTokens: 0, peerTotalTokens: 0, cacheHitRate: 0, avgLatencyMs: 0, avgTtftMs: 0, avgOutputTps: 0, avgStreamingTps: 0, estimatedCostUsd: 0, cacheSavedUsd: 0, todayTotalTokens: 0, todayEstimatedCostUsd: 0 },
    callTimeline: [], dailyTrend: [], byModel: [], byWorkspace: [], conversations: [], availableWorkspaces: [], availableModels: [], sources: allSources || [],
  };
  delete out.liveQuota; delete out.prevCycleComparison; delete out.cacheTtl; delete out.thirdPartyQuota; delete out.claudeQuota; delete out.peerStatuses;
  return out;
}

/** 计算副机独有账号的 7d 周期列表与当前活跃 7d Token 总量 */
export function buildPeerCyclesAndActive(peerStepsForModel, liveResetMs, anchored7d, nowMs) {
  const cur7dWin = Number.isFinite(liveResetMs) ? { start: liveResetMs - SEVEN_DAYS_MS, end: liveResetMs } : anchored7d.active;
  let cur7dTok = 0;
  if (cur7dWin) for (const s of peerStepsForModel) if (s.ts >= cur7dWin.start && s.ts < cur7dWin.end) cur7dTok += s.tok;
  const rows = [];
  if (Number.isFinite(liveResetMs)) {
    const minTs = peerStepsForModel.length > 0 ? peerStepsForModel[0].ts : liveResetMs - SEVEN_DAYS_MS;
    for (let i = 0; i < 8; i++) {
      const end = liveResetMs - i * SEVEN_DAYS_MS, start = end - SEVEN_DAYS_MS;
      let tok = 0;
      for (const s of peerStepsForModel) if (s.ts >= start && s.ts < end) tok += s.tok;
      if (i === 0 || tok > 0) rows.push({ key: i === 0 ? "7d" : `window:${start}:${end}`, startMs: start, endMs: end, totalTokens: tok, isCurrent: i === 0 });
      if (start <= minTs) break;
    }
  } else {
    for (let i = anchored7d.cycles.length - 1; i >= 0; i--) {
      const w = anchored7d.cycles[i];
      let tok = 0;
      for (const s of peerStepsForModel) if (s.ts >= w.start && s.ts < w.end) tok += s.tok;
      const isCurrent = Boolean(anchored7d.active && w.start === anchored7d.active.start && w.end === anchored7d.active.end);
      if (tok > 0 || isCurrent) rows.push({ key: isCurrent ? "7d" : `window:${w.start}:${w.end}`, startMs: w.start, endMs: w.end, totalTokens: tok, isCurrent });
    }
    if (!anchored7d.active && rows.length > 0) {
      rows.unshift({ key: "7d", startMs: nowMs, endMs: nowMs + SEVEN_DAYS_MS, totalTokens: 0, isCurrent: true });
    }
  }
  return { rows, cur7dTok, cur7dEndIso: Number.isFinite(liveResetMs) ? new Date(liveResetMs).toISOString() : (anchored7d.active ? new Date(anchored7d.active.end).toISOString() : "") };
}

/** 构造单台副机独立视角空壳：保留宿主权威周期边界、可用模型池与全机成就累计，清零统计数组等待单副机账本直合 */
export function buildPeerScopedViewShell(templateView, filterSources, syncLabel) {
  const qw = templateView?.quotaWindow
    ? { ...templateView.quotaWindow, active5hTokens: 0, active7dTokens: 0 }
    : undefined;
  const out = {
    ...templateView,
    health: { ...(templateView?.health || {}), dataDir: syncLabel },
    ...(qw ? { quotaWindow: qw } : {}),
    totals: {
      conversationCount: 0, subagentCount: 0, callCount: 0,
      inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, thinkingTokens: 0, responseTokens: 0, totalTokens: 0,
      cacheHitRate: 0, avgLatencyMs: 0, avgTtftMs: 0, avgOutputTps: 0, avgStreamingTps: 0,
      estimatedCostUsd: 0, cacheSavedUsd: 0, todayTotalTokens: 0, todayEstimatedCostUsd: 0,
    },
    callTimeline: [], dailyTrend: [], byModel: [], byWorkspace: [], conversations: [],
    availableWorkspaces: [],
    availableModels: Array.isArray(templateView?.availableModels) ? [...templateView.availableModels] : [],
    sources: Array.isArray(filterSources) ? filterSources : (templateView?.sources || []),
  };
  delete out.liveQuota;
  delete out.prevCycleComparison;
  delete out.cacheTtl;
  return out;
}

/** 收尾单台副机直合视图：按会话与时间线回填平均耗时/输出 TPS，并剥离单机冗余的本机/远端拆分与整池 liveQuota */
export function finalizePeerScopedView(merged) {
  if (!merged || typeof merged !== "object") return merged;
  let latSum = 0;
  let outSum = 0;
  let callSum = 0;
  for (const c of merged.conversations || []) {
    const lat = Number(c?.totalLatencyMs) || 0;
    const out = Number(c?.outputTokens) || 0;
    const calls = Number(c?.callCount) || 0;
    if (lat > 0 && out > 0) {
      latSum += lat;
      outSum += out;
    }
    callSum += calls;
  }
  const avgOutputTps = latSum > 0 ? Number((outSum / (latSum / 1000)).toFixed(1)) : 0;
  const avgLatencyMs = callSum > 0 && latSum > 0 ? Math.round(latSum / callSum) : 0;
  const nextTotals = { ...(merged.totals || {}), avgLatencyMs, avgOutputTps, avgStreamingTps: avgOutputTps };
  delete nextTotals.localTotalTokens;
  delete nextTotals.peerTotalTokens;
  const out = { ...merged, totals: nextTotals };
  delete out.liveQuota;
  return out;
}

/** 将 ISO 时间格式化为北京时间 HH:mm:ss */
export function formatBeijingTime(iso) {
  const ms = Date.parse(iso || "");
  const bj = new Date((Number.isFinite(ms) ? ms : Date.now()) + 8 * 3600_000);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(bj.getUTCHours())}:${p(bj.getUTCMinutes())}:${p(bj.getUTCSeconds())}`;
}

/** 将单个视图的字段/时间线/会话增量补丁合入前序视图 */
export function applyViewPatch(prevView, patch) {
  if (!patch || typeof patch !== "object") return prevView;
  if (patch.mode === "full" && patch.data) return patch.data;
  if (!prevView) return null;

  const next = { ...prevView };
  for (const [k, v] of Object.entries(patch.fields || {})) {
    if (v === null) delete next[k];
    else next[k] = v;
  }
  if (patch.callTimelineDelta) {
    const d = patch.callTimelineDelta;
    if (d.mode === "replace" && Array.isArray(d.nodes)) {
      next.callTimeline = d.nodes;
    } else if (d.mode === "splice" && Array.isArray(d.tailNodes)) {
      const prevNodes = Array.isArray(prevView.callTimeline) ? prevView.callTimeline : [];
      const startIdx = d.startIdx || 0;
      const keepCount = d.keepCount || 0;
      next.callTimeline = [...prevNodes.slice(startIdx, startIdx + keepCount), ...d.tailNodes];
    } else if (d.mode === "append" && Array.isArray(d.nodes)) {
      const prevNodes = Array.isArray(prevView.callTimeline) ? prevView.callTimeline : [];
      const minSeq = Number.isFinite(d.minSeq) ? d.minSeq : -Infinity;
      next.callTimeline = [...prevNodes.filter((n) => n.seq >= minSeq && n.seq <= d.afterSeq), ...d.nodes];
    }
  }
  if (patch.conversationsDelta) {
    const cd = patch.conversationsDelta;
    if (cd.mode === "replace" && Array.isArray(cd.items)) {
      next.conversations = cd.items;
    } else if (cd.mode === "patch") {
      const byId = new Map((prevView.conversations || []).map((c) => [c.conversationId, c]));
      for (const c of cd.upsert || []) byId.set(c.conversationId, c);
      next.conversations = Array.isArray(cd.orderIds)
        ? cd.orderIds.map((id) => byId.get(id)).filter(Boolean)
        : [...byId.values()];
    }
  }
  return next;
}

/** 为快照中各视图写入远程同步时间标签 */
export function applySyncLabel(snap) {
  const syncLabel = `远程只读镜像 · 同步于 ${formatBeijingTime(snap.syncedAt || snap.receivedAt)}`;
  if (snap.health) {
    for (const sid of Object.keys(snap.health)) {
      if (snap.health[sid]) snap.health[sid] = { ...snap.health[sid], dataDir: syncLabel };
    }
  }
  for (const key of Object.keys(snap.summaries || {})) {
    const v = snap.summaries[key];
    if (v?.health) snap.summaries[key] = { ...v, health: { ...v.health, dataDir: syncLabel } };
  }
}

/** 将整包增量补丁合入内存主快照 */
export function applyDeltaSnapshot(prevSnap, payload) {
  if (!prevSnap || !prevSnap.summaries) return { ok: false, reason: "no_base" };
  if (!payload.baseRevision || prevSnap.revision !== payload.baseRevision) {
    return { ok: false, reason: "revision_mismatch", serverRevision: prevSnap.revision || null };
  }
  const nextSummaries = { ...prevSnap.summaries };
  const nextViewRevs = { ...(prevSnap.viewRevs || {}) };
  for (const existingKey of Object.keys(prevSnap.summaries)) {
    if (!nextViewRevs[existingKey]) nextViewRevs[existingKey] = prevSnap.revision || "init";
  }
  for (const key of payload.removedViewKeys || []) {
    delete nextSummaries[key];
    delete nextViewRevs[key];
  }
  for (const [key, patch] of Object.entries(payload.viewPatches || {})) {
    const merged = applyViewPatch(prevSnap.summaries[key], patch);
    if (!merged) return { ok: false, reason: `missing_view_base:${key}`, serverRevision: prevSnap.revision };
    nextSummaries[key] = merged;
    nextViewRevs[key] = hashSummaryView(merged);
  }

  let nextSourcesByFilter = prevSnap.sourcesByFilter;
  if (payload.sourcesByFilter !== undefined || Array.isArray(payload.prunedSourceFilterKeys)) {
    nextSourcesByFilter = payload.replaceSourcesByFilter ? {} : { ...(prevSnap.sourcesByFilter || {}) };
    for (const [k, v] of Object.entries(payload.sourcesByFilter || {})) {
      if (v === null) delete nextSourcesByFilter[k];
      else nextSourcesByFilter[k] = v;
    }
    for (const k of payload.prunedSourceFilterKeys || []) delete nextSourcesByFilter[k];
  }

  const nextSources = payload.sources ?? prevSnap.sources;
  const nextSourcesRev =
    payload.sources !== undefined
      ? crypto.createHash("sha1").update(JSON.stringify(nextSources || [])).digest("hex").slice(0, 10)
      : prevSnap.sourcesRev || "";

  const nextSnap = {
    schemaVersion: prevSnap.schemaVersion || 2,
    revision: payload.nextRevision,
    syncedAt: payload.syncedAt || new Date().toISOString(),
    receivedAt: new Date().toISOString(),
    sources: nextSources,
    sourcesRev: nextSourcesRev,
    sourcesByFilter: nextSourcesByFilter,
    resets: payload.resets !== undefined ? payload.resets : prevSnap.resets,
    calibrations: payload.calibrations !== undefined ? payload.calibrations : prevSnap.calibrations,
    health: payload.health !== undefined ? payload.health : prevSnap.health,
    summaries: nextSummaries,
    viewRevs: nextViewRevs,
  };
  applySyncLabel(nextSnap);
  return { ok: true, snapshot: nextSnap };
}

/** 按工作区、关键字、归档标记与节点窗口裁剪远程汇总视图（同步重算 byWorkspace / byModel / dailyTrend / 今日与多机占比，杜绝泄露全量未筛选指标） */
export function filterSummaryInMemory(base, workspace, search, includeArchived, nodeLimit) {
  let out = base;
  if (workspace || search || includeArchived === false) {
    const q = (search || "").toLowerCase();
    const convs = (base.conversations || []).filter((c) => {
      if (includeArchived === false && c.archived) return false;
      if (workspace && c.workspaceName !== workspace) return false;
      if (q && !`${c.title || ""} ${c.workspaceName || ""} ${c.primaryModel || ""}`.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
    const convIdSet = new Set(convs.map((c) => c.conversationId));
    const timeline = (base.callTimeline || []).filter((n) => convIdSet.has(n.conversationId));
    const sum = (fn) => convs.reduce((a, c) => a + (Number(fn(c)) || 0), 0);
    const callCount = sum((c) => c.callCount);
    const inputTokens = sum((c) => c.inputTokens);
    const cacheReadTokens = sum((c) => c.cacheReadTokens);
    const totalTokens = sum((c) => c.totalTokens);
    const denom = inputTokens + cacheReadTokens;
    const todayKey = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10);
    let todayTotalTokens = 0;
    let todayEstimatedCostUsd = 0;
    const dayMap = new Map();
    const modelFromSteps = new Map();
    for (const n of timeline) {
      const nTok = Number(n.totalTokens) || 0;
      const nCost = Number(n.estimatedCostUsd) || 0;
      const nIn = Number(n.inputTokens) || 0;
      const nCr = Number(n.cacheReadTokens) || 0;
      const nOut = Number(n.outputTokens) || 0;
      const nTh = Number(n.thinkingTokens) || 0;
      const ts = Date.parse(n.timestamp || "");
      const mName = n.modelName || "unknown";
      const mId = n.modelId || mName;
      if (Number.isFinite(ts)) {
        const dKey = new Date(ts + 8 * 3_600_000).toISOString().slice(0, 10);
        if (dKey === todayKey) {
          todayTotalTokens += nTok;
          todayEstimatedCostUsd += nCost;
        }
        let d = dayMap.get(dKey);
        if (!d) {
          d = { bucketKey: dKey, label: dKey.slice(5), callCount: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, thinkingTokens: 0, totalTokens: 0, estimatedCostUsd: 0, _m: new Map() };
          dayMap.set(dKey, d);
        }
        d.callCount += 1; d.inputTokens += nIn; d.cacheReadTokens += nCr; d.outputTokens += nOut; d.thinkingTokens += nTh; d.totalTokens += nTok; d.estimatedCostUsd += nCost;
        let dm = d._m.get(mName);
        if (!dm) { dm = { modelName: mName, modelId: mId, callCount: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostUsd: 0 }; d._m.set(mName, dm); }
        dm.callCount += 1; dm.inputTokens += nIn; dm.cacheReadTokens += nCr; dm.outputTokens += nOut; dm.totalTokens += nTok; dm.estimatedCostUsd += nCost;
      }
      let m = modelFromSteps.get(mName);
      if (!m) { m = { modelName: mName, modelId: mId, callCount: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostUsd: 0, cacheSavedUsd: 0 }; modelFromSteps.set(mName, m); }
      m.callCount += 1; m.inputTokens += nIn; m.cacheReadTokens += nCr; m.outputTokens += nOut; m.totalTokens += nTok; m.estimatedCostUsd += nCost; m.cacheSavedUsd += Number(n.cacheSavedUsd) || 0;
    }
    const wsMap = new Map();
    const modelFromConvs = new Map();
    for (const c of convs) {
      const wsName = c.workspaceName || "未归类";
      let w = wsMap.get(wsName);
      if (!w) { w = { workspaceName: wsName, conversationCount: 0, callCount: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostUsd: 0, cacheSavedUsd: 0, lastActiveAt: "" }; wsMap.set(wsName, w); }
      w.conversationCount += 1; w.callCount += Number(c.callCount) || 0; w.inputTokens += Number(c.inputTokens) || 0; w.cacheReadTokens += Number(c.cacheReadTokens) || 0; w.outputTokens += Number(c.outputTokens) || 0; w.totalTokens += Number(c.totalTokens) || 0; w.estimatedCostUsd += Number(c.estimatedCostUsd) || 0; w.cacheSavedUsd += Number(c.cacheSavedUsd) || 0;
      if ((c.lastModifiedAt || "") > w.lastActiveAt) w.lastActiveAt = c.lastModifiedAt || "";
      const pm = c.primaryModel || "unknown";
      let mc = modelFromConvs.get(pm);
      if (!mc) { mc = { modelName: pm, modelId: pm, callCount: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostUsd: 0, cacheSavedUsd: 0 }; modelFromConvs.set(pm, mc); }
      mc.callCount += Number(c.callCount) || 0; mc.inputTokens += Number(c.inputTokens) || 0; mc.cacheReadTokens += Number(c.cacheReadTokens) || 0; mc.outputTokens += Number(c.outputTokens) || 0; mc.totalTokens += Number(c.totalTokens) || 0; mc.estimatedCostUsd += Number(c.estimatedCostUsd) || 0; mc.cacheSavedUsd += Number(c.cacheSavedUsd) || 0;
    }
    const rawModels = timeline.length >= callCount && timeline.length > 0 ? [...modelFromSteps.values()] : [...modelFromConvs.values()];
    const byModel = rawModels
      .map((m) => { const p = m.inputTokens + m.cacheReadTokens; return { ...m, cacheHitRate: p > 0 ? m.cacheReadTokens / p : 0, shareOfTotalTokens: totalTokens > 0 ? m.totalTokens / totalTokens : 0 }; })
      .sort((a, b) => b.totalTokens - a.totalTokens);
    const byWorkspace = [...wsMap.values()]
      .map((w) => { const p = w.inputTokens + w.cacheReadTokens; return { ...w, cacheHitRate: p > 0 ? w.cacheReadTokens / p : 0 }; })
      .sort((a, b) => b.totalTokens - a.totalTokens);
    const dailyTrend = [...dayMap.values()]
      .sort((a, b) => a.bucketKey.localeCompare(b.bucketKey))
      .map(({ _m, ...rest }) => ({ ...rest, models: [..._m.values()].sort((a, b) => b.totalTokens - a.totalTokens) }));
    const hasPeerSplit = base.totals?.peerTotalTokens !== undefined || convs.some((c) => Boolean(c.peerId));
    const peerTotalTokens = hasPeerSplit ? Math.min(totalTokens, sum((c) => (c.peerId ? c.totalTokens : 0))) : undefined;
    const localTotalTokens = hasPeerSplit ? Math.max(0, totalTokens - (peerTotalTokens || 0)) : undefined;
    out = {
      ...base,
      conversations: convs,
      callTimeline: timeline,
      byModel,
      byWorkspace,
      dailyTrend,
      totals: {
        ...base.totals,
        conversationCount: convs.length,
        subagentCount: convs.filter((c) => Boolean(c.parentConversationId)).length,
        callCount,
        inputTokens,
        cacheReadTokens,
        outputTokens: sum((c) => c.outputTokens),
        thinkingTokens: sum((c) => c.thinkingTokens),
        responseTokens: sum((c) => c.responseTokens),
        totalTokens,
        cacheHitRate: denom > 0 ? cacheReadTokens / denom : 0,
        estimatedCostUsd: sum((c) => c.estimatedCostUsd),
        cacheSavedUsd: sum((c) => c.cacheSavedUsd),
        todayTotalTokens,
        todayEstimatedCostUsd,
        ...(hasPeerSplit ? { localTotalTokens, peerTotalTokens } : {}),
      },
    };
  }
  if (Number.isFinite(nodeLimit) && nodeLimit >= 0 && Array.isArray(out.callTimeline) && out.callTimeline.length > nodeLimit) {
    out = { ...out, callTimeline: nodeLimit === 0 ? [] : out.callTimeline.slice(-nodeLimit) };
  }
  return out;
}

/** 响应出网前折叠子代理并剥离前端零引用死字段与空 cacheTtl（保持主会话数值与详情按需读取不变） */
export function slimSummaryForWire(summary) {
  if (!summary || typeof summary !== "object") return summary;
  const collapsedConvs = collapseConversationsForWire(summary.conversations);
  const slimConvs = Array.isArray(collapsedConvs)
    ? collapsedConvs.map((c) => {
        if (!c || typeof c !== "object") return c;
        const {
          workspaceUri: _wu,
          workspacePath: _wp,
          stepCount: _sc,
          createdAt: _ca,
          sourceUpdatedAt: _su,
          status: _st,
          firstPromptPreview: _fp,
          cacheTtl,
          ...rest
        } = c;
        const keepTtl =
          !rest.parentConversationId &&
          cacheTtl &&
          typeof cacheTtl === "object" &&
          (cacheTtl.lastEventGapMs !== null || cacheTtl.maxKeptGapMs !== null);
        if (!keepTtl) return rest;
        const { buckets: _b, ...compactTtl } = cacheTtl;
        return { ...rest, cacheTtl: compactTtl };
      })
    : summary.conversations;
  for (const key of ["estimatedCostUsd", "cacheSavedUsd"]) {
    const target = Number(summary.totals?.[key]);
    if (!Number.isFinite(target) || !Array.isArray(slimConvs) || slimConvs.length === 0) continue;
    const lastIndex = slimConvs.length - 1;
    const sumBeforeLast = slimConvs.slice(0, lastIndex).reduce((acc, c) => acc + (Number(c?.[key]) || 0), 0);
    const reconciledLast = target - sumBeforeLast;
    if (slimConvs[lastIndex] && typeof slimConvs[lastIndex] === "object" && Number(slimConvs[lastIndex][key]) !== reconciledLast) {
      slimConvs[lastIndex][key] = reconciledLast;
    }
  }
  const slimTimeline = Array.isArray(summary.callTimeline)
    ? summary.callTimeline.map((n) => {
        if (!n || typeof n !== "object") return n;
        const {
          rootConversationId: _ri,
          rootConversationTitle: _rt,
          cumulativeTokens: _ct,
          modelCumulativeTokens: _mt,
          ...rest
        } = n;
        return rest;
      })
    : summary.callTimeline;
  const slimWs = Array.isArray(summary.byWorkspace)
    ? summary.byWorkspace.map((w) => {
        if (!w || typeof w !== "object" || !("workspacePath" in w)) return w;
        const { workspacePath: _wp, ...rest } = w;
        return rest;
      })
    : summary.byWorkspace;
  return { ...summary, conversations: slimConvs, callTimeline: slimTimeline, byWorkspace: slimWs };
}

/** 从远程汇总快照与调用时间线合成单会话脱敏详情 */
export function buildSyntheticConversationDetail(snap, convId, source) {
  const summaries = snap?.summaries || {};
  const candidates = [
    summaries[`${source}|all|`],
    summaries["all|all|"],
    summaries[`${source}|7d|`],
    summaries["all|7d|"],
  ].filter(Boolean);
  for (const s of candidates) {
    const found = (s.conversations || []).find((c) => c.conversationId === convId);
    if (!found) continue;
    const steps = (s.callTimeline || [])
      .filter((n) => n.conversationId === convId)
      .map((n, i) => {
        const inputTokens = Number(n.inputTokens) || 0;
        const cacheReadTokens = Number(n.cacheReadTokens) || 0;
        const outputTokens = Number(n.outputTokens) || 0;
        const thinkingTokens = Number(n.thinkingTokens) || 0;
        const callIndex = Number.isFinite(Number(n.callIndex)) ? Number(n.callIndex) : i;
        return {
          callIndex,
          stepIndex: Number.isFinite(Number(n.stepIndex)) ? Number(n.stepIndex) : callIndex + 1,
          timestamp: n.timestamp || "",
          modelName: n.modelName || found.primaryModel || "",
          modelId: n.modelId || "",
          inputTokens,
          cacheReadTokens,
          outputTokens,
          thinkingTokens,
          responseTokens: Number(n.responseTokens) || (thinkingTokens > 0 ? Math.max(0, outputTokens - thinkingTokens) : outputTokens),
          totalTokens: Number(n.totalTokens) || inputTokens + cacheReadTokens + outputTokens,
          contextUsed: Number(n.contextUsed) || inputTokens + cacheReadTokens,
          contextLimit: Number(n.contextLimit) || Number(found.contextLimit) || 0,
          cacheHitRate: Number(n.cacheHitRate) || (inputTokens + cacheReadTokens > 0 ? cacheReadTokens / (inputTokens + cacheReadTokens) : 0),
          estimatedCostUsd: Number(n.estimatedCostUsd) || 0,
          cacheSavedUsd: Number(n.cacheSavedUsd) || 0,
          latencyMs: Number(n.latencyMs) || 0,
          ttftMs: Number(n.ttftMs) || 0,
          outputTps: Number(n.outputTps) || 0,
          streamingTps: Number(n.streamingTps) || 0,
          dataSource: "hybrid",
          toolNames: Array.isArray(n.toolNames) ? n.toolNames : [],
        };
      });
    return { ...found, steps, toolUsageCounts: {} };
  }
  return null;
}

const PEER_ONLINE_MAX_AGE_MS = 30 * 60_000;
const PEER_STALE_MAX_AGE_MS = 6 * 3_600_000;

function buildSourceLookup(sources) {
  const keyToSource = new Map();
  const sourceById = new Map();
  const cmp = (a, b) => (a.id === b.id ? 0 : a.id === "native" ? -1 : b.id === "native" ? 1 : a.id.localeCompare(b.id));
  for (const s of Array.isArray(sources) ? sources : []) {
    if (!s?.id) continue;
    sourceById.set(s.id, s);
    const ak = typeof s.accountKey === "string" ? s.accountKey.trim() : "";
    if (!ak) continue;
    const prev = keyToSource.get(ak);
    if (!prev || cmp(s, prev) < 0) keyToSource.set(ak, s);
  }
  return { keyToSource, sourceById };
}

function resolvePeerAccTargetId(acc, peerId, keyToSource, sourceById) {
  if (acc?.kind === "pi" || String(acc?.sourceId || "").startsWith("pi:")) {
    return acc.sourceId && sourceById.has(acc.sourceId) ? acc.sourceId : `peer:${peerId}:${acc.sourceId || "pi:google-ai-ultra"}`;
  }
  const ak = typeof acc?.accountKey === "string" ? acc.accountKey.trim() : "";
  if (ak) return keyToSource.has(ak) ? keyToSource.get(ak).id : `peer:${peerId}:${acc.sourceId || "default"}`;
  if (acc?.targetSourceId && sourceById.has(acc.targetSourceId)) return acc.targetSourceId;
  if (acc?.sourceId && sourceById.has(acc.sourceId)) return acc.sourceId;
  return `peer:${peerId}:${acc?.sourceId || "default"}`;
}

/** 从云端 peerStore 状态提取各台副机的同步健康摘要（与本机 peerLedger.ts 保持一致阈值；传入 scope 时按当前源/周期/模型过滤，仅保留有数据的副机） */
export function buildRemotePeerSyncStatuses(peerState, nowMs = Date.now(), scope = null) {
  const peers = peerState?.peers && typeof peerState.peers === "object" ? Object.values(peerState.peers) : [];
  if (peers.length === 0) return [];
  const sourceParam = scope ? String(scope.sourceParam || "all").trim() || "all" : "";
  if (isClaudeSourceId(sourceParam)) return [];
  const modelQuery = scope ? String(scope.modelQuery || "").trim() : "";
  const { keyToSource, sourceById } = scope ? buildSourceLookup(scope.baseSources) : { keyToSource: new Map(), sourceById: new Map() };
  const qw = scope?.quotaWindow;
  const qwMode = String(qw?.mode || "all").trim();
  const baseStartMs = qw?.windowStart ? Date.parse(qw.windowStart) : NaN;
  const baseEndMs = qw?.windowEnd ? Date.parse(qw.windowEnd) : NaN;
  const isUnboundedIdle = Boolean(scope && qw && qwMode !== "all" && !Number.isFinite(baseStartMs) && !Number.isFinite(baseEndMs));
  const mergedIdsByPeer = new Map();
  if (Array.isArray(scope?.mergedConversations)) {
    for (const c of scope.mergedConversations) {
      if (!c?.peerId || !c.conversationId) continue;
      if ((Number(c.totalTokens) || 0) <= 0 && (Number(c.callCount) || 0) <= 0) continue;
      let set = mergedIdsByPeer.get(c.peerId);
      if (!set) { set = new Set(); mergedIdsByPeer.set(c.peerId, set); }
      set.add(c.conversationId);
    }
  }
  const out = [];
  for (const p of peers) {
    if (!p || typeof p !== "object" || !Array.isArray(p.accounts) || isClaudeOnlyPeer(p)) continue;
    const peerId = String(p.peerId || "").trim() || "peer";
    const syncedAt = typeof p.syncedAt === "string" ? p.syncedAt : "";
    const syncedMs = Date.parse(syncedAt);
    const ageMs = Number.isFinite(syncedMs) ? Math.max(0, nowMs - syncedMs) : -1;
    const status =
      ageMs >= 0 && ageMs <= PEER_ONLINE_MAX_AGE_MS
        ? "online"
        : ageMs >= 0 && ageMs <= PEER_STALE_MAX_AGE_MS
          ? "stale"
          : "offline";
    let conversationCount = 0;
    let hasLifetimeBaseline = false;
    if (!scope) {
      for (const acc of p.accounts) {
        if (Array.isArray(acc?.conversations)) conversationCount += acc.conversations.length;
        if (Number.isFinite(Number(acc?.lifetimeTotalTokens)) && Number(acc?.lifetimeTotalTokens) > 0) hasLifetimeBaseline = true;
      }
    } else {
      const matchedIds = new Set(mergedIdsByPeer.get(peerId) || []);
      for (const acc of p.accounts) {
        if (isClaudePeerAcc(acc)) continue;
        if (Number.isFinite(Number(acc?.lifetimeTotalTokens)) && Number(acc?.lifetimeTotalTokens) > 0) hasLifetimeBaseline = true;
        if (!Array.isArray(acc?.conversations) || acc.conversations.length === 0) continue;
        const targetId = resolvePeerAccTargetId(acc, peerId, keyToSource, sourceById);
        if (sourceParam !== "all" && targetId !== sourceParam) continue;
        const sw = scope.sourceWindows?.[targetId];
        const sMs = sw && Number.isFinite(sw.startMs) ? sw.startMs : baseStartMs;
        const eMs = sw && Number.isFinite(sw.endMs) ? sw.endMs : baseEndMs;
        if (isUnboundedIdle && !Number.isFinite(sMs) && !Number.isFinite(eMs)) continue;
        for (const conv of acc.conversations) {
          if (!conv?.conversationId || matchedIds.has(conv.conversationId)) continue;
          const idx = getPeerConvIndex(conv);
          if (idx.steps.length === 0) continue;
          if (Number.isFinite(sMs) && idx.maxTs < sMs) continue;
          if (Number.isFinite(eMs) && idx.minTs >= eMs) continue;
          const hit = idx.steps.some((st) => {
            if (Number.isFinite(sMs) && st._ts < sMs) return false;
            if (Number.isFinite(eMs) && st._ts >= eMs) return false;
            return matchesModelQuery(st.modelName || conv.primaryModel || "", st.modelId || "", modelQuery);
          });
          if (hit) matchedIds.add(conv.conversationId);
        }
      }
      conversationCount = matchedIds.size;
      if (conversationCount === 0) continue;
    }
    out.push({
      peerId,
      label: (typeof p.label === "string" && p.label.trim()) || peerId,
      syncedAt,
      ageMs,
      status,
      conversationCount,
      hasLifetimeBaseline,
    });
  }
  return out.sort((a, b) => a.peerId.localeCompare(b.peerId));
}

/** 剥离同源 /assets/* 上的 crossorigin（避免 Safari 为匿名连接重做跨洋第二次 TLS 握手；保持外链 CSS 独立缓存，确保 GET / 维持 ~2KB 单包直出） */
export function optimizeAppHtml(rawHtml) {
  return String(rawHtml || "").replace(
    /(<(?:script|link)\b[^>]*?)\s+crossorigin(?:="[^"]*")?([^>]*?\b(?:src|href)="\/assets\/[^>]*>)/gi,
    "$1$2"
  );
}

/** 提取构建产物 index.html 中的首屏静态指纹资产路径，供 Service Worker 在 install 阶段原子预热防发版后首次打开白屏 */
export function extractEntryAssetUrls(rawHtml) {
  const seen = new Set();
  const re = /\b(?:src|href)="(\/assets\/[^"]+)"/gi;
  let m;
  while ((m = re.exec(String(rawHtml || ""))) !== null) {
    seen.add(m[1]);
  }
  return [...seen];
}

/** 按客户端 Accept-Encoding 以 Brotli/Gzip 压缩并缓存 HTML 响应 */
function compressAsync(method, input, options) {
  return new Promise((resolve, reject) => {
    zlib[method](input, options, (err, output) => {
      if (err) reject(err);
      else resolve(output);
    });
  });
}

export async function sendCompressedHtml(res, status, html, extraHeaders = {}, req = null, htmlCache = null, cacheKey = "") {
  const baseHeaders = { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", ...extraHeaders };
  const ae = String(req?.headers?.["accept-encoding"] || "");
  const wantBr = /\bbr\b/i.test(ae);
  const wantGz = !wantBr && /\bgzip\b/i.test(ae);
  if (htmlCache && cacheKey) {
    let hit = htmlCache.get(cacheKey);
    if (!hit) {
      hit = { raw: Buffer.from(html, "utf8"), br: null, gz: null };
      if (htmlCache.size >= 24) htmlCache.delete(htmlCache.keys().next().value);
      htmlCache.set(cacheKey, hit);
    }
    if (wantBr) {
      if (!hit.br) hit.br = await compressAsync("brotliCompress", hit.raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } });
      res.writeHead(status, { ...baseHeaders, "Content-Encoding": "br", Vary: "Accept-Encoding", "Content-Length": String(hit.br.length) });
      res.end(hit.br);
      return;
    }
    if (wantGz) {
      if (!hit.gz) hit.gz = await compressAsync("gzip", hit.raw, { level: 4 });
      res.writeHead(status, { ...baseHeaders, "Content-Encoding": "gzip", Vary: "Accept-Encoding", "Content-Length": String(hit.gz.length) });
      res.end(hit.gz);
      return;
    }
    res.writeHead(status, { ...baseHeaders, Vary: "Accept-Encoding", "Content-Length": String(hit.raw.length) });
    res.end(hit.raw);
    return;
  }
  const raw = Buffer.from(html, "utf8");
  if (wantBr && raw.length >= 1024) {
    const br = await compressAsync("brotliCompress", raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } });
    res.writeHead(status, { ...baseHeaders, "Content-Encoding": "br", Vary: "Accept-Encoding", "Content-Length": String(br.length) });
    res.end(br);
    return;
  }
  if (wantGz && raw.length >= 1024) {
    const gz = await compressAsync("gzip", raw, { level: 4 });
    res.writeHead(status, { ...baseHeaders, "Content-Encoding": "gzip", Vary: "Accept-Encoding", "Content-Length": String(gz.length) });
    res.end(gz);
    return;
  }
  res.writeHead(status, { ...baseHeaders, "Content-Length": String(raw.length) });
  res.end(raw);
}

/** 将当前 7d 实时官方 liveQuota 叠加到远程只读校准表（按账号源严格隔离副机采样并保留既有 externalCostUsd，防止跨账号串扰与另端补录丢失） */
export function overlayLiveCalibrations(baseEntries, snap, peerState, sourceParam = "all") {
  const out = { ...(baseEntries && typeof baseEntries === "object" ? baseEntries : {}) };
  if (!snap?.summaries || isClaudeSourceId(sourceParam) || sourceParam.startsWith("pi:") || sourceParam.includes(":pi:")) return out;
  const sources = Array.isArray(snap.sources) ? snap.sources : [];
  const allowAllSource = sourceParam !== "all" || sources.length <= 1;
  if (!allowAllSource) return out;
  const { keyToSource, sourceById } = buildSourceLookup(sources);
  const effectiveSource = sourceParam !== "all" ? sourceParam : (sources.length === 1 ? sources[0]?.id || "" : "");
  const peers = peerState?.peers && typeof peerState.peers === "object" ? Object.values(peerState.peers) : [];
  for (const poolKey of ["pool:gemini", "pool:claude"]) {
    const viewKey = sourceParam !== "all" && sources.length > 1
      ? (snap.summaries[`${sourceParam}|7d|${poolKey}`] ? `${sourceParam}|7d|${poolKey}` : snap.summaries[`${sourceParam}|7d|`] ? `${sourceParam}|7d|` : null)
      : resolveSummaryViewKey(snap.summaries, sourceParam, "7d", poolKey);
    const view = viewKey ? snap.summaries[viewKey] : null;
    const qw = view?.quotaWindow;
    if (!qw || qw.mode !== "7d" || qw.isIdleReset || !qw.windowStart) continue;
    const startMs = Date.parse(qw.windowStart);
    const endMs = qw.windowEnd ? Date.parse(qw.windowEnd) : 0;
    let bestLive = view.liveQuota?.[poolKey] || null;
    let bestMs = bestLive ? Date.parse(bestLive.updatedAt || "") : NaN;
    for (const p of peers) {
      const peerId = String(p?.peerId || "").trim() || "peer";
      for (const acc of p?.accounts || []) {
        if (isClaudePeerAcc(acc) || acc?.kind === "pi" || String(acc?.sourceId || "").startsWith("pi:")) continue;
        const targetId = resolvePeerAccTargetId(acc, peerId, keyToSource, sourceById);
        if (effectiveSource && targetId !== effectiveSource) continue;
        const lq = acc?.liveQuota?.[poolKey];
        if (!lq) continue;
        const ms = Date.parse(lq.updatedAt || "");
        if (Number.isFinite(ms) && (!Number.isFinite(bestMs) || ms > bestMs)) {
          bestLive = lq;
          bestMs = ms;
        }
      }
    }
    if (!bestLive || !Number.isFinite(bestMs)) continue;
    if (!Number.isFinite(bestLive.remainingPct) || bestLive.remainingPct < 0 || bestLive.remainingPct >= 100) continue;
    if (bestLive.windowStart && bestLive.windowStart !== qw.windowStart) continue;
    if ((startMs > 0 && bestMs < startMs) || (endMs > 0 && bestMs >= endMs)) continue;
    const sampleCost = typeof bestLive.poolCostUsdAtSample === "number" && bestLive.poolCostUsdAtSample >= 0
      ? bestLive.poolCostUsdAtSample
      : Number(view.totals?.estimatedCostUsd) || 0;
    const sampleTokens = typeof bestLive.poolTokensAtSample === "number" && bestLive.poolTokensAtSample >= 0
      ? bestLive.poolTokensAtSample
      : Number(view.totals?.totalTokens) || 0;
    if (sampleTokens <= 0) continue;
    const calKey = `${poolKey}:${qw.windowStart}`;
    const prev = out[calKey];
    const prevMs = prev ? Date.parse(prev.calibratedAt || "") : NaN;
    // 同窗口键内剩余%大幅跳升（>=15pp）视为官方中途补满，不覆盖旧校准，待主机新窗口键同步后自然接管
    if (prev && Number.isFinite(prev.remainingPct) && bestLive.remainingPct - prev.remainingPct >= 15) continue;
    if (!prev || !Number.isFinite(prevMs) || bestMs >= prevMs) {
      const preservedExt = prev && typeof prev.externalCostUsd === "number" && prev.externalCostUsd > 0
        ? { externalCostUsd: prev.externalCostUsd }
        : {};
      out[calKey] = {
        remainingPct: Math.round(bestLive.remainingPct * 10) / 10,
        calibratedCostUsd: sampleCost,
        calibratedTokens: sampleTokens,
        calibratedAt: new Date(bestMs).toISOString(),
        ...preservedExt,
      };
    }
  }
  return out;
}
