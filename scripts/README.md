若本文件夹结构或内容变化，请更新本文件。

- `install.sh`｜防误下 ZIP 的一行标准安装脚本（校验 git 与 Node >=22.12、克隆/更新仓库、构建并在 macOS 自动注册常驻服务）
- `dev.mjs`｜开发期并行拉起后端 API（`:4318`）与 Vite 热更新（`:5173`）
- `service.mjs`｜macOS `launchd` 常驻服务管理（`install / restart / stop / status`，含 PATH/HOME 与守护策略退订开关持久写入 plist、旧 plist 迁移与可选 `statusLine` / 400K 压缩 Hook 注册）
- `update.mjs`｜手动与常驻后台共用自更新脚本（进程锁、干净工作区校验、`git fetch` + `pull --ff-only`、按需 `npm ci` + `build` 失败自动回滚 `reset --hard`、重启常驻与可选仓库外 `~/.config/mitok/post-update.sh` 远程同步钩子）
- `statusline-bridge.mjs`｜可选 `agy` CLI 官方 `statusLine` 配额桥接（支持 `--install` 与 `--login` 多账号隔离周剩同步）
- `compact-reminder-hook.mjs`｜Antigravity 全局 400K 上下文 `/compact` 软提醒 Hook（`PreInvocation` + `Stop` 单次兜底）
- `remote-push.mjs`｜通用脱敏本机增量快照推送守护脚本（单向 gzip 增量同步至个人 GCP Cloud Run 或自有 VPS 远程看板，并自动拉回副机账本至 `~/.hamiji-sta/peers`）
- `peer-push.mjs`｜副机（如公司 Mac）脱敏账本推送与定时安装 CLI（仅上传纯统计明细与可选标题/项目名，剥离正文与本地路径，跑完即退不常驻）
- `remote-setup.mjs`｜自托管远程看板交互引导与部署 CLI（支持 GCP Cloud Run 与自有 VPS Docker Compose 双路径、定时推送、自动发版钩子安装及 macOS 一键生成签名 iOS 浮窗快捷指令）
- `check-rules.mjs`｜工程规范门禁（零 CSS、文件 `<=800` 行、头注释与目录文档检查）
