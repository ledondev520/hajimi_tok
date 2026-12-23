/**
 * Input: Node 22 内置模块、~/.config/mitok/peer-pusher.env、./family-budget-hook.mjs、./compact-reminder-hook.mjs 与 ../server/{sources,scanner,piScanner,opencodeScanner,peerLedger,resetStore,pricing}。
 * Output: 导出 buildPeerLedgerPayload、buildStateIndex、buildPeerAccountDelta、buildPeerEnvEntries 与 buildPeerPlistXml 等；在副机或家庭拼车成员机只读扫描本机 AntiGravity/T3/Pi 会话并剥离提示词原文与本地路径后，单向 gzip 推送纯统计账本至共享远程看板（Pi 源附带 kind: "pi" 且不带 accountKey/targetSourceId，防 PEER_TARGET_SOURCE 把 Pi 归并进 Antigravity），并自动同步本人家庭车预算快照供本地 Hook 提醒（支持 --once / --install / --uninstall / --url / --token / --name）。
 * Pos: 多机跨端与家庭拼车成员一键入车、定时上报与预算同步 CLI（scripts/peer-push.mjs，挂载为 npm run peer:push:* 与 npm run family:join）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import zlib from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DEFAULT_MODEL_PRICING } from "../server/pricing";
import { hashAccountEmail, sanitizeConversationForPeer, sanitizePeerId } from "../server/peerLedger";
import { filterConversationsByNativeAccount } from "../server/nativeAccountTimeline";
import { readLiveQuotaSnapshots } from "../server/resetStore";
import { createPiTelemetryScanner } from "../server/piScanner";
import { createOpenCodeTelemetryScanner, OPENCODE_GOOGLE_AI_PLAN_SOURCE_ID } from "../server/opencodeScanner";
import { resolveScanCachePath } from "../server/scanCache";
import { createTelemetryScanner, openSqliteSafe } from "../server/scanner";
import { discoverDisabledLocalDataDirs, discoverLocalDataSources } from "../server/sources";
import { createT3ThreadIndex } from "../server/t3Threads";
import { installCompactReminderHook } from "./compact-reminder-hook.mjs";
import { DEFAULT_FAMILY_BUDGET_PATH, readFamilyBudgetSnapshot, writeFamilyBudgetSnapshot } from "./family-budget-hook.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const CONFIG_DIR = path.join(os.homedir(), ".config", "mitok");
const DEFAULT_ENV_PATH = path.join(CONFIG_DIR, "peer-pusher.env");
const STATE_PATH = path.join(CONFIG_DIR, "peer-pusher-state.json");
const LAUNCHD_LABEL = process.env.MITOK_PEER_LABEL || "com.mitok.peer-pusher";
const PLIST_PATH = path.join(os.homedir(), "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);

function sha1(val) {
  return crypto.createHash("sha1").update(JSON.stringify(val) ?? "__undef__").digest("hex").slice(0, 16);
}

function parseArgValue(flag) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : "";
}

export function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const out = {};
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq <= 0) continue;
    let val = t.slice(eq + 1).trim();
    if (val.length >= 2 && ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))) {
      val = val.slice(1, -1);
    }
    out[t.slice(0, eq).trim()] = val;
  }
  return out;
}

export function parseFiniteInt(raw, fallback, min) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return min !== undefined ? Math.max(min, fallback) : fallback;
  }
  const n = Number(raw);
  const base = Number.isFinite(n) ? Math.trunc(n) : fallback;
  return min !== undefined ? Math.max(min, base) : base;
}

function escapePlistXml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function writeSecretEnv(filePath, entries) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const lines = Object.entries(entries)
    .filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== "")
    .map(([k, v]) => `${k}=${String(v).trim()}`);
  fs.writeFileSync(filePath, `${lines.join("\n")}\n`, { mode: 0o600 });
  fs.chmodSync(filePath, 0o600);
}

/** 扫描当前副机全部 AntiGravity/T3/Pi 账号并构造脱敏账本载荷（默认 14 天窗 + 完全匿名，零标题/项目名/正文/路径出网；Pi 源严格拆源：不带 accountKey/targetSourceId，liveQuota 与 weeklyQuota 始终为空） */
export function buildPeerLedgerPayload(cfg, discoverOpts = {}) {
  const peerId = sanitizePeerId(cfg.PEER_ID || os.hostname());
  const label = (cfg.PEER_LABEL || peerId).trim();
  const rawAnon = String(cfg.PEER_ANONYMIZE ?? "1").trim().toLowerCase();
  const anonymize = rawAnon !== "0" && rawAnon !== "false";
  const targetSourceId = (cfg.PEER_TARGET_SOURCE || "").trim() || undefined;
  const maxDays = parseFiniteInt(cfg.PEER_MAX_DAYS, 14, 7);
  const nowMs = discoverOpts.nowMs ?? Date.now();
  const cutoffMs = nowMs - maxDays * 24 * 3600_000;

  const stateRoot =
    discoverOpts.stateRootDir ||
    process.env.AGY_STATE_DIR?.trim() ||
    path.join(discoverOpts.homeDir ?? os.homedir(), ".hamiji-sta");
  const discoverArgs = {
    customDataDir: discoverOpts.customDataDir ?? process.env.AGY_DATA_DIR,
    homeDir: discoverOpts.homeDir,
    t3UserdataDir: discoverOpts.t3UserdataDir,
    stateRootDir: stateRoot,
    piSessionsDir: discoverOpts.piSessionsDir,
    ompSessionsDir: discoverOpts.ompSessionsDir,
    opencodeDbPath: discoverOpts.opencodeDbPath,
    appStoragePath: discoverOpts.appStoragePath,
  };
  const sources = discoverLocalDataSources(discoverArgs);
  const disabledDirs = discoverDisabledLocalDataDirs(discoverArgs);
  const sharedT3 = createT3ThreadIndex(openSqliteSafe, discoverOpts.t3UserdataDir);
  const dirScannerCache = new Map();
  const accounts = [];
  const allActiveConvIds = new Set();

  for (const src of sources) {
    const isPi = src.kind === "pi";
    const dirs = [...new Set([src.dataDir, ...(src.extraDataDirs ?? [])].filter(Boolean))];
    let byConvId = new Map();
    if (isPi) {
      const scanner =
        src.id === OPENCODE_GOOGLE_AI_PLAN_SOURCE_ID
          ? createOpenCodeTelemetryScanner(src.dataDir, DEFAULT_MODEL_PRICING)
          : createPiTelemetryScanner(src.dataDir, DEFAULT_MODEL_PRICING, resolveScanCachePath(stateRoot, src.dataDir), {
              id: src.id,
              label: src.label,
            });
      for (const c of scanner.scan(false).conversations) {
        const prev = byConvId.get(c.conversationId);
        if (!prev || c.steps.length > prev.steps.length || c.totalTokens > prev.totalTokens) {
          byConvId.set(c.conversationId, c);
        }
      }
    } else {
      for (const dir of dirs) {
        let scanner = dirScannerCache.get(dir);
        if (!scanner) {
          const cachePath = resolveScanCachePath(stateRoot, dir);
          scanner = createTelemetryScanner(dir, DEFAULT_MODEL_PRICING, undefined, sharedT3, cachePath);
          dirScannerCache.set(dir, scanner);
        }
        const snap = scanner.scan(false);
        for (const c of snap.conversations) {
          const prev = byConvId.get(c.conversationId);
          if (!prev || c.steps.length > prev.steps.length || c.totalTokens > prev.totalTokens) {
            byConvId.set(c.conversationId, c);
          }
        }
      }
      if (src.kind === "native" && src.nativeSliceEmail && Array.isArray(src.nativeTimelineSwitches) && src.nativeTimelineSwitches.length > 1) {
        const sliced = filterConversationsByNativeAccount([...byConvId.values()], src.nativeTimelineSwitches, src.nativeSliceEmail);
        byConvId = new Map(sliced.map((c) => [c.conversationId, c]));
      } else if (src.kind === "t3" && Array.isArray(src.nativeExtraDirs) && src.nativeExtraDirs.length > 0 && src.nativeSliceEmail && Array.isArray(src.nativeTimelineSwitches) && src.nativeTimelineSwitches.length > 1) {
        const nativeConvs = new Map();
        for (const dir of [...new Set(src.nativeExtraDirs.filter(Boolean))]) {
          let scanner = dirScannerCache.get(dir);
          if (!scanner) {
            scanner = createTelemetryScanner(dir, DEFAULT_MODEL_PRICING, undefined, sharedT3, resolveScanCachePath(stateRoot, dir));
            dirScannerCache.set(dir, scanner);
          }
          for (const c of scanner.scan(false).conversations) {
            const prev = nativeConvs.get(c.conversationId);
            if (!prev || c.steps.length > prev.steps.length || c.totalTokens > prev.totalTokens) nativeConvs.set(c.conversationId, c);
          }
        }
        for (const c of filterConversationsByNativeAccount([...nativeConvs.values()], src.nativeTimelineSwitches, src.nativeSliceEmail)) {
          const prev = byConvId.get(c.conversationId);
          if (!prev || c.steps.length > prev.steps.length || c.totalTokens > prev.totalTokens) byConvId.set(c.conversationId, c);
        }
      }
    }

    let lifetimeTotalTokens = 0;
    for (const c of byConvId.values()) {
      allActiveConvIds.add(c.conversationId);
      lifetimeTotalTokens += Number(c.totalTokens) || 0;
    }

    const rawConvs = [...byConvId.values()]
      .filter((c) => {
        const lastMs = Date.parse(c.lastModifiedAt || "");
        return !Number.isFinite(lastMs) || lastMs >= cutoffMs;
      })
      .map((c) => {
        if (!Array.isArray(c.steps) || c.steps.length === 0) return c;
        const kept = c.steps.filter((s) => { const t = Date.parse(s.timestamp || ""); return !Number.isFinite(t) || t >= cutoffMs; });
        return kept.length === c.steps.length ? c : { ...c, steps: kept };
      })
      .filter((c) => !Array.isArray(c.steps) || c.steps.length > 0)
      .sort((a, b) => (b.lastModifiedAt || "").localeCompare(a.lastModifiedAt || ""));
    const sanitizedConvs = rawConvs.map((c, idx) => sanitizeConversationForPeer(c, { peerLabel: label, anonymize, index: idx }));
    const livePath = isPi ? undefined : src.liveQuotaPath ?? (src.stateDir ? path.join(src.stateDir, "live-quota.json") : undefined);
    const liveQuota = livePath ? readLiveQuotaSnapshots(livePath, nowMs, src.accountEmail) : {};
    const weeklyQuota = {};
    if (liveQuota["pool:gemini"]) {
      weeklyQuota.gemini = {
        remainingPct: Math.round(liveQuota["pool:gemini"].remainingPct * 10) / 10,
        source: "live",
        ...(liveQuota["pool:gemini"].resetTime ? { resetTime: liveQuota["pool:gemini"].resetTime } : {}),
        ...(liveQuota["pool:gemini"].updatedAt ? { updatedAt: liveQuota["pool:gemini"].updatedAt } : {}),
      };
    }
    if (liveQuota["pool:claude"]) {
      weeklyQuota.claude = {
        remainingPct: Math.round(liveQuota["pool:claude"].remainingPct * 10) / 10,
        source: "live",
        ...(liveQuota["pool:claude"].resetTime ? { resetTime: liveQuota["pool:claude"].resetTime } : {}),
        ...(liveQuota["pool:claude"].updatedAt ? { updatedAt: liveQuota["pool:claude"].updatedAt } : {}),
      };
    }

    const accountKey = isPi ? undefined : hashAccountEmail(src.accountEmail);
    accounts.push({
      sourceId: src.id,
      label: src.label,
      ...(isPi ? { kind: "pi" } : {}),
      ...(accountKey ? { accountKey } : {}),
      ...(!isPi && targetSourceId ? { targetSourceId } : {}),
      ...(lifetimeTotalTokens > 0 ? { lifetimeTotalTokens } : {}),
      ...(Object.keys(weeklyQuota).length > 0 ? { weeklyQuota } : {}),
      ...(Object.keys(liveQuota).length > 0 ? { liveQuota } : {}),
      conversations: sanitizedConvs,
    });
  }

  if (disabledDirs.length > 0 && accounts.length > 0) {
    let disabledTok = 0;
    const seenDisabled = new Set();
    for (const dir of disabledDirs) {
      const scanner = createTelemetryScanner(dir, DEFAULT_MODEL_PRICING, undefined, sharedT3, resolveScanCachePath(stateRoot, dir));
      for (const c of scanner.scan(false).conversations) {
        if (allActiveConvIds.has(c.conversationId) || seenDisabled.has(c.conversationId)) continue;
        seenDisabled.add(c.conversationId);
        disabledTok += Number(c.totalTokens) || 0;
      }
    }
    if (disabledTok > 0) {
      // 已停用 T3 历史目录优先累加到首个非 Pi 账号，避免污染 Pi 源的 Google 月度池统计
      const target = accounts.find((a) => a.kind !== "pi") ?? accounts[0];
      target.lifetimeTotalTokens = (Number(target.lifetimeTotalTokens) || 0) + disabledTok;
    }
  }

  const fingerprint = crypto.createHash("sha1").update(JSON.stringify(accounts)).digest("hex").slice(0, 16);
  return {
    schemaVersion: 1,
    peerId,
    label,
    revision: fingerprint,
    syncedAt: new Date().toISOString(),
    accounts,
  };
}

function loadSyncState() {
  try {
    if (!fs.existsSync(STATE_PATH)) return null;
    return JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
  } catch {
    return null;
  }
}

export function buildStateIndex(remoteUrl, payload, cfgMeta) {
  const accounts = {};
  for (const acc of payload.accounts) {
    const convHashes = {};
    for (const c of acc.conversations) convHashes[c.conversationId] = sha1(c);
    accounts[acc.sourceId] = {
      metaHash: sha1({ label: acc.label, kind: acc.kind, accountKey: acc.accountKey, targetSourceId: acc.targetSourceId, lifetimeTotalTokens: acc.lifetimeTotalTokens, weeklyQuota: acc.weeklyQuota, liveQuota: acc.liveQuota }),
      hasWeeklyQuota: Boolean(acc.weeklyQuota && Object.keys(acc.weeklyQuota).length > 0),
      hasLiveQuota: Boolean(acc.liveQuota && Object.keys(acc.liveQuota).length > 0),
      convHashes,
    };
  }
  return { remoteUrl, peerId: payload.peerId, label: payload.label, ...cfgMeta, revision: payload.revision, accounts };
}

export function buildPeerAccountDelta(prevAccounts, nextPayloadAccounts, nextStateAccounts) {
  const accountPatches = [];
  let upserted = 0;
  let removed = 0;
  const curSourceIds = new Set();
  for (const acc of nextPayloadAccounts) {
    curSourceIds.add(acc.sourceId);
    const prevAcc = prevAccounts?.[acc.sourceId];
    const prevHashes = prevAcc?.convHashes || {};
    const nextAccState = nextStateAccounts[acc.sourceId];
    const nextHashes = nextAccState.convHashes;
    const upsert = acc.conversations.filter((c) => prevHashes[c.conversationId] !== nextHashes[c.conversationId]);
    const removeIds = Object.keys(prevHashes).filter((id) => !(id in nextHashes));
    const metaChanged = !prevAcc || prevAcc.metaHash !== nextAccState.metaHash;
    if (upsert.length > 0 || removeIds.length > 0 || metaChanged) {
      upserted += upsert.length;
      removed += removeIds.length;
      const hasWeekly = Boolean(acc.weeklyQuota && Object.keys(acc.weeklyQuota).length > 0);
      const hasLive = Boolean(acc.liveQuota && Object.keys(acc.liveQuota).length > 0);
      const clearWeekly = !hasWeekly && Boolean(prevAcc && (prevAcc.hasWeeklyQuota || (prevAcc.hasWeeklyQuota === undefined && metaChanged)));
      const clearLive = !hasLive && Boolean(prevAcc && (prevAcc.hasLiveQuota || (prevAcc.hasLiveQuota === undefined && metaChanged)));
      accountPatches.push({
        sourceId: acc.sourceId,
        label: acc.label,
        ...(acc.kind ? { kind: acc.kind } : {}),
        ...(acc.accountKey ? { accountKey: acc.accountKey } : {}),
        ...(acc.targetSourceId ? { targetSourceId: acc.targetSourceId } : {}),
        ...(Number.isFinite(acc.lifetimeTotalTokens) && acc.lifetimeTotalTokens > 0 ? { lifetimeTotalTokens: acc.lifetimeTotalTokens } : {}),
        ...(hasWeekly ? { weeklyQuota: acc.weeklyQuota } : clearWeekly ? { weeklyQuota: null } : {}),
        ...(hasLive ? { liveQuota: acc.liveQuota } : clearLive ? { liveQuota: null } : {}),
        upsert,
        removeIds,
      });
    }
  }
  const removedAccountSources = Object.keys(prevAccounts || {}).filter((sid) => !curSourceIds.has(sid));
  return { accountPatches, removedAccountSources, upserted, removed };
}

function saveSyncState(state) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  const tmp = `${STATE_PATH}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(tmp, STATE_PATH);
}

async function postPeerBody(remoteUrl, pushToken, bodyObj) {
  const gz = zlib.gzipSync(JSON.stringify(bodyObj), { level: 6 });
  const res = await fetch(`${remoteUrl}/api/peer-ledger`, {
    method: "POST",
    headers: {
      "X-Push-Token": pushToken,
      "Content-Type": "application/json; charset=utf-8",
      "Content-Encoding": "gzip",
    },
    body: gz,
    signal: AbortSignal.timeout(20_000),
  });
  return { status: res.status, ok: res.ok, text: await res.text(), gzLen: gz.length };
}

function saveBudgetFromServerResponse(text, remoteUrl) {
  try {
    const parsed = JSON.parse(text);
    if (parsed?.familyBudget && typeof parsed.familyBudget === "object") {
      writeFamilyBudgetSnapshot({ ...parsed.familyBudget, remoteUrl }, DEFAULT_FAMILY_BUDGET_PATH);
      return parsed.familyBudget;
    }
  } catch {
    /* 忽略非 JSON 或无家庭预算字段 */
  }
  return null;
}

async function syncMemberBudgetHeartbeat(remoteUrl, pushToken) {
  if (!String(pushToken || "").startsWith("mtk_")) return;
  const cached = readFamilyBudgetSnapshot(DEFAULT_FAMILY_BUDGET_PATH);
  if (cached && Date.now() - Date.parse(cached.updatedAt || "") < 4 * 60_000) return;
  try {
    const res = await fetch(`${remoteUrl}/api/family/my-budget`, {
      headers: { "X-Push-Token": pushToken },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) saveBudgetFromServerResponse(await res.text(), remoteUrl);
  } catch {
    /* 心跳失败静默跳过 */
  }
}

async function runPushOnce(envPath, force = false) {
  const fileEnv = loadEnvFile(envPath);
  const cfg = { ...fileEnv, ...process.env };
  const remoteUrl = (cfg.REMOTE_URL || cfg.CLOUD_URL || "").trim().replace(/\/+$/, "");
  const pushToken = (cfg.PUSH_TOKEN || "").trim();
  if (!remoteUrl || !pushToken) {
    console.error(`[mitok-peer-push] 缺少 REMOTE_URL 或 PUSH_TOKEN（配置路径：${envPath}）`);
    console.error("请先运行 npm run peer:push:install 完成一次配置。");
    process.exit(1);
  }

  const rawAnon = String(cfg.PEER_ANONYMIZE ?? "1").trim().toLowerCase();
  const cfgMeta = {
    anonymize: rawAnon !== "0" && rawAnon !== "false",
    maxDays: parseFiniteInt(cfg.PEER_MAX_DAYS, 14, 7),
  };
  const payload = buildPeerLedgerPayload(cfg);
  const nextState = buildStateIndex(remoteUrl, payload, cfgMeta);
  const prev = loadSyncState();
  const canDelta =
    !process.argv.includes("--full") &&
    prev &&
    prev.remoteUrl === remoteUrl &&
    prev.peerId === payload.peerId &&
    prev.label === payload.label &&
    prev.anonymize === cfgMeta.anonymize &&
    prev.maxDays === cfgMeta.maxDays &&
    prev.revision;

  if (!force && canDelta && prev.revision === payload.revision) {
    await syncMemberBudgetHeartbeat(remoteUrl, pushToken);
    return;
  }

  if (canDelta) {
    const { accountPatches, removedAccountSources, upserted, removed } = buildPeerAccountDelta(
      prev.accounts,
      payload.accounts,
      nextState.accounts
    );
    if (accountPatches.length === 0 && removedAccountSources.length === 0 && !force) {
      await syncMemberBudgetHeartbeat(remoteUrl, pushToken);
      return;
    }

    const deltaResp = await postPeerBody(remoteUrl, pushToken, {
      mode: "delta",
      schemaVersion: 1,
      peerId: payload.peerId,
      label: payload.label,
      baseRevision: prev.revision,
      nextRevision: payload.revision,
      syncedAt: payload.syncedAt,
      accounts: accountPatches,
      removedAccountSources,
    });
    if (deltaResp.ok) {
      saveSyncState(nextState);
      saveBudgetFromServerResponse(deltaResp.text, remoteUrl);
      console.log(`[mitok-peer-push] ${new Date().toISOString()} DELTA peer=${payload.peerId} upserted=${upserted} removed=${removed} gz=${deltaResp.gzLen}B rev=${payload.revision}`);
      return;
    }
    if (deltaResp.status !== 409) {
      throw new Error(`Delta HTTP ${deltaResp.status}: ${deltaResp.text.slice(0, 200)}`);
    }
  }

  const fullResp = await postPeerBody(remoteUrl, pushToken, { mode: "full", ...payload });
  if (!fullResp.ok) {
    throw new Error(`Full HTTP ${fullResp.status}: ${fullResp.text.slice(0, 200)}`);
  }
  saveSyncState(nextState);
  saveBudgetFromServerResponse(fullResp.text, remoteUrl);
  const totalConvs = payload.accounts.reduce((a, x) => a + x.conversations.length, 0);
  console.log(`[mitok-peer-push] ${new Date().toISOString()} FULL peer=${payload.peerId} accounts=${payload.accounts.length} convs=${totalConvs} gz=${fullResp.gzLen}B rev=${payload.revision}`);
}

export function buildPeerEnvEntries(existing, resolved) {
  return {
    ...existing,
    REMOTE_URL: resolved.remoteUrl.replace(/\/+$/, ""),
    PUSH_TOKEN: resolved.pushToken,
    PEER_ID: sanitizePeerId(resolved.peerId),
    PEER_LABEL: resolved.peerLabel,
    PEER_ANONYMIZE: resolved.anonymize,
    PEER_MAX_DAYS: String(parseFiniteInt(resolved.maxDays, 14, 7)),
    PEER_INTERVAL_SEC: String(parseFiniteInt(resolved.intervalSec, 180, 60)),
  };
}

export function buildPeerPlistXml({
  label,
  execPath,
  tsxBin,
  scriptPath,
  repoRoot,
  homeDir,
  pathEnv,
  envPath,
  intervalSec,
  outLog,
  errLog,
}) {
  const safeInterval = parseFiniteInt(intervalSec, 180, 60);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapePlistXml(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapePlistXml(execPath)}</string>
    <string>${escapePlistXml(tsxBin)}</string>
    <string>${escapePlistXml(scriptPath)}</string>
    <string>--sync</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${escapePlistXml(repoRoot)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>${escapePlistXml(homeDir)}</string>
    <key>NODE_OPTIONS</key>
    <string>--no-warnings</string>
    <key>PATH</key>
    <string>${escapePlistXml(pathEnv)}</string>
    <key>MITOK_PEER_ENV</key>
    <string>${escapePlistXml(envPath)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>StartInterval</key>
  <integer>${safeInterval}</integer>
  <key>StandardOutPath</key>
  <string>${escapePlistXml(outLog)}</string>
  <key>StandardErrorPath</key>
  <string>${escapePlistXml(errLog)}</string>
</dict>
</plist>
`;
}

async function bootoutAndWait(serviceTarget) {
  spawnSync("launchctl", ["bootout", serviceTarget], { stdio: "ignore" });
  for (let i = 0; i < 14; i += 1) {
    const res = spawnSync("launchctl", ["print", serviceTarget], { stdio: "ignore", timeout: 5_000 });
    if (res.status !== 0) return;
    await new Promise((r) => setTimeout(r, 150));
  }
}

async function installPeerPusher(envPath) {
  const existing = loadEnvFile(envPath);
  const cliUrl = parseArgValue("--url");
  const cliToken = parseArgValue("--token");
  const cliName = parseArgValue("--name");
  const cliId = parseArgValue("--id");
  let remoteUrl = (cliUrl || process.env.REMOTE_URL || existing.REMOTE_URL || "").trim();
  let pushToken = (cliToken || process.env.PUSH_TOKEN || existing.PUSH_TOKEN || "").trim();
  const defaultPeerId = sanitizePeerId(cliId || cliName || os.hostname() || "member-device");
  let peerId = (cliId || process.env.PEER_ID || existing.PEER_ID || defaultPeerId).trim();
  let peerLabel = (cliName || process.env.PEER_LABEL || existing.PEER_LABEL || (pushToken.startsWith("mtk_") ? os.hostname() : "公司 Mac")).trim();
  const anonymize = pushToken.startsWith("mtk_") ? "1" : (process.env.PEER_ANONYMIZE || existing.PEER_ANONYMIZE || "1").trim();
  const maxDays = parseFiniteInt(process.env.PEER_MAX_DAYS || existing.PEER_MAX_DAYS, 14, 7);
  const intervalSec = parseFiniteInt(process.env.PEER_INTERVAL_SEC || existing.PEER_INTERVAL_SEC, 180, 60);

  if ((!remoteUrl || !pushToken) && process.stdin.isTTY) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      remoteUrl = (await rl.question(`远程看板地址 REMOTE_URL [${remoteUrl || "https://..."}]: `)).trim() || remoteUrl;
      pushToken = (await rl.question(`上报令牌 PUSH_TOKEN / 成员 Token [${pushToken ? "已配置，回车沿用" : "粘贴车主提供的 Token"}]: `)).trim() || pushToken;
      peerId = sanitizePeerId((await rl.question(`本机标识 PEER_ID [${peerId}]: `)).trim() || peerId);
      peerLabel = (await rl.question(`本机备注名 PEER_LABEL [${peerLabel}]: `)).trim() || peerLabel;
    } finally {
      rl.close();
    }
  }

  if (!remoteUrl || !pushToken) {
    throw new Error("未提供 REMOTE_URL 或 PUSH_TOKEN，请在交互终端或通过 --url / --token 参数传入后重试。");
  }

  const envBase = process.env.PEER_TARGET_SOURCE?.trim()
    ? { ...existing, PEER_TARGET_SOURCE: process.env.PEER_TARGET_SOURCE.trim() }
    : existing;
  writeSecretEnv(
    envPath,
    buildPeerEnvEntries(envBase, { remoteUrl, pushToken, peerId, peerLabel, anonymize, maxDays, intervalSec })
  );
  console.log(`已保存上报配置（chmod 600，全程完全匿名，零代码与正文外传）：${envPath}`);

  await runPushOnce(envPath, true);
  if (pushToken.startsWith("mtk_")) {
    const hookRes = installCompactReminderHook({ auto: true });
    if (hookRes.installed) console.log("已自动接通本机配额预算软提醒 Hook（达到个人份额 80%/100% 时温和提醒）。");
  }

  if (process.platform !== "darwin") {
    console.log(`\n当前非 macOS，可加入定时任务每 ${Math.round(intervalSec / 60)} 分钟执行一次：`);
    console.log(`  cd ${REPO_ROOT} && npm run peer:push:once`);
    return;
  }

  const tsxBin = path.join(REPO_ROOT, "node_modules", ".bin", "tsx");
  const scriptPath = path.join(REPO_ROOT, "scripts", "peer-push.mjs");
  const logDir = path.join(CONFIG_DIR, "logs");
  fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });

  const plist = buildPeerPlistXml({
    label: LAUNCHD_LABEL,
    execPath: process.execPath,
    tsxBin,
    scriptPath,
    repoRoot: REPO_ROOT,
    homeDir: os.homedir(),
    pathEnv: `${path.dirname(process.execPath)}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`,
    envPath,
    intervalSec,
    outLog: path.join(logDir, "peer-pusher.out.log"),
    errLog: path.join(logDir, "peer-pusher.err.log"),
  });
  fs.mkdirSync(path.dirname(PLIST_PATH), { recursive: true });
  fs.writeFileSync(PLIST_PATH, plist, "utf8");
  const uid = process.getuid();
  await bootoutAndWait(`gui/${uid}/${LAUNCHD_LABEL}`);
  const boot = spawnSync("launchctl", ["bootstrap", `gui/${uid}`, PLIST_PATH], { stdio: "inherit" });
  if (boot.status !== 0) throw new Error(`launchctl bootstrap 失败 (exit=${boot.status})`);
  console.log(`已安装定时同步任务 ${LAUNCHD_LABEL}（每 ${intervalSec} 秒静默推一次，跑完即退出不常驻内存）`);
}

function uninstallPeerPusher() {
  if (process.platform === "darwin") {
    const uid = process.getuid();
    spawnSync("launchctl", ["bootout", `gui/${uid}/${LAUNCHD_LABEL}`], { stdio: "ignore" });
    if (fs.existsSync(PLIST_PATH)) fs.unlinkSync(PLIST_PATH);
    console.log(`已停止并卸载副机定时同步任务：${LAUNCHD_LABEL}`);
  } else {
    console.log("请从 cron/systemd 中移除 peer-push 任务。");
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
  const envPath = path.resolve(parseArgValue("--env") || process.env.MITOK_PEER_ENV || DEFAULT_ENV_PATH);
  if (process.argv.includes("--install")) {
    await installPeerPusher(envPath);
  } else if (process.argv.includes("--uninstall")) {
    uninstallPeerPusher();
  } else {
    await runPushOnce(envPath, process.argv.includes("--force") || process.argv.includes("--once"));
  }
}
