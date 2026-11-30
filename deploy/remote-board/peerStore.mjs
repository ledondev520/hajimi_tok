/**
 * Input: Node 22 内置 crypto/fs/path/zlib 模块与副机上报的脱敏 PeerLedgerPayload / Delta 载荷。
 * Output: 导出 sanitizePeerId、createPeerLedgerStore、handlePeerLedgerRoute、findPeerConversationDetail 与共享 GCS/磁盘原子存储及安全解压/解码工具。
 * Pos: 远程看板副机账本存储与双向增量同步协议层（deploy/remote-board/peerStore.mjs）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const PEER_TTL_MS = 60_000;
const GUNZIP_OPTS = { maxOutputLength: 64 * 1024 * 1024 };

export function gunzipSafe(buf) {
  return buf[0] === 0x1f && buf[1] === 0x8b ? zlib.gunzipSync(buf, GUNZIP_OPTS) : buf;
}

export function decodeJsonBody(buf, enc = "") {
  const raw = enc === "gzip" ? zlib.gunzipSync(buf, GUNZIP_OPTS) : buf;
  return JSON.parse(raw.toString("utf8"));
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

export function createAuthLimiter({ maxFails = 5, cooldownMs = 30_000, maxIps = 500 } = {}) {
  const fails = new Map();
  return {
    getIp(req) {
      return String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.socket?.remoteAddress || "unknown";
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

export function writeDiskAtomic(filePath, buf) {
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString("hex")}`;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(tmp, buf, { mode: 0o600 });
    fs.renameSync(tmp, filePath);
    return { ok: true, persisted: true, preconditionFailed: false, generation: null };
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    console.error("[mitok-storage] Disk write error:", err.message);
    return { ok: false, persisted: false, preconditionFailed: false, generation: null };
  }
}

export async function readGcsObject({ bucket, object, getGcpToken, timeoutMs = 15_000 }) {
  try {
    const token = await getGcpToken();
    const url = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(object)}?alt=media`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(timeoutMs) });
    if (res.status === 404) return { ok: true, data: null, generation: "0" };
    if (!res.ok) throw new Error(`GCS read HTTP ${res.status}`);
    const gen = res.headers?.get?.("x-goog-generation") ?? null;
    const buf = Buffer.from(await res.arrayBuffer());
    return { ok: true, data: JSON.parse(gunzipSafe(buf).toString("utf8")), generation: gen };
  } catch (err) {
    console.error("[mitok-storage] GCS read error:", err.message);
    return { ok: false, data: null, generation: null };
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

export async function writeGcsObject({ bucket, object, gzBuf, getGcpToken, expectedGeneration, timeoutMs = 15_000 }) {
  try {
    const token = await getGcpToken();
    const genQuery = expectedGeneration !== null && expectedGeneration !== undefined && expectedGeneration !== ""
      ? `&ifGenerationMatch=${encodeURIComponent(String(expectedGeneration))}`
      : "";
    const url = `https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(bucket)}/o?uploadType=media&name=${encodeURIComponent(object)}${genQuery}`;
    const res = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/gzip" },
      body: gzBuf,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 412) return { ok: false, persisted: false, preconditionFailed: true, generation: null };
    if (!res.ok) throw new Error(`GCS write HTTP ${res.status}`);
    let nextGen = res.headers?.get?.("x-goog-generation") || null;
    if (!nextGen) {
      try {
        const meta = await res.json();
        if (meta?.generation != null) nextGen = String(meta.generation);
      } catch {}
    }
    return { ok: true, persisted: true, preconditionFailed: false, generation: nextGen };
  } catch (err) {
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

/** 服务端安全护栏：按配置强制匿名化并裁剪超期历史会话 */
function sanitizePeerConvOnServer(conv, peerLabel, forceAnonymize) {
  if (!conv || typeof conv !== "object") return conv;
  const tag = peerLabel || "副机";
  const shortId = String(conv.conversationId || "").slice(0, 6) || "000000";
  return {
    ...stripInternalConvMeta(conv),
    firstPromptPreview: "",
    workspaceUri: "",
    workspacePath: "",
    ...(forceAnonymize
      ? {
          title: `${tag} ${conv.parentConversationId ? "子代理" : "会话"} (${shortId})`,
          runTitle: undefined,
          agentName: "",
          workspaceName: tag,
          toolUsageCounts: {},
          steps: Array.isArray(conv.steps) ? conv.steps.map((s) => ({ ...s, toolNames: [] })) : [],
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
        const clean = sanitizePeerConvOnServer(c, peerLabel, forceAnonymize);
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

function computePeersRevision(peersMap) {
  const keys = Object.keys(peersMap || {}).sort();
  if (keys.length === 0) return "";
  return crypto
    .createHash("sha1")
    .update(keys.map((k) => `${k}:${peersMap[k]?.revision || ""}`).join("|"))
    .digest("hex")
    .slice(0, 16);
}

function ensureStateShape(raw, fallbackEpoch = "") {
  const peers = raw && typeof raw === "object" && raw.peers && typeof raw.peers === "object" ? raw.peers : {};
  const hasPeers = Object.keys(peers).length > 0;
  const epoch = typeof raw?.epoch === "string" && raw.epoch ? raw.epoch : fallbackEpoch || crypto.randomBytes(4).toString("hex");
  const parsedSeq = Number(raw?.seq);
  const seq = Number.isInteger(parsedSeq) && parsedSeq > 0 ? parsedSeq : hasPeers ? 1 : 0;
  const revision = typeof raw?.revision === "string" ? raw.revision : computePeersRevision(peers);
  return { epoch, seq, revision, peers };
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
  const sinceEpoch = String(url.searchParams.get("sinceEpoch") || "").trim();
  const sinceSeqRaw = Number(url.searchParams.get("sinceSeq"));
  const sinceSeq = Number.isInteger(sinceSeqRaw) && sinceSeqRaw > 0 ? sinceSeqRaw : 0;
  const canDelta = Boolean(sinceEpoch && state.epoch && sinceEpoch === state.epoch && sinceSeq > 0 && sinceSeq <= state.seq);

  if (canDelta && sinceSeq === state.seq) {
    return { notModified: true };
  }
  if (canDelta) {
    const deltaPeers = {};
    for (const [pid, peer] of Object.entries(state.peers || {})) {
      if (!peer || !Array.isArray(peer.accounts)) continue;
      deltaPeers[pid] = {
        schemaVersion: peer.schemaVersion || 1,
        peerId: peer.peerId || pid,
        label: peer.label || pid,
        revision: peer.revision || "",
        syncedAt: peer.syncedAt || "",
        receivedAt: peer.receivedAt || "",
        accounts: peer.accounts.map((acc) => {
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
    cleanPeers[pid] = {
      ...peer,
      accounts: peer.accounts.map((acc) => ({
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
      payload = decodeJsonBody(rawBuf, enc);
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

/** 创建支持 GCS / 本地磁盘双模式持久化的副机账本存储管理器（支持上传 Delta Upsert 与下载 Delta Pull 序号追踪） */
export function createPeerLedgerStore({
  gcsBucket,
  gcsObject = "peer-ledgers.json.gz",
  diskFile,
  getGcpToken,
  forceAnonymize = false,
  maxDays = 0,
}) {
  let cache = ensureStateShape({});
  let loadedAt = 0;
  let ready = !gcsBucket && !diskFile;
  let loadingPromise = null;
  let gcsGeneration = null;
  let writeVersion = 0;
  const withWriteLock = createWriteQueue();

  async function readFromStorage() {
    if (gcsBucket && getGcpToken) {
      return readGcsObject({ bucket: gcsBucket, object: gcsObject, getGcpToken });
    }
    if (!diskFile) return { ok: true, data: null, generation: null };
    try {
      const buf = fs.readFileSync(diskFile);
      return { ok: true, data: JSON.parse(gunzipSafe(buf).toString("utf8")), generation: null };
    } catch (err) {
      if (err?.code === "ENOENT") return { ok: true, data: null, generation: null };
      console.error("[mitok-peer] Disk read error:", err.message);
      return { ok: false, data: null, generation: null };
    }
  }

  async function writeToStorage(state, expectedGeneration) {
    const gz = zlib.gzipSync(JSON.stringify(state), { level: 6 });
    if (gcsBucket && getGcpToken) {
      return writeGcsObject({ bucket: gcsBucket, object: gcsObject, gzBuf: gz, getGcpToken, expectedGeneration });
    }
    if (!diskFile) return { ok: true, persisted: false, preconditionFailed: false, generation: null };
    return writeDiskAtomic(diskFile, gz);
  }

  function refreshFromStorage(bypassInFlight = false) {
    if (!bypassInFlight && loadingPromise) return loadingPromise;
    const startVer = writeVersion;
    const p = readFromStorage()
      .then((res) => {
        if (res.ok && startVer === writeVersion) {
          if (res.data && typeof res.data === "object" && res.data.peers) {
            cache = ensureStateShape(res.data, cache.epoch);
          } else if (res.data === null) {
            cache = ensureStateShape({}, cache.epoch);
          }
          if (res.generation != null) gcsGeneration = res.generation;
          ready = true;
          loadedAt = Date.now();
        }
        return { ok: res.ok, state: cache };
      })
      .finally(() => { if (loadingPromise === p) loadingPromise = null; });
    if (!bypassInFlight) loadingPromise = p;
    return p;
  }

  async function getUnlocked(forceRefresh = false) {
    // Cloud Run 按请求计费会在响应结束后冻结 CPU，必须在请求内 await GCS 读取，避免悬空后台 Promise 超时污染空缓存
    if (!ready || forceRefresh || (gcsBucket && Date.now() - loadedAt > PEER_TTL_MS)) {
      return (await refreshFromStorage(false)).state;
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
        const cur = ensureStateShape(curRaw, cache.epoch);
        const built = buildNext(cur);
        if (built.errorResult) return built.errorResult;
        const writeRes = await writeToStorage(built.nextState, gcsGeneration);
        if (writeRes.preconditionFailed && attempt < 2) continue;
        if (!writeRes.ok) {
          return { ok: false, status: 503, persisted: false, error: "Storage write failed" };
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
    async get(forceRefresh = false) {
      return getUnlocked(forceRefresh);
    },
    upsert(payload) {
      const peerId = sanitizePeerId(payload.peerId);
      const label = String(payload.label || peerId).trim().slice(0, 64);
      return runMutation((cur) => {
        const nextSeq = cur.seq + 1;
        const baseSeq = cur.seq > 0 ? cur.seq : 1;
        const prevAccounts = cur.peers?.[peerId]?.accounts || [];
        const cleanAccounts = stampNormalizedAccounts(payload.accounts, label, { forceAnonymize, maxDays, prevAccounts, seq: nextSeq, baseSeq });
        const nextPeers = {
          ...cur.peers,
          [peerId]: {
            schemaVersion: 1,
            peerId,
            label,
            revision: String(payload.revision || crypto.randomBytes(6).toString("hex")),
            syncedAt: payload.syncedAt || new Date().toISOString(),
            receivedAt: new Date().toISOString(),
            accounts: cleanAccounts,
          },
        };
        const nextRev = computePeersRevision(nextPeers);
        return {
          nextState: { epoch: cur.epoch, seq: nextSeq, revision: nextRev, peers: nextPeers },
          response: { ok: true, mode: "full", peerId, epoch: cur.epoch, seq: nextSeq, revision: nextRev, peerRevision: nextPeers[peerId].revision, peerCount: Object.keys(nextPeers).length },
        };
      });
    },
    applyDelta(payload) {
      const peerId = sanitizePeerId(payload.peerId);
      return runMutation((cur) => {
        const prevPeer = cur.peers?.[peerId];
        if (!prevPeer || !payload.baseRevision || prevPeer.revision !== payload.baseRevision) {
          return {
            errorResult: { ok: false, status: 409, needFull: true, reason: prevPeer ? "revision_mismatch" : "no_base", serverPeerRevision: prevPeer?.revision || null },
          };
        }
        const label = String(payload.label || prevPeer.label || peerId).trim().slice(0, 64);
        const prevAccBySource = new Map((prevPeer.accounts || []).map((a) => [a.sourceId, a]));
        const removedAccSet = new Set(Array.isArray(payload.removedAccountSources) ? payload.removedAccountSources : []);
        let upserted = 0;
        let removed = 0;

        for (const patch of Array.isArray(payload.accounts) ? payload.accounts : []) {
          if (!patch || !patch.sourceId) continue;
          const prevAcc = prevAccBySource.get(patch.sourceId);
          const convMap = new Map((prevAcc?.conversations || []).map((c) => [c.conversationId, c]));
          for (const id of Array.isArray(patch.removeIds) ? patch.removeIds : []) {
            if (convMap.delete(id)) removed += 1;
          }
          for (const c of Array.isArray(patch.upsert) ? patch.upsert : []) {
            if (!c || !c.conversationId) continue;
            convMap.set(c.conversationId, c);
            upserted += 1;
          }
          const mergedAcc = {
            ...(prevAcc || {}),
            sourceId: patch.sourceId,
            label: patch.label ?? prevAcc?.label ?? patch.sourceId,
            ...(patch.accountKey !== undefined ? { accountKey: patch.accountKey } : {}),
            ...(patch.targetSourceId !== undefined ? { targetSourceId: patch.targetSourceId } : {}),
            ...(patch.weeklyQuota !== undefined && patch.weeklyQuota !== null ? { weeklyQuota: patch.weeklyQuota } : {}),
            ...(patch.liveQuota !== undefined && patch.liveQuota !== null ? { liveQuota: patch.liveQuota } : {}),
            conversations: [...convMap.values()],
          };
          if (patch.liveQuota === null) delete mergedAcc.liveQuota;
          if (patch.weeklyQuota === null) delete mergedAcc.weeklyQuota;
          prevAccBySource.set(patch.sourceId, mergedAcc);
        }
        for (const sid of removedAccSet) prevAccBySource.delete(sid);

        const nextSeq = cur.seq + 1;
        const baseSeq = cur.seq > 0 ? cur.seq : 1;
        const cleanAccounts = stampNormalizedAccounts([...prevAccBySource.values()], label, {
          forceAnonymize,
          maxDays,
          prevAccounts: prevPeer.accounts || [],
          seq: nextSeq,
          baseSeq,
        });
        const peerRevision = String(payload.nextRevision || crypto.randomBytes(6).toString("hex"));
        const nextPeers = {
          ...cur.peers,
          [peerId]: {
            schemaVersion: 1,
            peerId,
            label,
            revision: peerRevision,
            syncedAt: payload.syncedAt || new Date().toISOString(),
            receivedAt: new Date().toISOString(),
            accounts: cleanAccounts,
          },
        };
        const nextRev = computePeersRevision(nextPeers);
        return {
          nextState: { epoch: cur.epoch, seq: nextSeq, revision: nextRev, peers: nextPeers },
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
        const nextRev = computePeersRevision(nextPeers);
        return {
          nextState: { epoch: cur.epoch, seq: nextSeq, revision: nextRev, peers: nextPeers },
          response: { ok: true, peerId, existed, epoch: cur.epoch, seq: nextSeq, peerCount: Object.keys(nextPeers).length },
        };
      });
    },
  };
}
