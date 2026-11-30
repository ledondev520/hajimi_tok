/**
 * Input: node:child_process、node:crypto、node:fs、node:os、node:path、node:url，编排本机一键手动更新与后台常驻静默自更新。
 * Output: 提供安全更新流程（进程防并发锁 -> 干净工作区/跟踪分支校验 -> git fetch 检出落后提交 -> git pull --ff-only -> 锁文件变化时 npm ci -> npm run build，失败回滚 HEAD 与 node_modules -> 按需重启常驻服务），支持 --silent / --no-restart / --json 供常驻后台每 10 分钟静默触发。
 * Pos: 手动与后台常驻共用自更新脚本（scripts/update.mjs）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(process.env.HAJIMI_ROOT || path.resolve(import.meta.dirname, ".."));
const LABEL = process.env.HAJIMI_SERVICE_LABEL || "com.hamiji.sta";
const LAUNCH_AGENTS_DIR = path.resolve(
  process.env.HAJIMI_LAUNCH_AGENTS_DIR || path.join(os.homedir(), "Library/LaunchAgents")
);
const PLIST_PATH = path.join(LAUNCH_AGENTS_DIR, `${LABEL}.plist`);
const SERVICE_SCRIPT = path.join(ROOT, "scripts", "service.mjs");
const DEFAULT_POST_UPDATE_HOOK = path.join(os.homedir(), ".config", "mitok", "post-update.sh");
const LOCK_STALE_MS = 15 * 60_000;

/** 触发可选仓库外后置钩子（如远程 Cloud Run / VPS 自动同步发版），完全异步非阻塞。 */
function triggerPostUpdateHook(rootDir, reason) {
  if (process.env.MITOK_SKIP_POST_UPDATE === "1") return false;
  const hookPath = (process.env.MITOK_POST_UPDATE_HOOK || DEFAULT_POST_UPDATE_HOOK).trim();
  if (!hookPath || !fs.existsSync(hookPath)) return false;
  try {
    const child = spawn("/bin/sh", [hookPath, rootDir], {
      cwd: rootDir,
      detached: true,
      stdio: "ignore",
      env: {
        ...process.env,
        MITOK_REPO_ROOT: rootDir,
        MITOK_UPDATE_REASON: reason,
      },
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

const unescapeXml = (v) =>
  String(v)
    .replaceAll("&apos;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&gt;", ">")
    .replaceAll("&lt;", "<")
    .replaceAll("&amp;", "&");

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, {
    cwd: ROOT,
    encoding: "utf8",
    stdio: opts.capture ? ["ignore", "pipe", "pipe"] : "inherit",
    timeout: opts.timeout ?? 240_000,
    ...(opts.shell ? { shell: true } : {}),
  });
}

function isOwnedPlist() {
  if (process.platform !== "darwin" || !fs.existsSync(PLIST_PATH)) return false;
  try {
    const xml = fs.readFileSync(PLIST_PATH, "utf8");
    const m = xml.match(/<key>WorkingDirectory<\/key>\s*<string>([^<]*)<\/string>/);
    if (!m) return false;
    return fs.realpathSync(unescapeXml(m[1]).trim()) === fs.realpathSync(ROOT);
  } catch {
    return false;
  }
}

function resolveLockPath() {
  const realRoot = (() => {
    try { return fs.realpathSync(ROOT); } catch { return ROOT; }
  })();
  const hash = crypto.createHash("sha1").update(realRoot).digest("hex").slice(0, 12);
  return path.join(os.tmpdir(), `hajimi-update-${hash}.lock`);
}

function acquireLock(lockPath) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now() }), {
        encoding: "utf8",
        flag: "wx",
      });
      return true;
    } catch (err) {
      if (!err || typeof err !== "object" || err.code !== "EEXIST") return false;
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          fs.rmSync(lockPath, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      return false;
    }
  }
  return false;
}

export function main(argv = process.argv.slice(2)) {
  const silent = argv.includes("--silent");
  const jsonOut = argv.includes("--json");
  const noRestart = argv.includes("--no-restart");
  const quietRun = silent || jsonOut;

  const emit = (payload, exitCode = 0) => {
    if (jsonOut) {
      console.log(JSON.stringify(payload));
    } else if (!silent && payload.message) {
      if (exitCode !== 0) console.error(payload.message);
      else console.log(payload.message);
    }
    if (exitCode !== 0) process.exitCode = exitCode;
  };

  const lockPath = resolveLockPath();
  if (!acquireLock(lockPath)) {
    return emit({ ok: true, updated: false, skipped: "busy", message: "已有更新任务正在进行，已跳过。" }, 0);
  }

  try {
    const dirty = run("git", ["status", "--porcelain", "-uno"], { capture: true }).trim();
    if (dirty) {
      if (quietRun) {
        return emit({ ok: true, updated: false, skipped: "dirty", message: "工作区存在未提交改动，已跳过自动更新。" }, 0);
      }
      return emit({ ok: false, updated: false, skipped: "dirty", message: "工作区存在未提交改动，已跳过更新（请先 commit 或 stash）：\n" + dirty }, 1);
    }

    const branch = run("git", ["rev-parse", "--abbrev-ref", "HEAD"], { capture: true }).trim();
    if (!branch || branch === "HEAD") {
      return emit({ ok: true, updated: false, skipped: "detached", message: "当前处于游离 HEAD 状态，已跳过更新。" }, quietRun ? 0 : 1);
    }

    try {
      run("git", ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], { capture: true });
    } catch {
      return emit({ ok: true, updated: false, skipped: "no_upstream", message: "当前分支未关联远端上游，已跳过更新。" }, quietRun ? 0 : 1);
    }

    const beforeHead = run("git", ["rev-parse", "HEAD"], { capture: true }).trim();
    run("git", ["fetch", "--quiet"], { capture: quietRun, timeout: 60_000 });
    const behindCount = Number(run("git", ["rev-list", "--count", "HEAD..@{u}"], { capture: true }).trim()) || 0;
    if (behindCount === 0) {
      return emit({ ok: true, updated: false, skipped: "up-to-date", head: beforeHead.slice(0, 7), message: `已是最新（${beforeHead.slice(0, 7)}），无需更新。` }, 0);
    }

    run("git", ["pull", "--ff-only"], { capture: quietRun, timeout: 90_000 });
    const afterHead = run("git", ["rev-parse", "HEAD"], { capture: true }).trim();
    if (beforeHead === afterHead) {
      return emit({ ok: true, updated: false, skipped: "up-to-date", head: afterHead.slice(0, 7), message: `已是最新（${afterHead.slice(0, 7)}），无需更新。` }, 0);
    }

    let ranNpmCi = false;
    const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
    const npmShell = process.platform === "win32";
    try {
      const changed = run("git", ["diff", "--name-only", beforeHead, afterHead], { capture: true })
        .split(/\r?\n/)
        .filter(Boolean);
      if (changed.includes("package-lock.json") || changed.includes("package.json")) {
        ranNpmCi = true;
        run(npmCmd, ["ci"], { capture: quietRun, timeout: 240_000, shell: npmShell });
      }
      run(npmCmd, ["run", "build"], { capture: quietRun, timeout: 180_000, shell: npmShell });
    } catch (buildErr) {
      let rolledBack = false;
      try {
        run("git", ["reset", "--hard", beforeHead], { capture: true, timeout: 30_000 });
        if (ranNpmCi) {
          run(npmCmd, ["ci"], { capture: true, timeout: 240_000, shell: npmShell });
        }
        rolledBack = true;
      } catch {
        /* 回滚失败时保留原始构建错误 */
      }
      const buildMsg = buildErr instanceof Error ? buildErr.message : String(buildErr);
      return emit(
        {
          ok: false,
          updated: false,
          rolledBack,
          before: beforeHead.slice(0, 7),
          after: afterHead.slice(0, 7),
          error: buildMsg,
          message: rolledBack
            ? `构建失败已自动回滚至 ${beforeHead.slice(0, 7)}：${buildMsg}`
            : `更新构建失败：${buildMsg}`,
        },
        1
      );
    }

    const owned = isOwnedPlist() && fs.existsSync(SERVICE_SCRIPT);
    if (!noRestart && owned) {
      run(process.execPath, [SERVICE_SCRIPT, "restart"], { capture: quietRun, timeout: 30_000 });
    }
    const postUpdateTriggered = triggerPostUpdateHook(ROOT, "git-pull");
    return emit({
      ok: true,
      updated: true,
      before: beforeHead.slice(0, 7),
      after: afterHead.slice(0, 7),
      needsRestart: owned,
      postUpdateTriggered,
      message: `已更新 ${beforeHead.slice(0, 7)} -> ${afterHead.slice(0, 7)}`,
    }, 0);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return emit({ ok: false, updated: false, error: msg, message: `更新失败：${msg}` }, 1);
  } finally {
    try { fs.rmSync(lockPath, { force: true }); } catch { /* 清理锁文件失败不阻塞退出 */ }
  }
}

export function isMainModule(metaUrl, argv1 = process.argv[1]) {
  if (typeof argv1 !== "string" || !argv1) return false;
  try {
    const metaReal = fs.realpathSync(fileURLToPath(metaUrl));
    const argReal = fs.realpathSync(path.resolve(argv1));
    return pathToFileURL(metaReal).href === pathToFileURL(argReal).href;
  } catch {
    return pathToFileURL(path.resolve(argv1)).href === metaUrl;
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  main();
}
