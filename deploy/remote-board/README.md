若本文件夹结构或内容变化，请更新本文件。

- `server.mjs`｜零外部依赖的 MiTok 远程只读镜像服务端（支持口令门禁与失败退避、解压上限护栏、SW App Shell 秒开、增量快照接收、多机副机账本云端直合及带并发队列与乐观锁的 GCS / 磁盘持久化）
- `peerMerge.mjs`｜多机云端直合引擎（按匿名邮箱哈希与 `conversationId` 步级去重零双算合并实时增量，严格对齐窗口与池子规则）
- `peerStore.mjs`｜副机账本存储与双向增量协议层（`/api/peer-ledger` 鉴权收发、支持上传 Delta Upsert/字段删除 + 409 自愈、下载按会话 Delta Pull、服务端强制匿名/天数硬护栏及带写入队列与 GCS generation 乐观锁的持久化）
- `sw.js`｜远程看板离线壳 Service Worker（仅对已登录主页与指纹静态资源缓存，绝不缓存 `/api/*`）
- `login.html`｜远程看板独立口令登录页（适配亮/暗双色、移动端 PWA 主屏图标与登出清壳）
- `Dockerfile`｜Cloud Run 与自有 VPS 通用 Node 22 容器构建文件
- `docker-compose.yml`｜自有 VPS 一键启动编排（默认仅监听 `127.0.0.1:8080` 并挂载 `./data` 持久化卷）
- `Caddyfile.example`｜VPS 自动 HTTPS 反向代理示例配置
