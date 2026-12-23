若本文件夹结构或内容变化，请更新本文件。

- `modelPools.mjs` / `modelPools.d.mts`｜本地 TS 服务端、Vite 前端与远程零依赖 MJS 合并引擎共用的配额池分类单一真源（含 `orchestrator` 归入 Gemini 池、`isClaudeOnlyUsage` 与 `pickPrimaryPoolQuota` 主配额池选取，消除双端漂移）
- `claudePool.mjs`｜零外部依赖的独立 Claude 账号隔离与逐账号聚合叶模块（将多台 Claude 机按账号分别拆分为 `claude:a`/`claude:b` 等独立源并兼容旧 `claude:pool` 兜底、彻底隔离于 Antigravity / Gemini 池及“全部”汇总、逐账号对齐官方 5h+7d 窗口与限额重置并反推实测 Prompt 缓存 TTL 衰减）
- `snapshotOps.mjs`｜纯函数远程快照增量补丁应用、逐视图独立内容指纹（`stampFullViewRevs`）、已封板历史窗口判定与键解析（`parseSealedWindowBounds`/`resolveSummaryViewKey`）、副机步时间戳 WeakMap 预索引（`getPeerConvIndex`）、副机/独立 Claude 池视图壳构造（`buildEmptyPeerViewShell`/`buildPeerCyclesAndActive`）、单副机独立视角壳构造与收尾（`buildPeerScopedViewShell`/`finalizePeerScopedView`）、同步时间标注、副机同步健康状态提取（`buildRemotePeerSyncStatuses`，自动隔离独立 Claude 池）、严格 `nodeLimit` 内存筛选、出网死字段裁剪（`slimSummaryForWire`）、轻量 HTML 去同源 `crossorigin`、首屏资产清单提取与 Brotli 压缩（`optimizeAppHtml`/`extractEntryAssetUrls`/`sendCompressedHtml`）、实时 `liveQuota` 周校准叠加（`overlayLiveCalibrations`）及合成单会话详情构造模块
- `server.mjs`｜零外部依赖的 MiTok 远程看板服务端（支持口令门禁、可选 `COOKIE_NAME` / `ADMIN_PASSWORD` 定制与失败退避、静态资源内存 brotli/gzip 预压缩缓存与 `HEAD` 响应、`GET /` 去除同源 `crossorigin` 消除 Safari 双 TLS 握手并以 ~2KB Brotli 轻量壳直出并行拉取外链样式/脚本与早启动 `/api/summary`、启动期异步预热与 GCS `ifGenerationNotMatch` 304 轻校验续期、已封板历史热复用、解压上限护栏、SW App Shell 秒开、单源规范 `effSource` 去重与逐视图 `viewRev` ETag、LRU 128 槽 `/api/summary` 出网瘦身与 JSON/gzip 缓存、`POST /api/push` 与 `POST /api/peer-ledger` 响应后异步 `setImmediate` 让出事件循环预热热视图防 1-vCPU 阻塞、`GET /api/calibrations` 实时叠加更新的 `liveQuota`、增量快照接收、无凭证远程配额刷新指令队列 `/api/quota/refresh` + `refresh-ack`、多机副机账本云端直合、1~N 人家庭拼车分摊与成员令牌管控及带并发队列与乐观锁的 GCS / 磁盘持久化；直连默认按 socket IP 限流，Caddy/Nginx 反向代理部署需在 `.env.remote` 设置 `TRUST_PROXY=1` 以从 `X-Forwarded-For` 识别真实客户端 IP）
- `familyCore.mjs`｜家庭拼车共享配额池纯百分比平分与配置校验核心层（成员令牌生成、脱敏、总池百分比自动平分、未指定池时优先主配额池 Gemini、校准满额键兼容 `|` / `:` 与黑洞反推及重置前余量宽限判定，peer 按最长成员 id 前缀归属，供远程与本地看板复用）
- `familyStore.mjs`｜家庭拼车持久化存储（GCS `ifGenerationNotMatch` 304 轻校验 / 30 分钟空配置缓存 / 乐观锁 / VPS 原子落盘）、`GET /api/family` 未启用快路径与 ETag/304 协商、车主管理口令解锁与成员专属 `mtk_` 令牌隔离拦截层
- `peerLabelOverrides.mjs`｜服务端副机别名映射覆写纯模块（解析 `PEER_LABEL_OVERRIDES` 逗号/JSON 配置，统一覆写副机 `label`、工作区与匿名会话标题前缀，并将覆写指纹纳入 `peer.revision`、`epoch` 与 `ETag` 防拉取端误命 304）
- `peerMerge.mjs`｜多机云端直合引擎（按匿名邮箱哈希确定性归并同账号源、严格隔离 Pi 源不归并至 Antigravity 且不采纳周配额、复用 `getPeerConvIndex` 预解析时间戳实现 O(1) 窗口剪枝、以内容指纹做步级去重防补录双算、实时更新当前视图本机/同步拆分与全机成就累计 `lifetimeTotalTokens`/`lifetimeBreakdown`，并在步过滤前预扫配额对齐 7d/5h 权威窗口与池子规则）
- `peerStore.mjs`｜副机账本存储与双向增量协议层（`/api/peer-ledger` 鉴权收发、支持上传 Delta Upsert/字段删除 + 409 自愈、下载按会话 Delta Pull、服务端 `PEER_LABEL_OVERRIDES` 别名覆写与 `rawRevision` 增量兼容、Pi 源 `kind` 透传、GCS `ifGenerationNotMatch` 304 轻校验与已封板历史热复用、服务端强制匿名/天数硬护栏、逐条 peer 结构校验防半残读回及带写入队列与 GCS generation 乐观锁的持久化）
- `sw.js`｜远程看板离线壳 Service Worker（`install` 阶段后台原子预热新版入口 JS/CSS 与主页壳防发版后首次冷开白屏；主页外壳 SWR 秒开；指纹静态资源与公开图标按路径 + `ignoreVary` 入跨版本持久桶 `mitok-assets-v1`，绝不缓存 `/api/*`；登录态失效时同步清壳并清理 `mitok-history-*` 本地历史缓存）
- `login.html`｜远程看板独立口令登录页（适配亮/暗双色、移动端 PWA 主屏图标与登出清壳）
- `Dockerfile`｜Cloud Run 与自有 VPS 通用 Node 22 容器构建文件
- `docker-compose.yml`｜自有 VPS 一键启动编排（默认仅监听 `127.0.0.1:8080` 并挂载 `./data` 持久化卷）
- `Caddyfile.example`｜VPS 自动 HTTPS 反向代理示例配置（搭配 `.env.remote` 中 `TRUST_PROXY=1` 使用）
