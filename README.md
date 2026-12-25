<p align="left">
  <img src="public/mitok-logo.png" width="64" height="64" alt="MiTok" />
</p>

# MiTok

纯本地只读的 AntiGravity Token 消耗与配额监控看板，零代理、零上传；自动兼容原生 `~/.gemini/antigravity` 与 **T3 Code** 多账号。

> GitHub 开源仓库：[https://github.com/ledondev520/hajimi_tok](https://github.com/ledondev520/hajimi_tok)

## 快速开始（Node.js >= 22.12.0）

### 方式一：一行标准安装（推荐，开箱自动更新）

```bash
curl -fsSL https://raw.githubusercontent.com/ledondev520/hajimi_tok/main/scripts/install.sh | bash
```

> 请通过上方一行脚本或下方 `git clone` 安装，勿直接下载 GitHub ZIP 解压（缺少 `.git` 目录无法接收后台自动更新）。

### 方式二：手动克隆安装

```bash
git clone https://github.com/ledondev520/hajimi_tok.git
cd hajimi_tok && npm install
npm run build && npm run service:install   # macOS 注册常驻服务（http://127.0.0.1:4318）
```

Linux / Windows 用户构建后执行 `npm start` 启动；若使用 `systemd` 或 `pm2` 守护运行，后台拉取构建完成后会自动退出交由守护进程无缝拉起新版（也可显式设置 `MITOK_EXIT_ON_UPDATE=1`）。

## 自动更新与常用命令

按上述标准方式安装并运行在默认 `:4318` 常驻服务后，**无需额外配置即可自动更新**：后台每 10 分钟静默检查远端新提交，工作区干净时自动 `git pull --ff-only`、按需 `npm ci` + `npm run build` 并重启服务，已打开的网页自动无感刷新；若构建或依赖安装异常，会自动回滚至更新前的稳定版本，不中断本地看板。

```bash
npm run dev              # 本地开发热更新（前端 :5173 + 后端 :4318）
npm run update           # 立即手动检查更新（旧版本升级或自定义时机用；设 AGY_DISABLE_AUTO_UPDATE=1 可关闭后台自动更新）
npm run service:status   # 查看常驻状态（另有 service:restart / service:stop）
npm run statusline:login -- "账号名"   # 可选实验能力：为额外 T3 账号配置官方 agy statusLine 周剩同步（仅建议本人合法账号，遵守上游条款）
npm run hook:compact:install           # 手动安装 400K 压缩提醒 Hook（卸载用 hook:compact:uninstall）
```

> 可选扩展与静默开关：仅在检测到本机 `agy` CLI、`~/.gemini` 或 T3 Code Antigravity 隔离目录且未自定义同名配置时，`service:install` 会接入官方支持的 `settings.json`（`statusLine`），`service:install` / `service:restart` / 常驻启动会注册 `hooks.json`（400K 软提醒，自动覆盖原生 `~/.gemini` 与活跃 T3 Code 实例）；若希望严格零写入 `~/.gemini` / T3 配置或禁用后台按需配额刷新，可在执行 `service:install` 或启动前设置 `AGY_SKIP_STATUSLINE_INSTALL=1`、`AGY_SKIP_COMPACT_HOOK=1`、`MITOK_DISABLE_QUOTA_POLL=1`（macOS `service:install` 会自动持久化写入 plist，重启与后台自更新均持续生效；默认配额同步仅在启动后首轮校验一次，此后每 10 分钟 ±15% 抖动按需检查，仅在有新消耗或跨越重置时刻触发，空闲/夜间零请求）。

## 核心能力

- **多账号自动归并**：自动发现本机 T3 Code 多实例与原生目录，同 Google 账号无侵入合并，顶部卡片直览费用与 Gemini/Claude 周剩 `%`。
- **分池与周期**：`全部 / Claude 池 / Gemini 池`（快捷键 `1/2/3`），自动对齐 5h / 7d 窗口、公共/个人重置日历（`/calendar`）与周满额反算。
- **趋势与缓存诊断**：每日/今日消耗、缓存命中率（区分冷启动与真失效）、TTL 衰减与端到端 TPS；主会话自动折叠同 T3 线程运行与 Subagent。
- **400K 压缩软提醒（支持 150K~480K 可配置）**：`service:install`、`service:restart`、`npm run update` 与常驻启动均自动无侵入注册 `~/.gemini/config/hooks.json` 及全部活跃 T3 Code 隔离实例的 `config/hooks.json`（看板状态灯与一键修复同步巡检多端）；支持 `node scripts/compact-reminder-hook.mjs --set-threshold 300` 或 `MITOK_COMPACT_THRESHOLD_K=300` 调整提醒水位（免重启生效），也支持手动 `npm run hook:compact:install` / `uninstall`（卸载后自动记住退订不再重装）。
- **家庭拼车（多人共享 7d 总池，按需开启）**：不配置默认完全隐藏零打扰。车主在看板右上角点「家庭车」直接选人数（`2~6 人` 或自定义加人）自动按百分比平分 7d 总池，复制成员专属匿名上车码（`npm run family:join -- --url ... --token ...`，零正文/零代码路径外传），实时查看每人已用总池 `%`、心跳与未归因差值，达 80%/100% 或车主点「停手」时由本机 Hook 温和提醒。

## 进阶：自托管手机远程看板（GCP Cloud Run / 自有 VPS）

默认运行完全离线、零数据上传。如果你希望在手机上随时远程查看自己的消耗看板，仓库已内置通用脱敏服务端模板（`deploy/remote-board/`）与交互引导脚本，支持 **GCP Cloud Run（`min-instances=0` 按需唤醒）** 和 **自有 VPS（Docker Compose + 本地磁盘持久化）** 两种路径：

```bash
npm run remote:setup              # 交互引导：选择 GCP Cloud Run 或自有 VPS，自动生成密钥并部署
npm run remote:deploy:gcp         # 手动更新前端并重新部署个人 Cloud Run
npm run remote:pack:vps           # 手动刷新 VPS 部署包（配置 SSH 后自动同步重启）
npm run remote:push:install       # 安装本机增量定时推送（卸载用 remote:push:uninstall）
npm run remote:autodeploy:install # 开启本机更新后自动同步发版远程看板（仅 dist 变化时触发）
npm run remote:shortcut           # macOS 一键生成并签名 iPhone 浮窗快捷指令（~/.config/mitok/，不入 Git）
```

详细架构、权限配置、**iPhone 快捷指令浮窗秒看指南**（控制中心 / 轻点背面 / 操作按钮原地弹出，不切出当前 App）与安全说明见 [docs/cloud-board.md](docs/cloud-board.md)。所有访问口令、Token、个人域名与生成的 `.shortcut` 均仅保存在仓库外 `~/.config/mitok/`（`chmod 600`），绝不进入 Git。

## 合规与开源协议

- **非官方关联声明**：MiTok 为独立开源社区工具，与 Google、Anthropic 或任何模型/客户端厂商无官方隶属或背书关系；Google、Gemini、AntiGravity、Claude 等名称与图标归各自权利人所有。
- **使用边界**：核心看板仅本地只读解析本机遥测文件，不内置代理、不读取或转发 OAuth 凭据；请勿将其与违反上游服务条款的自动化滥用行为搭配使用。
- **开源协议**：基于 [MIT License](LICENSE) 开源。
