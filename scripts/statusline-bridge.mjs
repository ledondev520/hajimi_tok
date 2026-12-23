/**
 * Input: Antigravity CLI (agy) 官方 statusLine 机制通过 stdin 推送的会话状态 JSON（含 quota.remaining_fraction、reset_time 与 email）。
 * Output: 在带唯一归属校验的跨进程锁保护下将官方精确周剩余配额与登录邮箱原子落盘至 live-quota.json；支持 --install、--output <path> 与 --login [账号]（按 T3 隔离 profile 登录第二账号）。
 * Pos: 可选 agy CLI 官方 statusLine 多账号桥接脚本，无 agy 时零侵入零运行（scripts/statusline-bridge.mjs）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { archiveAndMirrorNativeLiveQuota } from "./native-account-probe.mjs";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const AGY_CLI_DIR = path.join(os.homedir(), ".gemini", "antigravity-cli");
const AGY_SETTINGS_PATH = path.join(AGY_CLI_DIR, "settings.json");

/** 解析命令行可选 --output <path> 参数（优先于环境变量与默认 ~/.hamiji-sta/live-quota.json） */
function resolveOutputQuotaPath(argv = process.argv.slice(2)) {
  const idx = argv.indexOf("--output");
  if (idx >= 0 && argv[idx + 1] && argv[idx + 1].trim()) {
    return path.resolve(argv[idx + 1].trim());
  }
  const inline = argv.find((a) => a.startsWith("--output="));
  if (inline) {
    const val = inline.slice("--output=".length).trim();
    if (val) return path.resolve(val);
  }
  return (
    process.env.AGY_LIVE_QUOTA_FILE?.trim() ||
    path.join(os.homedir(), ".hamiji-sta", "live-quota.json")
  );
}

const LIVE_QUOTA_PATH = resolveOutputQuotaPath();
const OWNED_STATUSLINE_KEYS = new Set(["type", "command", "enabled", "stack_with_default"]);
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
const CORRUPT_LOCK_STALE_MS = 10_000;

/** 使用进程+随机唯一临时文件原子落盘 JSON */
function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmp, filePath);
}

/** 判断进程是否仍存活 */
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && typeof err === "object" && err.code === "EPERM");
  }
}

/** 读取文件稳定身份指纹（dev:ino:mtimeMs:size） */
function getFileIdentity(filePath) {
  try {
    const st = fs.statSync(filePath);
    return { id: `${st.dev}:${st.ino}:${st.mtimeMs}:${st.size}`, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}

/** 读取锁文件归属元数据（非法/缺失 PID 归一化为 0，避免 NaN 自比不等） */
function readLockMeta(lockPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const rawPid = Number(parsed.pid);
      const pid = Number.isInteger(rawPid) && rawPid > 0 ? rawPid : 0;
      const token = typeof parsed.token === "string" ? parsed.token : "";
      return { pid, token, corrupt: pid === 0 };
    }
  } catch (err) {
    if (err && typeof err === "object" && err.code === "ENOENT") return null;
  }
  return { pid: 0, token: "", corrupt: true };
}

/** 判定现有锁是否可安全回收：存活 PID 永不回收；仅死进程或超龄损坏锁可回收 */
function isLockReapable(lockPath, meta) {
  if (!meta) return false;
  if (!meta.corrupt && meta.pid > 0) return !isPidAlive(meta.pid);
  const ident = getFileIdentity(lockPath);
  return Boolean(ident && Date.now() - ident.mtimeMs > CORRUPT_LOCK_STALE_MS);
}

/** 释放带唯一 token 校验的锁文件 */
function releaseTokenFile(filePath, expectedToken) {
  const cur = readLockMeta(filePath);
  if (cur && cur.token === expectedToken) {
    try {
      fs.unlinkSync(filePath);
    } catch {
      /* ignore */
    }
  }
}

/** 仅当持有人已退出或损坏锁超龄时，通过带唯一 token 的 .reap 原子锁二次核验文件身份后回收 */
function tryReapDeadLock(lockPath) {
  const ident = getFileIdentity(lockPath);
  const cur = readLockMeta(lockPath);
  if (!ident || !cur || !isLockReapable(lockPath, cur)) return false;

  const reapPath = `${lockPath}.reap`;
  const reapToken = `reap:${process.pid}:${Date.now()}:${crypto.randomBytes(4).toString("hex")}`;
  let acquiredReap = false;
  for (let i = 0; i < 2; i++) {
    try {
      const fd = fs.openSync(reapPath, "wx");
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token: reapToken, startedAt: Date.now() }), "utf8");
      fs.closeSync(fd);
      acquiredReap = true;
      break;
    } catch (err) {
      if (!err || typeof err !== "object" || err.code !== "EEXIST") return false;
      if (i === 0) {
        const rIdent = getFileIdentity(reapPath);
        const rm = readLockMeta(reapPath);
        const reapDead =
          (rm && !rm.corrupt && rm.pid > 0 && !isPidAlive(rm.pid)) ||
          Boolean(rm && rm.corrupt && rIdent && Date.now() - rIdent.mtimeMs > CORRUPT_LOCK_STALE_MS);
        if (reapDead && rIdent && getFileIdentity(reapPath)?.id === rIdent.id) {
          try {
            fs.unlinkSync(reapPath);
            continue;
          } catch {
            return false;
          }
        }
      }
      return false;
    }
  }
  if (!acquiredReap) return false;

  try {
    const afterIdent = getFileIdentity(lockPath);
    if (!afterIdent || afterIdent.id !== ident.id) return false;
    const recheck = readLockMeta(lockPath);
    if (!recheck || !isLockReapable(lockPath, recheck)) return false;
    try {
      fs.unlinkSync(lockPath);
      return true;
    } catch {
      return false;
    }
  } finally {
    releaseTokenFile(reapPath, reapToken);
  }
}

/**
 * 职责：以带唯一归属令牌的跨进程文件锁保护读写合并临界区，防止并发进程丢池数据或误删他进程新锁。
 */
function withFileLock(targetPath, fn) {
  const lockPath = `${targetPath}.lock`;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const myToken = `${process.pid}:${Date.now()}:${crypto.randomBytes(4).toString("hex")}`;
  let acquired = false;
  for (let i = 0; i < 40; i++) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token: myToken, startedAt: Date.now() }), "utf8");
      fs.closeSync(fd);
      acquired = true;
      break;
    } catch (err) {
      if (!err || typeof err !== "object" || err.code !== "EEXIST") throw err;
      if (tryReapDeadLock(lockPath)) continue;
      Atomics.wait(SLEEP_BUF, 0, 0, 15);
    }
  }
  if (!acquired) {
    throw new Error(`等待配额快照锁超时: ${lockPath}`);
  }
  try {
    return fn();
  } finally {
    releaseTokenFile(lockPath, myToken);
  }
}

/** 检测本机是否安装了官方 agy CLI 或存在其配置目录 */
function hasAgyCli(agyDir = AGY_CLI_DIR) {
  if (fs.existsSync(agyDir)) return true;
  if (fs.existsSync(path.join(os.homedir(), ".local", "bin", "agy"))) return true;
  try {
    execFileSync(process.platform === "win32" ? "where" : "which", ["agy"], {
      stdio: "ignore",
      timeout: 2000,
    });
    return true;
  } catch {
    return false;
  }
}

const SHELL_META_RE = /&&|\|\||[;|`<>\r\n]|\$\(/;

function splitSimpleCommand(cmd) {
  const tokens = [];
  let cur = "";
  let quote = "";
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (quote) {
      if (ch === quote) quote = "";
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (quote) return null;
  if (cur) tokens.push(cur);
  return tokens;
}

function isBareOwnedBridgeCommand(cmd) {
  if (!cmd || SHELL_META_RE.test(cmd)) return false;
  const tokens = splitSimpleCommand(cmd);
  if (!tokens || tokens.length < 2) return false;
  const binName = path.basename(tokens[0].replaceAll("\\", "/"));
  const scriptName = path.basename(tokens[1].replaceAll("\\", "/"));
  if (!/^node(\.exe)?$/i.test(binName) || scriptName !== "statusline-bridge.mjs") return false;
  const rest = tokens.slice(2);
  if (rest.length === 0) return true;
  if (rest.length === 1 && rest[0].startsWith("--output=") && rest[0].length > "--output=".length) return true;
  if (rest.length === 2 && rest[0] === "--output" && Boolean(rest[1])) return true;
  return false;
}

/** 判断现有 settings.statusLine 是否严格属于本桥接脚本（允许升级旧 Node 路径的纯脚本调用） */
export function isOwnedStatusLineConfig(existing, expectedCmd) {
  if (existing === undefined) return true;
  if (!existing || typeof existing !== "object" || Array.isArray(existing)) return false;
  const keys = Object.keys(existing);
  if (keys.some((k) => !OWNED_STATUSLINE_KEYS.has(k))) return false;
  if (typeof existing.command !== "string") return false;
  const cmd = existing.command.trim();
  return cmd === expectedCmd || isBareOwnedBridgeCommand(cmd);
}

/** 在检测到本机存在 agy CLI 且未占用自定义 statusLine 时，无侵入注册官方 statusLine 桥接配置 */
export function installAgyStatuslineHook(options = {}) {
  const agyDir = options.agyDir || AGY_CLI_DIR;
  const settingsPath = options.settingsPath || AGY_SETTINGS_PATH;
  const expectedCmd = options.expectedCmd || `"${process.execPath}" "${SCRIPT_PATH}"`;

  if (!options.agyDir && !hasAgyCli(agyDir)) {
    return { installed: false, reason: "未检测到 agy CLI，已跳过（桌面端可继续手动填周剩%）" };
  }
  let settings = {};
  if (fs.existsSync(settingsPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { installed: false, reason: "antigravity-cli/settings.json 根节点非对象，已跳过防覆盖" };
      }
      settings = parsed;
    } catch {
      return { installed: false, reason: "antigravity-cli/settings.json 解析失败，已跳过防覆盖" };
    }
  }
  if (!isOwnedStatusLineConfig(settings.statusLine, expectedCmd)) {
    return { installed: false, reason: "检测到已有自定义或未知格式的 statusLine 配置，未覆盖" };
  }

  settings.statusLine = {
    type: "command",
    command: expectedCmd,
    enabled: true,
    stack_with_default: true,
  };
  writeJsonAtomic(settingsPath, settings);
  return { installed: true, reason: `已接入 agy 官方 statusLine (${settingsPath})` };
}

/** 从 agy 官方 statusLine JSON 中提取各配额池的 7d 周剩余百分比与重置时刻 */
export function extractWeeklyQuotaPools(payload) {
  const quota = payload && typeof payload === "object" ? payload.quota : null;
  if (!quota || typeof quota !== "object" || Array.isArray(quota)) return null;

  const pools = {};
  for (const [bucketId, entry] of Object.entries(quota)) {
    if (!entry || typeof entry !== "object") continue;
    const lower = bucketId.toLowerCase();
    const isWeekly = lower.includes("week") || lower.includes("7d");
    if (!isWeekly) continue;

    let poolKey = "";
    if (lower.includes("gemini")) poolKey = "pool:gemini";
    else if (
      /(^|[-_])3p([-_]|$)/.test(lower) ||
      lower.includes("claude") ||
      lower.includes("anthropic") ||
      lower.includes("gpt")
    ) {
      poolKey = "pool:claude";
    }
    if (!poolKey) continue;

    const rawFrac = entry.remaining_fraction;
    if (typeof rawFrac !== "number" || !Number.isFinite(rawFrac) || rawFrac < 0 || rawFrac > 1) {
      continue;
    }
    const remainingPct = Math.round(rawFrac * 1000) / 10;
    const resetTime = typeof entry.reset_time === "string" ? entry.reset_time : "";
    const resetInSeconds =
      typeof entry.reset_in_seconds === "number" && Number.isFinite(entry.reset_in_seconds)
        ? entry.reset_in_seconds
        : 0;
    pools[poolKey] = { remainingPct, resetTime, resetInSeconds, bucketId };
  }
  return Object.keys(pools).length > 0 ? pools : null;
}

/** 从 agy 官方 statusLine JSON 中提取当前登录邮箱（小写归一化，仅本地用于同账号多目录归并，不外传） */
export function extractAccountEmail(payload) {
  const raw = payload && typeof payload === "object" ? payload.email : "";
  if (typeof raw !== "string") return "";
  const cleaned = raw.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleaned) ? cleaned : "";
}

/** 在跨进程文件锁保护下增量合并写入 live-quota.json */
export function mergeLiveQuotaFile(filePath, incomingPools, accountEmail = "") {
  return withFileLock(filePath, () => {
    let prevPools = {};
    let prevEmail = "";
    if (fs.existsSync(filePath)) {
      try {
        const prev = JSON.parse(fs.readFileSync(filePath, "utf8"));
        if (prev && typeof prev.accountEmail === "string") {
          prevEmail = prev.accountEmail.trim().toLowerCase();
        }
        if (prev && typeof prev.pools === "object" && prev.pools && !Array.isArray(prev.pools)) {
          prevPools = prev.pools;
        }
      } catch {
        prevPools = {};
      }
    }
    const cleanEmail = typeof accountEmail === "string" ? accountEmail.trim().toLowerCase() : "";
    const resolvedEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail) ? cleanEmail : prevEmail;
    // 若系统钥匙串切换了登录账号，清空旧账号残留配额池防止串号
    const basePools = resolvedEmail && prevEmail && resolvedEmail !== prevEmail ? {} : prevPools;
    const nowIso = new Date().toISOString();
    const merged = { ...basePools };
    for (const [k, v] of Object.entries(incomingPools)) {
      merged[k] = { ...v, updatedAt: nowIso };
    }
    const doc = {
      updatedAt: nowIso,
      ...(resolvedEmail ? { accountEmail: resolvedEmail } : {}),
      pools: merged,
    };
    writeJsonAtomic(filePath, doc);
    try {
      archiveAndMirrorNativeLiveQuota(filePath, prevEmail, prevPools, doc);
    } catch { /* ignore */ }
    return doc;
  });
}

/** 读取 stdin JSON 并序列化合并写入 ~/.hamiji-sta/live-quota.json */
async function ingestFromStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return;

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return;
  }
  const incomingPools = extractWeeklyQuotaPools(payload);
  if (!incomingPools) return;
  const accountEmail = extractAccountEmail(payload);
  mergeLiveQuotaFile(LIVE_QUOTA_PATH, incomingPools, accountEmail);
}

/** 解析本机 T3 Code Antigravity 实例列表（供 --login 按账号名或 sourceId 定位隔离 GEMINI_HOME，slug 消歧与 server/sources.ts 保持一致） */
export function listT3AntigravityProfiles(options = {}) {
  const t3Root = options.t3Root || process.env.T3_USERDATA_DIR?.trim() || path.join(os.homedir(), ".t3", "userdata");
  const stateRoot = options.stateRoot || process.env.AGY_STATE_DIR?.trim() || path.join(os.homedir(), ".hamiji-sta");
  const settingsPath = path.join(t3Root, "settings.json");
  const providersDir = path.join(t3Root, "providers", "antigravity");
  const labelMap = new Map();
  if (fs.existsSync(settingsPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
      for (const [key, cfg] of Object.entries(parsed?.providerInstances || {})) {
        if (!cfg || cfg.driver !== "antigravity") continue;
        const hash = crypto.createHash("sha256").update(key).digest("hex");
        labelMap.set(hash, {
          instanceKey: key,
          label: typeof cfg.displayName === "string" && cfg.displayName.trim() ? cfg.displayName.trim() : key,
          enabled: cfg.enabled !== false,
        });
      }
    } catch {
      /* 忽略配置解析异常 */
    }
  }
  if (!fs.existsSync(providersDir)) return [];
  const entries = fs
    .readdirSync(providersDir, { withFileTypes: true })
    .filter((ent) => ent.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name));
  const candidates = [];
  const rawSlugCounts = new Map();
  for (const ent of entries) {
    const profileDir = path.join(providersDir, ent.name);
    const acpDir = path.join(profileDir, "antigravity-acp");
    if (!fs.existsSync(acpDir) || !fs.statSync(acpDir).isDirectory()) continue;
    const meta = labelMap.get(ent.name);
    if (meta && !meta.enabled) continue;
    const id = `t3:${meta?.instanceKey || ent.name.slice(0, 8)}`;
    const rawSlug = id.replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "") || "source";
    const lowerRawSlug = rawSlug.toLowerCase();
    rawSlugCounts.set(lowerRawSlug, (rawSlugCounts.get(lowerRawSlug) || 0) + 1);
    candidates.push({
      entName: ent.name,
      id,
      label: meta?.label || `T3 (${ent.name.slice(0, 8)})`,
      profileDir,
      rawSlug,
      lowerRawSlug,
    });
  }
  const out = candidates.map((c) => {
    const count = rawSlugCounts.get(c.lowerRawSlug) || 0;
    const needsSuffix = count > 1 || c.rawSlug !== c.id.replace(":", "_");
    const finalSlug = needsSuffix ? `${c.rawSlug}_${c.entName.slice(0, 8)}` : c.rawSlug;
    return {
      id: c.id,
      label: c.label,
      profileDir: c.profileDir,
      liveQuotaPath: path.join(stateRoot, "sources", finalSlug, "live-quota.json"),
    };
  });
  out.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}

/** 按优先级匹配 T3 账号：精确 ID > 精确显示名 > 精确实例键 > 唯一子串；多候选命中时拒绝猜错 */
export function matchT3AntigravityProfile(profiles, targetArg) {
  const query = (targetArg || "").trim().toLowerCase();
  if (!query) return { match: null, ambiguous: [] };
  const tiers = [
    (p) => p.id.toLowerCase() === query,
    (p) => p.label.toLowerCase() === query,
    (p) => p.id.toLowerCase().replace(/^t3:/, "") === query,
    (p) => p.id.toLowerCase().includes(query) || p.label.toLowerCase().includes(query),
  ];
  for (const pred of tiers) {
    const hits = profiles.filter(pred);
    if (hits.length === 1) return { match: hits[0], ambiguous: [] };
    if (hits.length > 1) return { match: null, ambiguous: hits };
  }
  return { match: null, ambiguous: [] };
}

/** 查找本机 agy 可执行文件 */
function findAgyBin() {
  const defaultBin = path.join(os.homedir(), ".local", "bin", process.platform === "win32" ? "agy.exe" : "agy");
  if (fs.existsSync(defaultBin)) return defaultBin;
  try {
    return execFileSync(process.platform === "win32" ? "where" : "which", ["agy"], { encoding: "utf8", timeout: 2000 }).trim().split(/\r?\n/)[0];
  } catch {
    return null;
  }
}

/** 为指定 T3 隔离账号安装专属 statusLine 桥接并启动独立 agy CLI 登录以获取官方周剩余配额 */
function runIsolatedAccountLogin(targetArg) {
  const agyBin = findAgyBin();
  if (!agyBin) {
    console.error("未检测到 agy CLI（请先安装官方 agy >= 1.5.16）");
    process.exitCode = 1;
    return;
  }
  const profiles = listT3AntigravityProfiles();
  if (profiles.length === 0) {
    console.error("未发现任何 T3 Code Antigravity 实例目录");
    process.exitCode = 1;
    return;
  }
  const { match: hit, ambiguous } = matchT3AntigravityProfile(profiles, targetArg);
  if (!hit) {
    if (ambiguous.length > 0) {
      console.error(`账号名 "${targetArg}" 匹配到多个 T3 实例，请改用完整 ID：`);
      for (const p of ambiguous) {
        console.error(`  npm run statusline:login -- "${p.id}"   # ${p.label}`);
      }
      process.exitCode = 1;
      return;
    }
    if ((targetArg || "").trim()) {
      console.error(`未找到匹配的 T3 账号: "${targetArg}"`);
      process.exitCode = 1;
    }
    console.log("请指定要单独接入 statusLine 周剩同步的 T3 账号名或 ID，例如：");
    for (const p of profiles) {
      console.log(`  npm run statusline:login -- "${p.label}"   # (${p.id})`);
    }
    return;
  }

  const cliDir = path.join(hit.profileDir, "antigravity-cli");
  const cliSettingsPath = path.join(cliDir, "settings.json");
  const expectedCmd = `"${process.execPath}" "${SCRIPT_PATH}" --output "${hit.liveQuotaPath}"`;
  const installRes = installAgyStatuslineHook({ agyDir: cliDir, settingsPath: cliSettingsPath, expectedCmd });
  console.log(installRes.installed ? `✓ ${installRes.reason}` : `· ${installRes.reason}`);

  const virtualHome = path.join(path.dirname(hit.liveQuotaPath), "agy-home");
  const geminiLink = path.join(virtualHome, ".gemini");
  fs.mkdirSync(virtualHome, { recursive: true });
  try {
    if (!fs.lstatSync(geminiLink).isSymbolicLink() || fs.readlinkSync(geminiLink) !== hit.profileDir) {
      fs.rmSync(geminiLink, { recursive: true, force: true });
      fs.symlinkSync(hit.profileDir, geminiLink, "dir");
    }
  } catch {
    fs.symlinkSync(hit.profileDir, geminiLink, "dir");
  }

  const loginEnv = {
    ...process.env,
    GEMINI_HOME: hit.profileDir,
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    AGY_LIVE_QUOTA_FILE: hit.liveQuotaPath,
  };
  delete loginEnv.SSH_CONNECTION;
  delete loginEnv.AGY_ACP_FORCE_FILE_STORAGE;

  console.log(`\n即将以隔离文件存储模式为「${hit.label}」(${hit.id}) 完成 agy CLI Google 授权（绝不影响系统钥匙串主账号）。\n`);
  const loginRes = spawnSync(agyBin, ["acp", "--login", "--gemini-dir", hit.profileDir, "--app-data-dir", "antigravity-cli"], {
    cwd: os.tmpdir(),
    env: loginEnv,
    stdio: "inherit",
  });
  if (loginRes.status !== 0) {
    console.error(`\n· 登录未完成或已取消（exit=${loginRes.status ?? loginRes.signal ?? "unknown"}），已中止配额同步验证。`);
    process.exitCode = 1;
    return;
  }

  const syncEnv = { ...loginEnv, HOME: virtualHome };
  delete syncEnv.GEMINI_HOME;
  console.log("\n正在验证该账号官方周剩余配额同步...");
  spawnSync(agyBin, ["models"], { cwd: os.tmpdir(), env: syncEnv, stdio: "ignore", timeout: 25_000 });
  if (fs.existsSync(hit.liveQuotaPath)) {
    try {
      const snap = JSON.parse(fs.readFileSync(hit.liveQuotaPath, "utf8"));
      const g = snap?.pools?.["pool:gemini"]?.remainingPct;
      const c = snap?.pools?.["pool:claude"]?.remainingPct;
      console.log(`✓ 已写入 ${hit.liveQuotaPath} (Gemini 周剩: ${g ?? "--"}%, Claude 周剩: ${c ?? "--"}%)`);
      return;
    } catch {
      /* ignore */
    }
  }
  console.log("· 暂未读取到配额快照，请确认刚才已完成登录并可重试本命令。");
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === SCRIPT_PATH;

if (isDirectRun) {
  const args = process.argv.slice(2);
  const loginIdx = args.indexOf("--login");
  if (loginIdx >= 0) {
    runIsolatedAccountLogin(args[loginIdx + 1]);
  } else if (args.includes("--install")) {
    const res = installAgyStatuslineHook();
    console.log(res.installed ? `✓ ${res.reason}` : `· ${res.reason}`);
  } else {
    ingestFromStdin().catch((err) => {
      console.error(`[statusline-bridge] 写入配额快照失败: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    });
  }
}
