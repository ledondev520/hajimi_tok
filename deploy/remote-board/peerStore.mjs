/**
 * Input: Node 22 内置 crypto/fs/path/zlib 模块、./peerLabelOverrides.mjs、./claudePool.mjs 与副机上报的脱敏 PeerLedgerPayload / Delta 载荷。
 * Output: 导出 sanitizePeerId、createPeerLedgerStore、handlePeerLedgerRoute、findPeerConversationDetail、getClientIp、encodeStorageJson 与可区分写入回执不明的共享 GCS/磁盘原子存储及异步安全解压/解码工具。
 * Pos: 远程看板副机账本存储与双向增量同步协议层（deploy/remote-board/peerStore.mjs，支持服务端 PEER_LABEL_OVERRIDES 别名覆写、Pi/Claude 独立源 kind 与 claudeQuota 透传及拉取隔离）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { isClaudePeerAcc } from "./claudePool.mjs";
import { applyOverridesToPeerState, computeEffectivePeerRevision, parsePeerLabelOverrides, resolveEffectivePeerLabel, rewriteAccountsForPeerLabel } from "./peerLabelOverrides.mjs";

const PEER_TTL_MS = 120_000;
export const MAX_NETWORK_GUNZIP_BYTES = 64 * 1024 * 1024;
export const MAX_STORAGE_JSON_BYTES = 128 * 1024 * 1024;

export function gzipAsync(input, options = {}) {
  return new Promise((resolve, reject) => {
    zlib.gzip(input, options, (err, output) => {
      if (err) reject(err);
      else resolve(output);
    });
  });
}

function gunzipAsync(input, options = {}) {
  return new Promise((resolve, reject) => {
    zlib.gunzip(input, options, (err, output) => {
      if (err) reject(err);
      else resolve(output);
    });
  });
}

export async function gunzipSafe(buf, maxBytes = MAX_STORAGE_JSON_BYTES) {
  return buf[0] === 0x1f && buf[1] === 0x8b ? gunzipAsync(buf, { maxOutputLength: maxBytes }) : buf;
}

export async function decodeJsonBody(buf, enc = "") {
  const raw = enc === "gzip" ? await gunzipAsync(buf, { maxOutputLength: MAX_NETWORK_GUNZIP_BYTES }) : buf;
  return JSON.parse(raw.toString("utf8"));
}

export async function encodeStorageJson(value, maxBytes = MAX_STORAGE_JSON_BYTES) {
  const json = JSON.stringify(value);
  if (Buffer.byteLength(json, "utf8") > maxBytes) {
    return { ok: false, status: 413, persisted: false, error: "Merged state exceeds storage size limit" };
  }
  return { ok: true, gzBuf: await gzipAsync(json, { level: 3 }) };
}

export function safeDecodeSegment(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

export function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || "").split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    try { out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim()); } catch {}
  }
  return out;
}

function normalizeIp(raw) {
  const ip = String(raw || "").trim();
  if (!ip) return "";
  return ip.toLowerCase().startsWith("::ffff:") ? ip.slice(7) : ip;
}

export function getClientIp(req, { trustProxy = Boolean(process.env.K_SERVICE) || process.env.TRUST_PROXY === "1" } = {}) {
  if (trustProxy) {
    const xff = req?.headers?.["x-forwarded-for"];
    const raw = Array.isArray(xff) ? xff.join(",") : String(xff || "");
    const parts = raw.split(",").map(normalizeIp).filter(Boolean);
    if (parts.length > 0) return parts[parts.length - 1];
  }
  return normalizeIp(req?.socket?.remoteAddress) || "unknown";
}

export function createAuthLimiter({ maxFails = 5, cooldownMs = 30_000, maxIps = 500 } = {}) {
  const fails = new Map();
  return {
    getIp(req) {
      return getClientIp(req);
    },
    isLimited(ip) {
      const rec = fails.get(ip);
      if (!rec) return false;
      if (rec.lockedUntil > Date.now()) return true;
      if (rec.lockedUntil > 0) fails.delete(ip);
      return false;
    },
    fail(ip) {
      const now = Date.now();
      const prev = fails.get(ip);
      const count = (prev && prev.lockedUntil <= now ? prev.count : 0) + 1;
      if (fails.size >= maxIps && !fails.has(ip)) fails.delete(fails.keys().next().value);
      fails.set(ip, { count, lockedUntil: count >= maxFails ? now + cooldownMs : 0 });
    },
    clear(ip) {
      fails.delete(ip);
    },
  };
}

export function readBody(req, maxBytes = 12 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        chunks.length = 0;
        req.pause();
        reject(new Error("BODY_TOO_LARGE"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => { if (!settled) { settled = true; resolve(Buffer.concat(chunks)); } });
    req.on("error", (err) => { if (!settled) { settled = true; reject(err); } });
  });
}

export function createWriteQueue() {
  let chain = Promise.resolve();
  return (fn) => {
    const next = chain.then(fn, fn);
    chain = next.catch(() => {});
    return next;
  };
}

export async function writeDiskAtomic(filePath, buf) {
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString("hex")}`;
  try {
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    await fs.promises.writeFile(tmp, buf, { mode: 0o600 });
    await fs.promises.rename(tmp, filePath);
    return { ok: true, persisted: true, preconditionFailed: false, generation: null };
  } catch (err) {
    try { await fs.promises.unlink(tmp); } catch {}
    console.error("[mitok-storage] Disk write error:", err.message);
    return { ok: false, persisted: false, preconditionFailed: false, generation: null };
  }
}

export async function readGcsObject({ bucket, object, getGcpToken, ifGenerationNotMatch = null, timeoutMs = 15_000 }) {
  try {
    const token = await getGcpToken();
    const cond = ifGenerationNotMatch && ifGenerationNotMatch !== "0" ? `&ifGenerationNotMatch=${encodeURIComponent(ifGenerationNotMatch)}` : "";
    const url = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(object)}?alt=media${cond}`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(timeoutMs) });
    if (res.status === 304) return { ok: true, notModified: true, empty: false, data: null, generation: ifGenerationNotMatch };
    if (res.status === 404) return { ok: true, empty: true, data: null, generation: "0" };
    if (!res.ok) throw new Error(`GCS read HTTP ${res.status}`);
    const gen = res.headers?.get?.("x-goog-generation") ?? null;
    const buf = Buffer.from(await res.arrayBuffer());
    const raw = await gunzipSafe(buf);
    return { ok: true, empty: false, data: JSON.parse(raw.toString("utf8")), generation: gen };
  } catch (err) {
    console.error("[mitok-storage] GCS read error:", err.message);
    return { ok: false, empty: false, data: null, generation: null };
  }
}

export async function fetchGcsGeneration({ bucket, object, getGcpToken, timeoutMs = 10_000 }) {
  try {
    const token = await getGcpToken();
    const url = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(object)}?fields=generation`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(timeoutMs) });
    if (res.status === 404) return { ok: true, generation: "0" };
    if (!res.ok) throw new Error(`GCS meta HTTP ${res.status}`);
    const meta = await res.json();
    return { ok: true, generation: meta?.generation != null ? String(meta.generation) : null };
  } catch (err) {
    console.error("[mitok-storage] GCS meta error:", err.message);
    return { ok: false, generation: null };
  }
}

export async function writeGcsObject({ bucket, object, gzBuf, getGcpToken, expectedGeneration, timeoutMs = 15_000, reportUncertain = false }) {
  try {
    const token = await getGcpToken();
    const genQuery = expectedGeneration !== null && expectedGeneration !== undefined && expectedGeneration !== ""
      ? `&ifGenerationMatch=${encodeURIComponent(String(expectedGeneration))}`
      : "";
    const url = `https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(bucket)}/o?uploadType=media&name=${encodeURIComponent(object)}${genQuery}`;
    const res = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/gzip", ...(reportUncertain ? { Connection: "close" } : {}) },
      body: gzBuf,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) await res.body?.cancel().catch(() => {});
    if (res.status === 412) return { ok: false, persisted: false, preconditionFailed: true, generation: null };
    if (!res.ok) throw new Error(`GCS write HTTP ${res.status}`);
    let nextGen = res.headers?.get?.("x-goog-generation") || null;
    if (nextGen) await res.body?.cancel().catch(() => {});
    if (!nextGen) {
      try {
        const meta = await res.json();
        if (meta?.generation != null) nextGen = String(meta.generation);
      } catch {}
    }
    return { ok: true, persisted: true, preconditionFailed: false, generation: nextGen };
  } catch (err) {
    if (reportUncertain && (err?.name === "TimeoutError" || err?.name === "AbortError" || err?.message === "fetch failed")) {
      return { ok: false, persisted: false, preconditionFailed: false, generation: null, uncertain: true };
    }
    console.error("[mitok-storage] GCS write error:", err.message);
    return { ok: false, persisted: false, preconditionFailed: false, generation: null };
  }
}

export function sanitizePeerId(raw) {
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || "peer";
}

function stripInternalConvMeta(conv) {
  if (!conv || typeof conv !== "object") return conv;
  const { _seq: _s, _sig: _g, ...rest } = conv;
  return rest;
}

function convFingerprint(conv) {
  return crypto.createHash("sha1").update(JSON.stringify(stripInternalConvMeta(conv))).digest("hex").slice(0, 12);
}

const roundUsd6 = (n) => (Number.isFinite(Number(n)) ? Math.round(Number(n) * 1e6) / 1e6 : 0);

/** 服务端安全护栏：按配置强制匿名化、精简冗余步字段并裁剪超期历史步 */
function sanitizePeerConvOnServer(conv, peerLabel, forceAnonymize, cutoffMs = -Infinity) {
  if (!conv || typeof conv !== "object") return conv;
  const tag = peerLabel || "副机";
  const shortId = String(conv.conversationId || "").slice(0, 6) || "000000";
  const rawSteps = Array.isArray(conv.steps) ? conv.steps : [];
  const slimSteps = rawSteps
    .filter((s) => { if (!Number.isFinite(cutoffMs)) return true; const t = Date.parse(s?.timestamp || ""); return !Number.isFinite(t) || t >= cutoffMs; })
    .map((s) => {
      const { dataSource: _ds, stepIndex: _si, ...rest } = s || {};
      return { ...rest, estimatedCostUsd: roundUsd6(rest.estimatedCostUsd), cacheSavedUsd: roundUsd6(rest.cacheSavedUsd), ...(forceAnonymize ? { toolNames: [] } : {}) };
    });
  return {
    ...stripInternalConvMeta(conv),
    firstPromptPreview: "",
    workspaceUri: "",
    workspacePath: "",
    estimatedCostUsd: roundUsd6(conv.estimatedCostUsd),
    cacheSavedUsd: roundUsd6(conv.cacheSavedUsd),
    steps: slimSteps,
    ...(forceAnonymize
      ? {
          title: `${tag} ${conv.parentConversationId ? "子代理" : "会话"} (${shortId})`,
          runTitle: undefined,
          agentName: "",
          workspaceName: tag,
          toolUsageCounts: {},
        }
      : {}),
  };
}

/** 规范化账号内会话并按内容指纹比对保留未变会话的旧 _seq，确保全量重传也不会触发下载端整包回流 */
function stampNormalizedAccounts(accounts, peerLabel, { forceAnonymize = false, maxDays = 0, prevAccounts = [], seq = 1, baseSeq = 1 } = {}) {
  const cutoffMs = maxDays > 0 ? Date.now() - maxDays * 24 * 3600_000 : -Infinity;
  const prevBySource = new Map(
    (Array.isArray(prevAccounts) ? prevAccounts : []).map((a) => [
      a?.sourceId,
      new Map((Array.isArray(a?.conversations) ? a.conversations : []).map((c) => [c?.conversationId, c])),
    ])
  );
  return (Array.isArray(accounts) ? accounts : []).map((acc) => {
    const prevConvMap = prevBySource.get(acc?.sourceId);
    const convs = (Array.isArray(acc?.conversations) ? acc.conversations : [])
      .filter((c) => {
        if (!c || !c.conversationId) return false;
        const ts = Date.parse(c.lastModifiedAt || "");
        return !Number.isFinite(ts) || ts >= cutoffMs;
      })
      .map((c) => {
        const clean = sanitizePeerConvOnServer(c, peerLabel, forceAnonymize, cutoffMs);
        const sig = convFingerprint(clean);
        const prev = prevConvMap?.get(clean.conversationId);
        const prevSig = prev ? prev._sig || convFingerprint(prev) : "";
        const convSeq = prev && prevSig === sig ? Number(prev._seq) || baseSeq : seq;
        return { ...clean, _sig: sig, _seq: convSeq };
      })
      .sort((a, b) => (b.lastModifiedAt || "").localeCompare(a.lastModifiedAt || ""));
    return { ...acc, conversations: convs };
  });
}

function computePeersRevision(peersMap, overridesSig = "") {
  const keys = Object.keys(peersMap || {}).sort();
  if (keys.length === 0) return "";
  const base = keys.map((k) => `${k}:${peersMap[k]?.revision || ""}`).join("|");
  return crypto.createHash("sha1").update(overridesSig ? `${base}#${overridesSig}` : base).digest("hex").slice(0, 16);
}

function ensureStateShape(raw, fallbackEpoch = "", overrides = null) {
  const peers = raw && typeof raw === "object" && raw.peers && typeof raw.peers === "object" ? raw.peers : {};
  const hasPeers = Object.keys(peers).length > 0;
  const epoch = typeof raw?.epoch === "string" && raw.epoch ? raw.epoch : fallbackEpoch || crypto.randomBytes(4).toString("hex");
  const baseEpoch = typeof raw?.baseEpoch === "string" && raw.baseEpoch ? raw.baseEpoch : undefined;
  const parsedSeq = Number(raw?.seq);
  const seq = Number.isInteger(parsedSeq) && parsedSeq > 0 ? parsedSeq : hasPeers ? 1 : 0;
  const revision = typeof raw?.revision === "string" ? raw.revision : computePeersRevision(peers);
  const shaped = { ...(baseEpoch ? { baseEpoch } : {}), epoch, seq, revision, peers };
  return overrides ? applyOverridesToPeerState(shaped, overrides, computePeersRevision) : shaped;
}

/** 从副机账本集合中按 conversationId 查找原始脱敏会话详情（含完整 steps[]，已剥离内部 _seq/_sig） */
export function findPeerConversationDetail(peerState, convId) {
  const peers = peerState?.peers ? Object.values(peerState.peers) : [];
  let best = null;
  for (const peer of peers) {
    for (const acc of peer?.accounts || []) {
      for (const c of acc?.conversations || []) {
        if (c && c.conversationId === convId) {
          if (!best || (c.steps?.length || 0) > (best.steps?.length || 0)) best = c;
        }
      }
    }
  }
  return best ? stripInternalConvMeta(best) : null;
}

/** 构造 GET /api/peer-ledger 的全量或按会话增量响应（Delta Pull） */
function buildPeerGetResponse(state, reqUrl) {
  const url = new URL(reqUrl || "/api/peer-ledger", "http://localhost");
  const includeClaude = url.searchParams.get("includeClaude") === "1" || url.searchParams.get("includeClaude") === "true";
  const sinceEpoch = String(url.searchParams.get("sinceEpoch") || "").trim();
  const sinceSeqRaw = Number(url.searchParams.get("sinceSeq"));
  const sinceSeq = Number.isInteger(sinceSeqRaw) && sinceSeqRaw > 0 ? sinceSeqRaw : 0;
  const canDelta = Boolean(sinceEpoch && state.epoch && sinceEpoch === state.epoch && sinceSeq > 0 && sinceSeq <= state.seq);

  if (canDelta && sinceSeq === state.seq) {
    return { notModified: true };
  }
  const visibleAccounts = (peer) => (includeClaude ? peer.accounts : peer.accounts.filter((acc) => !isClaudePeerAcc(acc)));
  if (canDelta) {
    const deltaPeers = {};
    for (const [pid, peer] of Object.entries(state.peers || {})) {
      if (!peer || !Array.isArray(peer.accounts)) continue;
      const accs = visibleAccounts(peer);
      if (accs.length === 0) continue;
      deltaPeers[pid] = {
        schemaVersion: peer.schemaVersion || 1,
        peerId: peer.peerId || pid,
        label: peer.label || pid,
        revision: peer.revision || "",
        syncedAt: peer.syncedAt || "",
        receivedAt: peer.receivedAt || "",
        accounts: accs.map((acc) => {
          const convs = Array.isArray(acc.conversations) ? acc.conversations : [];
          const { conversations: _c, ...accMeta } = acc;
          return {
            ...accMeta,
            keepIds: convs.map((c) => c.conversationId),
            upsert: convs.filter((c) => (Number(c._seq) || 1) > sinceSeq).map(stripInternalConvMeta),
          };
        }),
      };
    }
    return {
      notModified: false,
      body: { ok: true, mode: "delta", epoch: state.epoch, seq: state.seq, revision: state.revision || "", peers: deltaPeers },
    };
  }

  const cleanPeers = {};
  for (const [pid, peer] of Object.entries(state.peers || {})) {
    if (!peer || !Array.isArray(peer.accounts)) continue;
    const accs = visibleAccounts(peer);
    if (accs.length === 0) continue;
    const { rawRevision: _rr, ...wirePeer } = peer;
    cleanPeers[pid] = {
      ...wirePeer,
      accounts: accs.map((acc) => ({
        ...acc,
        conversations: (Array.isArray(acc.conversations) ? acc.conversations : []).map(stripInternalConvMeta),
      })),
    };
  }
  return {
    notModified: false,
    body: { ok: true, mode: "full", epoch: state.epoch, seq: state.seq, revision: state.revision || "", peers: cleanPeers },
  };
}

/** 统一处理 /api/peer-ledger 的 GET（支持 Delta Pull）/ POST（支持 Delta Upsert）/ DELETE 请求 */
export async function handlePeerLedgerRoute(req, res, pathname, peerStore, { extractToken, isTokenValid, readBody, sendJson }) {
  if (pathname !== "/api/peer-ledger" && !pathname.startsWith("/api/peer-ledger/")) return false;
  const token = extractToken(req);
  if (!token || !isTokenValid(token)) {
    sendJson(res, 401, { error: "Unauthorized" });
    return true;
  }
  if (pathname === "/api/peer-ledger" && req.method === "GET") {
    const state = await peerStore.get(false);
    if (typeof peerStore.isReady === "function" && !peerStore.isReady()) {
      sendJson(res, 503, { error: "Peer store temporarily unavailable" });
      return true;
    }
    const etag = state?.revision ? `W/"peer-${state.revision}"` : `W/"peer-empty"`;
    if (req.headers["if-none-match"] === etag) {
      res.writeHead(304, { ETag: etag, "Cache-Control": "no-store" });
      res.end();
      return true;
    }
    const built = buildPeerGetResponse(state, req.url);
    if (built.notModified) {
      res.writeHead(304, { ETag: etag, "Cache-Control": "no-store" });
      res.end();
      return true;
    }
    sendJson(res, 200, built.body, req, { ETag: etag });
    return true;
  }
  if (pathname === "/api/peer-ledger" && req.method === "POST") {
    const rawBuf = await readBody(req);
    const enc = String(req.headers["content-encoding"] || "").toLowerCase();
    let payload;
    try {
      payload = await decodeJsonBody(rawBuf, enc);
    } catch {
      sendJson(res, 400, { error: "Invalid peer ledger JSON" });
      return true;
    }
    if (!payload || typeof payload !== "object" || !payload.peerId || !Array.isArray(payload.accounts)) {
      sendJson(res, 400, { error: "Invalid peer ledger shape" });
      return true;
    }
    const result = payload.mode === "delta" ? await peerStore.applyDelta(payload) : await peerStore.upsert(payload);
    sendJson(res, result.ok ? 200 : result.status || 409, result, req);
    return true;
  }
  if (pathname.startsWith("/api/peer-ledger/") && req.method === "DELETE") {
    const peerId = safeDecodeSegment(pathname.slice("/api/peer-ledger/".length));
    if (peerId === null) {
      sendJson(res, 400, { error: "Invalid peer id" }, req);
      return true;
    }
    const result = await peerStore.remove(peerId);
    sendJson(res, result.ok ? 200 : result.status || 503, result, req);
    return true;
  }
  sendJson(res, 405, { error: "Method not allowed" });
  return true;
}

function isPlainObject(v) {
  return Boolean(v && typeof v === "object" && !Array.isArray(v));
}

function isValidPeerStoreData(parsed) {
  if (!isPlainObject(parsed) || !isPlainObject(parsed.peers)) return false;
  for (const [, peer] of Object.entries(parsed.peers)) {
    if (!isPlainObject(peer)) return false;
    if (typeof peer.peerId !== "string" || !peer.peerId.trim()) return false;
    if (!Array.isArray(peer.accounts)) return false;
    for (const acc of peer.accounts) {
      if (!isPlainObject(acc) || !Array.isArray(acc.conversations)) return false;
    }
  }
  return true;
}

/** 创建支持 GCS / 本地磁盘双模式持久化的副机账本存储管理器（支持上传 Delta Upsert 与下载 Delta Pull 序号追踪） */
export function createPeerLedgerStore({
  gcsBucket, gcsObject = "peer-ledgers.json.gz", diskFile, getGcpToken,
  forceAnonymize = false, maxDays = 0, maxStorageBytes = MAX_STORAGE_JSON_BYTES, labelOverrides = "",
}) {
  const overrides = parsePeerLabelOverrides(labelOverrides);
  let cache = ensureStateShape({}, "", overrides);
  let loadedAt = 0;
  let ready = !gcsBucket && !diskFile;
  let loadingPromise = null;
  let gcsGeneration = null;
  let writeVersion = 0;
  const withWriteLock = createWriteQueue();

  async function readFromStorage(useIfNotMatch = false) {
    if (gcsBucket && getGcpToken) {
      const res = await readGcsObject({ bucket: gcsBucket, object: gcsObject, getGcpToken, ifGenerationNotMatch: useIfNotMatch && ready ? gcsGeneration : null });
      if (!res.ok || res.notModified) return res;
      if (res.empty) return { ok: true, empty: true, data: null, generation: res.generation ?? "0" };
      if (!isValidPeerStoreData(res.data)) {
        console.error("[mitok-peer] Invalid peer store schema from GCS");
        return { ok: false, empty: false, data: null, generation: null, error: "Invalid peer store schema" };
      }
      return res;
    }
    if (!diskFile) return { ok: true, empty: true, data: null, generation: null };
    try {
      const buf = await fs.promises.readFile(diskFile);
      const raw = await gunzipSafe(buf);
      const parsed = JSON.parse(raw.toString("utf8"));
      if (!isValidPeerStoreData(parsed)) {
        console.error("[mitok-peer] Invalid peer store schema on disk");
        return { ok: false, empty: false, data: null, generation: null, error: "Invalid peer store schema" };
      }
      return { ok: true, empty: false, data: parsed, generation: null };
    } catch (err) {
      if (err?.code === "ENOENT") return { ok: true, empty: true, data: null, generation: "0" };
      console.error("[mitok-peer] Disk read error:", err.message);
      return { ok: false, empty: false, data: null, generation: null };
    }
  }

  async function writeToStorage(state, expectedGeneration) {
    const encoded = await encodeStorageJson(state, maxStorageBytes);
    if (!encoded.ok) return { ...encoded, preconditionFailed: false, generation: null };
    if (gcsBucket && getGcpToken) {
      return writeGcsObject({ bucket: gcsBucket, object: gcsObject, gzBuf: encoded.gzBuf, getGcpToken, expectedGeneration });
    }
    if (!diskFile) return { ok: true, persisted: false, preconditionFailed: false, generation: null };
    return writeDiskAtomic(diskFile, encoded.gzBuf);
  }

  function refreshFromStorage(bypassInFlight = false, useIfNotMatch = false) {
    if (!bypassInFlight && loadingPromise) return loadingPromise;
    const startVer = writeVersion;
    const p = readFromStorage(useIfNotMatch)
      .then((res) => {
        if (res.ok && startVer === writeVersion) {
          const fbEpoch = cache.baseEpoch || cache.epoch;
          if (res.notModified) { loadedAt = Date.now(); }
          else if (res.empty) { cache = ensureStateShape({}, fbEpoch, overrides); if (res.generation != null) gcsGeneration = res.generation; ready = true; loadedAt = Date.now(); }
          else if (isValidPeerStoreData(res.data)) { cache = ensureStateShape(res.data, fbEpoch, overrides); if (res.generation != null) gcsGeneration = res.generation; ready = true; loadedAt = Date.now(); }
        }
        return { ok: res.ok, state: cache };
      })
      .finally(() => { if (loadingPromise === p) loadingPromise = null; });
    if (!bypassInFlight) loadingPromise = p;
    return p;
  }

  async function getUnlocked(forceRefresh = false, allowStale = false) {
    // Cloud Run 按请求计费会在响应结束后冻结 CPU，必须在请求内 await GCS 读取；已封板历史视图允许直接复用内存热缓存
    if (!ready || forceRefresh || (!allowStale && gcsBucket && Date.now() - loadedAt > PEER_TTL_MS)) {
      return (await refreshFromStorage(false, !forceRefresh && ready)).state;
    }
    return cache;
  }

  function runMutation(buildNext) {
    return withWriteLock(async () => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        let curRaw;
        if (attempt > 0) {
          const refreshed = await refreshFromStorage(true);
          if (!refreshed.ok) {
            return { ok: false, status: 503, persisted: false, error: "Storage write failed" };
          }
          curRaw = refreshed.state;
        } else {
          curRaw = await getUnlocked(false);
        }
        if ((gcsBucket || diskFile) && !ready) {
          return { ok: false, status: 503, persisted: false, error: "Peer store temporarily unavailable" };
        }
        const cur = ensureStateShape(curRaw, cache.baseEpoch || cache.epoch, overrides);
        const built = buildNext(cur);
        if (built.errorResult) return built.errorResult;
        const writeRes = await writeToStorage(built.nextState, gcsGeneration);
        if (writeRes.preconditionFailed && attempt < 2) continue;
        if (!writeRes.ok) {
          return { ok: false, status: writeRes.status || 503, persisted: false, error: writeRes.error || "Storage write failed" };
        }
        writeVersion += 1;
        cache = built.nextState;
        if (writeRes.generation != null) gcsGeneration = writeRes.generation;
        ready = true;
        loadedAt = Date.now();
        return { ...built.response, persisted: writeRes.persisted };
      }
      return { ok: false, status: 503, persisted: false, error: "Storage write failed" };
    });
  }

  return {
    isReady() {
      return ready;
    },
    async get(forceRefresh = false, allowStale = false) {
      return getUnlocked(forceRefresh, allowStale);
    },
    upsert(payload) {
      const peerId = sanitizePeerId(payload.peerId);
      const overrideLabel = overrides.map[peerId] || "";
      const label = resolveEffectivePeerLabel(peerId, payload.label, overrides.map);
      return runMutation((cur) => {
        const nextSeq = cur.seq + 1, baseSeq = cur.seq > 0 ? cur.seq : 1;
        const prevAccounts = cur.peers?.[peerId]?.accounts || [];
        const srcAccounts = rewriteAccountsForPeerLabel(payload.accounts, overrideLabel, payload.label);
        const cleanAccounts = stampNormalizedAccounts(srcAccounts, label, { forceAnonymize, maxDays, prevAccounts, seq: nextSeq, baseSeq });
        const rawRevision = String(payload.revision || crypto.randomBytes(6).toString("hex"));
        const peerRevision = computeEffectivePeerRevision(rawRevision, overrideLabel);
        const nextPeers = {
          ...cur.peers,
          [peerId]: { schemaVersion: 1, peerId, label, ...(overrideLabel ? { rawRevision } : {}), revision: peerRevision, syncedAt: payload.syncedAt || new Date().toISOString(), receivedAt: new Date().toISOString(), accounts: cleanAccounts },
        };
        const nextRev = computePeersRevision(nextPeers, overrides.sig);
        return {
          nextState: { ...(cur.baseEpoch ? { baseEpoch: cur.baseEpoch } : {}), epoch: cur.epoch, seq: nextSeq, revision: nextRev, peers: nextPeers },
          response: { ok: true, mode: "full", peerId, epoch: cur.epoch, seq: nextSeq, revision: nextRev, peerRevision, peerCount: Object.keys(nextPeers).length },
        };
      });
    },
    applyDelta(payload) {
      const peerId = sanitizePeerId(payload.peerId);
      const overrideLabel = overrides.map[peerId] || "";
      return runMutation((cur) => {
        const prevPeer = cur.peers?.[peerId];
        const prevBaseRev = prevPeer?.rawRevision || prevPeer?.revision;
        if (!prevPeer || !payload.baseRevision || prevBaseRev !== payload.baseRevision) {
          return {
            errorResult: { ok: false, status: 409, needFull: true, reason: prevPeer ? "revision_mismatch" : "no_base", serverPeerRevision: prevPeer?.revision || null },
          };
        }
        const label = resolveEffectivePeerLabel(peerId, payload.label || prevPeer.label, overrides.map);
        const prevAccBySource = new Map((prevPeer.accounts || []).map((a) => [a.sourceId, a]));
        const removedAccSet = new Set(Array.isArray(payload.removedAccountSources) ? payload.removedAccountSources : []);
        let upserted = 0, removed = 0;
        for (const patch of Array.isArray(payload.accounts) ? payload.accounts : []) {
          if (!patch || !patch.sourceId) continue;
          const prevAcc = prevAccBySource.get(patch.sourceId);
          const convMap = new Map((prevAcc?.conversations || []).map((c) => [c.conversationId, c]));
          for (const id of Array.isArray(patch.removeIds) ? patch.removeIds : []) { if (convMap.delete(id)) removed += 1; }
          for (const c of Array.isArray(patch.upsert) ? patch.upsert : []) { if (!c || !c.conversationId) continue; convMap.set(c.conversationId, c); upserted += 1; }
          const mergedAcc = {
            ...(prevAcc || {}), sourceId: patch.sourceId, label: patch.label ?? prevAcc?.label ?? patch.sourceId,
            ...(patch.kind !== undefined ? { kind: patch.kind } : {}),
            ...(patch.accountKey !== undefined ? { accountKey: patch.accountKey } : {}),
            ...(patch.targetSourceId !== undefined ? { targetSourceId: patch.targetSourceId } : {}),
            ...(Number.isFinite(patch.lifetimeTotalTokens) ? { lifetimeTotalTokens: patch.lifetimeTotalTokens } : {}),
            ...(patch.weeklyQuota !== undefined && patch.weeklyQuota !== null ? { weeklyQuota: patch.weeklyQuota } : {}),
            ...(patch.liveQuota !== undefined && patch.liveQuota !== null ? { liveQuota: patch.liveQuota } : {}),
            ...(patch.claudeQuota !== undefined && patch.claudeQuota !== null ? { claudeQuota: patch.claudeQuota } : {}),
            conversations: [...convMap.values()],
          };
          if (patch.liveQuota === null) delete mergedAcc.liveQuota;
          if (patch.weeklyQuota === null) delete mergedAcc.weeklyQuota;
          if (patch.claudeQuota === null) delete mergedAcc.claudeQuota;
          prevAccBySource.set(patch.sourceId, mergedAcc);
        }
        for (const sid of removedAccSet) prevAccBySource.delete(sid);
        const nextSeq = cur.seq + 1, baseSeq = cur.seq > 0 ? cur.seq : 1;
        const srcAccounts = rewriteAccountsForPeerLabel([...prevAccBySource.values()], overrideLabel, payload.label || prevPeer.label);
        const cleanAccounts = stampNormalizedAccounts(srcAccounts, label, { forceAnonymize, maxDays, prevAccounts: prevPeer.accounts || [], seq: nextSeq, baseSeq });
        const rawRevision = String(payload.nextRevision || crypto.randomBytes(6).toString("hex"));
        const peerRevision = computeEffectivePeerRevision(rawRevision, overrideLabel);
        const nextPeers = {
          ...cur.peers,
          [peerId]: { schemaVersion: 1, peerId, label, ...(overrideLabel ? { rawRevision } : {}), revision: peerRevision, syncedAt: payload.syncedAt || new Date().toISOString(), receivedAt: new Date().toISOString(), accounts: cleanAccounts },
        };
        const nextRev = computePeersRevision(nextPeers, overrides.sig);
        return {
          nextState: { ...(cur.baseEpoch ? { baseEpoch: cur.baseEpoch } : {}), epoch: cur.epoch, seq: nextSeq, revision: nextRev, peers: nextPeers },
          response: { ok: true, mode: "delta", peerId, epoch: cur.epoch, seq: nextSeq, revision: nextRev, peerRevision, upserted, removed, peerCount: Object.keys(nextPeers).length },
        };
      });
    },
    remove(rawPeerId) {
      const peerId = sanitizePeerId(rawPeerId);
      return runMutation((cur) => {
        const nextPeers = { ...cur.peers };
        const existed = peerId in nextPeers;
        delete nextPeers[peerId];
        const nextSeq = existed ? cur.seq + 1 : cur.seq;
        const nextRev = computePeersRevision(nextPeers, overrides.sig);
        return {
          nextState: { ...(cur.baseEpoch ? { baseEpoch: cur.baseEpoch } : {}), epoch: cur.epoch, seq: nextSeq, revision: nextRev, peers: nextPeers },
          response: { ok: true, peerId, existed, epoch: cur.epoch, seq: nextSeq, peerCount: Object.keys(nextPeers).length },
        };
      });
    },
  };
}

const FIVE_HOURS_MS_HELPER = 5 * 3600_000;

/** 在截断时间线的历史候选步中查找分项金额唯一的长度为 k 子集；若多个组合在各(日期,模型)桶 Token/费用不同或为负差额，返回 null。 */
export function findUniquePreSubset(pre, k, expectedTokens, expectedCost, toDayKey, getStepTokens) {
  if (k <= 0 || k > pre.length || expectedTokens < 0) return null;
  const checkCost = expectedCost !== null && Number.isFinite(expectedCost);
  let matched = null, matchedSig = "", ambiguous = false, budget = 4096;
  const chosen = [];
  const subsetSig = (arr) => {
    const b = new Map();
    for (const x of arr) {
      const key = `${toDayKey(x._ts)}|${x.modelName || ""}`;
      const cur = b.get(key) || { tok: 0, cost: 0 };
      cur.tok += getStepTokens(x); cur.cost += Number(x.estimatedCostUsd) || 0;
      b.set(key, cur);
    }
    return [...b.entries()].sort((a, c) => a[0].localeCompare(c[0])).map(([k2, v]) => `${k2}:${v.tok}:${v.cost.toFixed(6)}`).join(";");
  };
  const dfs = (idx, remK, remTok, curCost) => {
    if (ambiguous || budget <= 0 || remTok < 0) return;
    if (remK === 0) {
      if (remTok === 0 && (!checkCost || Math.abs(curCost - expectedCost) <= 1e-3)) {
        const sig = subsetSig(chosen);
        if (!matched) { matched = [...chosen]; matchedSig = sig; }
        else if (sig !== matchedSig) ambiguous = true;
      }
      return;
    }
    if (idx + remK > pre.length) return;
    budget -= 1;
    const step = pre[idx];
    chosen.push(step);
    dfs(idx + 1, remK - 1, remTok - getStepTokens(step), curCost + (Number(step.estimatedCostUsd) || 0));
    chosen.pop();
    dfs(idx + 1, remK, remTok, curCost);
  };
  dfs(0, k, expectedTokens, 0);
  return !ambiguous && budget > 0 ? matched : null;
}

/** 与本地 server/quotaCycle.ts 一致的锚定周期切分（首步起算、遇窗外步开启新窗，返回全部周期）。 */
export function computePeerAnchoredWindow(sortedTimestamps, durationMs, nowMs) {
  if (sortedTimestamps.length === 0) return { active: null, prev: null, cycles: [] };
  const cycles = [];
  let start = sortedTimestamps[0], end = start + durationMs;
  for (let i = 1; i < sortedTimestamps.length; i++) {
    const t = sortedTimestamps[i];
    if (t < end) continue;
    cycles.push({ start, end });
    start = t; end = t + durationMs;
  }
  cycles.push({ start, end });
  const last = cycles[cycles.length - 1];
  const prev = cycles.length >= 2 ? cycles[cycles.length - 2] : null;
  return nowMs < last.end ? { active: last, prev, cycles } : { active: null, prev: last, cycles };
}

/** 按池（Claude/Gemini/其他）分别计算副机当前活跃 5h 用量与最早重置时刻（对齐 server/quotaCycle.ts）。 */
export function computePeerPerPool5h(steps, modelQuery, nowMs) {
  const q = (modelQuery || "").trim().toLowerCase();
  const groups = q ? [steps] : [
    steps.filter((s) => s.pool === "claude"),
    steps.filter((s) => s.pool === "gemini"),
    steps.filter((s) => s.pool === "other"),
  ];
  let activeTok = 0, earliestEnd = Infinity;
  let singleActive = null, singlePrev = null;
  for (const g of groups) {
    if (g.length === 0) continue;
    const w = computePeerAnchoredWindow(g.map((s) => s.ts), FIVE_HOURS_MS_HELPER, nowMs);
    if (q) { singleActive = w.active; singlePrev = w.prev; }
    if (w.active) {
      if (w.active.end < earliestEnd) earliestEnd = w.active.end;
      for (const s of g) if (s.ts >= w.active.start && s.ts < w.active.end) activeTok += s.tok;
    }
  }
  return {
    activeTokens: activeTok,
    resetsAtIso: Number.isFinite(earliestEnd) ? new Date(earliestEnd).toISOString() : "",
    active: singleActive || (Number.isFinite(earliestEnd) ? { start: earliestEnd - FIVE_HOURS_MS_HELPER, end: earliestEnd } : null),
    prev: singlePrev,
  };
}

export function resolveLiveQuotaResetMs(liveQuota, modelQuery, nowMs) {
  if (!liveQuota || typeof liveQuota !== "object") return NaN;
  const q = (modelQuery || "").trim().toLowerCase();
  let snap = null;
  if (q === "pool:claude" || q === "pool:gemini") {
    snap = liveQuota[q] || liveQuota[q.slice(5)] || null;
  } else {
    const entries = Object.values(liveQuota).filter((v) => v && typeof v === "object" && v.resetTime);
    if (entries.length === 1) snap = entries[0];
  }
  const ms = snap?.resetTime ? Date.parse(snap.resetTime) : NaN;
  return Number.isFinite(ms) && ms > nowMs ? ms : NaN;
}
