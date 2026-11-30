/**
 * Input: Node 22 内置 child_process/crypto/fs/os/path/readline/url 模块、deploy/remote-board 模板目录与用户交互输入。
 * Output: 提供 GCP Cloud Run 与自有 VPS（Docker Compose）双路径自托管引导、打包部署、本机定时推送安装及 macOS 一键生成苹果签名 iOS 浮窗快捷指令 CLI。
 * Pos: 项目内置远程手机看板一键引导与部署入口脚本（scripts/remote-setup.mjs，挂载为 npm run remote:*）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const TEMPLATE_DIR = path.join(REPO_ROOT, "deploy", "remote-board");
const CONFIG_DIR = path.join(os.homedir(), ".config", "mitok");
const DEPLOY_ENV_PATH = path.join(CONFIG_DIR, "remote-deploy.env");
const PUSHER_ENV_PATH = path.join(CONFIG_DIR, "remote-pusher.env");
const POST_UPDATE_HOOK_PATH = path.join(CONFIG_DIR, "post-update.sh");
const BUNDLE_ROOT = path.join(os.homedir(), ".mitok-remote-bundle");
const LAUNCHD_LABEL = process.env.MITOK_PUSHER_LABEL || "com.mitok.remote-pusher";
const PLIST_PATH = path.join(os.homedir(), "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);

export function loadEnv(filePath) {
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

function writeSecretEnv(filePath, entries) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const lines = Object.entries(entries)
    .filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== "")
    .map(([k, v]) => `${k}=${String(v).trim()}`);
  fs.writeFileSync(filePath, `${lines.join("\n")}\n`, { mode: 0o600 });
  fs.chmodSync(filePath, 0o600);
}

const SECRET_FLAG_RE = /^--(set-env-vars|update-env-vars|env-vars-file|token|password|secret)$/i;
const SECRET_FLAG_EQ_RE = /^(--(?:set-env-vars|update-env-vars|env-vars-file|token|password|secret)=).*/i;

function redactCliArgs(args) {
  const out = [];
  let maskNext = false;
  for (const a of args) {
    const s = String(a);
    if (maskNext) {
      out.push("<redacted>");
      maskNext = false;
    } else if (SECRET_FLAG_EQ_RE.test(s)) {
      out.push(s.replace(SECRET_FLAG_EQ_RE, "$1<redacted>"));
    } else if (SECRET_FLAG_RE.test(s)) {
      out.push(s);
      maskNext = true;
    } else if (/(?:VIEW_PASSWORD|PUSH_TOKEN|COOKIE_SECRET)=/.test(s)) {
      out.push("<redacted>");
    } else {
      out.push(s);
    }
  }
  return out;
}

export function formatGcloudEnvVarsYaml(entries) {
  return `${Object.entries(entries)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => `${k}: ${JSON.stringify(String(v))}`)
    .join("\n")}\n`;
}

export function shellSingleQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

export function parseVpsSshTarget(sshTarget) {
  const trimmed = String(sshTarget || "").trim();
  const colon = trimmed.indexOf(":");
  if (colon <= 0) {
    throw new Error(`VPS_SSH_TARGET 格式应为 user@host:/opt/mitok-board，当前值：${trimmed}`);
  }
  const hostSpec = trimmed.slice(0, colon).trim();
  const remoteDir = trimmed.slice(colon + 1).trim();
  if (!hostSpec || hostSpec.startsWith("-")) {
    throw new Error(`无效的 SSH 主机目标（禁止以 - 开头）：${hostSpec}`);
  }
  if (!remoteDir) {
    throw new Error(`VPS_SSH_TARGET 缺少远程目录：${trimmed}`);
  }
  return { hostSpec, remoteDir };
}

function runInherited(cmd, args, cwd = REPO_ROOT) {
  const res = spawnSync(cmd, args, { cwd, stdio: "inherit" });
  if (res.status !== 0) {
    throw new Error(`命令执行失败：${cmd} ${redactCliArgs(args).join(" ")} (exit=${res.status ?? "null"})`);
  }
}

function hasBin(bin) {
  const res = spawnSync("which", [bin], { stdio: "ignore" });
  return res.status === 0;
}

function copyDirClean(srcDir, dstDir) {
  fs.rmSync(dstDir, { recursive: true, force: true });
  fs.mkdirSync(dstDir, { recursive: true });
  fs.cpSync(srcDir, dstDir, { recursive: true });
}

function buildAndStageBundle(mode, extraServerEnv = null) {
  console.log("\n[1/3] 构建最新 MiTok 前端静态产物 (dist/)...");
  runInherited("npm", ["run", "build"], REPO_ROOT);

  const stageDir = path.join(BUNDLE_ROOT, mode);
  fs.mkdirSync(stageDir, { recursive: true });
  for (const name of ["server.mjs", "peerMerge.mjs", "peerStore.mjs", "login.html", "sw.js", "Dockerfile", "docker-compose.yml", "Caddyfile.example"]) {
    const src = path.join(TEMPLATE_DIR, name);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(stageDir, name));
  }
  copyDirClean(path.join(REPO_ROOT, "dist"), path.join(stageDir, "dist"));

  if (extraServerEnv) {
    writeSecretEnv(path.join(stageDir, ".env.remote"), extraServerEnv);
  }
  console.log(`[2/3] 已生成仓库外脱敏部署包：${stageDir}`);
  return stageDir;
}

function deployGcpFromConfig(cfg) {
  if (!hasBin("gcloud")) {
    throw new Error("未检测到 gcloud CLI，请先安装 Google Cloud SDK 并执行 gcloud auth login。");
  }
  const project = cfg.GCP_PROJECT;
  const region = cfg.GCP_REGION || "us-central1";
  const service = cfg.GCP_SERVICE || "mitok-board";
  const bucket = cfg.GCS_BUCKET;
  if (!project || !bucket || !cfg.VIEW_PASSWORD || !cfg.PUSH_TOKEN || !cfg.COOKIE_SECRET) {
    throw new Error(`缺少 GCP 部署配置，请先运行 npm run remote:setup（配置路径：${DEPLOY_ENV_PATH}）`);
  }

  const stageDir = buildAndStageBundle("cloudrun");
  console.log(`\n[3/3] 正在部署至 GCP Cloud Run (${project} / ${region} / ${service})...`);
  const envTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-gcp-env-"));
  fs.chmodSync(envTmpDir, 0o700);
  const envFile = path.join(envTmpDir, "env.yaml");
  const envYaml = formatGcloudEnvVarsYaml({
    VIEW_PASSWORD: cfg.VIEW_PASSWORD,
    PUSH_TOKEN: cfg.PUSH_TOKEN,
    COOKIE_SECRET: cfg.COOKIE_SECRET,
    GCS_BUCKET: bucket,
    GCS_OBJECT: cfg.GCS_OBJECT || "snapshot-full.json.gz",
  });
  try {
    fs.writeFileSync(envFile, envYaml, { encoding: "utf8", mode: 0o600 });
    fs.chmodSync(envFile, 0o600);
    runInherited("gcloud", [
      "run", "deploy", service,
      "--source", stageDir,
      "--region", region,
      "--project", project,
      "--allow-unauthenticated",
      "--min-instances=0",
      "--max-instances=2",
      "--memory=512Mi",
      `--env-vars-file=${envFile}`,
    ]);
  } finally {
    fs.rmSync(envTmpDir, { recursive: true, force: true });
  }

  const url = execFileSync(
    "gcloud",
    ["run", "services", "describe", service, `--region=${region}`, `--project=${project}`, "--format=value(status.url)"],
    { encoding: "utf8" }
  ).trim();

  if (url) {
    writeSecretEnv(PUSHER_ENV_PATH, {
      REMOTE_URL: url,
      PUSH_TOKEN: cfg.PUSH_TOKEN,
      LOCAL_BASE: cfg.LOCAL_BASE || "http://127.0.0.1:4318",
      POLL_MS: cfg.POLL_MS || "60000",
    });
    console.log(`\n部署完成，远程看板地址：${url}`);
    console.log(`已自动写入本机推送配置（chmod 600）：${PUSHER_ENV_PATH}`);
  }
  return url;
}

function packOrPushVps(cfg) {
  if (!cfg.VIEW_PASSWORD || !cfg.PUSH_TOKEN || !cfg.COOKIE_SECRET) {
    throw new Error(`缺少 VPS 部署密钥配置，请先运行 npm run remote:setup（配置路径：${DEPLOY_ENV_PATH}）`);
  }
  const stageDir = buildAndStageBundle("vps", {
    VIEW_PASSWORD: cfg.VIEW_PASSWORD,
    PUSH_TOKEN: cfg.PUSH_TOKEN,
    COOKIE_SECRET: cfg.COOKIE_SECRET,
    BIND_HOST: cfg.VPS_BIND_HOST || "127.0.0.1",
    BIND_PORT: cfg.VPS_BIND_PORT || "8080",
  });

  const sshTarget = (cfg.VPS_SSH_TARGET || "").trim();
  if (sshTarget) {
    const { hostSpec, remoteDir } = parseVpsSshTarget(sshTarget);
    const quotedRemoteDir = shellSingleQuote(remoteDir);
    console.log(`\n[3/3] 正在通过 rsync 推送至 VPS (${sshTarget}) 并拉起容器...`);
    runInherited("ssh", [hostSpec, `mkdir -p ${quotedRemoteDir}`]);
    runInherited("rsync", ["-az", "--delete", "--exclude=data/", `${stageDir}/`, `${sshTarget.replace(/\/+$/, "")}/`]);
    runInherited("ssh", [hostSpec, `cd ${quotedRemoteDir} && docker compose up -d --build`]);
    console.log("\nVPS 远程看板容器已更新并启动。");
  } else {
    console.log("\n[3/3] 未配置 VPS_SSH_TARGET，请手动同步并启动：");
    console.log(`  rsync -az --exclude=data/ "${stageDir}/" user@your-vps:/opt/mitok-board/`);
    console.log("  ssh user@your-vps 'cd /opt/mitok-board && docker compose up -d --build'");
    console.log("  HTTPS 反代参考包内 Caddyfile.example（推荐配合 Caddy 自动签发证书）。");
  }
  return stageDir;
}

export function buildPusherPlistXml({ label, execPath, pushScript, homeDir, envPath, outLog, errLog }) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapePlistXml(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapePlistXml(execPath)}</string>
    <string>${escapePlistXml(pushScript)}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>${escapePlistXml(homeDir)}</string>
    <key>MITOK_REMOTE_ENV</key>
    <string>${escapePlistXml(envPath)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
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

async function installPusherService() {
  if (!fs.existsSync(PUSHER_ENV_PATH)) {
    throw new Error(`未找到推送配置：${PUSHER_ENV_PATH}，请先运行 npm run remote:setup`);
  }
  const pushScript = path.join(REPO_ROOT, "scripts", "remote-push.mjs");
  const logDir = path.join(CONFIG_DIR, "logs");
  fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });

  if (process.platform !== "darwin") {
    console.log("\n当前非 macOS 环境，可使用 systemd 或 cron 运行本机推送：");
    console.log(`  ${process.execPath} ${pushScript}`);
    console.log(`  # 或单次 cron: * * * * * ${process.execPath} ${pushScript} --once`);
    return;
  }

  const outLog = path.join(logDir, "remote-pusher.out.log");
  const errLog = path.join(logDir, "remote-pusher.err.log");
  const plist = buildPusherPlistXml({
    label: LAUNCHD_LABEL,
    execPath: process.execPath,
    pushScript,
    homeDir: os.homedir(),
    envPath: PUSHER_ENV_PATH,
    outLog,
    errLog,
  });
  fs.mkdirSync(path.dirname(PLIST_PATH), { recursive: true });
  fs.writeFileSync(PLIST_PATH, plist, "utf8");
  const uid = process.getuid();
  await bootoutAndWait(`gui/${uid}/${LAUNCHD_LABEL}`);
  runInherited("launchctl", ["bootstrap", `gui/${uid}`, PLIST_PATH]);
  console.log(`\n已安装并启动 macOS 定时推送守护进程：${LAUNCHD_LABEL}`);
  console.log(`日志路径：${outLog}`);
}

function uninstallPusherService() {
  if (process.platform === "darwin") {
    const uid = process.getuid();
    spawnSync("launchctl", ["bootout", `gui/${uid}/${LAUNCHD_LABEL}`], { stdio: "ignore" });
    if (fs.existsSync(PLIST_PATH)) fs.unlinkSync(PLIST_PATH);
    console.log(`已停止并卸载推送守护进程：${LAUNCHD_LABEL}`);
  } else {
    console.log("请从你的 systemd / cron 中移除 scripts/remote-push.mjs 条目。");
  }
}

/** 安装仓库外后置自动发版钩子（仅当 dist 指纹变化时才自动触发远程看板重部署，平时零消耗）。 */
function installAutoDeployHook(cfg) {
  const mode = cfg.REMOTE_MODE === "vps" ? "vps" : "gcp";
  const subcmd = mode === "vps" ? "pack-vps" : "deploy-gcp";
  const pathDirs = [
    path.dirname(process.execPath),
    hasBin("gcloud") ? path.dirname(execFileSync("which", ["gcloud"], { encoding: "utf8" }).trim()) : "",
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ].filter(Boolean);
  const uniquePath = [...new Set(pathDirs)].join(":");
  const logDir = path.join(CONFIG_DIR, "logs");
  const stampFile = path.join(CONFIG_DIR, "last-remote-dist.sha1");
  fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });

  const script = `#!/bin/sh
set -eu
export PATH=${shellSingleQuote(uniquePath)}:"\${PATH:-}"
REPO_ROOT=${shellSingleQuote(REPO_ROOT)}
[ "\${1:-$REPO_ROOT}" = "$REPO_ROOT" ] || exit 0
DIST_DIR="$REPO_ROOT/dist"
[ -d "$DIST_DIR" ] || exit 0

STAMP_FILE=${shellSingleQuote(stampFile)}
LOG_FILE=${shellSingleQuote(path.join(logDir, "post-update.log"))}
LOCK_DIR="\${TMPDIR:-/tmp}/mitok-remote-autodeploy.lock"

CURRENT_SHA="$(find "$DIST_DIR" -type f -print0 | LC_ALL=C sort -z | xargs -0 shasum | shasum | awk '{print $1}')"
PREV_SHA=""
[ -f "$STAMP_FILE" ] && PREV_SHA="$(cat "$STAMP_FILE" 2>/dev/null || true)"
[ "$CURRENT_SHA" = "$PREV_SHA" ] && exit 0

acquire_lock() {
  if mkdir "$LOCK_DIR" 2>/dev/null; then
    printf '%s\\n' "$$" > "$LOCK_DIR/pid"
    return 0
  fi
  old_pid=""
  [ -f "$LOCK_DIR/pid" ] && old_pid="$(cat "$LOCK_DIR/pid" 2>/dev/null || true)"
  stale=0
  if [ -n "$old_pid" ] && ! kill -0 "$old_pid" 2>/dev/null; then
    stale=1
  elif [ -n "$(find "$LOCK_DIR" -maxdepth 0 -mmin +20 2>/dev/null || true)" ]; then
    stale=1
  fi
  if [ "$stale" -eq 1 ]; then
    rm -rf "$LOCK_DIR" 2>/dev/null || true
    if mkdir "$LOCK_DIR" 2>/dev/null; then
      printf '%s\\n' "$$" > "$LOCK_DIR/pid"
      return 0
    fi
  fi
  return 1
}

acquire_lock || exit 0
trap 'rm -rf "$LOCK_DIR" 2>/dev/null || true' EXIT

{
  echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] dist changed ($PREV_SHA -> $CURRENT_SHA, reason=\${MITOK_UPDATE_REASON:-manual}), running ${subcmd}"
  cd "$REPO_ROOT"
  ${shellSingleQuote(process.execPath)} "$REPO_ROOT/scripts/remote-setup.mjs" ${shellSingleQuote(subcmd)}
  printf '%s\\n' "$CURRENT_SHA" > "$STAMP_FILE"
  echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] remote auto-deploy succeeded"
} >> "$LOG_FILE" 2>&1
`;

  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(POST_UPDATE_HOOK_PATH, script, { mode: 0o700 });
  fs.chmodSync(POST_UPDATE_HOOK_PATH, 0o700);
  console.log(`\n已安装远程看板自动同步发版钩子（chmod 700）：${POST_UPDATE_HOOK_PATH}`);
  console.log(`后续本机自动更新且前端 dist 变动时将自动执行 ${subcmd}，日志位于：${path.join(logDir, "post-update.log")}`);
}

function uninstallAutoDeployHook() {
  if (fs.existsSync(POST_UPDATE_HOOK_PATH)) {
    fs.unlinkSync(POST_UPDATE_HOOK_PATH);
    console.log(`已移除远程自动发版钩子：${POST_UPDATE_HOOK_PATH}`);
  } else {
    console.log("当前未安装远程自动发版钩子。");
  }
}

async function interactiveSetup() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const prev = loadEnv(DEPLOY_ENV_PATH);
  const ask = async (label, fallback = "") => {
    const suffix = fallback ? ` [默认: ${fallback}]` : "";
    const ans = (await rl.question(`${label}${suffix}: `)).trim();
    return ans || fallback;
  };

  try {
    console.log("=== MiTok 自托管手机远程看板引导（纯个人环境，密钥仅存仓库外 chmod 600）===\n");
    console.log("  1) GCP Cloud Run（min-instances=0 按需唤醒，GCS 持久化）");
    console.log("  2) 自有 VPS（Docker Compose + 本地磁盘持久化 + Caddy HTTPS）\n");
    const choice = await ask("请选择部署方式 (1 或 2)", prev.REMOTE_MODE === "vps" ? "2" : "1");
    const mode = choice === "2" ? "vps" : "gcp";

    const viewPassword = await ask("设置远程访问口令 VIEW_PASSWORD（留空自动生成强口令）", prev.VIEW_PASSWORD || "");
    const finalPassword = viewPassword || crypto.randomBytes(12).toString("base64url");
    const pushToken = prev.PUSH_TOKEN || crypto.randomBytes(24).toString("hex");
    const cookieSecret = prev.COOKIE_SECRET || crypto.randomBytes(32).toString("hex");

    if (mode === "gcp") {
      const gcpProject = await ask("GCP 项目 ID", prev.GCP_PROJECT || "");
      const gcpRegion = await ask("GCP 区域", prev.GCP_REGION || "us-central1");
      const gcpService = await ask("Cloud Run 服务名", prev.GCP_SERVICE || "mitok-board");
      const gcsBucket = await ask("GCS 存储桶名（不含 gs://）", prev.GCS_BUCKET || "");

      const cfg = {
        ...prev,
        REMOTE_MODE: "gcp",
        GCP_PROJECT: gcpProject,
        GCP_REGION: gcpRegion,
        GCP_SERVICE: gcpService,
        GCS_BUCKET: gcsBucket,
        GCS_OBJECT: prev.GCS_OBJECT || "snapshot-full.json.gz",
        VIEW_PASSWORD: finalPassword,
        PUSH_TOKEN: pushToken,
        COOKIE_SECRET: cookieSecret,
      };
      writeSecretEnv(DEPLOY_ENV_PATH, cfg);
      console.log(`\n配置已安全保存至：${DEPLOY_ENV_PATH}`);
      console.log(`你的访问口令（请妥善保管）：${finalPassword}`);

      const deployNow = (await ask("是否立即执行构建并部署到 Cloud Run？(y/N)", "y")).toLowerCase();
      if (deployNow === "y" || deployNow === "yes") {
        deployGcpFromConfig(cfg);
      }
    } else {
      const remoteUrl = (await ask("VPS 公网访问域名（如 https://mitok.example.com）", prev.REMOTE_URL || "")).replace(/\/+$/, "");
      const sshTarget = await ask("可选：自动推送的 SSH 目标（如 root@1.2.3.4:/opt/mitok-board，留空仅本地打包）", prev.VPS_SSH_TARGET || "");
      const bindPort = await ask("VPS 容器映射本地端口", prev.VPS_BIND_PORT || "8080");

      const cfg = {
        ...prev,
        REMOTE_MODE: "vps",
        REMOTE_URL: remoteUrl,
        VPS_SSH_TARGET: sshTarget,
        VPS_BIND_HOST: prev.VPS_BIND_HOST || "127.0.0.1",
        VPS_BIND_PORT: bindPort,
        VIEW_PASSWORD: finalPassword,
        PUSH_TOKEN: pushToken,
        COOKIE_SECRET: cookieSecret,
      };
      writeSecretEnv(DEPLOY_ENV_PATH, cfg);
      if (remoteUrl) {
        writeSecretEnv(PUSHER_ENV_PATH, {
          REMOTE_URL: remoteUrl,
          PUSH_TOKEN: pushToken,
          LOCAL_BASE: prev.LOCAL_BASE || "http://127.0.0.1:4318",
          POLL_MS: prev.POLL_MS || "60000",
        });
      }
      console.log(`\n配置已安全保存至：${DEPLOY_ENV_PATH}`);
      console.log(`你的访问口令（请妥善保管）：${finalPassword}`);
      packOrPushVps(cfg);
    }

    if (fs.existsSync(PUSHER_ENV_PATH)) {
      const installNow = (await ask("\n是否立即执行一次同步验证并安装本机定时推送服务？(y/N)", "y")).toLowerCase();
      if (installNow === "y" || installNow === "yes") {
        runInherited(process.execPath, [path.join(REPO_ROOT, "scripts", "remote-push.mjs"), "--once"]);
        await installPusherService();
      }
      const autoDeploy = (await ask("是否开启「本机自动更新后自动同步发版远程看板」？(y/N)", "y")).toLowerCase();
      if (autoDeploy === "y" || autoDeploy === "yes") {
        installAutoDeployHook(loadEnv(DEPLOY_ENV_PATH));
      }
    }
  } finally {
    rl.close();
  }
}

function escapePlistXml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

/**
 * 职责：构造 iOS「显示网页（SFSafariViewController 浮窗）」单动作快捷指令 XML plist，关闭阅读器模式。
 * 参数：rawUrl — 用户个人远程看板 HTTPS/HTTP 地址。
 * 返回值：可直接经 plutil 转 binary1 并用 shortcuts sign 签名的 Apple PropertyList XML 字符串。
 */
export function buildIosShortcutPlistXml(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || "").trim());
  } catch {
    throw new Error(`无效的远程看板 URL：${rawUrl}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`仅支持 http/https 协议的看板地址，收到：${parsed.protocol}`);
  }
  const normalizedUrl = parsed.toString().replace(/\/+$/, "");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>WFWorkflowActions</key>
  <array>
    <dict>
      <key>WFWorkflowActionIdentifier</key>
      <string>is.workflow.actions.showwebpage</string>
      <key>WFWorkflowActionParameters</key>
      <dict>
        <key>WFURL</key>
        <string>${escapePlistXml(normalizedUrl)}</string>
        <key>WFEnterSafariReader</key>
        <false/>
      </dict>
    </dict>
  </array>
  <key>WFWorkflowClientVersion</key>
  <string>2605.0.5</string>
  <key>WFWorkflowHasOutputFallback</key>
  <false/>
  <key>WFWorkflowHasShortcutInputVariables</key>
  <false/>
  <key>WFWorkflowIcon</key>
  <dict>
    <key>WFWorkflowIconGlyphNumber</key>
    <integer>59771</integer>
    <key>WFWorkflowIconStartColor</key>
    <integer>463140863</integer>
  </dict>
  <key>WFWorkflowImportQuestions</key>
  <array/>
  <key>WFWorkflowInputContentItemClasses</key>
  <array/>
  <key>WFWorkflowMinimumClientVersion</key>
  <integer>900</integer>
  <key>WFWorkflowMinimumClientVersionString</key>
  <string>900</string>
  <key>WFWorkflowOutputContentItemClasses</key>
  <array/>
  <key>WFWorkflowTypes</key>
  <array/>
</dict>
</plist>
`;
}

function parseShortcutArgs(argv) {
  let url = "";
  let name = "MiTok看板";
  let outPath = "";
  for (let i = 0; i < argv.length; i += 1) {
    const cur = argv[i];
    if (cur === "--url" && argv[i + 1]) {
      url = argv[++i];
    } else if (cur === "--name" && argv[i + 1]) {
      name = argv[++i];
    } else if (cur === "--out" && argv[i + 1]) {
      outPath = argv[++i];
    } else if (!cur.startsWith("-") && !url) {
      url = cur;
    }
  }
  return { url: url.trim(), name: name.trim() || "MiTok看板", outPath: outPath.trim() };
}

/** 在 macOS 上生成并经苹果签名的 iOS 浮窗快捷指令（输出落在仓库外 ~/.config/mitok/，chmod 600）。 */
function generateIosShortcut(argv) {
  const opts = parseShortcutArgs(argv);
  const pusherEnv = loadEnv(PUSHER_ENV_PATH);
  const deployEnv = loadEnv(DEPLOY_ENV_PATH);
  const targetUrl = opts.url || pusherEnv.REMOTE_URL || deployEnv.REMOTE_URL || "";
  if (!targetUrl) {
    throw new Error(
      "未检测到远程看板地址：请传入 --url https://<你的看板域名>，或先运行 npm run remote:setup 完成远程部署。"
    );
  }
  const plistXml = buildIosShortcutPlistXml(targetUrl);
  const safeName = opts.name.replace(/[/\\:\0]/g, "_").replace(/\.shortcut$/i, "") || "MiTok看板";

  if (process.platform !== "darwin" || !hasBin("plutil") || !hasBin("shortcuts")) {
    console.log("当前环境不支持 macOS `plutil` / `shortcuts sign` 自动签名，可在 iPhone 上 20 秒手动创建：");
    console.log("  1. 打开「快捷指令」App -> 点右上角 + -> 搜索并添加「显示网页」（英文 Show Web Page，勿选「打开 URL」）。");
    console.log(`  2. 填入你的远程看板地址：${targetUrl}`);
    console.log(`  3. 展开动作关闭「进入阅读器视图」-> 命名为 ${safeName} -> 完成。`);
    console.log("  4. 绑定至「控制中心 / 轻点背面 / 操作按钮」即可在任意 App 上方秒弹浮窗（详见 docs/cloud-board.md）。");
    return "";
  }

  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  const finalOut = opts.outPath ? path.resolve(opts.outPath) : path.join(CONFIG_DIR, `${safeName}.shortcut`);
  fs.mkdirSync(path.dirname(finalOut), { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-shortcut-"));
  const rawPlist = path.join(tmpDir, "raw.plist");
  const unsignedFile = path.join(tmpDir, "unsigned.shortcut");
  try {
    fs.writeFileSync(rawPlist, plistXml, { encoding: "utf8", mode: 0o600 });
    runInherited("plutil", ["-convert", "binary1", rawPlist, "-o", unsignedFile]);
    runInherited("shortcuts", ["sign", "--mode", "anyone", "--input", unsignedFile, "--output", finalOut]);
    fs.chmodSync(finalOut, 0o600);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log(`\n已生成并签名 iPhone 浮窗快捷指令（chmod 600，未进入 Git）：${finalOut}`);
  console.log("导入与绑定提示：");
  console.log("  1. 在 Mac 上双击该文件点击「添加快捷指令」（同 Apple ID 自动 iCloud 同步到 iPhone），或 AirDrop 到 iPhone 添加。");
  console.log("  2. 先在 iPhone Safari 打开一次远程地址并输一次口令，即可共享 90 天免登 Cookie 与离线壳秒开缓存。");
  console.log("  3. 在 iPhone 绑定「控制中心 / 轻点背面 / 操作按钮」，详见 docs/cloud-board.md。");
  return finalOut;
}

const isMainEntry =
  typeof process.argv[1] === "string" && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMainEntry) {
  const subcmd = (process.argv[2] || "setup").trim().toLowerCase();
  try {
    if (subcmd === "setup") {
      await interactiveSetup();
    } else if (subcmd === "deploy-gcp") {
      deployGcpFromConfig(loadEnv(DEPLOY_ENV_PATH));
    } else if (subcmd === "pack-vps") {
      packOrPushVps(loadEnv(DEPLOY_ENV_PATH));
    } else if (subcmd === "push-install") {
      await installPusherService();
    } else if (subcmd === "push-uninstall") {
      uninstallPusherService();
    } else if (subcmd === "push-once") {
      runInherited(process.execPath, [path.join(REPO_ROOT, "scripts", "remote-push.mjs"), "--once"]);
    } else if (subcmd === "autodeploy-install") {
      installAutoDeployHook(loadEnv(DEPLOY_ENV_PATH));
    } else if (subcmd === "autodeploy-uninstall") {
      uninstallAutoDeployHook();
    } else if (subcmd === "shortcut") {
      generateIosShortcut(process.argv.slice(3));
    } else {
      console.log("用法: node scripts/remote-setup.mjs [setup | deploy-gcp | pack-vps | push-once | push-install | push-uninstall | autodeploy-install | autodeploy-uninstall | shortcut]");
      process.exitCode = 1;
    }
  } catch (err) {
    console.error("[mitok-remote-setup]", err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
