/**
 * Input: Node 22 内置 fs/os/path/crypto/zlib 模块、本地 127.0.0.1:4318 只读 API 与 ~/.config/mitok/remote-pusher.env 配置。
 * Output: 将本机脱敏后的统计汇总、重置记录与周校准按 gzip 增量补丁推送至个人 GCP Cloud Run 或自有 VPS 远程看板，并按会话 Delta Pull 增量拉回副机账本至 ~/.hamiji-sta/peers。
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

function sha1(obj) {
  return crypto.createHash("sha1").update(JSON.stringify(obj) ?? "__undefined__").digest("hex");
}

async function fetchLocalJson(relPath) {
  const res = await fetch(`${LOCAL_BASE}${relPath}`, { signal: AbortSignal.timeout(12_000) });
  if (!res.ok) throw new Error(`${relPath} HTTP ${res.status}`);
  return res.json();
}

/** 剥离本机路径与首句提示词预览，确保上传快照零敏感原文 */
function sanitizeSummary(raw) {
  const { sources: _s, health: _h, ...clone } = raw;
  if (Array.isArray(clone.byWorkspace)) {
    clone.byWorkspace = clone.byWorkspace.map((w) => ({ ...w, workspacePath: "" }));
  }
  if (Array.isArray(clone.conversations)) {
    clone.conversations = clone.conversations.map((c) => ({
      ...c,
      firstPromptPreview: "",
      workspacePath: "",
      workspaceUri: "",
    }));
  }
  return clone;
}

/** 计算单视图最小增量补丁（时间线尾部 splice + 变更会话 upsert + 删除字段显式置 null） */
export function buildViewDelta(prevView, nextView) {
  if (!prevView) return { mode: "full", data: nextView };
  const { callTimeline: prevTl = [], conversations: prevConvs = [], ...prevRest } = prevView;
  const { callTimeline: nextTl = [], conversations: nextConvs = [], ...nextRest } = nextView;

  const fields = {};
  let hasFieldChange = false;
  for (const key of new Set([...Object.keys(prevRest), ...Object.keys(nextRest)])) {
    if (sha1(prevRest[key]) !== sha1(nextRest[key])) {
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

/** 从共享远程看板按会话 Delta Pull 增量拉取其他副机（如公司 Mac）的脱敏账本落盘至 ~/.hamiji-sta/peers */
async function pullPeerLedgersToLocal(forceFull = false) {
  try {
    const allFilesPresent = peerPullState.files.every((f) => fs.existsSync(path.join(PEERS_DIR, f)));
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
      const file = `${safeId}.json`;
      keep.add(file);
      const abs = path.join(PEERS_DIR, file);
      let prevObj = null;
      if (fs.existsSync(abs)) {
        try { prevObj = JSON.parse(fs.readFileSync(abs, "utf8")); } catch {}
      }
      if (prevObj?.revision && ledger.revision && prevObj.revision === ledger.revision) continue;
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
      writes.push({ abs, nextLedger });
    }

    let changed = false;
    for (const { abs, nextLedger } of writes) {
      const tmp = `${abs}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmp, JSON.stringify(nextLedger), { mode: 0o600 });
      fs.renameSync(tmp, abs);
      changed = true;
    }
    for (const name of fs.readdirSync(PEERS_DIR)) {
      if (name.endsWith(".json") && !keep.has(name)) {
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

async function fetchCurrentLocalState(includeHistorical) {
  const srcResp = await fetchLocalJson("/api/sources");
  const rawSources = Array.isArray(srcResp.sources) ? srcResp.sources : [];
  const sources = rawSources.map((s) => ({ ...s, dataDir: "" }));
  const sourceIds = ["all", ...rawSources.map((s) => s.id)];

  const resets = {};
  const calibrations = {};
  const health = {};
  const summaries = {};
  const sourcesByFilter = {};
  const models = ["", "pool:claude", "pool:gemini"];

  const recordFilterSources = (sid, cyc, mod, raw) => {
    if (sid !== "all" || !Array.isArray(raw?.sources)) return;
    sourcesByFilter[`${cyc}|${mod}`] = raw.sources.map((s) => ({ ...s, dataDir: "" }));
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

    const extraWindows = (base7d?.quotaWindow?.available7dCycles || [])
      .filter((c) => c && !c.isCurrent && typeof c.key === "string" && c.key.startsWith("window:"))
      .slice(0, 2)
      .map((c) => c.key);
    const tasks = [];

    for (const cyc of ["7d", "all"]) {
      for (const mod of models) {
        if (cyc === "7d" && mod === "") continue;
        const mParam = mod ? `&model=${encodeURIComponent(mod)}` : "";
        tasks.push(
          fetchLocalJson(`/api/summary?cycle=${encodeURIComponent(cyc)}&nodeLimit=300${sParam}${mParam}`).then((data) => {
            recordFilterSources(sid, cyc, mod, data);
            summaries[`${sid}|${cyc}|${mod}`] = sanitizeSummary(data);
          })
        );
      }
    }

    for (const cyc of ["prev-7d", ...extraWindows]) {
      for (const mod of models) {
        if (cyc.startsWith("window:") && mod !== "") continue;
        const key = `${sid}|${cyc}|${mod}`;
        if (!includeHistorical && syncedState?.summaries?.[key]) {
          summaries[key] = syncedState.summaries[key];
          if (sid === "all" && syncedState?.sourcesByFilter?.[`${cyc}|${mod}`]) {
            sourcesByFilter[`${cyc}|${mod}`] = syncedState.sourcesByFilter[`${cyc}|${mod}`];
          }
          continue;
        }
        const mParam = mod ? `&model=${encodeURIComponent(mod)}` : "";
        tasks.push(
          fetchLocalJson(`/api/summary?cycle=${encodeURIComponent(cyc)}&nodeLimit=300${sParam}${mParam}`).then((data) => {
            recordFilterSources(sid, cyc, mod, data);
            summaries[key] = sanitizeSummary(data);
          })
        );
      }
    }
    await Promise.all(tasks);
  }
  return { sources, sourcesByFilter, resets, calibrations, health, summaries };
}

async function postPush(payload) {
  const gz = zlib.gzipSync(JSON.stringify(payload), { level: 6 });
  const res = await fetch(`${REMOTE_URL}/api/push`, {
    method: "POST",
    headers: {
      "X-Push-Token": PUSH_TOKEN,
      "Content-Type": "application/json; charset=utf-8",
      "Content-Encoding": "gzip",
    },
    body: gz,
    signal: AbortSignal.timeout(20_000),
  });
  return { status: res.status, ok: res.ok, text: await res.text(), gzLen: gz.length };
}

function commitSyncedState(revision, localState) {
  const viewHashes = Object.fromEntries(Object.entries(localState.summaries).map(([k, v]) => [k, sha1(v)]));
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
  try {
    const peerChanged = await pullPeerLedgersToLocal();
    const now = Date.now();
    const needHist = forceFull || peerChanged || !syncedState || now - lastHistoryScanAt >= HISTORY_REFRESH_MS;
    const localState = await fetchCurrentLocalState(needHist);
    if (needHist) lastHistoryScanAt = now;

    if (forceFull || !syncedState) {
      await sendFull(localState);
      return;
    }

    const viewPatches = {};
    let changedViews = 0;
    for (const [k, nextView] of Object.entries(localState.summaries)) {
      if (syncedState.viewHashes[k] === sha1(nextView)) continue;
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
      return;
    }
    if (!r.ok) throw new Error(`Delta push HTTP ${r.status}: ${r.text.slice(0, 200)}`);
    commitSyncedState(nextRevision, localState);
    console.log(`[mitok-remote-push] ${new Date().toISOString()} DELTA ${r.gzLen}B gz (changed=${changedViews}, rev=${nextRevision})`);
  } catch (err) {
    console.error(`[mitok-remote-push] ${new Date().toISOString()} error:`, err.message);
    if (ONCE) process.exitCode = 1;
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
