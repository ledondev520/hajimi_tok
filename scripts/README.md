若本文件夹结构或内容变化，请更新本文件。

- `install.sh`｜防误下 ZIP 的一行标准安装脚本（校验 git、Node >=22.12 与 npm、克隆/更新仓库、`npm ci` 构建并在 macOS 自动注册常驻服务）
- `build-server.mjs`｜利用内置 `esbuild` 将 `server/index.ts` 预编译为单文件纯 Node 22 ESM 产物 `build/server.mjs`，供常驻服务脱离 `tsx` 直跑以降低内存
- `dev.mjs`｜开发期并行拉起后端 API（`:4318`）与 Vite 热更新（`:5173`）
- `service.mjs`｜macOS `launchd` 常驻服务管理（`install / restart / stop / status`，优先运行预编译 `build/server.mjs` 并自动迁移旧 `tsx` plist，含 PATH/HOME 与守护策略退订开关持久写入 plist 及可选 `statusLine` / 原生与 T3 Code 400K 压缩 Hook 注册）
- `update.mjs`｜手动与常驻后台共用自更新脚本（进程锁、干净工作区校验、`git fetch` + `pull --ff-only`、`.git/mitok-last-build-head` 陈旧构建兜底补编、按需 `npm ci` + `build` 失败自动回滚 `reset --hard` 与依赖、XML 反转义 plist 识别、重启常驻与可选仓库外 `~/.config/mitok/post-update.sh` 远程同步钩子）
- `statusline-bridge.mjs`｜可选 `agy` CLI 官方 `statusLine` 配额桥接（支持 `--install` 无侵入升级旧 Node 路径并拒绝覆盖自定义包装命令，及 `--login` 多账号隔离周剩同步与退出码校验）
- `compact-reminder-hook.mjs`｜Antigravity 与 T3 Code 全局上下文 `/compact`（默认 400K，支持 150K~480K 可配置与动态周期回落重置）与家庭拼车预算联合轻量软提醒 Hook 运行时入口（`PreInvocation` + `Stop` 单次兜底、分端 `last-ok` 心跳写入、`--set-threshold <K>`，并重导出多端生命周期与健康体检接口）
- `compact-hook-config.mjs`｜上下文压缩提醒阈值解析/原子保存（环境变量 `MITOK_COMPACT_THRESHOLD_K` 读写统一校验防原值回显 > `~/.hamiji-sta/compact-hook-config.json` > 默认 400K、动态周期重置线）与原生/T3 分端防符号链接覆盖 `last-ok` 心跳工具模块
- `compact-hook-logs.mjs`｜Antigravity 与 T3 Code 多活跃 ACP 运行日志采集与聚合模块（单实例最多并发扫描最新 8 份日志、兼容有/无引号 `failed`/`panicked` 日志格式并按报错进程最晚启动时刻判定 `needsRestart`）
- `compact-hook-lifecycle.mjs`｜上下文压缩提醒 Hook 多端生命周期管理与健康体检（自动发现原生 `~/.gemini` 与全部活跃 T3 Code 隔离 `providers/antigravity/*/config/hooks.json`、软链保护与真实路径去重、遗留旧脚本自迁移、拒绝覆盖自定义与含 shell 串接符命令、分端心跳隔离与多日志联合体检 `--status`）
- `family-budget-hook.mjs`｜本地家庭拼车 / 个人预算分级软提醒护栏模块（读取 `~/.config/mitok/family-budget.json`，支持 80% 周期单次预警、100% 红线冷却提醒、车主暂停提醒与重置前宽限静默）
- `remote-push.mjs`｜通用脱敏本机双向增量同步守护脚本（串行 `setTimeout` 轮询防重入、`POLL_MS` 有限数校验、单源去重仅推 `all`、按三池各自 `available7dCycles` 全量补齐历史窗口、上传前剔除死字段与子代理/空 `cacheTtl`、忽略 `resetsInMs` 时钟抖动防空推、视图删除字段显式置 `null`、按会话 Delta Pull 增量拉回副机账本至 `~/.hamiji-sta/peers`，并响应云端捎带的远程配额刷新指令触发本机刷新后回执）
- `peer-push.mjs`｜副机与家庭拼车成员一键匿名接入（`npm run family:join -- --url ... --token ...`）、AntiGravity/T3/Pi/omp/OpenCode 脱敏账本真增量同步（第三方 Google AI Ultra 源严格拆源带 `kind: "pi"` 且不传 `accountKey`/`targetSourceId`/`liveQuota`）、本人预算回写/心跳与定时安装 CLI（默认 14 天窗口并按步裁剪超期旧步、参数有限数校验、配额清空增量置 `null`、保留 `PEER_TARGET_SOURCE` 等自定义键、`--no-warnings` + XML 转义 plist 与卸载轮询）
- `claude-peer-push.mjs`｜独立 Claude 订阅 VPS（A / B 机）零依赖增量采集与上报脚本（兼容 Node 20+ 与 22，按 `mtime+size` 缓存增量扫描 `~/.claude/projects/**/*.jsonl`、去重并核算等效成本与缓存省钱、附带官方 5h+7d 限额快照脱敏 gzip 增量推送至 MiTok Cloud Run `/api/peer-ledger` 独立归入各自 `claude:<host>` 账号）
- `join-arena.mjs`｜公开版通用一键接入云同步与 Token 榜单竞技台 CLI（拒收 `service_role` 密钥、写入 600 权限云配置、自动定位 Node >=22.12 构建启 4318 服务并拉起 OAuth/SSO 登录或立即同步上榜）
- `remote-setup.mjs`｜自托管远程看板交互引导与部署 CLI（GCP Cloud Run 经 `0600` 临时 YAML `--env-vars-file` 传密、可选 `COOKIE_NAME` / `ADMIN_PASSWORD` / `PEER_LABEL_OVERRIDES` 透传与日志脱敏、VPS POSIX 单引号转义与 `-` 主机拦截、`post-update.sh` 死锁回收与 `dist/` + `deploy/remote-board/` NUL 安全哈希、XML 转义 plist 与卸载轮询、macOS 签名 iOS 快捷指令）
- `check-rules.mjs`｜工程规范门禁（零 CSS、文件 `<=800` 行、头注释与目录文档检查）
- `decide-ops.mjs`｜可选 Decisions 运维工具链轻量包装层（`watchdog` / `qa:diff` / `qa:ui` / `qa:anomaly`，按 `PATH` 与 `~/.local/bin` 探测并严格失败降级，脱敏采集本地汇总指标接入 `decide --preset metric_anomaly`，零硬编码个人路径）
