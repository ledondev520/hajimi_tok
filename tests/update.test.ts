/**
 * Input: vitest、node:child_process、node:fs、node:os、node:path，调用 scripts/update.mjs 与 scripts/service.mjs。
 * Output: 验证轻量手动更新脚本（脏工作区拦截、ff-only 拉取、外部 pull 陈旧构建补编、按需 npm ci + build + 重启）与 service.mjs（PATH/HOME 与守护退订开关持久化、旧 plist 迁移、AGY_SKIP_STATUSLINE_INSTALL=1、bootstrap 回退与 stop 防误删）。
 * Pos: 更新与常驻服务脚本隔离沙箱测试套件（tests/update.test.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const UPDATE_SCRIPT = path.resolve(import.meta.dirname, "../scripts/update.mjs");
const SERVICE_SCRIPT = path.resolve(import.meta.dirname, "../scripts/service.mjs");
const tempDirs: string[] = [];
const activeChildren = new Set<ChildProcess>();

afterEach(() => {
  for (const child of activeChildren) {
    try { child.kill("SIGTERM"); } catch { /* ignore */ }
  }
  activeChildren.clear();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

interface SandboxRepo {
  baseDir: string;
  workDir: string;
  seedDir: string;
  binDir: string;
  launchAgentsDir: string;
  callLogPath: string;
}

function cleanGitEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith("GIT_")) env[k] = v;
  }
  return {
    ...env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Test User",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test User",
    GIT_COMMITTER_EMAIL: "test@example.com",
    ...extra,
  };
}

function gitIn(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    env: cleanGitEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function writeExecutable(filePath: string, content: string): void {
  fs.writeFileSync(filePath, content, { encoding: "utf8", mode: 0o755 });
}

function createSandbox(): SandboxRepo {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "hajimi-update-lean-"));
  tempDirs.push(baseDir);

  const remoteDir = path.join(baseDir, "remote.git");
  const seedDir = path.join(baseDir, "seed");
  const workDir = path.join(baseDir, "local");
  const binDir = path.join(baseDir, "bin");
  const launchAgentsDir = path.join(baseDir, "LaunchAgents");
  const callLogPath = path.join(baseDir, "calls.jsonl");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(launchAgentsDir, { recursive: true });

  gitIn(baseDir, ["init", "--bare", "-b", "master", remoteDir]);
  gitIn(baseDir, ["clone", remoteDir, seedDir]);
  fs.mkdirSync(path.join(seedDir, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(seedDir, "app.txt"), "v1\n", "utf8");
  fs.writeFileSync(path.join(seedDir, "package-lock.json"), '{"lockfileVersion":3}\n', "utf8");
  fs.writeFileSync(path.join(seedDir, "package.json"), JSON.stringify({ name: "hamiji-sta", scripts: { build: "true" } }), "utf8");
  fs.writeFileSync(
    path.join(seedDir, "scripts/service.mjs"),
    `import fs from "node:fs"; fs.appendFileSync(${JSON.stringify(callLogPath)}, JSON.stringify({ cmd: "service.mjs", args: process.argv.slice(2) }) + "\\n");`,
    "utf8"
  );
  gitIn(seedDir, ["add", "."]);
  gitIn(seedDir, ["commit", "-m", "init"]);
  gitIn(seedDir, ["push", "-u", "origin", "master"]);
  gitIn(baseDir, ["clone", remoteDir, workDir]);

  const nodeBin = process.execPath;
  writeExecutable(
    path.join(binDir, "launchctl"),
    `#!${nodeBin}
const fs = require("node:fs");
const args = process.argv.slice(2);
const loadedMarker = ${JSON.stringify(path.join(baseDir, "service.loaded"))};
fs.appendFileSync(${JSON.stringify(callLogPath)}, JSON.stringify({ cmd: "launchctl", args }) + "\\n");
if (args[0] === "print") {
  if (process.env.TEST_PRINT_FAIL === "1") process.exit(1);
  if (fs.existsSync(loadedMarker)) { console.log("state = running\\n\\tpid = 2001"); process.exit(0); }
  process.exit(113);
}
if (args[0] === "bootstrap") {
  const failMarker = ${JSON.stringify(path.join(baseDir, "bootstrap.failed-once"))};
  if (process.env.TEST_BOOTSTRAP_FAIL_ONCE === "1" && !fs.existsSync(failMarker)) { fs.writeFileSync(failMarker, "1"); process.exit(5); }
  fs.writeFileSync(loadedMarker, "1");
  process.exit(0);
}
if (args[0] === "bootout") {
  if (process.env.TEST_BOOTOUT_FAIL === "1") process.exit(1);
  fs.rmSync(loadedMarker, { force: true });
  process.exit(0);
}
process.exit(0);
`
  );
  writeExecutable(
    path.join(binDir, "npm"),
    `#!${nodeBin}
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(callLogPath)}, JSON.stringify({ cmd: "npm", args: process.argv.slice(2) }) + "\\n");
if (process.env.TEST_NPM_BUILD_FAIL === "1" && process.argv[2] === "run" && process.argv[3] === "build") {
  console.error("simulated build failure");
  process.exit(1);
}
process.exit(0);
`
  );

  return { baseDir, workDir, seedDir, binDir, launchAgentsDir, callLogPath };
}

function readCalls(callLogPath: string): Array<{ cmd: string; args: string[] }> {
  if (!fs.existsSync(callLogPath)) return [];
  return fs.readFileSync(callLogPath, "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l) as { cmd: string; args: string[] });
}

function runScript(
  scriptPath: string,
  sb: SandboxRepo,
  args: string[],
  extraEnv?: Record<string, string>
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--no-warnings", scriptPath, ...args], {
      cwd: sb.workDir,
      env: cleanGitEnv({
        PATH: `${sb.binDir}${path.delimiter}${process.env.PATH || ""}`,
        HAJIMI_ROOT: sb.workDir,
        HAJIMI_LAUNCH_AGENTS_DIR: sb.launchAgentsDir,
        HAJIMI_SERVICE_LABEL: "com.hamiji.sta.test",
        MITOK_SKIP_POST_UPDATE: "1",
        ...extraEnv,
      }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    activeChildren.add(child);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += String(d); });
    child.stderr.on("data", (d) => { stderr += String(d); });
    child.on("error", (err) => { activeChildren.delete(child); reject(err); });
    child.on("close", (status) => { activeChildren.delete(child); resolve({ status, stdout, stderr }); });
  });
}

describe("lean scripts/update.mjs & scripts/service.mjs", () => {
  it("refuses dirty worktree, pulls ff-only cleanly, runs npm ci on lock change, builds, and restarts owned service", async () => {
    const sb = createSandbox();
    fs.writeFileSync(path.join(sb.workDir, "app.txt"), "dirty\n", "utf8");
    const dirtyRes = await runScript(UPDATE_SCRIPT, sb, []);
    expect(dirtyRes.status).toBe(1);
    gitIn(sb.workDir, ["checkout", "--", "app.txt"]);

    // 远端更新代码与锁文件
    fs.writeFileSync(path.join(sb.seedDir, "app.txt"), "v2\n", "utf8");
    fs.writeFileSync(path.join(sb.seedDir, "package-lock.json"), '{"lockfileVersion":3,"v":2}\n', "utf8");
    gitIn(sb.seedDir, ["add", "."]);
    gitIn(sb.seedDir, ["commit", "-m", "v2"]);
    gitIn(sb.seedDir, ["push", "origin", "master"]);

    const plistPath = path.join(sb.launchAgentsDir, "com.hamiji.sta.test.plist");
    fs.writeFileSync(plistPath, `<plist><dict><key>WorkingDirectory</key><string>${sb.workDir}</string></dict></plist>`, "utf8");

    const okRes = await runScript(UPDATE_SCRIPT, sb, []);
    expect(okRes.status).toBe(0);
    expect(fs.readFileSync(path.join(sb.workDir, "app.txt"), "utf8")).toBe("v2\n");
    const calls = readCalls(sb.callLogPath);
    expect(calls.some((c) => c.cmd === "npm" && c.args[0] === "ci")).toBe(true);
    expect(calls.some((c) => c.cmd === "npm" && c.args[0] === "run" && c.args[1] === "build")).toBe(true);
    if (process.platform === "darwin") {
      expect(calls.some((c) => c.cmd === "service.mjs" && c.args[0] === "restart")).toBe(true);
    }

    // 已最新时直接跳过
    const noopRes = await runScript(UPDATE_SCRIPT, sb, []);
    expect(noopRes.status).toBe(0);
    expect(noopRes.stdout).toContain("已是最新");
  }, 20_000);

  it("supports background --silent --no-restart --json mode: skips dirty/up-to-date and signals needsRestart without self-restarting", async () => {
    const sb = createSandbox();
    const plistPath = path.join(sb.launchAgentsDir, "com.hamiji.sta.test.plist");
    fs.writeFileSync(plistPath, `<plist><dict><key>WorkingDirectory</key><string>${sb.workDir}</string></dict></plist>`, "utf8");

    // 脏工作区在后台静默模式温和跳过（exit 0，不污染开发改动）
    fs.writeFileSync(path.join(sb.workDir, "app.txt"), "local-wip\n", "utf8");
    const dirtySilent = await runScript(UPDATE_SCRIPT, sb, ["--silent", "--no-restart", "--json"]);
    expect(dirtySilent.status).toBe(0);
    expect(JSON.parse(dirtySilent.stdout.trim())).toMatchObject({ ok: true, updated: false, skipped: "dirty" });
    gitIn(sb.workDir, ["checkout", "--", "app.txt"]);

    // 已最新时不触发 npm ci / build / service.mjs
    const upToDate = await runScript(UPDATE_SCRIPT, sb, ["--silent", "--no-restart", "--json"]);
    expect(upToDate.status).toBe(0);
    expect(JSON.parse(upToDate.stdout.trim())).toMatchObject({ ok: true, updated: false, skipped: "up-to-date" });
    expect(readCalls(sb.callLogPath)).toHaveLength(0);

    // 远端推送新提交后静默拉取并构建，返回 needsRestart 但不直接自杀重启
    fs.writeFileSync(path.join(sb.seedDir, "app.txt"), "v3\n", "utf8");
    gitIn(sb.seedDir, ["add", "."]);
    gitIn(sb.seedDir, ["commit", "-m", "v3"]);
    gitIn(sb.seedDir, ["push", "origin", "master"]);

    const autoRes = await runScript(UPDATE_SCRIPT, sb, ["--silent", "--no-restart", "--json"]);
    expect(autoRes.status).toBe(0);
    const parsed = JSON.parse(autoRes.stdout.trim()) as { ok: boolean; updated: boolean; needsRestart: boolean };
    expect(parsed.ok).toBe(true);
    expect(parsed.updated).toBe(true);
    expect(parsed.needsRestart).toBe(process.platform === "darwin");
    expect(fs.readFileSync(path.join(sb.workDir, "app.txt"), "utf8")).toBe("v3\n");

    const calls = readCalls(sb.callLogPath);
    expect(calls.some((c) => c.cmd === "npm" && c.args[0] === "ci")).toBe(false);
    expect(calls.some((c) => c.cmd === "npm" && c.args[0] === "run" && c.args[1] === "build")).toBe(true);
    expect(calls.some((c) => c.cmd === "service.mjs")).toBe(false);
  }, 20_000);

  it("invokes optional MITOK_POST_UPDATE_HOOK asynchronously when new commits are pulled", async () => {
    const sb = createSandbox();
    const hookMarker = path.join(sb.baseDir, "post-update.txt");
    const hookScript = path.join(sb.baseDir, "post-update.sh");
    writeExecutable(hookScript, `#!/bin/sh\nprintf '%s|%s' "$1" "$MITOK_UPDATE_REASON" > ${JSON.stringify(hookMarker)}\n`);

    // 无新提交时不触发钩子
    const noopRes = await runScript(UPDATE_SCRIPT, sb, ["--silent", "--no-restart", "--json"], {
      MITOK_SKIP_POST_UPDATE: "0",
      MITOK_POST_UPDATE_HOOK: hookScript,
    });
    expect(noopRes.status).toBe(0);
    expect(fs.existsSync(hookMarker)).toBe(false);

    // 远端推送新提交后触发异步钩子
    fs.writeFileSync(path.join(sb.seedDir, "app.txt"), "v4\n", "utf8");
    gitIn(sb.seedDir, ["add", "."]);
    gitIn(sb.seedDir, ["commit", "-m", "v4"]);
    gitIn(sb.seedDir, ["push", "origin", "master"]);

    const updRes = await runScript(UPDATE_SCRIPT, sb, ["--silent", "--no-restart", "--json"], {
      MITOK_SKIP_POST_UPDATE: "0",
      MITOK_POST_UPDATE_HOOK: hookScript,
    });
    expect(updRes.status).toBe(0);
    expect(JSON.parse(updRes.stdout.trim())).toMatchObject({ ok: true, updated: true, postUpdateTriggered: true });
    for (let i = 0; i < 30 && !fs.existsSync(hookMarker); i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(fs.readFileSync(hookMarker, "utf8")).toBe(`${sb.workDir}|git-pull`);
  }, 20_000);

  it("detects stale build after external git pull --ff-only and catches up npm ci, build, and post-update hook", async () => {
    const sb = createSandbox();
    const hookMarker = path.join(sb.baseDir, "catchup-hook.txt");
    const hookScript = path.join(sb.baseDir, "catchup-post-update.sh");
    writeExecutable(hookScript, `#!/bin/sh\nprintf '%s|%s' "$1" "$MITOK_UPDATE_REASON" > ${JSON.stringify(hookMarker)}\n`);

    // 首次正常经 update.mjs 更新 v2，落盘 .git/mitok-last-build-head
    fs.writeFileSync(path.join(sb.seedDir, "app.txt"), "v2\n", "utf8");
    gitIn(sb.seedDir, ["add", "."]);
    gitIn(sb.seedDir, ["commit", "-m", "v2"]);
    gitIn(sb.seedDir, ["push", "origin", "master"]);
    expect((await runScript(UPDATE_SCRIPT, sb, ["--silent", "--no-restart", "--json"])).status).toBe(0);
    fs.rmSync(sb.callLogPath, { force: true });

    // 模拟外部终端直接 git pull --ff-only 拉入 v3（含锁文件改动）但未执行 build
    fs.writeFileSync(path.join(sb.seedDir, "app.txt"), "v3-external\n", "utf8");
    fs.writeFileSync(path.join(sb.seedDir, "package-lock.json"), '{"lockfileVersion":3,"v":3}\n', "utf8");
    gitIn(sb.seedDir, ["add", "."]);
    gitIn(sb.seedDir, ["commit", "-m", "v3 external"]);
    gitIn(sb.seedDir, ["push", "origin", "master"]);
    gitIn(sb.workDir, ["pull", "--ff-only"]);

    // behindCount 虽为 0，update.mjs 仍应识别陈旧构建并补跑 npm ci + build + 后置钩子
    const catchupRes = await runScript(UPDATE_SCRIPT, sb, ["--silent", "--no-restart", "--json"], {
      MITOK_SKIP_POST_UPDATE: "0",
      MITOK_POST_UPDATE_HOOK: hookScript,
    });
    expect(catchupRes.status).toBe(0);
    expect(JSON.parse(catchupRes.stdout.trim())).toMatchObject({
      ok: true,
      updated: true,
      reason: "build-catchup",
      postUpdateTriggered: true,
    });
    const calls = readCalls(sb.callLogPath);
    expect(calls.some((c) => c.cmd === "npm" && c.args[0] === "ci")).toBe(true);
    expect(calls.some((c) => c.cmd === "npm" && c.args[0] === "run" && c.args[1] === "build")).toBe(true);
    for (let i = 0; i < 30 && !fs.existsSync(hookMarker); i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(fs.readFileSync(hookMarker, "utf8")).toBe(`${sb.workDir}|build-catchup`);

    // 补齐后下一轮应恢复 up-to-date，不再重复构建
    fs.rmSync(sb.callLogPath, { force: true });
    const nextRes = await runScript(UPDATE_SCRIPT, sb, ["--silent", "--no-restart", "--json"]);
    expect(nextRes.status).toBe(0);
    expect(JSON.parse(nextRes.stdout.trim())).toMatchObject({ ok: true, updated: false, skipped: "up-to-date" });
    expect(readCalls(sb.callLogPath)).toHaveLength(0);
  }, 20_000);

  it("rolls back HEAD and re-runs npm ci when build fails after dependency update", async () => {
    const sb = createSandbox();
    const beforeHead = gitIn(sb.workDir, ["rev-parse", "HEAD"]);

    fs.writeFileSync(path.join(sb.seedDir, "app.txt"), "broken-v5\n", "utf8");
    fs.writeFileSync(path.join(sb.seedDir, "package-lock.json"), '{"lockfileVersion":3,"v":5}\n', "utf8");
    gitIn(sb.seedDir, ["add", "."]);
    gitIn(sb.seedDir, ["commit", "-m", "broken v5"]);
    gitIn(sb.seedDir, ["push", "origin", "master"]);

    const failRes = await runScript(UPDATE_SCRIPT, sb, ["--silent", "--no-restart", "--json"], {
      TEST_NPM_BUILD_FAIL: "1",
    });
    expect(failRes.status).toBe(1);
    expect(JSON.parse(failRes.stdout.trim())).toMatchObject({ ok: false, updated: false, rolledBack: true });
    expect(gitIn(sb.workDir, ["rev-parse", "HEAD"])).toBe(beforeHead);
    expect(fs.readFileSync(path.join(sb.workDir, "app.txt"), "utf8")).toBe("v1\n");
    const ciCalls = readCalls(sb.callLogPath).filter((c) => c.cmd === "npm" && c.args[0] === "ci");
    expect(ciCalls).toHaveLength(2);

    // 构建恢复正常后下一轮可正常拉取更新
    const recoverRes = await runScript(UPDATE_SCRIPT, sb, ["--silent", "--no-restart", "--json"]);
    expect(recoverRes.status).toBe(0);
    expect(JSON.parse(recoverRes.stdout.trim())).toMatchObject({ ok: true, updated: true });
    expect(fs.readFileSync(path.join(sb.workDir, "app.txt"), "utf8")).toBe("broken-v5\n");
  }, 20_000);

  it("detects main module entry accurately across spaces, non-ASCII paths, and symlinks", async () => {
    const mod = (await import(pathToFileURL(UPDATE_SCRIPT).href)) as {
      isMainModule: (metaUrl: string, argv1?: string) => boolean;
    };
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "hajimi update 中文-"));
    tempDirs.push(base);
    const realScript = path.join(base, "my script.mjs");
    const linkScript = path.join(base, "link-script.mjs");
    const otherScript = path.join(base, "other.mjs");
    fs.writeFileSync(realScript, "// stub\n", "utf8");
    fs.writeFileSync(otherScript, "// other\n", "utf8");
    fs.symlinkSync(realScript, linkScript);

    const metaUrl = pathToFileURL(realScript).href;
    expect(mod.isMainModule(metaUrl, realScript)).toBe(true);
    expect(mod.isMainModule(metaUrl, linkScript)).toBe(true);
    expect(mod.isMainModule(metaUrl, otherScript)).toBe(false);
    expect(mod.isMainModule(metaUrl, undefined)).toBe(false);
  });

  it.skipIf(process.platform !== "darwin")(
    "manages com.hamiji.sta plist: injects PATH/HOME, migrates legacy plist, recovers on bootstrap failure, and guards stop",
    async () => {
      const sb = createSandbox();
      const plistPath = path.join(sb.launchAgentsDir, "com.hamiji.sta.test.plist");
      const legacyXml = `<plist><dict><key>WorkingDirectory</key><string>${sb.workDir}</string><key>EnvironmentVariables</key><dict><key>NODE_OPTIONS</key><string>--max-old-space-size=2048</string><key>AGY_DATA_DIR</key><string>/custom/data</string><key>PATH</key><string>/custom/tools/bin:/usr/bin</string></dict></dict></plist>`;
      fs.writeFileSync(plistPath, legacyXml, { encoding: "utf8", mode: 0o600 });

      expect((await runScript(SERVICE_SCRIPT, sb, ["restart"], { PATH: `${sb.binDir}:/usr/bin:/bin` })).status).toBe(0);
      const xml = fs.readFileSync(plistPath, "utf8");
      expect(xml).toContain("<key>PATH</key>");
      expect(xml).toContain("<key>HOME</key>");
      expect(xml).toContain("<string>/custom/data</string>");
      expect(xml).toContain("--max-old-space-size=2048 --no-warnings");

      // bootstrap 失败回滚旧 plist
      fs.writeFileSync(plistPath, legacyXml, "utf8");
      expect((await runScript(SERVICE_SCRIPT, sb, ["install"], { TEST_BOOTSTRAP_FAIL_ONCE: "1" })).status).toBe(1);
      expect(fs.readFileSync(plistPath, "utf8")).toBe(legacyXml);

      // stop 失败绝不误删 plist，且显式退订开关写入 plist 并在后续无环境变量的 restart/重装中持续生效
      fs.rmSync(path.join(sb.baseDir, "bootstrap.failed-once"), { force: true });
      const fakeHome = path.join(sb.baseDir, "home");
      fs.mkdirSync(path.join(fakeHome, ".gemini"), { recursive: true });
      const bridgeMarker = path.join(sb.baseDir, "bridge-called.txt");
      const compactMarker = path.join(sb.baseDir, "compact-called.txt");
      fs.writeFileSync(
        path.join(sb.workDir, "scripts/statusline-bridge.mjs"),
        `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(bridgeMarker)}, "called");`,
        "utf8"
      );
      fs.writeFileSync(
        path.join(sb.workDir, "scripts/compact-reminder-hook.mjs"),
        `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(compactMarker)}, "called");`,
        "utf8"
      );
      expect(
        (
          await runScript(SERVICE_SCRIPT, sb, ["install"], {
            HOME: fakeHome,
            AGY_SKIP_STATUSLINE_INSTALL: "1",
            AGY_SKIP_COMPACT_HOOK: "1",
            MITOK_DISABLE_QUOTA_POLL: "1",
          })
        ).status
      ).toBe(0);
      expect(fs.existsSync(bridgeMarker)).toBe(false);
      expect(fs.existsSync(compactMarker)).toBe(false);
      const optOutXml = fs.readFileSync(plistPath, "utf8");
      expect(optOutXml).toMatch(/<key>AGY_SKIP_STATUSLINE_INSTALL<\/key>\s*<string>1<\/string>/);
      expect(optOutXml).toMatch(/<key>AGY_SKIP_COMPACT_HOOK<\/key>\s*<string>1<\/string>/);
      expect(optOutXml).toMatch(/<key>MITOK_DISABLE_QUOTA_POLL<\/key>\s*<string>1<\/string>/);
      // 新 shell 不再显式传环境变量时，restart 与重装仍延续 plist 中的退订开关
      expect((await runScript(SERVICE_SCRIPT, sb, ["restart"], { HOME: fakeHome })).status).toBe(0);
      expect(fs.existsSync(bridgeMarker)).toBe(false);
      expect(fs.existsSync(compactMarker)).toBe(false);
      expect((await runScript(SERVICE_SCRIPT, sb, ["install"], { HOME: fakeHome })).status).toBe(0);
      expect(fs.existsSync(bridgeMarker)).toBe(false);
      expect(fs.existsSync(compactMarker)).toBe(false);
      expect((await runScript(SERVICE_SCRIPT, sb, ["stop"], { TEST_BOOTOUT_FAIL: "1" })).status).toBe(1);
      expect(fs.existsSync(plistPath)).toBe(true);
      expect((await runScript(SERVICE_SCRIPT, sb, ["stop"])).status).toBe(0);
      expect(fs.existsSync(plistPath)).toBe(false);
      // 未退订时，restart 同样自动自愈 statusline-bridge 与 compact-reminder-hook
      expect((await runScript(SERVICE_SCRIPT, sb, ["install"], { HOME: fakeHome, AGY_SKIP_COMPACT_HOOK: "1" })).status).toBe(0);
      fs.rmSync(bridgeMarker, { force: true });
      expect((await runScript(SERVICE_SCRIPT, sb, ["restart"], { HOME: fakeHome })).status).toBe(0);
      expect(fs.existsSync(bridgeMarker)).toBe(true);
      expect((await runScript(SERVICE_SCRIPT, sb, ["stop"], { HOME: fakeHome })).status).toBe(0);
      // 纯 T3 Code 机器（无 ~/.gemini）安装常驻时也应自动触发 400K Hook 注册
      const t3OnlyHome = path.join(sb.baseDir, "t3-only-home");
      fs.mkdirSync(path.join(t3OnlyHome, ".t3", "userdata", "providers", "antigravity"), { recursive: true });
      expect((await runScript(SERVICE_SCRIPT, sb, ["install"], { HOME: t3OnlyHome, AGY_SKIP_STATUSLINE_INSTALL: "1" })).status).toBe(0);
      expect(fs.existsSync(compactMarker)).toBe(true);
      expect((await runScript(SERVICE_SCRIPT, sb, ["stop"], { HOME: t3OnlyHome })).status).toBe(0);
    },
    20_000
  );
});
