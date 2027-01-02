/**
 * Input: 远程看板经过筛选的 ConversationUsageSummary 数组。
 * Output: collapseConversationsForWire，将子代理与同线程运行折叠成可供首屏列表使用的主会话聚合记录。
 * Pos: 远程看板首屏会话载荷压缩层，详情仍由 /api/conversations/:id 从原始快照按需读取。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */

const WIRE_CONVERSATION_FIELDS = [
  "conversationId", "title", "workspaceName", "parentConversationId", "nestingDepth", "agentName", "archived",
  "lastModifiedAt", "models", "primaryModel", "callCount", "inputTokens", "cacheReadTokens", "outputTokens",
  "thinkingTokens", "responseTokens", "totalTokens", "cacheHitRate", "peakContextUsed", "latestContextUsed",
  "contextLimit", "totalLatencyMs", "estimatedCostUsd", "cacheSavedUsd", "subagentCount", "sourceId", "sourceLabel",
  "t3ThreadId", "runTitle", "orchestrator", "swarm", "cacheTtl", "activeDays",
];

function addConversationMetric(target, source, key) {
  const value = Number(source?.[key]);
  if (Number.isFinite(value)) target[key] = (Number(target[key]) || 0) + value;
}

function compactConversationRecord(conv, isRoot) {
  const out = {};
  for (const key of WIRE_CONVERSATION_FIELDS) {
    if (conv && Object.prototype.hasOwnProperty.call(conv, key)) out[key] = conv[key];
  }
  if (!isRoot) {
    delete out.cacheTtl;
    delete out.activeDays;
    delete out.sourceId;
    delete out.sourceLabel;
    delete out.orchestrator;
    delete out.swarm;
  }
  return out;
}

/** 将主会话与子代理/同线程运行折叠为一条首屏记录，详情仍由 /api/conversations/:id 从原始快照按需读取。 */
export function collapseConversationsForWire(conversations) {
  if (!Array.isArray(conversations) || conversations.length < 2) return conversations;
  const byId = new Map(conversations.filter((c) => c?.conversationId).map((c) => [c.conversationId, c]));
  const resolveTop = (conv) => {
    let cur = conv;
    const seen = new Set([cur?.conversationId]);
    while (cur?.parentConversationId && byId.has(cur.parentConversationId) && !seen.has(cur.parentConversationId)) {
      seen.add(cur.parentConversationId);
      cur = byId.get(cur.parentConversationId);
    }
    return cur || conv;
  };
  const buckets = new Map();
  for (const conv of conversations) {
    if (!conv || typeof conv !== "object") continue;
    const top = resolveTop(conv);
    const key = top?.t3ThreadId ? `t3:${top.t3ThreadId}` : `conv:${top?.conversationId || conv.conversationId}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { topRuns: [], subagents: [] };
      buckets.set(key, bucket);
    }
    if (conv.conversationId === top?.conversationId && !conv.parentConversationId) bucket.topRuns.push(conv);
    else bucket.subagents.push(conv);
  }
  const out = [];
  for (const { topRuns, subagents } of buckets.values()) {
    topRuns.sort((a, b) => String(b.lastModifiedAt || "").localeCompare(String(a.lastModifiedAt || "")));
    subagents.sort((a, b) => String(b.lastModifiedAt || "").localeCompare(String(a.lastModifiedAt || "")));
    const root = topRuns[0] || subagents[0];
    if (!root) continue;
    const members = [root, ...topRuns.slice(1), ...subagents];
    const compact = compactConversationRecord(root, true);
    const modelSet = new Set();
    const activeDays = new Set();
    let latestModifiedAt = String(root.lastModifiedAt || "");
    let peakContextUsed = 0;
    let contextLimit = 0;
    for (const member of members) {
      for (const model of Array.isArray(member.models) ? member.models : []) if (model) modelSet.add(model);
      if (member.primaryModel) modelSet.add(member.primaryModel);
      for (const day of Array.isArray(member.activeDays) ? member.activeDays : []) if (day) activeDays.add(day);
      if (String(member.lastModifiedAt || "") > latestModifiedAt) latestModifiedAt = String(member.lastModifiedAt || "");
      peakContextUsed = Math.max(peakContextUsed, Number(member.peakContextUsed) || 0);
      contextLimit = Math.max(contextLimit, Number(member.contextLimit) || 0);
    }
    for (const key of ["callCount", "inputTokens", "cacheReadTokens", "outputTokens", "thinkingTokens", "responseTokens", "totalTokens", "totalLatencyMs", "estimatedCostUsd", "cacheSavedUsd"]) {
      compact[key] = 0;
      for (const member of members) addConversationMetric(compact, member, key);
    }
    const promptTokens = (Number(compact.inputTokens) || 0) + (Number(compact.cacheReadTokens) || 0);
    compact.cacheHitRate = promptTokens > 0 ? compact.cacheReadTokens / promptTokens : 0;
    compact.lastModifiedAt = latestModifiedAt;
    compact.models = [...modelSet];
    compact.peakContextUsed = peakContextUsed;
    compact.contextLimit = contextLimit;
    compact.subagentCount = subagents.length;
    if (activeDays.size > 0) compact.activeDays = [...activeDays].sort();
    out.push(compact);
  }
  return out.sort((a, b) => String(b.lastModifiedAt || "").localeCompare(String(a.lastModifiedAt || "")));
}
