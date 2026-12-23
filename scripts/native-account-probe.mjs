/**
 * Input: node:crypto、node:fs、node:os、node:path，以及原生 Antigravity 的 app_storage.json、antigravity-cli/log 与 live-quota.json。
 * Output: 导出 resolveAppStoragePath、detectCurrentNativeEmail、recordNativeAccountSwitchInFile、probeAndRecordNativeAccountFromHook 与 archiveAndMirrorNativeLiveQuota。
 * Pos: 零依赖纯 Node 22 原生账号切号嗅探与快照归档脚本（scripts/native-account-probe.mjs），供 compact-reminder-hook.mjs 与 statusline-bridge.mjs 直接引用。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SIMPLE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const AUTH_EMAIL_RE = /applyAuthResult:\s*email=([^\s,]+@[^\s,]+)/i;
const CLI_LOG_NAME_RE = /^cli-(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2}).*\.log$/;
const NATIVE_TIMELINE_FILE = "native-account-timeline.json";

function normalizeEmail(raw) {
  if (typeof raw !== "string") return "";
  const cleaned = raw.trim().toLowerCase();
  return SIMPLE_EMAIL_RE.test(cleaned) ? cleaned : "";
}

function hashEmail12(email) {
  return crypto.createHash("sha256").update(email.trim().toLowerCase()).digest("hex").slice(0, 12);
}

function writeJsonAtomicSafe(filePath, doc) {
  try {
    if (fs.existsSync(filePath)) {
      const lst = fs.lstatSync(filePath);
      if (lst.isSymbolicLink() || lst.isDirectory()) return false;
    }
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString("hex")}.tmp`);
    try {
      fs.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
      fs.renameSync(tmp, filePath);
      return true;
    } catch {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      return false;
    }
  } catch {
    return false;
  }
}

function readTimeline(timelinePath) {
  if (!timelinePath || !fs.existsSync(timelinePath)) return { version: 1, switches: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(timelinePath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { version: 1, switches: [] };
    const switches = Array.isArray(parsed.switches) ? parsed.switches : [];
    const owner = normalizeEmail(parsed.legacyStateOwnerEmail);
    const lastCli = typeof parsed.lastCliLogName === "string" && parsed.lastCliLogName.trim() ? parsed.lastCliLogName.trim() : "";
    return {
      version: 1,
      ...(owner ? { legacyStateOwnerEmail: owner } : {}),
      ...(lastCli ? { lastCliLogName: lastCli } : {}),
      switches,
    };
  } catch {
    return { version: 1, switches: [] };
  }
}

function normalizeSwitches(switches) {
  const valid = [];
  for (const item of switches) {
    const email = normalizeEmail(item?.email);
    const ms = typeof item?.at === "string" ? Date.parse(item.at) : Number.NaN;
    if (!email || !Number.isFinite(ms) || ms <= 0) continue;
    valid.push({ email, at: new Date(ms).toISOString(), source: item.source || "hook", ms });
  }
  valid.sort((a, b) => a.ms - b.ms || a.email.localeCompare(b.email));
  const out = [];
  for (const entry of valid) {
    if (out.length > 0 && out[out.length - 1].email === entry.email) continue;
    out.push({ email: entry.email, at: entry.at, source: entry.source });
  }
  return out;
}

/** 解析各平台原生 Antigravity 桌面端 app_storage.json 路径（传入 homeDir 时严格隔离） */
export function resolveAppStoragePath({ homeDir, appStoragePath, platform } = {}) {
  if (appStoragePath && appStoragePath.trim()) return path.resolve(appStoragePath.trim());
  const baseHome = homeDir || os.homedir();
  const plat = platform || process.platform;
  if (plat === "darwin") return path.join(baseHome, "Library", "Application Support", "Antigravity", "app_storage.json");
  if (plat === "win32") {
    const appData = homeDir ? path.join(baseHome, "AppData", "Roaming") : (process.env.APPDATA?.trim() || path.join(baseHome, "AppData", "Roaming"));
    return path.join(appData, "Antigravity", "app_storage.json");
  }
  const xdg = homeDir ? path.join(baseHome, ".config") : (process.env.XDG_CONFIG_HOME?.trim() || path.join(baseHome, ".config"));
  return path.join(xdg, "Antigravity", "app_storage.json");
}

function readLatestCliLogInfo(cliLogDir) {
  if (!cliLogDir || !fs.existsSync(cliLogDir)) return null;
  let files = [];
  try {
    files = fs.readdirSync(cliLogDir).filter((n) => n.startsWith("cli-") && n.endsWith(".log")).sort().reverse().slice(0, 5);
  } catch {
    return null;
  }
  for (const name of files) {
    const full = path.join(cliLogDir, name);
    let fd;
    try {
      fd = fs.openSync(full, "r");
      const buf = Buffer.allocUnsafe(32 * 1024);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      if (n <= 0) continue;
      const m = buf.subarray(0, n).toString("utf8").match(AUTH_EMAIL_RE);
      const email = m ? normalizeEmail(m[1]) : "";
      if (!email) continue;
      const tm = CLI_LOG_NAME_RE.exec(name);
      const mtimeMs = tm
        ? new Date(Number(tm[1]), Number(tm[2]) - 1, Number(tm[3]), Number(tm[4]), Number(tm[5]), Number(tm[6])).getTime()
        : fs.statSync(full).mtimeMs;
      return { email, atMs: mtimeMs, source: "cli-log" };
    } catch { /* ignore */ } finally {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    }
  }
  return null;
}

/** 从 app_storage.json 与最新 cli-*.log 只读探测当前原生账号邮箱（CLI transcript 优先 CLI 日志，桌面端优先 app_storage.json） */
export function detectCurrentNativeEmail({ homeDir, appStoragePath, cliLogDir, transcriptPath, platform } = {}) {
  const baseHome = homeDir || os.homedir();
  const isCliTranscript = typeof transcriptPath === "string" && /antigravity-cli/i.test(transcriptPath.replaceAll("\\", "/"));
  const resolvedAppPath = resolveAppStoragePath({ homeDir, appStoragePath, platform });
  let appHit = null;
  if (fs.existsSync(resolvedAppPath)) {
    try {
      const st = fs.statSync(resolvedAppPath);
      const parsed = JSON.parse(fs.readFileSync(resolvedAppPath, "utf8"));
      const email = normalizeEmail(parsed?.["agy.onboarding.lastLoginUsername"]);
      if (email) appHit = { email, atMs: st.mtimeMs, source: "app-storage" };
    } catch { /* ignore */ }
  }
  const cliHit = readLatestCliLogInfo(cliLogDir || path.join(baseHome, ".gemini", "antigravity-cli", "log"));
  if (isCliTranscript && cliHit) return cliHit;
  if (appHit && (!cliHit || appHit.atMs >= cliHit.atMs)) return appHit;
  return cliHit || appHit;
}

/** 向原生切号时间线追加新切换记录（同邮箱严格 no-op，零额外写入） */
export function recordNativeAccountSwitchInFile(timelinePath, email, { atIso, source = "hook", legacyHintEmail } = {}) {
  const norm = normalizeEmail(email);
  if (!norm) return false;
  const cur = readTimeline(timelinePath);
  const last = cur.switches[cur.switches.length - 1];
  const owner = cur.legacyStateOwnerEmail || normalizeEmail(legacyHintEmail) || normalizeEmail(last?.email) || norm;
  if (last && normalizeEmail(last.email) === norm && cur.legacyStateOwnerEmail) return false;
  const parsedAt = typeof atIso === "string" ? Date.parse(atIso) : Number.NaN;
  const safeIso = Number.isFinite(parsedAt) && parsedAt > 0 ? new Date(parsedAt).toISOString() : new Date().toISOString();
  const nextDoc = {
    version: 1,
    legacyStateOwnerEmail: owner,
    ...(cur.lastCliLogName ? { lastCliLogName: cur.lastCliLogName } : {}),
    switches: last && normalizeEmail(last.email) === norm
      ? normalizeSwitches(cur.switches)
      : normalizeSwitches([...cur.switches, { email: norm, at: safeIso, source }]),
  };
  return writeJsonAtomicSafe(timelinePath, nextDoc);
}

/** Hook 运行时探测入口：跳过 T3 隔离路径与未隔离单测，发现切号时即时追加记录 */
export function probeAndRecordNativeAccountFromHook(transcriptPath, opts = {}) {
  const normPath = typeof transcriptPath === "string" ? transcriptPath.replaceAll("\\", "/") : "";
  if (normPath && /providers\/antigravity\//i.test(normPath)) return false;
  if (process.env.VITEST && !opts.homeDir && !opts.stateRoot) return false;
  const baseHome = opts.homeDir || os.homedir();
  const stateRoot = opts.stateRoot || process.env.AGY_STATE_DIR?.trim() || path.join(baseHome, ".hamiji-sta");
  const hit = detectCurrentNativeEmail({
    homeDir: opts.homeDir,
    appStoragePath: opts.appStoragePath,
    cliLogDir: opts.cliLogDir,
    transcriptPath,
    platform: opts.platform,
  });
  if (!hit?.email) return false;
  const timelinePath = path.join(stateRoot, NATIVE_TIMELINE_FILE);
  return recordNativeAccountSwitchInFile(timelinePath, hit.email, {
    atIso: opts.atIso || new Date().toISOString(),
    source: "hook",
  });
}

function writeSnapshotIfNewer(targetPath, doc) {
  const incomingMs = Date.parse(doc.updatedAt || "");
  if (fs.existsSync(targetPath)) {
    try {
      const prev = JSON.parse(fs.readFileSync(targetPath, "utf8"));
      const prevMs = Date.parse(prev?.updatedAt || "");
      if (Number.isFinite(incomingMs) && Number.isFinite(prevMs) && prevMs >= incomingMs) return;
    } catch { /* ignore */ }
  }
  writeJsonAtomicSafe(targetPath, doc);
}

/** 供 statusline-bridge.mjs 在覆写根 live-quota.json 后归档旧号快照、镜像新号快照并记录切号时间线 */
export function archiveAndMirrorNativeLiveQuota(filePath, prevEmail, prevPools, doc) {
  if (!filePath || /(?:^|[\\/])sources[\\/][^\\/]+[\\/]/i.test(path.resolve(filePath))) return;
  const stateRoot = path.dirname(path.resolve(filePath));
  const normPrev = normalizeEmail(prevEmail);
  const normNew = normalizeEmail(doc?.accountEmail);
  const switched = Boolean(normPrev && normNew && normPrev !== normNew);

  if (switched && prevPools && typeof prevPools === "object" && Object.keys(prevPools).length > 0) {
    const prevDir = path.join(stateRoot, "sources", `native_${hashEmail12(normPrev)}`);
    const prevTimes = Object.values(prevPools)
      .map((p) => Date.parse(String(p?.updatedAt || "")))
      .filter((t) => Number.isFinite(t) && t > 0);
    const prevUpdatedAt = prevTimes.length > 0 ? new Date(Math.max(...prevTimes)).toISOString() : doc.updatedAt;
    writeSnapshotIfNewer(path.join(prevDir, "live-quota.json"), {
      updatedAt: prevUpdatedAt,
      accountEmail: normPrev,
      pools: prevPools,
    });
  }

  if (normNew) {
    const timelinePath = path.join(stateRoot, NATIVE_TIMELINE_FILE);
    recordNativeAccountSwitchInFile(timelinePath, normNew, {
      atIso: doc.updatedAt,
      source: "live-quota",
      legacyHintEmail: normPrev || normNew,
    });
    const timeline = readTimeline(timelinePath);
    const targetDir = path.join(stateRoot, "sources", `native_${hashEmail12(normNew)}`);
    const emailCount = new Set(timeline.switches.map((s) => normalizeEmail(s?.email)).filter(Boolean)).size;
    if (switched || emailCount >= 2 || fs.existsSync(targetDir)) {
      writeSnapshotIfNewer(path.join(targetDir, "live-quota.json"), { ...doc, accountEmail: normNew });
    }
  }
}
