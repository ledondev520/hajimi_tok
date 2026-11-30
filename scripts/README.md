若本文件夹结构或内容变化，请更新本文件。

- `install.sh`｜防误下 ZIP 的一行标准安装脚本（校验 git、Node >=22.12 与 npm、克隆/更新仓库、`npm ci` 构建并在 macOS 自动注册常驻服务）
- `dev.mjs`｜开发期并行拉起后端 API（`:4318`）与 Vite 热更新（`:5173`）
- `service.mjs`｜macOS `launchd` 常驻服务管理（`install / restart / stop / status`，含 PATH/HOME 与守护策略退订开关持久写入 plist、旧 plist 迁移与可选 `statusLine` / 400K 压缩 Hook 注册）
- `update.mjs`｜手动与常驻后台共用自更新脚本（进程锁、干净工作区校验、`git fetch` + `pull --ff-only`、按需 `npm ci` + `build` 失败自动回滚 `reset --hard` 与依赖、XML 反转义 plist 识别、重启常驻与可选仓库外 `~/.config/mitok/post-update.sh` 远程同步钩子）
- `statusline-bridge.mjs`｜可选 `agy` CLI 官方 `statusLine` 配额桥接（支持 `--install` 无侵入升级旧 Node 路径并拒绝覆盖自定义包装命令，及 `--login` 多账号隔离周剩同步与退出码校验）
- `compact-reminder-hook.mjs`｜Antigravity 全局 400K 上下文 `/compact` 软提醒 Hook（`PreInvocation` + `Stop` 单次兜底，拒绝覆盖含 shell 串接符的自定义包装命令）
- `remote-push.mjs`｜通用脱敏本机双向增量同步守护脚本（串行 `setTimeout` 轮询防重入、`POLL_MS` 有限数校验、视图删除字段显式置 `null`，并按会话 Delta Pull 增量拉回副机账本至 `~/.hamiji-sta/peers`）
- `peer-push.mjs`｜副机（如公司 Mac）脱敏账本真增量同步与定时安装 CLI（默认 14 天窗口、参数有限数校验、配额清空增量置 `null`、保留 `PEER_TARGET_SOURCE` 等自定义键、`--no-warnings` + XML 转义 plist 与卸载轮询）
- `remote-setup.mjs`｜自托管远程看板交互引导与部署 CLI（GCP Cloud Run 经 `0600` 临时 YAML `--env-vars-file` 传密与日志脱敏、VPS POSIX 单引号转义与 `-` 主机拦截、`post-update.sh` 死锁回收与 NUL 安全哈希、XML 转义 plist 与卸载轮询、macOS 签名 iOS 快捷指令）
- `check-rules.mjs`｜工程规范门禁（零 CSS、文件 `<=800` 行、头注释与目录文档检查）
