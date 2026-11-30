/**
 * Input: Node 22 内置 http/fs/path/crypto/zlib 模块、环境变量（VIEW_PASSWORD/PUSH_TOKEN/COOKIE_SECRET 及可选 GCS_BUCKET 或 SNAPSHOT_FILE）、sw.js 与 dist/ 构建产物。
 * Output: 启动带口令门禁、SW 秒开 App Shell、增量快照接收与非阻塞双模式持久化（GCP GCS 或 VPS 本地磁盘）的 MiTok 只读远程看板 HTTP 服务。
 * Pos: 可直接部署至 GCP Cloud Run 或任意自有 VPS/Docker 的通用脱敏远程看板服务端模板（deploy/remote-board/server.mjs）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { buildEmptyPeerViewShell, createPeerLedgerStore, findPeerConversationDetail, handlePeerLedgerRoute, mergePeerLedgersIntoSources, mergePeerLedgersIntoSummary } from "./peerMerge.mjs";
import { createAuthLimiter, createWriteQueue, decodeJsonBody, fetchGcsGeneration, gunzipSafe, parseCookies, readBody, readGcsObject, safeDecodeSegment, writeDiskAtomic, writeGcsObject } from "./peerStore.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8080);
const HOST = String(process.env.HOST || "0.0.0.0").trim() || "0.0.0.0";
const VIEW_PASSWORD = String(process.env.VIEW_PASSWORD || "");
const PUSH_TOKEN = String(process.env.PUSH_TOKEN || "");
const COOKIE_SECRET = String(process.env.COOKIE_SECRET || PUSH_TOKEN || "ephemeral-cookie-secret");
const GCS_BUCKET = String(process.env.GCS_BUCKET || "").trim();
const GCS_OBJECT = String(process.env.GCS_OBJECT || "snapshot-full.json.gz").trim();
const SNAPSHOT_FILE = path.resolve(
  String(process.env.SNAPSHOT_FILE || path.join(__dirname, "data", "snapshot-full.json.gz")).trim()
);
const DIST_DIR = path.resolve(String(process.env.DIST_DIR || path.join(__dirname, "dist")).trim());
const COOKIE_NAME = "mitok_auth";
const COOKIE_MAX_AGE = 90 * 24 * 3600;
const MAX_BODY_BYTES = 12 * 1024 * 1024;
const REMOTE_REFRESH_TTL_MS = 90_000;

if (!VIEW_PASSWORD || !PUSH_TOKEN) {
  console.error("[mitok-remote] Missing required env vars: VIEW_PASSWORD and PUSH_TOKEN.");
  process.exit(1);
}

const LOGIN_HTML = fs.readFileSync(path.join(__dirname, "login.html"), "utf8");
const RAW_DIST_HTML = fs.readFileSync(path.join(DIST_DIR, "index.html"), "utf8");
const BUILD_ID = crypto.createHash("sha1").update(RAW_DIST_HTML).digest("hex").slice(0, 12);
const SW_PATH = path.join(__dirname, "sw.js");
const SW_JS = fs.existsSync(SW_PATH) ? fs.readFileSync(SW_PATH, "utf8").replaceAll("__MITOK_BUILD_ID__", BUILD_ID) : "";

const PWA_HEAD_INJECT = `    <meta name="robots" content="noindex, nofollow" />
    <meta name="apple-mobile-web-app-capable" content="yes" />
    <meta id="mitok-status-bar" name="apple-mobile-web-app-status-bar-style" content="default" />
    <meta name="apple-mobile-web-app-title" content="MiTok" />
    <link rel="manifest" href="/manifest.json" />`;

const SW_BOOT_SCRIPT = `<script>(function(){if("serviceWorker"in navigator){navigator.serviceWorker.register("/sw.js",{updateViaCache:"none"}).catch(function(){});}var f=window.fetch;if(typeof f==="function"){window.fetch=function(){return f.apply(this,arguments).then(function(r){if(r&&r.status===401&&"caches"in window){caches.keys().then(function(ks){ks.forEach(function(k){if(k.indexOf("mitok-shell-")===0)caches.delete(k);});}).catch(function(){});}return r;});};}})();</script>`;

const APP_HTML_HEAD = RAW_DIST_HTML.includes("<title>MiTok</title>")
  ? RAW_DIST_HTML.replace("<title>MiTok</title>", `<title>MiTok</title>\n${PWA_HEAD_INJECT}`)
  : RAW_DIST_HTML.replace("</head>", `${PWA_HEAD_INJECT}\n  </head>`);
const APP_HTML = SW_JS && APP_HTML_HEAD.includes("</body>")
  ? APP_HTML_HEAD.replace("</body>", `${SW_BOOT_SCRIPT}\n  </body>`)
  : APP_HTML_HEAD;
const PUBLIC_ROOT_PNG_RE = /^\/(?:mitok-logo(?:-[a-z0-9_]+)*|favicon(?:-dark)?|apple-touch-icon)\.png$/;

const MANIFEST_JSON = JSON.stringify({
  name: "MiTok",
  short_name: "MiTok",
  start_url: "/",
  display: "standalone",
  background_color: "#f8fafc",
  theme_color: "#4f46e5",
  icons: [
    { src: "/mitok-logo.png", sizes: "256x256", type: "image/png" },
    { src: "/apple-touch-icon.png", sizes: "180x180", type: "image/png" },
  ],
});

const MIME_BY_EXT = {
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
};

function safeEqual(a, b) {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

const EXPECTED_COOKIE_VAL = crypto
  .createHmac("sha256", COOKIE_SECRET)
  .update("v1:" + crypto.createHash("sha256").update(VIEW_PASSWORD).digest("hex"))
  .digest("hex");

const authLimiter = createAuthLimiter();

function isAuthed(req) {
  const val = parseCookies(req)[COOKIE_NAME];
  return Boolean(val && safeEqual(val, EXPECTED_COOKIE_VAL));
}

function extractPushToken(req) {
  const direct = String(req.headers["x-push-token"] || "").trim();
  if (direct) return direct;
  const auth = String(req.headers.authorization || "").trim();
  if (/^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, "").trim();
  return "";
}

function buildAuthCookie(req, clear = false) {
  const isHttps = req.headers["x-forwarded-proto"] === "https" || Boolean(process.env.K_SERVICE);
  const attrs = [
    `${COOKIE_NAME}=${clear ? "" : EXPECTED_COOKIE_VAL}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${clear ? 0 : COOKIE_MAX_AGE}`,
  ];
  if (isHttps) attrs.push("Secure");
  return attrs.join("; ");
}

function formatBeijingTime(iso) {
  const ms = Date.parse(iso || "");
  const bj = new Date((Number.isFinite(ms) ? ms : Date.now()) + 8 * 3600_000);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(bj.getUTCHours())}:${p(bj.getUTCMinutes())}:${p(bj.getUTCSeconds())}`;
}

// --- Dual storage backend: GCS (Cloud Run) or atomic local disk file (VPS / Docker) ---
let cachedGcpToken = null;
let cachedGcpTokenExp = 0;

async function getGcpAccessToken() {
  const now = Date.now();
  if (cachedGcpToken && now < cachedGcpTokenExp - 60_000) return cachedGcpToken;
  const res = await fetch(
    "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",
    { headers: { "Metadata-Flavor": "Google" }, signal: AbortSignal.timeout(3000) }
  );
  if (!res.ok) throw new Error(`metadata token HTTP ${res.status}`);
  const data = await res.json();
  cachedGcpToken = data.access_token;
  cachedGcpTokenExp = now + (Number(data.expires_in) || 300) * 1000;
  return cachedGcpToken;
}

async function readSnapshotFromStorage() {
  if (GCS_BUCKET) return readGcsObject({ bucket: GCS_BUCKET, object: GCS_OBJECT, getGcpToken: getGcpAccessToken });
  try {
    const buf = fs.readFileSync(SNAPSHOT_FILE);
    return { ok: true, data: JSON.parse(gunzipSafe(buf).toString("utf8")), generation: null };
  } catch (err) {
    if (err?.code === "ENOENT") return { ok: true, data: null, generation: null };
    console.error("[mitok-remote] Disk read error:", err.message);
    return { ok: false, data: null, generation: null };
  }
}

async function writeSnapshotToStorage(gzBuf, expectedGeneration) {
  if (GCS_BUCKET) {
    return writeGcsObject({ bucket: GCS_BUCKET, object: GCS_OBJECT, gzBuf, getGcpToken: getGcpAccessToken, expectedGeneration, timeoutMs: 12_000 });
  }
  return writeDiskAtomic(SNAPSHOT_FILE, gzBuf);
}

let snapshotCache = null;
let snapshotLoadedAt = 0;
let snapshotGeneration = null;
let snapshotWriteVersion = 0;
let storageLoadingPromise = null;
const withSnapshotWriteLock = createWriteQueue();

const peerStore = createPeerLedgerStore({
  gcsBucket: GCS_BUCKET, gcsObject: String(process.env.GCS_PEER_OBJECT || "peer-ledgers.json.gz").trim(),
  diskFile: path.join(path.dirname(SNAPSHOT_FILE), "peer-ledgers.json.gz"), getGcpToken: getGcpAccessToken,
  forceAnonymize: process.env.PEER_FORCE_ANONYMIZE === "1" || process.env.PEER_FORCE_ANONYMIZE === "true",
  maxDays: Math.max(0, Number(process.env.PEER_MAX_DAYS || 0) || 0),
});

function refreshSnapshotFromStorage(bypassInFlight = false) {
  if (!bypassInFlight && storageLoadingPromise) return storageLoadingPromise;
  const startVer = snapshotWriteVersion;
  const p = readSnapshotFromStorage()
    .then((res) => {
      if (res.ok && startVer === snapshotWriteVersion) {
        if (res.data) { snapshotCache = res.data; snapshotLoadedAt = Date.now(); }
        if (res.generation != null) snapshotGeneration = res.generation;
      }
      return snapshotCache;
    })
    .finally(() => { if (storageLoadingPromise === p) storageLoadingPromise = null; });
  if (!bypassInFlight) storageLoadingPromise = p;
  return p;
}

async function getSnapshot(forceRefresh = false) {
  if (!snapshotCache || forceRefresh || (GCS_BUCKET && Date.now() - snapshotLoadedAt > REMOTE_REFRESH_TTL_MS)) {
    return refreshSnapshotFromStorage(false);
  }
  return snapshotCache;
}

function applyViewPatch(prevView, patch) {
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

function applyDeltaSnapshot(prevSnap, payload) {
  if (!prevSnap || !prevSnap.summaries) return { ok: false, reason: "no_base" };
  if (!payload.baseRevision || prevSnap.revision !== payload.baseRevision) {
    return { ok: false, reason: "revision_mismatch", serverRevision: prevSnap.revision || null };
  }
  const nextSummaries = { ...prevSnap.summaries };
  for (const key of payload.removedViewKeys || []) delete nextSummaries[key];
  for (const [key, patch] of Object.entries(payload.viewPatches || {})) {
    const merged = applyViewPatch(prevSnap.summaries[key], patch);
    if (!merged) return { ok: false, reason: `missing_view_base:${key}`, serverRevision: prevSnap.revision };
    nextSummaries[key] = merged;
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

  const nextSnap = {
    schemaVersion: prevSnap.schemaVersion || 2,
    revision: payload.nextRevision,
    syncedAt: payload.syncedAt || new Date().toISOString(),
    receivedAt: new Date().toISOString(),
    sources: payload.sources ?? prevSnap.sources,
    sourcesByFilter: nextSourcesByFilter,
    resets: payload.resets !== undefined ? payload.resets : prevSnap.resets,
    calibrations: payload.calibrations !== undefined ? payload.calibrations : prevSnap.calibrations,
    health: payload.health !== undefined ? payload.health : prevSnap.health,
    summaries: nextSummaries,
  };
  applySyncLabel(nextSnap);
  return { ok: true, snapshot: nextSnap };
}

function applySyncLabel(snap) {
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

function sendJson(res, status, obj, req = null, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Robots-Tag": "noindex, nofollow",
    ...extraHeaders,
  };
  const acceptEnc = String(req?.headers?.["accept-encoding"] || "");
  if (body.length >= 4096 && /\bgzip\b/i.test(acceptEnc)) {
    const gz = zlib.gzipSync(body, { level: 3 });
    headers["Content-Encoding"] = "gzip";
    headers.Vary = "Accept-Encoding";
    res.writeHead(status, headers);
    res.end(gz);
    return;
  }
  res.writeHead(status, headers);
  res.end(body);
}

function sendHtml(res, status, html, extraHeaders = {}) {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Robots-Tag": "noindex, nofollow",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    ...extraHeaders,
  });
  res.end(html);
}

function serveDistFile(rel, cacheControl, res) {
  if (rel.includes("..") || rel.includes("\0")) {
    sendJson(res, 404, { error: "Not found" });
    return;
  }
  const abs = path.resolve(DIST_DIR, rel);
  let stat = null;
  if (abs.startsWith(DIST_DIR + path.sep)) {
    try { stat = fs.statSync(abs); } catch {}
  }
  if (!stat?.isFile()) {
    sendJson(res, 404, { error: "Not found" });
    return;
  }
  const ext = path.extname(abs).toLowerCase();
  res.writeHead(200, {
    "Content-Type": MIME_BY_EXT[ext] || "application/octet-stream",
    "Cache-Control": cacheControl,
    "X-Content-Type-Options": "nosniff",
  });
  res.end(fs.readFileSync(abs));
}

function filterSummaryInMemory(base, workspace, search, includeArchived, nodeLimit) {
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
    const sum = (fn) => convs.reduce((a, c) => a + (Number(fn(c)) || 0), 0);
    const inputTokens = sum((c) => c.inputTokens);
    const cacheReadTokens = sum((c) => c.cacheReadTokens);
    const denom = inputTokens + cacheReadTokens;
    out = {
      ...base,
      conversations: convs,
      callTimeline: (base.callTimeline || []).filter((n) => convIdSet.has(n.conversationId)),
      totals: {
        ...base.totals,
        conversationCount: convs.length,
        subagentCount: convs.filter((c) => Boolean(c.parentConversationId)).length,
        callCount: sum((c) => c.callCount),
        inputTokens,
        cacheReadTokens,
        outputTokens: sum((c) => c.outputTokens),
        thinkingTokens: sum((c) => c.thinkingTokens),
        responseTokens: sum((c) => c.responseTokens),
        totalTokens: sum((c) => c.totalTokens),
        cacheHitRate: denom > 0 ? cacheReadTokens / denom : 0,
        estimatedCostUsd: sum((c) => c.estimatedCostUsd),
        cacheSavedUsd: sum((c) => c.cacheSavedUsd),
      },
    };
  }
  if (Number.isFinite(nodeLimit) && nodeLimit >= 0 && Array.isArray(out.callTimeline) && out.callTimeline.length > nodeLimit) {
    if (nodeLimit === 0) {
      out = { ...out, callTimeline: [] };
    } else {
      const nowBj = new Date(Date.now() + 8 * 3600_000);
      const bjMidnightMs = Date.UTC(nowBj.getUTCFullYear(), nowBj.getUTCMonth(), nowBj.getUTCDate()) - 8 * 3600_000;
      const tail = out.callTimeline.slice(-nodeLimit);
      const tailSet = new Set(tail);
      const todayHead = out.callTimeline.filter((n) => !tailSet.has(n) && Date.parse(n.timestamp || "") >= bjMidnightMs);
      out = { ...out, callTimeline: [...todayHead, ...tail] };
    }
  }
  return out;
}

function buildSyntheticConversationDetail(snap, convId, source) {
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

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const pathname = url.pathname;

    if (pathname === "/api/healthz") {
      const [snap, peerState] = await Promise.all([getSnapshot(false), peerStore.get(false)]);
      sendJson(res, 200, {
        ok: true,
        storage: GCS_BUCKET ? "gcs" : "disk",
        hasSnapshot: Boolean(snap),
        revision: snap?.revision || null,
        syncedAt: snap?.syncedAt || null,
        viewCount: snap?.summaries ? Object.keys(snap.summaries).length : 0,
        peerCount: Object.keys(peerState?.peers || {}).length,
        peerRevision: peerState?.revision || null,
      });
      return;
    }

    if (pathname === "/manifest.json") {
      res.writeHead(200, { "Content-Type": "application/manifest+json; charset=utf-8", "Cache-Control": "public, max-age=3600" });
      res.end(MANIFEST_JSON);
      return;
    }

    if (pathname === "/sw.js" && req.method === "GET" && SW_JS) {
      res.writeHead(200, {
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": "no-cache",
        "Service-Worker-Allowed": "/",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(SW_JS);
      return;
    }

    if (PUBLIC_ROOT_PNG_RE.test(pathname) && req.method === "GET") {
      serveDistFile(pathname.slice(1), "public, max-age=86400", res);
      return;
    }

    if (pathname.startsWith("/assets/") && req.method === "GET") {
      serveDistFile(pathname.replace(/^\/+/, ""), "public, max-age=31536000, immutable", res);
      return;
    }

    if ((pathname === "/" || pathname === "/calendar") && req.method === "GET" && url.searchParams.has("k")) {
      const ip = authLimiter.getIp(req);
      if (authLimiter.isLimited(ip)) { sendJson(res, 429, { error: "尝试次数过多，请 30 秒后再试" }); return; }
      if (safeEqual(url.searchParams.get("k") || "", VIEW_PASSWORD)) {
        authLimiter.clear(ip);
        res.writeHead(302, { Location: pathname, "Set-Cookie": buildAuthCookie(req, false), "Cache-Control": "no-store" });
        res.end();
        return;
      }
      authLimiter.fail(ip);
      sendHtml(res, 401, LOGIN_HTML);
      return;
    }

    if (pathname === "/api/login" && req.method === "POST") {
      const ip = authLimiter.getIp(req);
      if (authLimiter.isLimited(ip)) { sendJson(res, 429, { error: "尝试次数过多，请 30 秒后再试" }); return; }
      const rawLogin = await readBody(req, 4096);
      let parsed = {};
      try { parsed = JSON.parse(rawLogin.toString("utf8")); } catch { sendJson(res, 400, { error: "Invalid JSON" }); return; }
      if (!safeEqual(String(parsed.password || "").trim(), VIEW_PASSWORD)) {
        authLimiter.fail(ip);
        sendJson(res, 401, { error: "口令不正确" });
        return;
      }
      authLimiter.clear(ip);
      sendJson(res, 200, { ok: true }, req, { "Set-Cookie": buildAuthCookie(req, false) });
      return;
    }

    if (pathname === "/api/logout" && req.method === "POST") {
      sendJson(res, 200, { ok: true }, req, { "Set-Cookie": buildAuthCookie(req, true) });
      return;
    }

    if (await handlePeerLedgerRoute(req, res, pathname, peerStore, {
      extractToken: extractPushToken, isTokenValid: (t) => safeEqual(t, PUSH_TOKEN), readBody: (r) => readBody(r, MAX_BODY_BYTES), sendJson,
    })) return;

    if (pathname === "/api/push" && req.method === "POST") {
      const token = extractPushToken(req);
      if (!token || !safeEqual(token, PUSH_TOKEN)) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }
      const rawBuf = await readBody(req, MAX_BODY_BYTES);
      const enc = String(req.headers["content-encoding"] || "").toLowerCase();
      let payload;
      try {
        payload = decodeJsonBody(rawBuf, enc);
      } catch {
        sendJson(res, 400, { error: "Invalid JSON payload" });
        return;
      }

      if (payload?.mode !== "delta" && (!payload || typeof payload !== "object" || !payload.summaries)) {
        sendJson(res, 400, { error: "Invalid full snapshot shape" });
        return;
      }

      const pushRes = await withSnapshotWriteLock(async () => {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          let nextSnap;
          if (payload?.mode === "delta") {
            const baseSnap = attempt > 0 ? await refreshSnapshotFromStorage(true) : await getSnapshot(false);
            const applied = applyDeltaSnapshot(baseSnap, payload);
            if (!applied.ok) {
              return { status: 409, body: { ok: false, needFull: true, reason: applied.reason, serverRevision: applied.serverRevision || null } };
            }
            nextSnap = applied.snapshot;
          } else {
            if (GCS_BUCKET && (snapshotGeneration === null || attempt > 0)) {
              const meta = await fetchGcsGeneration({ bucket: GCS_BUCKET, object: GCS_OBJECT, getGcpToken: getGcpAccessToken });
              if (!meta.ok) return { status: 503, body: { ok: false, persisted: false, error: "Storage write failed" } };
              snapshotGeneration = meta.generation;
            }
            nextSnap = { ...payload, revision: payload.revision || crypto.randomBytes(8).toString("hex"), receivedAt: new Date().toISOString() };
            applySyncLabel(nextSnap);
          }
          const writeRes = await writeSnapshotToStorage(zlib.gzipSync(JSON.stringify(nextSnap), { level: 6 }), snapshotGeneration);
          if (writeRes.preconditionFailed && attempt < 2) continue;
          if (!writeRes.ok) return { status: 503, body: { ok: false, persisted: false, error: "Storage write failed" } };
          snapshotWriteVersion += 1;
          snapshotCache = nextSnap;
          if (writeRes.generation != null) snapshotGeneration = writeRes.generation;
          snapshotLoadedAt = Date.now();
          return {
            status: 200,
            body: payload?.mode === "delta"
              ? { ok: true, mode: "delta", revision: nextSnap.revision, patchedViews: Object.keys(payload.viewPatches || {}).length, uploadGzBytes: rawBuf.length, persisted: true, receivedAt: nextSnap.receivedAt }
              : { ok: true, mode: "full", revision: nextSnap.revision, viewCount: Object.keys(nextSnap.summaries).length, uploadGzBytes: rawBuf.length, persisted: true, receivedAt: nextSnap.receivedAt },
          };
        }
        return { status: 503, body: { ok: false, persisted: false, error: "Storage write failed" } };
      });
      sendJson(res, pushRes.status, pushRes.body);
      return;
    }

    if (!isAuthed(req)) {
      if (pathname.startsWith("/api/")) sendJson(res, 401, { error: "Unauthorized" });
      else sendHtml(res, 200, LOGIN_HTML);
      return;
    }

    if ((pathname === "/" || pathname === "/calendar") && req.method === "GET") {
      sendHtml(res, 200, APP_HTML, { "X-Mitok-App": "1" });
      return;
    }

    const sourceParam = (url.searchParams.get("source") || "all").trim() || "all";
    const forceRefresh = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";

    if (pathname === "/api/health" && req.method === "GET") {
      const snap = await getSnapshot(forceRefresh);
      sendJson(res, 200, snap?.health?.[sourceParam] || snap?.health?.all || {
        dataDir: "等待本机端首次同步...",
        exists: true,
        summaryDbAvailable: true,
        conversationDbCount: 0,
        transcriptCount: 0,
      }, req);
      return;
    }

    if (pathname === "/api/sources" && req.method === "GET") {
      const [snap, peerState] = await Promise.all([getSnapshot(forceRefresh), peerStore.get(forceRefresh)]);
      sendJson(res, 200, { sources: mergePeerLedgersIntoSources(snap?.sources || [], peerState) }, req);
      return;
    }

    if (pathname === "/api/resets") {
      const snap = await getSnapshot(false);
      if (req.method === "GET") {
        sendJson(res, 200, snap?.resets?.[sourceParam] || snap?.resets?.all || { resets: [] }, req);
        return;
      }
      sendJson(res, 403, { error: "远程看板为只读镜像，请在本机修改重置记录" }, req);
      return;
    }

    if (pathname.startsWith("/api/resets/")) {
      sendJson(res, 403, { error: "远程看板为只读镜像，请在本机修改重置记录" }, req);
      return;
    }

    if (pathname === "/api/calibrations") {
      const snap = await getSnapshot(false);
      const curEntries = (snap?.calibrations?.[sourceParam] || snap?.calibrations?.all || {}).calibrations || {};
      if (req.method === "GET") {
        sendJson(res, 200, { calibrations: curEntries, initialized: true, readOnly: true }, req);
        return;
      }
      if (req.method === "POST") {
        const rawCal = await readBody(req, 4096);
        let parsed = {};
        try { parsed = JSON.parse(rawCal.toString("utf8")); } catch {}
        if (parsed?.source === "auto") {
          const merged = { ...curEntries };
          const key = typeof parsed.key === "string" ? parsed.key.trim() : "";
          const rem = Number(parsed.remainingPct);
          const cost = Number(parsed.calibratedCostUsd);
          const tok = Number(parsed.calibratedTokens);
          const atMs = Date.parse(String(parsed.calibratedAt || ""));
          if (key && Number.isFinite(rem) && rem >= 0 && rem < 100 && Number.isFinite(cost) && cost >= 0 && Number.isFinite(tok) && tok > 0 && Number.isFinite(atMs)) {
            const prevMs = merged[key] ? Date.parse(String(merged[key].calibratedAt || "")) : 0;
            if (!merged[key] || !Number.isFinite(prevMs) || atMs >= prevMs) {
              merged[key] = { remainingPct: Math.round(rem * 10) / 10, calibratedCostUsd: cost, calibratedTokens: tok, calibratedAt: new Date(atMs).toISOString() };
            }
          }
          sendJson(res, 200, { calibrations: merged, initialized: true, readOnly: true }, req);
          return;
        }
      }
      sendJson(res, 403, { error: "远程看板为只读镜像，请在本机修改周校准" }, req);
      return;
    }

    if (pathname === "/api/summary" && req.method === "GET") {
      const [snap, peerState] = await Promise.all([getSnapshot(forceRefresh), peerStore.get(forceRefresh)]);
      if (!snap?.summaries) {
        sendJson(res, 503, { error: "等待本机端首次同步数据，请几秒后刷新" }, req);
        return;
      }
      const cycle = (url.searchParams.get("cycle") || "7d").trim() || "7d";
      const model = (url.searchParams.get("model") || "").trim();
      const workspace = (url.searchParams.get("workspace") || "").trim();
      const search = (url.searchParams.get("search") || "").trim();
      const includeArchived = url.searchParams.get("includeArchived") !== "false";
      const rawLimit = url.searchParams.get("nodeLimit");
      const nodeLimit = rawLimit !== null && rawLimit !== "" ? Number(rawLimit) : NaN;

      const etagKey = `${snap.revision || snap.syncedAt || ""}|${peerState?.revision || ""}|${sourceParam}|${cycle}|${model}|${workspace}|${search}|${includeArchived}|${rawLimit || ""}`;
      const etag = `W/"${crypto.createHash("sha1").update(etagKey).digest("hex").slice(0, 16)}"`;
      if (!forceRefresh && req.headers["if-none-match"] === etag) {
        res.writeHead(304, { ETag: etag, "Cache-Control": "no-store", "X-Hamiji-Build": BUILD_ID });
        res.end();
        return;
      }

      const templateBase =
        snap.summaries[`${sourceParam}|${cycle}|${model}`] ||
        snap.summaries[`${sourceParam}|${cycle}|`] ||
        snap.summaries[`${sourceParam}|7d|${model}`] ||
        snap.summaries[`${sourceParam}|7d|`] ||
        snap.summaries[`all|${cycle}|${model}`] ||
        snap.summaries[`all|${cycle}|`] ||
        snap.summaries["all|7d|"];
      if (!templateBase) {
        sendJson(res, 404, { error: "Summary view not found" }, req);
        return;
      }
      const syncLabel = `远程只读镜像 · 同步于 ${formatBeijingTime(snap.syncedAt || snap.receivedAt)}`;
      const filterSources =
        snap.sourcesByFilter?.[`${cycle}|${model}`] ||
        snap.sourcesByFilter?.[`${cycle}|`] ||
        snap.sources ||
        templateBase.sources ||
        [];
      const hydrated = sourceParam.startsWith("peer:")
        ? buildEmptyPeerViewShell(templateBase, filterSources, syncLabel)
        : { ...templateBase, sources: filterSources, health: { ...(snap.health?.[sourceParam] || templateBase.health || {}), dataDir: syncLabel } };
      const merged = mergePeerLedgersIntoSummary(hydrated, peerState, { sourceParam, model });
      sendJson(res, 200, filterSummaryInMemory(merged, workspace, search, includeArchived, nodeLimit), req, { ETag: etag, "X-Hamiji-Build": BUILD_ID });
      return;
    }

    if (pathname.startsWith("/api/conversations/") && req.method === "GET") {
      const convId = safeDecodeSegment(pathname.slice("/api/conversations/".length));
      if (convId === null) { sendJson(res, 400, { error: "Invalid conversation id" }, req); return; }
      const [snap, peerState] = await Promise.all([getSnapshot(false), peerStore.get(false)]);
      const peerDetail = findPeerConversationDetail(peerState, convId);
      const snapDetail = buildSyntheticConversationDetail(snap, convId, sourceParam);
      const detail = peerDetail && (!snapDetail || (peerDetail.steps?.length || 0) >= (snapDetail.steps?.length || 0)) ? peerDetail : snapDetail;
      if (!detail) sendJson(res, 404, { error: "Conversation not found" }, req);
      else sendJson(res, 200, detail, req);
      return;
    }

    sendJson(res, 404, { error: "Not found" }, req);
  } catch (err) {
    if (err?.message === "BODY_TOO_LARGE") {
      sendJson(res, 413, { error: "Payload too large" }, null, { Connection: "close" });
      return;
    }
    console.error("[mitok-remote] Request error:", err);
    sendJson(res, 500, { error: "Internal server error" });
  }
});

// 高于 Safari/Cloud Run 反代连接池保活上限，减少陈旧 Keep-Alive 竞态断链触发 Load failed
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

server.listen(PORT, HOST, () => {
  const mode = GCS_BUCKET ? `gcs://${GCS_BUCKET}/${GCS_OBJECT}` : `disk:${SNAPSHOT_FILE}`;
  console.log(`[mitok-remote] listening on http://${HOST}:${PORT} (${mode})`);
  if (!GCS_BUCKET) {
    void getSnapshot(false);
    void peerStore.get(false);
  }
});
