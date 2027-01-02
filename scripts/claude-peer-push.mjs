/**
 * Input: Node 20+ 内置模块、环境变量（MITOK_CLOUD_URL/MITOK_PUSH_TOKEN/HOST_LABEL/CLAUDE_PROJECTS_DIRS/CLAUDE_USAGE_LATEST/CLAUDE_LIMIT_STATE/CLAUDE_SCAN_CACHE/CLAUDE_PUSH_STATE/CLAUDE_MAX_DAYS/CLAUDE_ANONYMIZE_TITLES）与本地 Claude Code JSONL 会话日志及可选 sessions-index.json。
 * Output: 导出 cleanClaudeTitle、parseResetTimeIso、normalizeClaudeModelName、calculateClaudeStepCost、scanClaudeProjectsIncremental、buildClaudePeerPayload 与 runClaudePeerPush；零第三方依赖增量扫描 ~/.claude/projects JSONL、提取真实会话名与项目短名并附带官方 5h/7d 限额快照，gzip 增量推送至 MiTok Cloud Run /api/peer-ledger（按主机拆分为独立 claude:<host> 账号，不混入 Antigravity/Gemini 池）。
 * Pos: 独立 Claude 订阅机器（A / B VPS）轻量化增量采集与 Cloud Run 上报脚本（scripts/claude-peer-push.mjs，兼容 Node 20+ 与 Node 22）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { pathToFileURL } from "node:url";

const TOKENS_PER_MILLION = 1_000_000;
const CLAUDE_MODEL_PRICING = [
  { pattern: "fable 5.2", input: 8.0, cacheWrite: 10.0, cacheRead: 0.2, output: 40.0 },
  { pattern: "fable", input: 10.0, cacheWrite: 12.5, cacheRead: 1.0, output: 50.0 },
  { pattern: "opus 5.5", input: 4.0, cacheWrite: 5.0, cacheRead: 0.2, output: 20.0 },
  { pattern: "opus", input: 5.0, cacheWrite: 6.25, cacheRead: 0.5, output: 25.0 },
  { pattern: "sonnet 5.5", input: 2.0, cacheWrite: 2.5, cacheRead: 0.1, output: 10.0 },
  { pattern: "sonnet 5", input: 2.0, cacheWrite: 2.5, cacheRead: 0.2, output: 10.0 },
  { pattern: "sonnet", input: 3.0, cacheWrite: 3.75, cacheRead: 0.3, output: 15.0 },
  { pattern: "haiku 5.5", input: 0.1, cacheWrite: 0.125, cacheRead: 0.01, output: 0.5 },
  { pattern: "haiku", input: 1.0, cacheWrite: 1.25, cacheRead: 0.1, output: 5.0 },
];
const MONTH_MAP = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

function sha1Short(val) {
  return crypto.createHash("sha1").update(JSON.stringify(val) ?? "").digest("hex").slice(0, 16);
}

function roundUsd6(n) {
  return Number.isFinite(n) ? Math.round(n * 1e6) / 1e6 : 0;
}

function toNonNegInt(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

function isClaudeModelId(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (!s || s === "<synthetic>") return false;
  return s.includes("claude") || s.includes("opus") || s.includes("sonnet") || s.includes("haiku") || s.includes("fable");
}

/** 将内部 Claude 模型 ID 归一为简洁可读名（如 claude-opus-5-5 -> Claude Opus 5.5） */
export function normalizeClaudeModelName(modelId) {
  const raw = String(modelId || "").trim();
  if (!raw) return "Claude";
  const cleaned = raw
    .replace(/^anthropic\//i, "")
    .replace(/-\d{8}$/, "")
    .replace(/(\d)[-_](\d)/g, "$1.$2")
    .replace(/[-_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const titled = cleaned.replace(/\b([a-z])/g, (m) => m.toUpperCase());
  return titled.toLowerCase().startsWith("claude") ? titled : `Claude ${titled}`;
}

/** 按官方 Claude API 牌价核算单步等效成本与 Prompt 缓存节省金额（USD） */
export function calculateClaudeStepCost(modelId, rawInput, rawCacheWrite, rawCacheRead, outputTokens) {
  const hay = String(modelId || "").toLowerCase().replace(/(\d)[-_](\d)/g, "$1.$2").replace(/[-_]+/g, " ");
  const rate = CLAUDE_MODEL_PRICING.find((r) => hay.includes(r.pattern)) || CLAUDE_MODEL_PRICING[3];
  const inp = toNonNegInt(rawInput);
  const cw = toNonNegInt(rawCacheWrite);
  const cr = toNonNegInt(rawCacheRead);
  const out = toNonNegInt(outputTokens);
  const estimatedCostUsd =
    (inp * rate.input + cw * rate.cacheWrite + cr * rate.cacheRead + out * rate.output) / TOKENS_PER_MILLION;
  const cacheSavedUsd = (cr * Math.max(0, rate.input - rate.cacheRead)) / TOKENS_PER_MILLION;
  return { estimatedCostUsd: roundUsd6(estimatedCostUsd), cacheSavedUsd: roundUsd6(cacheSavedUsd) };
}

/** 解析 Claude /usage 的重置时间文案或 ISO 字符串为标准 UTC ISO-8601 */
export function parseResetTimeIso(raw, nowMs = Date.now()) {
  if (typeof raw !== "string" || !raw.trim()) return "";
  const s = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}T/.test(s)) {
    const ms = Date.parse(s);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : "";
  }
  const m = /^\s*(?:([A-Za-z]{3})[a-z]*\s+(\d{1,2}),?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*([ap]m)\s*(?:\(([^)]+)\))?/i.exec(s);
  if (!m) return "";
  const [, monStr, dayStr, hhStr, mmStr, ap] = m;
  const hour = (Number(hhStr) % 12) + (ap.toLowerCase() === "pm" ? 12 : 0);
  const minute = Number(mmStr || 0);
  const now = new Date(nowMs);
  if (monStr && dayStr) {
    const mon = MONTH_MAP[monStr.toLowerCase().slice(0, 3)];
    if (!mon) return "";
    let dt = new Date(Date.UTC(now.getUTCFullYear(), mon - 1, Number(dayStr), hour, minute, 0));
    if (dt.getTime() < nowMs - 180 * 86_400_000) {
      dt = new Date(Date.UTC(now.getUTCFullYear() + 1, mon - 1, Number(dayStr), hour, minute, 0));
    }
    return dt.toISOString();
  }
  let dt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hour, minute, 0));
  if (dt.getTime() < nowMs - 3600_000) dt = new Date(dt.getTime() + 86_400_000);
  return dt.toISOString();
}

function walkJsonlFiles(roots) {
  const out = [];
  const stack = [...roots];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (!dir || !fs.existsSync(dir)) continue;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else if (ent.isFile() && ent.name.endsWith(".jsonl")) out.push(full);
    }
  }
  return out.sort();
}

const CLAUDE_SCAN_CACHE_VERSION = 3;
const STRIP_XML_BLOCK_RE = /<(?:system-reminder|command-message|command-name|command-args|local-command-stdout|local-command-caveat|ide_opened_file|ide_selection|user-prompt-submit-hook|antml:[\w-]+)[^>]*>[\s\S]*?<\/(?:system-reminder|command-message|command-name|command-args|local-command-stdout|local-command-caveat|ide_opened_file|ide_selection|user-prompt-submit-hook|antml:[\w-]+)>/gi;
const GENERIC_DIR_NAMES = new Set(["", ".", "..", "/", "root", "home", "users", "tmp", "var", "opt", "workspace", "workspaces"]);

/** 清洗 Claude Code 会话标题/首句提问：剥离系统注入 XML 标签、压平换行并截断至紧凑长度 */
export function cleanClaudeTitle(raw, maxLen = 80) {
  if (typeof raw !== "string" || !raw) return "";
  const cleaned = raw
    .replace(STRIP_XML_BLOCK_RE, " ")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned || /^caveat:\s*the messages below/i.test(cleaned) || /^warmup$/i.test(cleaned)) return "";
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1).trimEnd()}…` : cleaned;
}

function extractUserPromptText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (typeof block === "string") parts.push(block);
    else if (block && typeof block === "object" && block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join(" ");
}

function extractProjectBasename(cwd) {
  if (typeof cwd !== "string" || !cwd.trim()) return "";
  const trimmed = cwd.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return "";
  const idx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  const base = (idx >= 0 ? trimmed.slice(idx + 1) : trimmed).trim();
  if (!base || GENERIC_DIR_NAMES.has(base.toLowerCase())) return "";
  return base.slice(0, 48);
}

function readSessionsIndexMap(dirPath, cache) {
  if (cache.has(dirPath)) return cache.get(dirPath);
  const map = new Map();
  const idxPath = path.join(dirPath, "sessions-index.json");
  if (fs.existsSync(idxPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(idxPath, "utf8"));
      const entries = Array.isArray(parsed?.entries) ? parsed.entries : Array.isArray(parsed) ? parsed : [];
      for (const e of entries) {
        const sid = typeof e?.sessionId === "string" ? e.sessionId.trim() : "";
        if (!sid) continue;
        map.set(sid, {
          customTitle: cleanClaudeTitle(e.customTitle || e.title || ""),
          summary: cleanClaudeTitle(e.summary || ""),
          firstPrompt: cleanClaudeTitle(e.firstPrompt || ""),
          projectName: extractProjectBasename(e.projectPath || e.cwd || ""),
        });
      }
    } catch { /* ignore malformed sessions-index.json */ }
  }
  cache.set(dirPath, map);
  return map;
}

function mergeBetterClaudeRecord(prev, next) {
  if (!prev) return next;
  const pickNext =
    next.outputTokens !== prev.outputTokens
      ? next.outputTokens > prev.outputTokens
      : next.totalTokens !== prev.totalTokens
        ? next.totalTokens > prev.totalTokens
        : next.thinkingTokens > prev.thinkingTokens;
  const winner = pickNext ? next : prev;
  const mergedThinking = Math.min(winner.outputTokens, Math.max(prev.thinkingTokens, next.thinkingTokens));
  if (mergedThinking === winner.thinkingTokens) return winner;
  return { ...winner, thinkingTokens: mergedThinking, responseTokens: Math.max(0, winner.outputTokens - mergedThinking) };
}

function parseSingleJsonlFile(filePath) {
  const raw = fs.readFileSync(filePath, "utf8");
  const baseName = path.basename(filePath, ".jsonl");
  const isSubagent = filePath.includes(`${path.sep}subagents${path.sep}`);
  const parentFromPath = isSubagent ? path.basename(path.dirname(path.dirname(filePath))) : "";
  const records = [];
  const idxByDedupeKey = new Map();
  let detectedConvId = isSubagent ? `${parentFromPath || "sub"}:${baseName}` : baseName;
  let customTitle = "";
  let summary = "";
  let firstPrompt = "";
  let agentName = "";
  let projectName = "";

  for (const line of raw.split("\n")) {
    if (!line) continue;
    const hasUsage = line.includes('"usage"');
    const hasMeta =
      line.includes('"custom-title"') ||
      line.includes('"summary"') ||
      line.includes('"agent-name"') ||
      line.includes('"user"') ||
      (!projectName && line.includes('"cwd"'));
    if (!hasUsage && !hasMeta) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (!obj || typeof obj !== "object") continue;

    if (!isSubagent && typeof obj.sessionId === "string" && obj.sessionId.trim()) {
      detectedConvId = obj.sessionId.trim();
    } else if (isSubagent && (parentFromPath || (typeof obj.sessionId === "string" && obj.sessionId.trim()))) {
      detectedConvId = `${parentFromPath || String(obj.sessionId).trim()}:${baseName}`;
    }
    if (!projectName && typeof obj.cwd === "string") {
      projectName = extractProjectBasename(obj.cwd);
    }
    if (obj.type === "custom-title") {
      const ct = cleanClaudeTitle(obj.customTitle || obj.title || "");
      if (ct) customTitle = ct;
    } else if (obj.type === "summary") {
      const sm = cleanClaudeTitle(obj.summary || "");
      if (sm) summary = sm;
    } else if (obj.type === "agent-name") {
      const an = cleanClaudeTitle(obj.agentName || obj.name || "", 48);
      if (an) agentName = an;
    } else if (!firstPrompt && obj.type === "user" && !obj.isMeta && !obj.isCompactSummary) {
      const fp = cleanClaudeTitle(extractUserPromptText(obj.message?.content));
      if (fp) firstPrompt = fp;
    }
    if (!agentName && typeof obj.agentName === "string") {
      agentName = cleanClaudeTitle(obj.agentName, 48);
    }

    if (!hasUsage) continue;
    const msg = obj.message;
    const usage = msg?.usage;
    const tsRaw = obj.timestamp;
    if (!usage || typeof usage !== "object" || typeof tsRaw !== "string") continue;
    const tsMs = Date.parse(tsRaw);
    if (!Number.isFinite(tsMs)) continue;
    const modelId = String(msg?.model || "").trim();
    if (!isClaudeModelId(modelId)) continue;

    const rawInput = toNonNegInt(usage.input_tokens);
    const rawCacheWrite = toNonNegInt(usage.cache_creation_input_tokens);
    const rawCacheRead = toNonNegInt(usage.cache_read_input_tokens);
    const outputTokens = toNonNegInt(usage.output_tokens);
    const rawThinking = toNonNegInt(usage.output_tokens_details?.thinking_tokens);
    const thinkingTokens = Math.min(rawThinking, outputTokens);
    const inputTokens = rawInput + rawCacheWrite;
    const totalTokens = inputTokens + rawCacheRead + outputTokens;
    if (totalTokens <= 0) continue;

    const msgId = typeof msg?.id === "string" ? msg.id : "";
    const reqId = typeof obj.requestId === "string" ? obj.requestId : "";
    const dedupeKey = msgId && reqId ? `${msgId}|${reqId}` : "";

    const { estimatedCostUsd, cacheSavedUsd } = calculateClaudeStepCost(
      modelId,
      rawInput,
      rawCacheWrite,
      rawCacheRead,
      outputTokens
    );
    const convId = isSubagent
      ? `${parentFromPath || String(obj.sessionId || "sub")}:${baseName}`
      : String(obj.sessionId || baseName);

    const rec = {
      dedupeKey,
      convId,
      parentConvId: isSubagent ? parentFromPath || String(obj.sessionId || "") : "",
      timestamp: new Date(tsMs).toISOString(),
      tsMs,
      modelId,
      modelName: normalizeClaudeModelName(modelId),
      inputTokens,
      cacheReadTokens: rawCacheRead,
      outputTokens,
      thinkingTokens,
      responseTokens: Math.max(0, outputTokens - thinkingTokens),
      totalTokens,
      estimatedCostUsd,
      cacheSavedUsd,
    };

    if (dedupeKey) {
      const prevIdx = idxByDedupeKey.get(dedupeKey);
      if (prevIdx !== undefined) {
        records[prevIdx] = mergeBetterClaudeRecord(records[prevIdx], rec);
        continue;
      }
      idxByDedupeKey.set(dedupeKey, records.length);
    }
    records.push(rec);
  }
  const meta = { convId: detectedConvId, customTitle, summary, firstPrompt, agentName, projectName };
  return { records, meta };
}

/** 按文件 mtime + size 增量扫描本地 Claude Code JSONL 目录（跳过未改动历史文件，避免重复扫百兆日志） */
export function scanClaudeProjectsIncremental({ projectDirs, cachePath = "" }) {
  let prevCache = { version: CLAUDE_SCAN_CACHE_VERSION, files: {} };
  if (cachePath && fs.existsSync(cachePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(cachePath, "utf8"));
      if (parsed?.version === CLAUDE_SCAN_CACHE_VERSION && parsed.files && typeof parsed.files === "object") prevCache = parsed;
    } catch { /* ignore corrupt cache */ }
  }

  const files = walkJsonlFiles(projectDirs);
  const nextFiles = {};
  const allRecords = [];
  const metaByConv = new Map();
  const dirIndexCache = new Map();
  let parsedFiles = 0;
  let cacheHits = 0;

  const mergeMeta = (convId, incoming) => {
    if (!convId || !incoming) return;
    const prev = metaByConv.get(convId) || { customTitle: "", summary: "", firstPrompt: "", agentName: "", projectName: "" };
    metaByConv.set(convId, {
      customTitle: incoming.customTitle || prev.customTitle,
      summary: incoming.summary || prev.summary,
      firstPrompt: prev.firstPrompt || incoming.firstPrompt,
      agentName: incoming.agentName || prev.agentName,
      projectName: prev.projectName || incoming.projectName,
    });
  };

  for (const fp of files) {
    let st;
    try { st = fs.statSync(fp); } catch { continue; }
    const sig = `${Math.trunc(st.mtimeMs)}:${st.size}`;
    const hit = prevCache.files[fp];
    let recs;
    let meta;
    if (hit && hit.sig === sig && Array.isArray(hit.records)) {
      recs = hit.records;
      meta = hit.meta || null;
      cacheHits += 1;
    } else {
      try {
        const res = parseSingleJsonlFile(fp);
        recs = res.records;
        meta = res.meta;
      } catch {
        recs = [];
        meta = null;
      }
      parsedFiles += 1;
    }
    nextFiles[fp] = { sig, records: recs, ...(meta ? { meta } : {}) };
    if (meta?.convId) mergeMeta(meta.convId, meta);
    const idxMap = readSessionsIndexMap(path.dirname(fp), dirIndexCache);
    const baseSid = meta?.convId || path.basename(fp, ".jsonl");
    const idxMeta = idxMap.get(baseSid);
    if (idxMeta) {
      mergeMeta(baseSid, {
        customTitle: meta?.customTitle || idxMeta.customTitle,
        summary: meta?.summary || idxMeta.summary,
        firstPrompt: meta?.firstPrompt || idxMeta.firstPrompt,
        agentName: meta?.agentName || "",
        projectName: meta?.projectName || idxMeta.projectName,
      });
    }
    for (const r of recs) allRecords.push(r);
  }

  if (cachePath) {
    try {
      fs.mkdirSync(path.dirname(cachePath), { recursive: true, mode: 0o700 });
      const tmp = `${cachePath}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify({ version: CLAUDE_SCAN_CACHE_VERSION, files: nextFiles }), { mode: 0o600 });
      fs.renameSync(tmp, cachePath);
    } catch { /* ignore cache write failure */ }
  }

  return { records: allRecords, metaByConv, totalFiles: files.length, parsedFiles, cacheHits };
}

function readJsonSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try { return JSON.parse(fs.readFileSync(filePath, "utf8")); } catch { return null; }
}

function buildClaudeQuotaSnapshot(host, latestFile, limitStateFile, nowMs) {
  const lat = readJsonSafe(latestFile) || {};
  const ls = readJsonSafe(limitStateFile) || {};
  const toPct = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Math.round(Math.max(0, Math.min(100, Number(v))) * 10) / 10);
  let sessionUsedPct = toPct(lat.session_pct);
  let weekUsedPct = toPct(lat.week_pct);
  let sessionResetsAt = parseResetTimeIso(lat.session_resets_at, nowMs);
  let weekResetsAt = parseResetTimeIso(lat.week_resets_at, nowMs);
  const rawHit = ls.limit_hit === "session" || ls.limit_hit === "week" ? ls.limit_hit : null;
  const limitResetsAt = parseResetTimeIso(ls.resets_at, nowMs);
  const limitResetMs = limitResetsAt ? Date.parse(limitResetsAt) : NaN;
  const limitHit = rawHit && (!Number.isFinite(limitResetMs) || limitResetMs > nowMs) ? rawHit : null;
  if (limitHit === "session" && (sessionUsedPct === null || sessionUsedPct < 100)) sessionUsedPct = 100;
  if (limitHit === "week" && (weekUsedPct === null || weekUsedPct < 100)) weekUsedPct = 100;
  if (limitHit && !sessionResetsAt && ls.kind_resets?.session) sessionResetsAt = parseResetTimeIso(ls.kind_resets.session, nowMs);
  if (limitHit && !weekResetsAt && ls.kind_resets?.week) weekResetsAt = parseResetTimeIso(ls.kind_resets.week, nowMs);

  const tsSec = Number(lat.ts);
  const updatedAt = Number.isFinite(tsSec) && tsSec > 1e9 ? new Date(tsSec * 1000).toISOString() : new Date(nowMs).toISOString();
  if (sessionUsedPct === null && weekUsedPct === null && !limitHit) return undefined;

  return {
    host,
    label: host,
    sessionUsedPct,
    sessionRemainingPct: sessionUsedPct !== null ? Math.round((100 - sessionUsedPct) * 10) / 10 : null,
    ...(sessionResetsAt ? { sessionResetsAt } : {}),
    weekUsedPct,
    weekRemainingPct: weekUsedPct !== null ? Math.round((100 - weekUsedPct) * 10) / 10 : null,
    ...(weekResetsAt ? { weekResetsAt } : {}),
    limitHit,
    ...(limitHit && limitResetsAt ? { limitResetsAt } : {}),
    ...(lat.source === "claude-usage" || lat.source === "ccusage-fallback" ? { source: lat.source } : {}),
    updatedAt,
  };
}

/** 构造单台 Claude VPS 上报给 MiTok Cloud Run 的脱敏 PeerLedgerPayload（按账号独立上报为 claude:<host>） */
export function buildClaudePeerPayload(opts = {}) {
  const host = String(opts.host || process.env.HOST_LABEL || "A").trim().toUpperCase().slice(0, 16) || "A";
  const hostSlug = host.toLowerCase().replace(/[^a-z0-9_-]+/g, "-") || "a";
  const peerId = `claude-${hostSlug}`;
  const sourceId = `claude:${hostSlug}`;
  const label = `Claude ${host}`;
  const maxDays = Math.max(7, Number(opts.maxDays || process.env.CLAUDE_MAX_DAYS || 30) || 30);
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const cutoffMs = nowMs - maxDays * 86_400_000;
  const projectDirs = opts.projectDirs || [
    path.join(os.homedir(), ".claude", "projects"),
    path.join(os.homedir(), ".config", "claude", "projects"),
  ];

  const scan = scanClaudeProjectsIncremental({ projectDirs, cachePath: opts.cachePath || "" });
  const dedupedRecords = [];
  const globalIdxByKey = new Map();
  for (const r of scan.records) {
    if (r.dedupeKey) {
      const prevIdx = globalIdxByKey.get(r.dedupeKey);
      if (prevIdx !== undefined) {
        dedupedRecords[prevIdx] = mergeBetterClaudeRecord(dedupedRecords[prevIdx], r);
        continue;
      }
      globalIdxByKey.set(r.dedupeKey, dedupedRecords.length);
    }
    dedupedRecords.push(r);
  }
  const byConv = new Map();
  let lifetimeTotalTokens = 0;

  for (const r of dedupedRecords) {
    lifetimeTotalTokens += r.totalTokens;
    if (r.tsMs < cutoffMs) continue;
    let bucket = byConv.get(r.convId);
    if (!bucket) {
      bucket = { convId: r.convId, parentConvId: r.parentConvId, steps: [] };
      byConv.set(r.convId, bucket);
    }
    bucket.steps.push(r);
  }

  const subCounts = new Map();
  for (const b of byConv.values()) {
    if (b.parentConvId) subCounts.set(b.parentConvId, (subCounts.get(b.parentConvId) || 0) + 1);
  }

  const anonymizeTitles =
    opts.anonymizeTitles ??
    (process.env.CLAUDE_ANONYMIZE_TITLES === "1" || process.env.CLAUDE_ANONYMIZE_TITLES === "true");
  const conversations = [];
  for (const b of byConv.values()) {
    b.steps.sort((a, c) => a.tsMs - c.tsMs);
    let inputTokens = 0, cacheReadTokens = 0, outputTokens = 0, thinkingTokens = 0, responseTokens = 0;
    let estimatedCostUsd = 0, cacheSavedUsd = 0, peakContextUsed = 0;
    const modelTotals = new Map();
    const steps = b.steps.map((s, idx) => {
      const ctx = s.inputTokens + s.cacheReadTokens;
      if (ctx > peakContextUsed) peakContextUsed = ctx;
      inputTokens += s.inputTokens;
      cacheReadTokens += s.cacheReadTokens;
      outputTokens += s.outputTokens;
      thinkingTokens += s.thinkingTokens;
      responseTokens += s.responseTokens;
      estimatedCostUsd += s.estimatedCostUsd;
      cacheSavedUsd += s.cacheSavedUsd;
      modelTotals.set(s.modelName, (modelTotals.get(s.modelName) || 0) + s.totalTokens);
      return {
        callIndex: idx,
        stepIndex: idx + 1,
        timestamp: s.timestamp,
        modelId: s.modelId,
        modelName: s.modelName,
        inputTokens: s.inputTokens,
        cacheReadTokens: s.cacheReadTokens,
        outputTokens: s.outputTokens,
        thinkingTokens: s.thinkingTokens,
        responseTokens: s.responseTokens,
        totalTokens: s.totalTokens,
        contextUsed: ctx,
        contextLimit: 200_000,
        latencyMs: 0,
        ttftMs: 0,
        toolNames: [],
        estimatedCostUsd: s.estimatedCostUsd,
        cacheSavedUsd: s.cacheSavedUsd,
        dataSource: "jsonl",
      };
    });

    const models = [...modelTotals.entries()].sort((a, c) => c[1] - a[1]).map(([m]) => m);
    const totalTokens = inputTokens + cacheReadTokens + outputTokens;
    const promptSum = inputTokens + cacheReadTokens;
    const shortId = b.convId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 6) || "000000";
    const lastStep = steps[steps.length - 1];
    const meta = scan.metaByConv?.get(b.convId);
    const parentMeta = b.parentConvId ? scan.metaByConv?.get(b.parentConvId) : null;
    const fallbackTitle = `${label} ${b.parentConvId ? "子代理" : "会话"} (${shortId})`;
    const resolvedTitle = anonymizeTitles
      ? fallbackTitle
      : meta?.customTitle ||
        meta?.summary ||
        meta?.firstPrompt ||
        (b.parentConvId && meta?.agentName ? `${meta.agentName} (${shortId})` : "") ||
        fallbackTitle;
    const resolvedWs = anonymizeTitles
      ? label
      : meta?.projectName || parentMeta?.projectName || label;
    conversations.push({
      conversationId: `claude-${host.toLowerCase()}:${b.convId}`,
      title: resolvedTitle,
      firstPromptPreview: "",
      workspaceUri: "",
      workspaceName: resolvedWs,
      workspacePath: "",
      parentConversationId: b.parentConvId ? `claude-${host.toLowerCase()}:${b.parentConvId}` : "",
      nestingDepth: b.parentConvId ? 1 : 0,
      agentName: anonymizeTitles ? "" : meta?.agentName || "",
      archived: false,
      status: "completed",
      createdAt: steps[0].timestamp,
      lastModifiedAt: lastStep.timestamp,
      sourceUpdatedAt: lastStep.timestamp,
      models,
      primaryModel: models[0] || "Claude",
      callCount: steps.length,
      stepCount: steps.length,
      inputTokens,
      cacheReadTokens,
      outputTokens,
      thinkingTokens,
      responseTokens,
      totalTokens,
      cacheHitRate: promptSum > 0 ? cacheReadTokens / promptSum : 0,
      peakContextUsed,
      latestContextUsed: lastStep.contextUsed,
      contextLimit: 200_000,
      totalLatencyMs: 0,
      estimatedCostUsd: roundUsd6(estimatedCostUsd),
      cacheSavedUsd: roundUsd6(cacheSavedUsd),
      subagentCount: subCounts.get(b.convId) || 0,
      steps,
      toolUsageCounts: {},
    });
  }
  conversations.sort((a, b) => b.lastModifiedAt.localeCompare(a.lastModifiedAt));

  const claudeQuota = buildClaudeQuotaSnapshot(host, opts.latestFile, opts.limitStateFile, nowMs);
  const accounts = [
    {
      sourceId,
      label,
      kind: "claude",
      ...(lifetimeTotalTokens > 0 ? { lifetimeTotalTokens } : {}),
      ...(claudeQuota ? { claudeQuota } : {}),
      conversations,
    },
  ];
  const revision = sha1Short(accounts);
  return {
    payload: { schemaVersion: 1, peerId, label, revision, syncedAt: new Date(nowMs).toISOString(), accounts },
    stats: { totalFiles: scan.totalFiles, parsedFiles: scan.parsedFiles, cacheHits: scan.cacheHits, conversations: conversations.length, lifetimeTotalTokens },
  };
}

function loadEnvFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return {};
  const out = {};
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq <= 0) continue;
    let val = t.slice(eq + 1).trim();
    if (val.length >= 2 && ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))) val = val.slice(1, -1);
    out[t.slice(0, eq).trim()] = val;
  }
  return out;
}

function buildConvHashIndex(account) {
  const convHashes = {};
  for (const c of account.conversations || []) convHashes[c.conversationId] = sha1Short(c);
  const metaHash = sha1Short({
    label: account.label,
    kind: account.kind,
    lifetimeTotalTokens: account.lifetimeTotalTokens,
    claudeQuota: account.claudeQuota,
  });
  return { metaHash, convHashes };
}

/** 执行单次增量扫描并向 MiTok Cloud Run /api/peer-ledger 推送（无变更时跳过，支持 Delta 自动降级 Full） */
export async function runClaudePeerPush({ dryRun = false } = {}) {
  const envFile = process.env.MITOK_CLAUDE_ENV || "";
  const cfg = { ...loadEnvFile(envFile), ...process.env };
  const remoteUrl = String(cfg.MITOK_CLOUD_URL || cfg.REMOTE_URL || "").trim().replace(/\/+$/, "");
  const pushToken = String(cfg.MITOK_PUSH_TOKEN || cfg.PUSH_TOKEN || "").trim();
  const host = String(cfg.HOST_LABEL || "A").trim().toUpperCase();
  const cacheDir = path.join(os.homedir(), ".cache", "mitok-claude");
  const cachePath = cfg.CLAUDE_SCAN_CACHE || path.join(cacheDir, `scan-${host.toLowerCase()}.json`);
  const statePath = cfg.CLAUDE_PUSH_STATE || path.join(cacheDir, `push-state-${host.toLowerCase()}.json`);
  const projectDirs = cfg.CLAUDE_PROJECTS_DIRS
    ? cfg.CLAUDE_PROJECTS_DIRS.split(path.delimiter).filter(Boolean)
    : [path.join(os.homedir(), ".claude", "projects"), path.join(os.homedir(), ".config", "claude", "projects")];

  const { payload, stats } = buildClaudePeerPayload({
    host,
    projectDirs,
    cachePath,
    latestFile: cfg.CLAUDE_USAGE_LATEST || "",
    limitStateFile: cfg.CLAUDE_LIMIT_STATE || "",
    maxDays: Number(cfg.CLAUDE_MAX_DAYS || 30),
  });

  if (dryRun) {
    const acc = payload.accounts[0];
    console.log(JSON.stringify({ peerId: payload.peerId, revision: payload.revision, stats, claudeQuota: acc.claudeQuota, sampleConvCount: acc.conversations.length }, null, 2));
    return { ok: true, dryRun: true, stats };
  }
  if (!remoteUrl || !pushToken) throw new Error("Missing MITOK_CLOUD_URL or MITOK_PUSH_TOKEN");

  const prevState = readJsonSafe(statePath);
  const acc = payload.accounts[0];
  const nextIdx = buildConvHashIndex(acc);
  if (prevState && prevState.remoteUrl === remoteUrl && prevState.revision === payload.revision) {
    return { ok: true, skipped: true, revision: payload.revision, stats };
  }

  let bodyObj = payload;
  if (prevState && prevState.remoteUrl === remoteUrl && prevState.sourceId === acc.sourceId && prevState.revision && prevState.index) {
    const prevIdx = prevState.index;
    const upsert = [];
    for (const c of acc.conversations) {
      if (prevIdx.convHashes?.[c.conversationId] !== nextIdx.convHashes[c.conversationId]) upsert.push(c);
    }
    const removeIds = Object.keys(prevIdx.convHashes || {}).filter((id) => !(id in nextIdx.convHashes));
    bodyObj = {
      schemaVersion: 1,
      mode: "delta",
      peerId: payload.peerId,
      label: payload.label,
      baseRevision: prevState.revision,
      nextRevision: payload.revision,
      syncedAt: payload.syncedAt,
      accounts: [
        {
          sourceId: acc.sourceId,
          label: acc.label,
          kind: acc.kind,
          ...(acc.lifetimeTotalTokens !== undefined ? { lifetimeTotalTokens: acc.lifetimeTotalTokens } : {}),
          claudeQuota: acc.claudeQuota ?? null,
          upsert,
          removeIds,
        },
      ],
    };
  }

  const postLedger = async (obj) => {
    const gz = zlib.gzipSync(JSON.stringify(obj), { level: 3 });
    const res = await fetch(`${remoteUrl}/api/peer-ledger`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Encoding": "gzip",
        Authorization: `Bearer ${pushToken}`,
      },
      body: gz,
      signal: AbortSignal.timeout(25_000),
    });
    return { status: res.status, gzBytes: gz.length, data: await res.json().catch(() => null) };
  };

  let res = await postLedger(bodyObj);
  if (res.status === 409 && bodyObj.mode === "delta") {
    res = await postLedger(payload);
  }
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`Peer push failed HTTP ${res.status}: ${JSON.stringify(res.data)}`);
  }

  try {
    fs.mkdirSync(path.dirname(statePath), { recursive: true, mode: 0o700 });
    const tmp = `${statePath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ remoteUrl, sourceId: acc.sourceId, revision: payload.revision, syncedAt: payload.syncedAt, index: nextIdx }), { mode: 0o600 });
    fs.renameSync(tmp, statePath);
  } catch { /* ignore state write error */ }

  return { ok: true, mode: res.data?.mode || bodyObj.mode || "full", gzBytes: res.gzBytes, revision: payload.revision, stats };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const dryRun = process.argv.includes("--dry-run");
  runClaudePeerPush({ dryRun })
    .then((r) => {
      if (!dryRun && !r.skipped) console.log(`[claude-peer-push] ok mode=${r.mode} gz=${r.gzBytes}B convs=${r.stats.conversations} parsed=${r.stats.parsedFiles}/${r.stats.totalFiles}`);
    })
    .catch((err) => {
      console.error(`[claude-peer-push] ERROR: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    });
}
