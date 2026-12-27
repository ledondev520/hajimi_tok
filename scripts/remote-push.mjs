/**
 * Input: Node 22 内置 fs/os/path/crypto/zlib 模块、本地 127.0.0.1:4318 只读 API 与 ~/.config/mitok/remote-pusher.env 配置。
 * Output: 将本机脱敏后的统计汇总、重置记录与周校准按 gzip 增量补丁推送至个人 GCP Cloud Run 或自有 VPS 远程看板，按会话 Delta Pull 增量拉回副机账本至 ~/.hamiji-sta/peers，并响应云端捎带的远程官方配额刷新指令回调本机刷新后回执确认。
 * Pos: 通用零密钥的远程看板本机双向增量同步守护脚本（scripts/remote-push.mjs，支持 --once 单次验证与常驻轮询）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";

function parseArgValue(flag) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : "";
}

const DEFAULT_ENV_PATH = path.join(os.homedir(), ".config", "mitok", "remote-pusher.env");

/** 读取 KEY=VALUE 格式的本机私钥配置文件（忽略注释与空行） */
export function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const out = {};
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if (val.length >= 2 && ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

/** 校验并裁剪有限整数配置，非法/空值/NaN 回退默认值 */
export function parseFiniteInt(raw, fallback, min) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return min !== undefined ? Math.max(min, fallback) : fallback;
  }
  const n = Number(raw);
  const base = Number.isFinite(n) ? Math.trunc(n) : fallback;
  return min !== undefined ? Math.max(min, base) : base;
}

let ENV_PATH = DEFAULT_ENV_PATH;
let ONCE = false;
let LOCAL_BASE = "http://127.0.0.1:4318";
let REMOTE_URL = "";
let PUSH_TOKEN = "";
let POLL_MS = 60_000;
const HISTORY_REFRESH_MS = 30 * 60_000;
const MAX_HISTORICAL_WINDOWS_PER_POOL = 16;

/** 从单池 7d 视图提取全部历史 7d 窗口键（去重并封顶，供按池补齐远端历史视图） */
export function collectPoolHistoricalWindows(summary7d, maxPerPool = MAX_HISTORICAL_WINDOWS_PER_POOL) {
  const out = [];
  const seen = new Set();
  for (const c of summary7d?.quotaWindow?.available7dCycles || []) {
    if (!c || c.isCurrent || typeof c.key !== "string" || !c.key.startsWith("window:")) continue;
    if (typeof c.totalTokens === "number" && c.totalTokens <= 0) continue;
    if (seen.has(c.key)) continue;
    seen.add(c.key);
    out.push(c.key);
    if (out.length >= maxPerPool) break;
  }
  return out;
}

function initRuntime() {
  ENV_PATH = path.resolve(parseArgValue("--env") || process.env.MITOK_REMOTE_ENV || DEFAULT_ENV_PATH);
  ONCE = process.argv.includes("--once");
  const fileEnv = loadEnvFile(ENV_PATH);
  LOCAL_BASE = (process.env.LOCAL_BASE || fileEnv.LOCAL_BASE || "http://127.0.0.1:4318").replace(/\/+$/, "");
  REMOTE_URL = (process.env.REMOTE_URL || process.env.CLOUD_URL || fileEnv.REMOTE_URL || fileEnv.CLOUD_URL || "").replace(/\/+$/, "");
  PUSH_TOKEN = process.env.PUSH_TOKEN || fileEnv.PUSH_TOKEN || "";
  POLL_MS = parseFiniteInt(process.env.POLL_MS || fileEnv.POLL_MS, 60_000, 15_000);
  if (!REMOTE_URL || !PUSH_TOKEN) {
    console.error(`[mitok-remote-push] 缺少 REMOTE_URL 或 PUSH_TOKEN（配置路径：${ENV_PATH}）`);
    console.error("请先运行 npm run remote:setup 生成本机推送配置，或通过 --env 指定配置文件。");
    process.exit(1);
  }
  peerPullState = loadPullState();
}

const OBJ_SHA1_CACHE = new WeakMap();

function sha1(obj) {
  if (obj && typeof obj === "object") {
    const cached = OBJ_SHA1_CACHE.get(obj);
    if (cached !== undefined) return cached;
    const h = crypto.createHash("sha1").update(JSON.stringify(obj) ?? "__undefined__").digest("hex");
    OBJ_SHA1_CACHE.set(obj, h);
    return h;
  }
  return crypto.createHash("sha1").update(JSON.stringify(obj) ?? "__undefined__").digest("hex");
}

async function fetchLocalJson(relPath) {
  const res = await fetch(`${LOCAL_BASE}${relPath}`, { signal: AbortSignal.timeout(12_000) });
  if (!res.ok) throw new Error(`${relPath} HTTP ${res.status}`);
  return res.json();
}

/** 剥离本机路径、首句提示词预览、前端零引用死字段与子代理/空 cacheTtl（保留 peerMerge 所需的 sourceUpdatedAt 与累计字段） */
export function sanitizeSummary(raw) {
  const { sources: _s, health: _h, ...clone } = raw;
  if (Array.isArray(clone.byWorkspace)) {
    clone.byWorkspace = clone.byWorkspace.map((w) => {
      if (!w || typeof w !== "object" || !("workspacePath" in w)) return w;
      const { workspacePath: _wp, ...rest } = w;
      return rest;
    });
  }
  if (Array.isArray(clone.conversations)) {
    clone.conversations = clone.conversations.map((c) => {
      if (!c || typeof c !== "object") return c;
      const {
        firstPromptPreview: _fp,
        workspacePath: _wp,
        workspaceUri: _wu,
        stepCount: _sc,
        createdAt: _ca,
        status: _st,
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
    });
  }
  if (Array.isArray(clone.callTimeline)) {
    clone.callTimeline = clone.callTimeline.map((n) => {
      if (!n || typeof n !== "object") return n;
      const { rootConversationId: _ri, rootConversationTitle: _rt, ...rest } = n;
      return rest;
    });
  }
  return clone;
}

function stripClockNoise(fieldKey, val) {
  if (fieldKey === "quotaWindow" && val && typeof val === "object" && "resetsInMs" in val) {
    const { resetsInMs: _r, ...rest } = val;
    return rest;
  }
  return val;
}

function hashViewStable(view) {
  if (view?.quotaWindow && typeof view.quotaWindow === "object" && "resetsInMs" in view.quotaWindow) {
    return sha1({ ...view, quotaWindow: stripClockNoise("quotaWindow", view.quotaWindow) });
  }
  return sha1(view);
}

/** 计算单视图最小增量补丁（时间线尾部 splice + 变更会话 upsert + 删除字段显式置 null；忽略纯时钟递减的 resetsInMs 抖动） */
export function buildViewDelta(prevView, nextView) {
  if (!prevView) return { mode: "full", data: nextView };
  const { callTimeline: prevTl = [], conversations: prevConvs = [], ...prevRest } = prevView;
  const { callTimeline: nextTl = [], conversations: nextConvs = [], ...nextRest } = nextView;

  const fields = {};
  let hasFieldChange = false;
  for (const key of new Set([...Object.keys(prevRest), ...Object.keys(nextRest)])) {
    if (sha1(stripClockNoise(key, prevRest[key])) !== sha1(stripClockNoise(key, nextRest[key]))) {
      fields[key] = nextRest[key] === undefined ? null : nextRest[key];
      hasFieldChange = true;
    }
  }

  let callTimelineDelta = null;
  if (sha1(prevTl) !== sha1(nextTl)) {
    if (prevTl.length > 0 && nextTl.length > 0) {
      const startIdx = prevTl.findIndex((n) => n.seq === nextTl[0].seq);
      if (startIdx >= 0) {
        const maxLen = Math.min(prevTl.length - startIdx, nextTl.length);
        let keepCount = 0;
        while (keepCount < maxLen && JSON.stringify(prevTl[startIdx + keepCount]) === JSON.stringify(nextTl[keepCount])) {
          keepCount += 1;
        }
        callTimelineDelta = keepCount > 0
          ? { mode: "splice", startIdx, keepCount, tailNodes: nextTl.slice(keepCount) }
          : { mode: "replace", nodes: nextTl };
      } else {
        callTimelineDelta = { mode: "replace", nodes: nextTl };
      }
    } else {
      callTimelineDelta = { mode: "replace", nodes: nextTl };
    }
  }

  let conversationsDelta = null;
  if (sha1(prevConvs) !== sha1(nextConvs)) {
    const prevMap = new Map(prevConvs.map((c) => [c.conversationId, sha1(c)]));
    const upsert = nextConvs.filter((c) => prevMap.get(c.conversationId) !== sha1(c));
    conversationsDelta = { mode: "patch", upsert, orderIds: nextConvs.map((c) => c.conversationId) };
  }

  if (!hasFieldChange && !callTimelineDelta && !conversationsDelta) return null;
  return {
    ...(hasFieldChange ? { fields } : {}),
    ...(callTimelineDelta ? { callTimelineDelta } : {}),
    ...(conversationsDelta ? { conversationsDelta } : {}),
  };
}

let syncedState = null;
let lastHistoryScanAt = 0;
const STATE_ROOT = process.env.AGY_STATE_DIR?.trim() || path.join(os.homedir(), ".hamiji-sta");
const PEERS_DIR = path.join(STATE_ROOT, "peers");
const PULL_STATE_FILE = path.join(STATE_ROOT, "peer-pull-state.json");

function loadPullState() {
  try {
    const raw = JSON.parse(fs.readFileSync(PULL_STATE_FILE, "utf8"));
    return {
      epoch: typeof raw?.epoch === "string" ? raw.epoch : "",
      seq: Number.isInteger(raw?.seq) && raw.seq > 0 ? raw.seq : 0,
      etag: typeof raw?.etag === "string" ? raw.etag : "",
      files: Array.isArray(raw?.files) ? raw.files.filter((f) => typeof f === "string") : [],
    };
  } catch {
    return { epoch: "", seq: 0, etag: "", files: [] };
  }
}

function savePullState(st) {
  try {
    fs.mkdirSync(path.dirname(PULL_STATE_FILE), { recursive: true, mode: 0o700 });
    const tmp = `${PULL_STATE_FILE}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(st), { mode: 0o600 });
    fs.renameSync(tmp, PULL_STATE_FILE);
  } catch {
    /* 忽略状态文件写入失败，下次会自动退化为全量同步 */
  }
}

function mergePeerDeltaAccounts(prevAccounts, patchAccounts) {
  const prevBySource = new Map((Array.isArray(prevAccounts) ? prevAccounts : []).map((a) => [a?.sourceId, a]));
  const merged = [];
  let upserted = 0;
  for (const patch of Array.isArray(patchAccounts) ? patchAccounts : []) {
    if (!patch || !patch.sourceId) continue;
    const prevAcc = prevBySource.get(patch.sourceId);
    const convMap = new Map((Array.isArray(prevAcc?.conversations) ? prevAcc.conversations : []).map((c) => [c?.conversationId, c]));
    for (const c of Array.isArray(patch.upsert) ? patch.upsert : []) {
      if (c && c.conversationId) {
        convMap.set(c.conversationId, c);
        upserted += 1;
      }
    }
    const keepIds = Array.isArray(patch.keepIds) ? patch.keepIds : [];
    const nextConvs = [];
    for (const id of keepIds) {
      const c = convMap.get(id);
      if (!c) return null;
      nextConvs.push(c);
    }
    const { keepIds: _k, upsert: _u, ...accMeta } = patch;
    merged.push({ ...accMeta, conversations: nextConvs });
  }
  return { accounts: merged, upserted };
}

let peerPullState = { epoch: "", seq: 0, etag: "", files: [] };
let lastHandledQuotaRefreshId = "";
let pendingQuotaRefresh = null;

async function triggerLocalQuotaRefresh(source) {
  try {
    const qs = source && source !== "all" && !source.startsWith("peer:") ? `?source=${encodeURIComponent(source)}` : "";
    const res = await fetch(`${LOCAL_BASE}/api/quota/refresh${qs}`, {
      method: "POST",
      signal: AbortSignal.timeout(30_000),
    });
    const data = await res.json().catch(() => null);
    if (res.ok && data?.ok) return { ok: true, error: "" };
    if (res.status === 429 && data?.throttled) return { ok: true, error: "" };
    return { ok: false, error: data?.error || `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "本机刷新失败" };
  }
}

async function ackRemoteQuotaRefresh(id, ok, error = "") {
  try {
    await fetch(`${REMOTE_URL}/api/quota/refresh-ack`, {
      method: "POST",
      headers: { "X-Push-Token": PUSH_TOKEN, "Content-Type": "application/json" },
      body: JSON.stringify({ id, ok, ...(error ? { error } : {}) }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch { /* 忽略确认回执网络波动 */ }
}

function readPeerDiskLedger(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const buf = fs.readFileSync(filePath);
  const raw = buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b ? zlib.gunzipSync(buf) : buf;
  return JSON.parse(raw.toString("utf8"));
}

/** 从共享远程看板按会话 Delta Pull 增量拉取其他副机（如公司 Mac）的脱敏账本以 gzip 落盘至 ~/.hamiji-sta/peers */
async function pullPeerLedgersToLocal(forceFull = false) {
  try {
    const allFilesPresent = peerPullState.files.length > 0 && peerPullState.files.every((f) => f.endsWith(".json.gz") && fs.existsSync(path.join(PEERS_DIR, f)));
    const canUseEtag = !forceFull && Boolean(peerPullState.etag) && allFilesPresent;
    const canUseDelta = !forceFull && Boolean(peerPullState.epoch) && peerPullState.seq > 0 && allFilesPresent;
    const qs = canUseDelta ? `?sinceSeq=${peerPullState.seq}&sinceEpoch=${encodeURIComponent(peerPullState.epoch)}` : "";
    const res = await fetch(`${REMOTE_URL}/api/peer-ledger${qs}`, {
      headers: {
        "X-Push-Token": PUSH_TOKEN,
        ...(canUseEtag ? { "If-None-Match": peerPullState.etag } : {}),
      },
      signal: AbortSignal.timeout(30_000),
    });
    const qId = (res.headers.get("x-quota-refresh-id") || "").trim();
    if (qId && qId !== lastHandledQuotaRefreshId) {
      pendingQuotaRefresh = { id: qId, source: (res.headers.get("x-quota-refresh-source") || "").trim() };
    }
    if (res.status === 304) {
      const etag = res.headers.get("etag") || "";
      if (etag && etag !== peerPullState.etag) {
        peerPullState = { ...peerPullState, etag };
        savePullState(peerPullState);
      }
      return false;
    }
    if (res.status === 404 || !res.ok) return false;
    const etag = res.headers.get("etag") || "";
    const data = await res.json();
    const isDelta = data?.mode === "delta";
    const peers = data?.peers && typeof data.peers === "object" ? data.peers : {};
    fs.mkdirSync(PEERS_DIR, { recursive: true, mode: 0o700 });
    const keep = new Set();
    const writes = [];
    let totalUpserted = 0;

    for (const [rawId, ledger] of Object.entries(peers)) {
      if (!ledger || !Array.isArray(ledger.accounts)) continue;
      const safeId = String(ledger.peerId || rawId).trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "peer";
      const file = `${safeId}.json.gz`;
      const legacyFile = `${safeId}.json`;
      keep.add(file);
      const abs = path.join(PEERS_DIR, file);
      const legacyAbs = path.join(PEERS_DIR, legacyFile);
      let prevObj = null;
      const prevPath = fs.existsSync(abs) ? abs : fs.existsSync(legacyAbs) ? legacyAbs : "";
      if (prevPath) {
        try { prevObj = readPeerDiskLedger(prevPath); } catch {}
      }
      if (prevObj?.revision && ledger.revision && prevObj.revision === ledger.revision && prevPath === abs) {
        if (fs.existsSync(legacyAbs)) fs.rmSync(legacyAbs, { force: true });
        continue;
      }
      let nextLedger;
      if (isDelta) {
        const merged = mergePeerDeltaAccounts(prevObj?.accounts, ledger.accounts);
        if (!merged) {
          if (forceFull) return false;
          peerPullState = { epoch: "", seq: 0, etag: "", files: [] };
          return pullPeerLedgersToLocal(true);
        }
        totalUpserted += merged.upserted;
        nextLedger = { ...ledger, peerId: safeId, accounts: merged.accounts };
      } else {
        nextLedger = { ...ledger, peerId: safeId };
      }
      writes.push({ abs, legacyAbs, nextLedger });
    }

    let changed = false;
    for (const { abs, legacyAbs, nextLedger } of writes) {
      const tmp = `${abs}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmp, zlib.gzipSync(JSON.stringify(nextLedger), { level: 1 }), { mode: 0o600 });
      fs.renameSync(tmp, abs);
      if (fs.existsSync(legacyAbs)) fs.rmSync(legacyAbs, { force: true });
      changed = true;
    }
    for (const name of fs.readdirSync(PEERS_DIR)) {
      if ((name.endsWith(".json") || name.endsWith(".json.gz")) && !keep.has(name)) {
        fs.rmSync(path.join(PEERS_DIR, name), { force: true });
        changed = true;
      }
    }
    peerPullState = {
      epoch: typeof data?.epoch === "string" ? data.epoch : "",
      seq: Number.isInteger(data?.seq) && data.seq > 0 ? data.seq : 0,
      etag,
      files: [...keep].sort(),
    };
    savePullState(peerPullState);
    if (changed) {
      console.log(
        `[mitok-remote-push] ${new Date().toISOString()} PEER pull ${isDelta ? "delta" : "full"} (seq=${peerPullState.seq}, ${isDelta ? `upserted=${totalUpserted}` : "full-sync"}, peers=${keep.size})`
      );
    }
    return changed;
  } catch {
    return false;
  }
}

/** 剥离本机路径与明文邮箱，确保远端看板镜像不落盘账号隐私 */
export function sanitizeRemoteSource(src) {
  if (!src || typeof src !== "object") return src;
  const { accountEmail: _email, ...rest } = src;
  return { ...rest, dataDir: "" };
}

async function fetchCurrentLocalState(includeHistorical) {
  const srcResp = await fetchLocalJson("/api/sources");
  const rawSources = Array.isArray(srcResp.sources) ? srcResp.sources : [];
  const sources = rawSources.map(sanitizeRemoteSource);
  const sourceIds = rawSources.length > 1 ? ["all", ...rawSources.map((s) => s.id)] : ["all"];

  const resets = {};
  const calibrations = {};
  const health = {};
  const summaries = {};
  const sourcesByFilter = {};
  const models = ["", "pool:claude", "pool:gemini"];

  const recordFilterSources = (sid, cyc, mod, raw) => {
    if (!Array.isArray(raw?.sources)) return;
    const key = sid === "all" ? `${cyc}|${mod}` : `single|${cyc}|${mod}`;
    if (sid !== "all" && sourcesByFilter[key]) return;
    sourcesByFilter[key] = raw.sources.map(sanitizeRemoteSource);
  };

  for (const sid of sourceIds) {
    const sParam = sid === "all" ? "" : `&source=${encodeURIComponent(sid)}`;
    const cParam = sid === "all" ? "" : `?source=${encodeURIComponent(sid)}`;
    const [rObj, calObj, hObj, base7d] = await Promise.all([
      fetchLocalJson(`/api/resets${cParam}`).catch(() => ({ resets: [] })),
      fetchLocalJson(`/api/calibrations${cParam}`).catch(() => ({ calibrations: {}, initialized: true })),
      fetchLocalJson(`/api/health${cParam}`).catch(() => ({ dataDir: "", exists: true })),
      fetchLocalJson(`/api/summary?cycle=7d&nodeLimit=300${sParam}`),
    ]);
    resets[sid] = rObj;
    calibrations[sid] = calObj;
    health[sid] = { ...hObj, dataDir: "" };
    recordFilterSources(sid, "7d", "", base7d);
    summaries[`${sid}|7d|`] = sanitizeSummary(base7d);

    const coreTasks = [];
    for (const cyc of ["7d", "all"]) {
      for (const mod of models) {
        if (cyc === "7d" && mod === "") continue;
        const mParam = mod ? `&model=${encodeURIComponent(mod)}` : "";
        coreTasks.push(
          fetchLocalJson(`/api/summary?cycle=${encodeURIComponent(cyc)}&nodeLimit=300${sParam}${mParam}`).then((data) => {
            recordFilterSources(sid, cyc, mod, data);
            summaries[`${sid}|${cyc}|${mod}`] = sanitizeSummary(data);
          })
        );
      }
    }
    await Promise.all(coreTasks);

    const histJobs = [];
    for (const mod of models) {
      const poolWindows = collectPoolHistoricalWindows(summaries[`${sid}|7d|${mod}`]);
      const histCycles = ["prev-7d", ...poolWindows];
      for (const cyc of histCycles) {
        const key = `${sid}|${cyc}|${mod}`;
        if (!includeHistorical && syncedState?.summaries?.[key]) {
          summaries[key] = syncedState.summaries[key];
          const sfKey = sid === "all" ? `${cyc}|${mod}` : `single|${cyc}|${mod}`;
          if (!sourcesByFilter[sfKey] && syncedState?.sourcesByFilter?.[sfKey]) {
            sourcesByFilter[sfKey] = syncedState.sourcesByFilter[sfKey];
          }
          continue;
        }
        const mParam = mod ? `&model=${encodeURIComponent(mod)}` : "";
        histJobs.push(async () => {
          const data = await fetchLocalJson(`/api/summary?cycle=${encodeURIComponent(cyc)}&nodeLimit=300${sParam}${mParam}`);
          recordFilterSources(sid, cyc, mod, data);
          summaries[key] = sanitizeSummary(data);
        });
      }
    }
    const HIST_CONCURRENCY = 6;
    let jobIdx = 0;
    await Promise.all(
      Array.from({ length: Math.min(HIST_CONCURRENCY, histJobs.length) }, async () => {
        while (jobIdx < histJobs.length) {
          const cur = jobIdx++;
          await histJobs[cur]();
        }
      })
    );
  }
  return { sources, sourcesByFilter, resets, calibrations, health, summaries };
}

async function postPush(payload) {
  const gz = zlib.gzipSync(JSON.stringify(payload), { level: 6 });
  const timeoutMs = payload?.mode === "full" ? 60_000 : 30_000;
  const res = await fetch(`${REMOTE_URL}/api/push`, {
    method: "POST",
    headers: {
      "X-Push-Token": PUSH_TOKEN,
      "Content-Type": "application/json; charset=utf-8",
      "Content-Encoding": "gzip",
    },
    body: gz,
    signal: AbortSignal.timeout(timeoutMs),
  });
  return { status: res.status, ok: res.ok, text: await res.text(), gzLen: gz.length };
}

function commitSyncedState(revision, localState) {
  const viewHashes = Object.fromEntries(Object.entries(localState.summaries).map(([k, v]) => [k, hashViewStable(v)]));
  const sourcesByFilterHashes = Object.fromEntries(
    Object.entries(localState.sourcesByFilter || {}).map(([k, v]) => [k, sha1(v)])
  );
  syncedState = {
    revision,
    sources: localState.sources,
    sourcesHash: sha1(localState.sources),
    sourcesByFilter: localState.sourcesByFilter || {},
    sourcesByFilterHashes,
    resets: localState.resets,
    resetsHash: sha1(localState.resets),
    calibrations: localState.calibrations,
    calibrationsHash: sha1(localState.calibrations),
    health: localState.health,
    healthHash: sha1(localState.health),
    summaries: localState.summaries,
    viewHashes,
  };
}

async function sendFull(localState) {
  const revision = crypto.randomBytes(8).toString("hex");
  const r = await postPush({
    mode: "full",
    schemaVersion: 2,
    revision,
    syncedAt: new Date().toISOString(),
    ...localState,
  });
  if (!r.ok) throw new Error(`Full push HTTP ${r.status}: ${r.text.slice(0, 200)}`);
  commitSyncedState(revision, localState);
  console.log(`[mitok-remote-push] ${new Date().toISOString()} FULL ${r.gzLen}B gz (${Object.keys(localState.summaries).length} views, rev=${revision})`);
}

async function tick(forceFull = false) {
  let quotaReq = null;
  let quotaRes = null;
  let pushOk = false;
  try {
    const peerChanged = await pullPeerLedgersToLocal();
    if (pendingQuotaRefresh && pendingQuotaRefresh.id !== lastHandledQuotaRefreshId) {
      quotaReq = pendingQuotaRefresh;
      pendingQuotaRefresh = null;
      lastHandledQuotaRefreshId = quotaReq.id;
      quotaRes = await triggerLocalQuotaRefresh(quotaReq.source);
      console.log(
        `[mitok-remote-push] ${new Date().toISOString()} QUOTA refresh id=${quotaReq.id} source=${quotaReq.source || "all"} => ok=${quotaRes.ok}${quotaRes.error ? ` (${quotaRes.error})` : ""}`
      );
    }
    const now = Date.now();
    const needHist = forceFull || peerChanged || !syncedState || now - lastHistoryScanAt >= HISTORY_REFRESH_MS;
    const localState = await fetchCurrentLocalState(needHist);
    if (needHist) lastHistoryScanAt = now;

    if (forceFull || !syncedState) {
      await sendFull(localState);
      pushOk = true;
      return;
    }

    const viewPatches = {};
    let changedViews = 0;
    for (const [k, nextView] of Object.entries(localState.summaries)) {
      if (syncedState.viewHashes[k] === hashViewStable(nextView)) continue;
      const delta = buildViewDelta(syncedState.summaries[k], nextView);
      if (delta) {
        viewPatches[k] = delta;
        changedViews += 1;
      }
    }

    const removedViewKeys = Object.keys(syncedState.summaries).filter((k) => !(k in localState.summaries));
    const sourcesChanged = sha1(localState.sources) !== syncedState.sourcesHash;
    const sourcesByFilterPatch = {};
    let sbfChanged = false;
    for (const [fk, fv] of Object.entries(localState.sourcesByFilter || {})) {
      if (syncedState.sourcesByFilterHashes?.[fk] !== sha1(fv)) {
        sourcesByFilterPatch[fk] = fv;
        sbfChanged = true;
      }
    }
    const resetsChanged = sha1(localState.resets) !== syncedState.resetsHash;
    const calsChanged = sha1(localState.calibrations) !== syncedState.calibrationsHash;
    const healthChanged = sha1(localState.health) !== syncedState.healthHash;

    if (!changedViews && !removedViewKeys.length && !sourcesChanged && !sbfChanged && !resetsChanged && !calsChanged && !healthChanged) {
      pushOk = true;
      return;
    }

    const nextRevision = crypto.randomBytes(8).toString("hex");
    const r = await postPush({
      mode: "delta",
      baseRevision: syncedState.revision,
      nextRevision,
      syncedAt: new Date().toISOString(),
      ...(sourcesChanged ? { sources: localState.sources } : {}),
      ...(sbfChanged ? { sourcesByFilter: sourcesByFilterPatch } : {}),
      ...(resetsChanged ? { resets: localState.resets } : {}),
      ...(calsChanged ? { calibrations: localState.calibrations } : {}),
      ...(healthChanged ? { health: localState.health } : {}),
      ...(removedViewKeys.length ? { removedViewKeys } : {}),
      viewPatches,
    });

    if (r.status === 409) {
      const fullState = await fetchCurrentLocalState(true);
      lastHistoryScanAt = Date.now();
      await sendFull(fullState);
      pushOk = true;
      return;
    }
    if (!r.ok) throw new Error(`Delta push HTTP ${r.status}: ${r.text.slice(0, 200)}`);
    commitSyncedState(nextRevision, localState);
    pushOk = true;
    console.log(`[mitok-remote-push] ${new Date().toISOString()} DELTA ${r.gzLen}B gz (changed=${changedViews}, rev=${nextRevision})`);
  } catch (err) {
    console.error(`[mitok-remote-push] ${new Date().toISOString()} error:`, err.message);
    if (ONCE) process.exitCode = 1;
  } finally {
    if (quotaReq && quotaRes) {
      await ackRemoteQuotaRefresh(quotaReq.id, quotaRes.ok && pushOk, quotaRes.error || (pushOk ? "" : "云端同步失败"));
    }
  }
}

function isDirectRun(metaUrl, argv1 = process.argv[1]) {
  if (typeof argv1 !== "string" || !argv1) return false;
  try {
    return pathToFileURL(fs.realpathSync(fileURLToPath(metaUrl))).href === pathToFileURL(fs.realpathSync(path.resolve(argv1))).href;
  } catch {
    return pathToFileURL(path.resolve(argv1)).href === metaUrl;
  }
}

if (isDirectRun(import.meta.url, process.argv[1])) {
  initRuntime();
  if (ONCE) {
    await tick(true);
  } else {
    console.log(`[mitok-remote-push] started -> ${REMOTE_URL} (poll=${POLL_MS}ms)`);
    await tick(true);
    const scheduleNext = () => {
      setTimeout(async () => {
        try {
          await tick(false);
        } finally {
          scheduleNext();
        }
      }, POLL_MS);
    };
    scheduleNext();
  }
}
