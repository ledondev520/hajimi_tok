/**
 * Input: Node 22 内置 http/fs/path/crypto/zlib 模块、./claudePool.mjs、./localPeerScope.mjs、./peerMerge.mjs、./peerStore.mjs、./snapshotStorage.mjs、./snapshotOps.mjs、./familyStore.mjs、环境变量（VIEW_PASSWORD/PUSH_TOKEN/COOKIE_SECRET 及可选 ADMIN_PASSWORD/COOKIE_NAME/PEER_LABEL_OVERRIDES/GCS_BUCKET/SNAPSHOT_FILE）、sw.js 与 dist/ 构建产物。
 * Output: 启动带口令门禁、SW 秒开 App Shell、增量快照接收（条件补写与读回核对、限量缓存）、实时官方 liveQuota 叠加只读周校准、独立 Claude 订阅池视图隔离直出、服务端副机别名覆写、1~N 人家庭拼车分摊与成员令牌管控及非阻塞双模式持久化（GCP GCS 或 VPS 本地磁盘）的 MiTok 远程看板 HTTP 服务。
 * Pos: 可直接部署至 GCP Cloud Run 或任意自有 VPS/Docker 的通用脱敏远程看板服务端模板（deploy/remote-board/server.mjs）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { isClaudeSourceId } from "./claudePool.mjs";
import { attachClaudeSourceCards, buildLocalScopedView, computeHostDeviceSummary } from "./localPeerScope.mjs";
import { buildEmptyPeerViewShell, createPeerLedgerStore, findPeerConversationDetail, handlePeerLedgerRoute, mergePeerLedgersIntoSources, mergePeerLedgersIntoSummary } from "./peerMerge.mjs";
import { createAuthLimiter, createWriteQueue, decodeJsonBody, encodeStorageJson, fetchGcsGeneration, gunzipSafe, gzipAsync, parseCookies, readBody, readGcsObject, safeDecodeSegment, writeDiskAtomic } from "./peerStore.mjs";
import { applyDeltaSnapshot, applySyncLabel, buildPeerScopedViewShell, buildRemotePeerSyncStatuses, buildSyntheticConversationDetail, extractEntryAssetUrls, filterSummaryInMemory, finalizePeerScopedView, formatBeijingTime, optimizeAppHtml, overlayLiveCalibrations, parseSealedWindowBounds, resolveSummaryViewKey, sendCompressedHtml, slimSummaryForWire, stampFullViewRevs } from "./snapshotOps.mjs";
import { persistSnapshot, createSummaryCache } from "./snapshotStorage.mjs";
import { createFamilyStore, handleFamilyRoute } from "./familyStore.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8080);
const HOST = String(process.env.HOST || "0.0.0.0").trim() || "0.0.0.0";
const VIEW_PASSWORD = String(process.env.VIEW_PASSWORD || "");
const PUSH_TOKEN = String(process.env.PUSH_TOKEN || "");
const ADMIN_PASSWORD = String(process.env.ADMIN_PASSWORD || "").trim();
const COOKIE_SECRET = String(process.env.COOKIE_SECRET || PUSH_TOKEN || "ephemeral-cookie-secret");
const GCS_BUCKET = String(process.env.GCS_BUCKET || "").trim();
const GCS_OBJECT = String(process.env.GCS_OBJECT || "snapshot-full.json.gz").trim();
const SNAPSHOT_FILE = path.resolve(String(process.env.SNAPSHOT_FILE || path.join(__dirname, "data", "snapshot-full.json.gz")).trim());
const DIST_DIR = path.resolve(String(process.env.DIST_DIR || path.join(__dirname, "dist")).trim());
const rawCookieName = String(process.env.COOKIE_NAME || "mitok_auth").trim();
const COOKIE_NAME = /^[A-Za-z0-9_-]{1,64}$/.test(rawCookieName) ? rawCookieName : "mitok_auth";
const COOKIE_MAX_AGE = 90 * 24 * 3600;
const MAX_BODY_BYTES = 12 * 1024 * 1024;
const REMOTE_REFRESH_TTL_MS = 120_000;

if (!VIEW_PASSWORD || !PUSH_TOKEN) {
  console.error("[mitok-remote] Missing required env vars: VIEW_PASSWORD and PUSH_TOKEN.");
  process.exit(1);
}

const LOGIN_HTML = fs.readFileSync(path.join(__dirname, "login.html"), "utf8");
const RAW_DIST_HTML = fs.readFileSync(path.join(DIST_DIR, "index.html"), "utf8");
const BUILD_ID = crypto.createHash("sha1").update(RAW_DIST_HTML).digest("hex").slice(0, 12);
const ENTRY_ASSETS = extractEntryAssetUrls(RAW_DIST_HTML);
const SW_PATH = path.join(__dirname, "sw.js");
const SW_JS = fs.existsSync(SW_PATH)
  ? fs
      .readFileSync(SW_PATH, "utf8")
      .replaceAll("__MITOK_BUILD_ID__", BUILD_ID)
      .replaceAll("__MITOK_PRECACHE_ASSETS__", JSON.stringify(ENTRY_ASSETS))
  : "";

const PWA_HEAD_INJECT = `    <meta name="robots" content="noindex, nofollow" />
    <meta name="apple-mobile-web-app-capable" content="yes" />
    <meta id="mitok-status-bar" name="apple-mobile-web-app-status-bar-style" content="default" />
    <meta name="apple-mobile-web-app-title" content="MiTok" />
    <link rel="manifest" href="/manifest.json" crossorigin="use-credentials" />`;

const SW_BOOT_SCRIPT = `<script>(function(){if("serviceWorker"in navigator){navigator.serviceWorker.register("/sw.js",{updateViaCache:"none"}).catch(function(){});}var f=window.fetch;if(typeof f==="function"){window.fetch=function(){return f.apply(this,arguments).then(function(r){if(r&&r.status===401&&"caches"in window){caches.keys().then(function(ks){ks.forEach(function(k){if(k.indexOf("mitok-shell-")===0||k.indexOf("mitok-history-")===0)caches.delete(k);});}).catch(function(){});}return r;});};}})();</script>`;

const OPTIMIZED_DIST_HTML = optimizeAppHtml(RAW_DIST_HTML);
const APP_HTML_HEAD = OPTIMIZED_DIST_HTML.includes("<title>MiTok</title>")
  ? OPTIMIZED_DIST_HTML.replace("<title>MiTok</title>", `<title>MiTok</title>\n${PWA_HEAD_INJECT}`)
  : OPTIMIZED_DIST_HTML.replace("</head>", `${PWA_HEAD_INJECT}\n  </head>`);
const APP_HTML = SW_JS && APP_HTML_HEAD.includes("</body>")
  ? APP_HTML_HEAD.replace("</body>", `${SW_BOOT_SCRIPT}\n  </body>`)
  : APP_HTML_HEAD;
const PUBLIC_ROOT_PNG_RE = /^\/(?:mitok-logo(?:-[a-z0-9_]+)*|favicon(?:-dark)?|apple-touch-icon)\.png$/;

const MANIFEST_JSON = JSON.stringify({
  name: "MiTok", short_name: "MiTok", start_url: "/", display: "standalone", background_color: "#f8fafc", theme_color: "#4f46e5",
  icons: [{ src: "/mitok-logo.png", sizes: "256x256", type: "image/png" }, { src: "/apple-touch-icon.png", sizes: "180x180", type: "image/png" }],
});

const MIME_BY_EXT = {
  ".js": "application/javascript; charset=utf-8", ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml; charset=utf-8", ".png": "image/png",
  ".ico": "image/x-icon", ".json": "application/json; charset=utf-8", ".woff2": "font/woff2",
};

function safeEqual(a, b) {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

const EXPECTED_COOKIE_VAL = crypto.createHmac("sha256", COOKIE_SECRET).update("v1:" + crypto.createHash("sha256").update(VIEW_PASSWORD).digest("hex")).digest("hex");
const authLimiter = createAuthLimiter();
const isAuthed = (req) => { const val = parseCookies(req)[COOKIE_NAME]; return Boolean(val && safeEqual(val, EXPECTED_COOKIE_VAL)); };

function extractPushToken(req) {
  const direct = String(req.headers["x-push-token"] || "").trim();
  if (direct) return direct;
  const auth = String(req.headers.authorization || "").trim();
  if (/^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, "").trim();
  return "";
}

function buildAuthCookie(req, clear = false) {
  const isHttps = req.headers["x-forwarded-proto"] === "https" || Boolean(process.env.K_SERVICE);
  const attrs = [`${COOKIE_NAME}=${clear ? "" : EXPECTED_COOKIE_VAL}`, "Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${clear ? 0 : COOKIE_MAX_AGE}`];
  if (isHttps) attrs.push("Secure");
  return attrs.join("; ");
}

// --- Remote quota refresh command queue (zero credentials in cloud, picked up by home pusher) ---
const QUOTA_CMD_COOLDOWN_MS = 60_000;
const QUOTA_CMD_TTL_MS = 180_000;
let quotaCmd = null;
const isQuotaCmdPending = (now = Date.now()) => Boolean(quotaCmd?.status === "pending" && now - quotaCmd.requestedAt < QUOTA_CMD_TTL_MS);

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

async function readSnapshotFromStorage(useIfNotMatch = false) {
  if (GCS_BUCKET) {
    return readGcsObject({
      bucket: GCS_BUCKET,
      object: GCS_OBJECT,
      getGcpToken: getGcpAccessToken,
      ifGenerationNotMatch: useIfNotMatch && snapshotCache ? snapshotGeneration : null,
    });
  }
  try {
    const buf = await fs.promises.readFile(SNAPSHOT_FILE);
    const raw = await gunzipSafe(buf);
    return { ok: true, empty: false, data: JSON.parse(raw.toString("utf8")), generation: null };
  } catch (err) {
    if (err?.code === "ENOENT") return { ok: true, empty: true, data: null, generation: null };
    console.error("[mitok-remote] Disk read error:", err.message);
    return { ok: false, empty: false, data: null, generation: null };
  }
}

async function writeSnapshotToStorage(gzBuf, expectedGeneration, deadline) {
  if (GCS_BUCKET) {
    return persistSnapshot({ bucket: GCS_BUCKET, object: GCS_OBJECT, gzBuf, getGcpToken: getGcpAccessToken, expectedGeneration }, deadline);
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
  labelOverrides: process.env.PEER_LABEL_OVERRIDES || "",
});
const familyStore = createFamilyStore({
  gcsBucket: GCS_BUCKET, gcsObject: String(process.env.GCS_FAMILY_OBJECT || "family-config.json.gz").trim(),
  diskFile: path.join(path.dirname(SNAPSHOT_FILE), "family-config.json.gz"), getGcpToken: getGcpAccessToken,
});

function refreshSnapshotFromStorage(bypassInFlight = false, useIfNotMatch = false) {
  if (!bypassInFlight && storageLoadingPromise) return storageLoadingPromise;
  const startVer = snapshotWriteVersion;
  const p = readSnapshotFromStorage(useIfNotMatch)
    .then((res) => {
      if (res.ok && startVer === snapshotWriteVersion) {
        if (res.notModified) {
          snapshotLoadedAt = Date.now();
        } else if (res.data) {
          snapshotCache = res.data.viewRevs ? res.data : stampFullViewRevs(res.data);
          snapshotGeneration = res.generation;
          snapshotLoadedAt = Date.now();
        } else if (res.empty) {
          snapshotCache = null;
          snapshotGeneration = res.generation;
          snapshotLoadedAt = Date.now();
        }
      }
      return snapshotCache;
    })
    .finally(() => { if (storageLoadingPromise === p) storageLoadingPromise = null; });
  if (!bypassInFlight) storageLoadingPromise = p;
  return p;
}

async function getSnapshot(forceRefresh = false, allowStale = false) {
  if (!snapshotCache || forceRefresh || (!allowStale && GCS_BUCKET && Date.now() - snapshotLoadedAt > REMOTE_REFRESH_TTL_MS)) {
    return refreshSnapshotFromStorage(false, !forceRefresh && Boolean(snapshotCache));
  }
  return snapshotCache;
}

const summaryRespCache = createSummaryCache();
function invalidateSummaryCache() {
  summaryRespCache.clear();
}
function sendJson(res, status, obj, req = null, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  const headers = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow", ...extraHeaders };
  if (body.length >= 4096 && /\bgzip\b/i.test(String(req?.headers?.["accept-encoding"] || ""))) {
    void gzipAsync(body, { level: 3 }).then((gz) => {
      if (res.writableEnded) return;
      res.writeHead(status, { ...headers, "Content-Encoding": "gzip", Vary: "Accept-Encoding", "Content-Length": String(gz.length) });
      res.end(gz);
    }).catch(() => {
      if (res.writableEnded) return;
      res.writeHead(status, { ...headers, "Content-Length": String(body.length) });
      res.end(body);
    });
    return;
  }
  res.writeHead(status, { ...headers, "Content-Length": String(body.length) });
  res.end(body);
}

async function sendCachedSummary(res, key, bypass, computeFn, req, extraHeaders) {
  let entry = bypass ? null : summaryRespCache.get(key);
  if (!entry) {
    const val = computeFn();
    if (!val) return false;
    entry = await summaryRespCache.put(key, val);
  }
  const useGz = Boolean(entry.gz && /\bgzip\b/i.test(String(req?.headers?.["accept-encoding"] || "")));
  res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow", ...extraHeaders, ...(useGz ? { "Content-Encoding": "gzip", Vary: "Accept-Encoding" } : {}) });
  res.end(useGz ? entry.gz : entry.body);
  return true;
}

/** 归一化单源/多源请求对应的权威来源键（单源下 all 与唯一 sourceId 共享同一份缓存，避免重复回算；独立 Claude 池与 peer 视图保持原 sourceId） */
function resolveEffectiveSource(snap, sourceParam, cycle, model) {
  return sourceParam === "all" || sourceParam.startsWith("peer:") || isClaudeSourceId(sourceParam) || snap.summaries[`${sourceParam}|${cycle}|${model}`] || snap.summaries[`${sourceParam}|7d|`]
    ? sourceParam
    : "all";
}

/** 解析汇总视图键并构造稳定 ETag 缓存方案（请求路径与热视图预热共用，避免双处漂移） */
function resolveSummaryCachePlan(snap, peerState, params) {
  const matchedKey = resolveSummaryViewKey(snap.summaries, params.sourceParam, params.cycle, params.model);
  if (!matchedKey) return null;
  const effSource = resolveEffectiveSource(snap, params.sourceParam, params.cycle, params.model);
  const viewRev = snap.viewRevs?.[matchedKey] || snap.revision || snap.syncedAt || "";
  const dayBucket = params.isSealedHistory ? "sealed" : String(Math.floor((Date.now() + 28_800_000) / 86_400_000));
  const etagKey = `${matchedKey}|${viewRev}|${snap.sourcesRev || ""}|${peerState?.revision || ""}|${dayBucket}|${effSource}|${params.peerParam}|${params.cycle}|${params.model}|${params.workspace}|${params.search}|${params.includeArchived}|${params.rawLimit || ""}`;
  const etag = `W/"${crypto.createHash("sha1").update(etagKey).digest("hex").slice(0, 16)}"`;
  return { matchedKey, effSource, etagKey, etag };
}

/** 计算目标视图的出网瘦身汇总载荷（来源/副机合并、内存筛选与死字段裁剪；params 需携带 matchedKey） */
function computeSummaryPayload(snap, peerState, params) {
  const { matchedKey, sourceParam, cycle, model, peerParam, workspace, search, includeArchived, nodeLimit } = params;
  const templateBase = snap.summaries[matchedKey];
  if (!templateBase) return null;
  const effSource = params.effSource || resolveEffectiveSource(snap, sourceParam, cycle, model);
  const syncLabel = `远程只读镜像 · 同步于 ${formatBeijingTime(snap.syncedAt || snap.receivedAt)}`;
  const filterSources =
    (effSource !== "all" ? snap.sourcesByFilter?.[`single|${cycle}|${model}`] || snap.sourcesByFilter?.[`single|${cycle}|`] : null) ||
    snap.sourcesByFilter?.[`${cycle}|${model}`] || snap.sourcesByFilter?.[`${cycle}|`] || snap.sources || templateBase.sources || [];
  const sourceWindows = {};
  if (effSource === "all" && (cycle === "7d" || cycle === "prev-7d")) {
    for (const s of filterSources) {
      const qw = (snap.summaries[`${s.id}|${cycle}|${model}`] || snap.summaries[`${s.id}|${cycle}|`])?.quotaWindow;
      if (qw?.windowStart && qw?.windowEnd) sourceWindows[s.id] = { startMs: Date.parse(qw.windowStart), endMs: Date.parse(qw.windowEnd) };
    }
  }
  let merged;
  const scopeResets = snap?.resets?.[effSource]?.resets || snap?.resets?.all?.resets || [];
  const isIsolatedPeerShell = effSource.startsWith("peer:") || isClaudeSourceId(effSource);
  const hydratedBase = isIsolatedPeerShell
    ? buildEmptyPeerViewShell(templateBase, filterSources, syncLabel, cycle, effSource)
    : { ...templateBase, sources: filterSources, health: { ...(snap.health?.[effSource] || templateBase.health || {}), dataDir: syncLabel } };
  if (peerParam === "local") {
    merged = attachClaudeSourceCards(
      buildLocalScopedView(hydratedBase, peerState, { sourceParam: effSource, model, sourceWindows }),
      peerState,
      { qwMode: cycle || "7d", model }
    );
  } else if (peerParam) {
    const singlePeer = peerState?.peers?.[peerParam];
    const scopedPeerState = { ...(peerState || {}), peers: singlePeer ? { [peerParam]: singlePeer } : {} };
    const shell = buildPeerScopedViewShell(templateBase, filterSources, syncLabel);
    merged = attachClaudeSourceCards(
      finalizePeerScopedView(mergePeerLedgersIntoSummary(shell, scopedPeerState, { sourceParam: effSource, model, sourceWindows, resets: scopeResets })),
      peerState,
      { qwMode: cycle || "7d", model }
    );
  } else {
    merged = mergePeerLedgersIntoSummary(hydratedBase, peerState, { sourceParam: effSource, model: isClaudeSourceId(effSource) && model === "pool:gemini" ? "" : model, sourceWindows, resets: scopeResets });
  }
  const peerStatuses = buildRemotePeerSyncStatuses(peerState, Date.now(), {
    sourceParam: effSource,
    baseSources: filterSources,
    modelQuery: model,
    quotaWindow: peerParam ? templateBase.quotaWindow : merged.quotaWindow,
    sourceWindows,
    mergedConversations: peerParam ? null : merged.conversations,
  });
  const hostDevice = peerStatuses.length > 0
    ? computeHostDeviceSummary(peerParam ? hydratedBase : merged, peerStatuses)
    : undefined;
  const withPeers = peerStatuses.length > 0 ? { ...merged, peerStatuses, ...(hostDevice ? { hostDevice } : {}) } : merged;
  return slimSummaryForWire(filterSummaryInMemory(withPeers, workspace, search, includeArchived, nodeLimit));
}

let prewarmGen = 0;
const yieldEventLoop = () => new Promise((resolve) => setImmediate(resolve));

/** 异步让出事件循环地预热核心 7d 热视图（不阻塞 push/peer 响应与并发用户 GET，新版写入自动取消旧预热） */
function scheduleHotViewPrewarm(snap) {
  if (!snap?.summaries || typeof peerStore.isReady !== "function" || !peerStore.isReady()) return;
  const gen = ++prewarmGen;
  setImmediate(async () => {
    try {
      const peerState = await peerStore.get(false, true);
      for (const model of ["pool:gemini", "", "pool:claude"]) {
        if (gen !== prewarmGen) return;
        const params = { sourceParam: "all", peerParam: "", cycle: "7d", model, workspace: "", search: "", includeArchived: true, nodeLimit: 60, rawLimit: "60" };
        const plan = resolveSummaryCachePlan(snap, peerState, params);
        if (!plan || summaryRespCache.has(plan.etagKey)) continue;
        const payload = computeSummaryPayload(snap, peerState, { ...params, matchedKey: plan.matchedKey, effSource: plan.effSource });
        if (!payload) continue;
        await summaryRespCache.put(plan.etagKey, payload);
        await yieldEventLoop();
      }
    } catch { /* 预热失败不影响主服务 */ }
  });
}

const htmlRespCache = new Map();
const sendHtml = async (res, status, html, extraHeaders = {}, req = null, cacheKey = "") =>
  sendCompressedHtml(res, status, html, extraHeaders, req, htmlRespCache, cacheKey);

const COMPRESSIBLE_EXTS = new Set([".js", ".mjs", ".css", ".svg", ".json"]);
const distAssetCache = new Map();

function compressAssetAsync(method, input, options) {
  return new Promise((resolve, reject) => {
    zlib[method](input, options, (err, output) => {
      if (err) reject(err);
      else resolve(output);
    });
  });
}

async function serveDistFile(rel, cacheControl, req, res) {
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
  const sig = `${stat.mtimeMs}:${stat.size}`;
  let cached = distAssetCache.get(abs);
  if (!cached || cached.sig !== sig) {
    const raw = fs.readFileSync(abs);
    const compressible = COMPRESSIBLE_EXTS.has(ext) && raw.length >= 1024;
    cached = {
      sig,
      raw,
      gz: null,
      br: null,
    };
    if (compressible) {
      [cached.gz, cached.br] = await Promise.all([
        compressAssetAsync("gzip", raw, { level: 6 }),
        compressAssetAsync("brotliCompress", raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } }),
      ]);
    }
    if (distAssetCache.size >= 64) distAssetCache.delete(distAssetCache.keys().next().value);
    distAssetCache.set(abs, cached);
  }
  const ae = String(req?.headers?.["accept-encoding"] || "");
  let body = cached.raw;
  let encoding = "";
  if (cached.br && /\bbr\b/i.test(ae)) {
    body = cached.br;
    encoding = "br";
  } else if (cached.gz && /\bgzip\b/i.test(ae)) {
    body = cached.gz;
    encoding = "gzip";
  }
  const headers = {
    "Content-Type": MIME_BY_EXT[ext] || "application/octet-stream",
    "Cache-Control": cacheControl,
    "X-Content-Type-Options": "nosniff",
    "Content-Length": String(body.length),
    ...(cached.gz ? { Vary: "Accept-Encoding" } : {}),
    ...(encoding ? { "Content-Encoding": encoding } : {}),
  };
  res.writeHead(200, headers);
  res.end(req?.method === "HEAD" ? undefined : body);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const pathname = url.pathname;

    if (pathname === "/api/healthz") {
      const [snap, peerState] = await Promise.all([getSnapshot(false), peerStore.get(false)]);
      sendJson(res, 200, {
        ok: true, storage: GCS_BUCKET ? "gcs" : "disk", hasSnapshot: Boolean(snap),
        revision: snap?.revision || null, syncedAt: snap?.syncedAt || null,
        viewCount: snap?.summaries ? Object.keys(snap.summaries).length : 0,
        peerCount: Object.keys(peerState?.peers || {}).length, peerRevision: peerState?.revision || null,
      });
      return;
    }

    const isGetOrHead = req.method === "GET" || req.method === "HEAD";

    if (pathname === "/manifest.json" && isGetOrHead) {
      res.writeHead(200, { "Content-Type": "application/manifest+json; charset=utf-8", "Cache-Control": "public, max-age=3600", "Content-Length": String(Buffer.byteLength(MANIFEST_JSON)) });
      res.end(req.method === "HEAD" ? undefined : MANIFEST_JSON);
      return;
    }

    if (pathname === "/sw.js" && isGetOrHead && SW_JS) {
      res.writeHead(200, {
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": "no-cache",
        "Service-Worker-Allowed": "/",
        "X-Content-Type-Options": "nosniff",
        "Content-Length": String(Buffer.byteLength(SW_JS)),
      });
      res.end(req.method === "HEAD" ? undefined : SW_JS);
      return;
    }

    if (PUBLIC_ROOT_PNG_RE.test(pathname) && isGetOrHead) {
      await serveDistFile(pathname.slice(1), "public, max-age=86400", req, res);
      return;
    }

    if (pathname.startsWith("/assets/") && isGetOrHead) {
      await serveDistFile(pathname.replace(/^\/+/, ""), "public, max-age=31536000, immutable", req, res);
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
      await sendHtml(res, 401, LOGIN_HTML);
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
      const clearAdmin = buildAuthCookie(req, true).replace(`${COOKIE_NAME}=`, `${COOKIE_NAME}_admin=`);
      sendJson(res, 200, { ok: true }, req, { "Set-Cookie": [buildAuthCookie(req, true), clearAdmin] });
      return;
    }

    if (await handleFamilyRoute(req, res, pathname, url, {
      familyStore, peerStore, getSnapshot,
      extractPushToken, pushToken: PUSH_TOKEN, adminPassword: ADMIN_PASSWORD, cookieSecret: COOKIE_SECRET, cookieName: COOKIE_NAME,
      authLimiter, isAuthed, readBody, sendJson, maxBodyBytes: MAX_BODY_BYTES,
    })) return;

    if (pathname === "/api/peer-ledger" && req.method === "GET" && isQuotaCmdPending() && safeEqual(extractPushToken(req), PUSH_TOKEN)) {
      res.setHeader("X-Quota-Refresh-Id", quotaCmd.id);
      if (quotaCmd.source) res.setHeader("X-Quota-Refresh-Source", quotaCmd.source);
    }

    if (await handlePeerLedgerRoute(req, res, pathname, peerStore, {
      extractToken: extractPushToken, isTokenValid: (t) => safeEqual(t, PUSH_TOKEN), readBody: (r) => readBody(r, MAX_BODY_BYTES), sendJson,
    })) {
      if (pathname === "/api/peer-ledger" && req.method === "POST" && res.statusCode === 200) {
        invalidateSummaryCache();
        scheduleHotViewPrewarm(snapshotCache);
      }
      return;
    }

    if (pathname === "/api/quota/refresh-ack" && req.method === "POST") {
      if (!safeEqual(extractPushToken(req), PUSH_TOKEN)) { sendJson(res, 401, { error: "Unauthorized" }); return; }
      let ack = {};
      try { ack = JSON.parse((await readBody(req, 4096)).toString("utf8")); } catch { sendJson(res, 400, { error: "Invalid JSON" }); return; }
      if (quotaCmd && ack?.id === quotaCmd.id) {
        quotaCmd = { ...quotaCmd, status: "done", ok: ack.ok !== false, error: typeof ack.error === "string" ? ack.error.slice(0, 120) : "" };
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    if (pathname === "/api/push" && req.method === "POST") {
      const token = extractPushToken(req);
      if (!token || !safeEqual(token, PUSH_TOKEN)) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }
      // Leave room for the response within the 30s request and client deadlines.
      const deadline = performance.now() + 24_000;
      const rawBuf = await readBody(req, MAX_BODY_BYTES);
      const enc = String(req.headers["content-encoding"] || "").toLowerCase();
      let payload;
      try {
        payload = await decodeJsonBody(rawBuf, enc);
      } catch {
        sendJson(res, 400, { error: "Invalid JSON payload" });
        return;
      }

      if (payload?.mode !== "delta" && (!payload || typeof payload !== "object" || !payload.summaries)) {
        sendJson(res, 400, { error: "Invalid full snapshot shape" });
        return;
      }

      const pushRes = await withSnapshotWriteLock(async () => {
        let attemptGen = snapshotGeneration;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          let nextSnap;
          if (payload?.mode === "delta") {
            const baseSnap = attempt > 0 ? await refreshSnapshotFromStorage(true) : await getSnapshot(false);
            attemptGen = snapshotGeneration;
            const applied = applyDeltaSnapshot(baseSnap, payload);
            if (!applied.ok) {
              return { status: 409, body: { ok: false, needFull: true, reason: applied.reason, serverRevision: applied.serverRevision || null } };
            }
            nextSnap = applied.snapshot;
          } else {
            if (GCS_BUCKET && (attemptGen === null || attempt > 0)) {
              const meta = await fetchGcsGeneration({ bucket: GCS_BUCKET, object: GCS_OBJECT, getGcpToken: getGcpAccessToken });
              if (!meta.ok) return { status: 503, body: { ok: false, persisted: false, error: "Storage write failed" } };
              attemptGen = meta.generation;
            }
            nextSnap = { ...payload, revision: payload.revision || crypto.randomBytes(8).toString("hex"), receivedAt: new Date().toISOString() };
            applySyncLabel(nextSnap);
            stampFullViewRevs(nextSnap);
          }
          const encoded = await encodeStorageJson(nextSnap);
          if (!encoded.ok) return { status: 413, body: { ok: false, persisted: false, error: encoded.error } };
          const writeRes = await writeSnapshotToStorage(encoded.gzBuf, attemptGen, deadline);
          if (writeRes.preconditionFailed && attempt < 2) continue;
          if (!writeRes.ok) return { status: 503, body: { ok: false, persisted: false, error: "Storage write failed" } };
          snapshotWriteVersion += 1;
          snapshotCache = nextSnap;
          snapshotGeneration = writeRes.generation ?? attemptGen;
          snapshotLoadedAt = Date.now();
          invalidateSummaryCache();
          return {
            status: 200,
            prewarmSnap: nextSnap,
            body: payload?.mode === "delta"
              ? { ok: true, mode: "delta", revision: nextSnap.revision, patchedViews: Object.keys(payload.viewPatches || {}).length, uploadGzBytes: rawBuf.length, persisted: true, receivedAt: nextSnap.receivedAt }
              : { ok: true, mode: "full", revision: nextSnap.revision, viewCount: Object.keys(nextSnap.summaries).length, uploadGzBytes: rawBuf.length, persisted: true, receivedAt: nextSnap.receivedAt },
          };
        }
        return { status: 503, body: { ok: false, persisted: false, error: "Storage write failed" } };
      });
      sendJson(res, pushRes.status, pushRes.body);
      if (pushRes.prewarmSnap) scheduleHotViewPrewarm(pushRes.prewarmSnap);
      return;
    }

    if (!isAuthed(req)) {
      if (pathname.startsWith("/api/")) sendJson(res, 401, { error: "Unauthorized" });
      else await sendHtml(res, 200, LOGIN_HTML, {}, req, "login");
      return;
    }

    if ((pathname === "/" || pathname === "/calendar") && req.method === "GET") {
      await sendHtml(res, 200, APP_HTML, { "X-Mitok-App": "1", "X-Hamiji-Build": BUILD_ID }, req, `base:${BUILD_ID}`);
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
        const allowFallbackAll = sourceParam === "all" || (Array.isArray(snap?.sources) && snap.sources.length <= 1 && snap.sources[0]?.id === sourceParam);
        const payload = snap?.resets?.[sourceParam] || (allowFallbackAll ? snap?.resets?.all : null) || { resets: [] };
        sendJson(res, 200, payload, req);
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
      const [snap, peerState] = await Promise.all([getSnapshot(false), peerStore.get(false, true)]);
      const allowFallbackAll = sourceParam === "all" || (Array.isArray(snap?.sources) && snap.sources.length <= 1 && snap.sources[0]?.id === sourceParam);
      const rawEntries = (snap?.calibrations?.[sourceParam] || (allowFallbackAll ? snap?.calibrations?.all : null) || {}).calibrations || {};
      const curEntries = overlayLiveCalibrations(rawEntries, snap, peerState, sourceParam);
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
          invalidateSummaryCache();
          sendJson(res, 200, { calibrations: merged, initialized: true, readOnly: true }, req);
          return;
        }
      }
      sendJson(res, 403, { error: "远程看板为只读镜像，请在本机修改周校准" }, req);
      return;
    }

    if (pathname === "/api/quota/refresh") {
      const now = Date.now();
      if (req.method === "GET") {
        const id = (url.searchParams.get("id") || "").trim();
        const matched = Boolean(quotaCmd && (!id || quotaCmd.id === id));
        const status = !matched ? "unknown" : quotaCmd.status === "pending" && now - quotaCmd.requestedAt >= QUOTA_CMD_TTL_MS ? "expired" : quotaCmd.status;
        sendJson(res, 200, { ok: true, status, refreshOk: matched ? quotaCmd.ok : undefined, error: matched ? quotaCmd.error || undefined : undefined }, req);
        return;
      }
      if (req.method === "POST") {
        if (quotaCmd && quotaCmd.ok !== false && now - quotaCmd.requestedAt < QUOTA_CMD_COOLDOWN_MS) {
          const retryAfterSec = Math.max(1, Math.ceil((QUOTA_CMD_COOLDOWN_MS - (now - quotaCmd.requestedAt)) / 1000));
          sendJson(res, 429, { ok: false, throttled: true, retryAfterSec, error: `刷新过于频繁，请 ${retryAfterSec} 秒后再试` }, req, { "Retry-After": String(retryAfterSec) });
          return;
        }
        const cleanSrc = sourceParam === "all" || sourceParam.startsWith("peer:") || sourceParam.startsWith("pi:") || sourceParam.includes(":pi:") || isClaudeSourceId(sourceParam) ? "" : sourceParam.slice(0, 64);
        quotaCmd = { id: crypto.randomBytes(6).toString("hex"), source: cleanSrc, requestedAt: now, status: "pending" };
        sendJson(res, 200, { ok: true, queued: true, requestId: quotaCmd.id }, req);
        return;
      }
    }

    if (pathname === "/api/summary" && req.method === "GET") {
      const cycle = (url.searchParams.get("cycle") || "7d").trim() || "7d";
      const model = (url.searchParams.get("model") || "").trim();
      const rawPeer = (url.searchParams.get("peer") || "").trim();
      const peerParam = rawPeer && rawPeer.toLowerCase() !== "all" ? rawPeer : "";
      const workspace = (url.searchParams.get("workspace") || "").trim();
      const search = (url.searchParams.get("search") || "").trim();
      const includeArchived = url.searchParams.get("includeArchived") !== "false";
      const rawLimit = url.searchParams.get("nodeLimit");
      const nodeLimit = rawLimit !== null && rawLimit !== "" ? Number(rawLimit) : NaN;
      const isSealedHistory = parseSealedWindowBounds(cycle).isSealed;

      let [snap, peerState] = await Promise.all([
        getSnapshot(forceRefresh, !forceRefresh && isSealedHistory),
        peerStore.get(forceRefresh, !forceRefresh && isSealedHistory),
      ]);
      if (!snap?.summaries) {
        sendJson(res, 503, { error: "等待本机端首次同步数据，请几秒后刷新" }, req);
        return;
      }
      let matchedKey = resolveSummaryViewKey(snap.summaries, sourceParam, cycle, model);
      if (isSealedHistory && !forceRefresh && matchedKey && !matchedKey.includes(`|${cycle}|`) && GCS_BUCKET && Date.now() - snapshotLoadedAt > REMOTE_REFRESH_TTL_MS) {
        snap = await getSnapshot(false, false);
        matchedKey = snap?.summaries ? resolveSummaryViewKey(snap.summaries, sourceParam, cycle, model) : null;
      }
      if (!matchedKey) {
        sendJson(res, 404, { error: "Summary view not found" }, req);
        return;
      }
      const summaryParams = { sourceParam, peerParam, cycle, model, workspace, search, includeArchived, nodeLimit, rawLimit, isSealedHistory, matchedKey };
      const plan = resolveSummaryCachePlan(snap, peerState, summaryParams);
      if (!plan) {
        sendJson(res, 404, { error: "Summary view not found" }, req);
        return;
      }
      if (!forceRefresh && req.headers["if-none-match"] === plan.etag) {
        res.writeHead(304, { ETag: plan.etag, "Cache-Control": "no-store", "X-Hamiji-Build": BUILD_ID });
        res.end();
        return;
      }

      const served = await sendCachedSummary(res, plan.etagKey, forceRefresh, () => computeSummaryPayload(snap, peerState, { ...summaryParams, effSource: plan.effSource }), req, { ETag: plan.etag, "X-Hamiji-Build": BUILD_ID });
      if (!served) sendJson(res, 404, { error: "Summary view not found" }, req);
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
  // Request-based Cloud Run can suspend startup I/O after listen(). Load
  // these objects inside their first request, sharing the in-flight reads.
  if (GCS_BUCKET && process.env.K_SERVICE) return;
  void Promise.all([getSnapshot(false), peerStore.get(false), familyStore.get(false)]).then(([snap]) => scheduleHotViewPrewarm(snap)).catch(() => {});
});
