#!/usr/bin/env bash
set -euo pipefail

REPO_URL="${MITOK_REPO_URL:-https://github.com/ledondev520/hajimi_tok.git}"
INSTALL_DIR="${MITOK_DIR:-$HOME/mitok}"

if ! command -v git >/dev/null 2>&1; then
  echo "[MiTok] 未检测到 git，请先安装 git 后重试。" >&2
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "[MiTok] 未检测到 Node.js，请先安装 Node.js >= 22.12.0 后重试。" >&2
  exit 1
fi

if ! command -v npm >/dev/null 2>&1; then
  echo "[MiTok] 未检测到 npm，请确认 Node.js 安装完整后重试。" >&2
  exit 1
fi

node -e '
const [maj, min] = process.versions.node.split(".").map(Number);
if (maj < 22 || (maj === 22 && min < 12)) {
  console.error(`[MiTok] 需要 Node.js >= 22.12.0，当前版本为 v${process.versions.node}`);
  process.exit(1);
}
'

if [ -d "$INSTALL_DIR/.git" ]; then
  echo "[MiTok] 检测到已有仓库，正在更新：$INSTALL_DIR"
  git -C "$INSTALL_DIR" pull --ff-only
elif [ -e "$INSTALL_DIR" ]; then
  echo "[MiTok] 目标目录已存在且不是 git 仓库：$INSTALL_DIR（可设置 MITOK_DIR 指定新路径）" >&2
  exit 1
else
  echo "[MiTok] 正在克隆仓库至：$INSTALL_DIR"
  git clone "$REPO_URL" "$INSTALL_DIR"
fi

cd "$INSTALL_DIR"
echo "[MiTok] 安装依赖并构建..."
npm ci
npm run build

if [ "$(uname -s)" = "Darwin" ]; then
  npm run service:install
  echo "[MiTok] 安装完成：请打开 http://127.0.0.1:4318（已开启每 10 分钟静默自动更新）。"
else
  echo "[MiTok] 构建完成。可通过以下方式启动服务："
  echo "  cd \"$INSTALL_DIR\" && npm start"
  echo "  若使用 systemd / pm2 守护运行，服务检测到新提交后将自动更新并重启（也可显式设置 MITOK_EXIT_ON_UPDATE=1）。"
fi
