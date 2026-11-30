若本文件夹结构或内容变化，请更新本文件。

- `engine.test.ts`｜Protobuf 解码、双源扫描、周期切分、TTL 反推、公共重置合并与校准单测
- `server.test.ts`｜HTTP `/api/*` 路由、来源安全边界、符号链接防护，以及按需配额刷新策略、单/多账号信号采集、失败重试状态机与入口判定单测
- `multiSource.test.ts`｜T3 Code 多账号自动发现、多源合并/隔离聚合、公共重置继承、`nodeLimit` 与 `ETag 304` 单测
- `regressions.test.ts`｜零写入 WAL 快照、双源步号冲突、失败重试、跨池一致性、损坏保护与 `statusLine` 桥接回归测试
- `compactReminder.test.ts`｜可选 400K 上下文压缩软提醒 Hook 触发、去重、防 `metadata` panic 回归、`Stop` 单次兜底补卡与防死循环、UTF-8 分块边界与无侵入安装/卸载单测
- `update.test.ts`｜轻量手动更新（`update.mjs` 含空格/中文/符号链接入口识别与 `npm ci` 回滚）与常驻服务管理（`service.mjs` PATH/HOME 与守护退订开关持久化、`AGY_SKIP_STATUSLINE_INSTALL=1`、旧 plist 迁移、回滚与防误删）隔离沙箱测试
- `scriptsHardening.test.ts`｜远程部署密钥 YAML 转义、SSH 主机与目录安全引号、plist XML 转义、`POLL_MS`/副机参数有限数校验、增量补丁删除置 `null`、副机 env 键保留与 Hook 包装命令防覆盖回归测试
- `workspaceNormalize.test.ts`｜git/T3/Swarm 工作树项目归并、未绑定与临时目录合为「临时对话」、空壳会话过滤、T3 归档状态同步与子代理继承、跨源去重与落盘缓存单测
- `theme.test.ts`｜外观明暗模式规范化、localStorage 持久化回显、跟随系统解析、视觉主题预设与旧预设迁移、虚拟 CSS 变量覆盖及平滑贝塞尔曲线路径单测
- `blessings.test.ts`｜MiTok Logo 三连击隐藏彩蛋 30 句吉祥话唯一性、无 emoji 校验与洗牌抽签不重复单测
- `remoteBoard.test.ts`｜通用远程看板服务端（`deploy/remote-board/server.mjs` + `peerMerge.mjs` + `peerStore.mjs`）静态图标公开访问、口令门禁、SW 离线壳、全量/增量 gzip 推送、副机双向增量同步（Delta Upsert / Delta Pull）、多机云端直合零双算与 VPS 磁盘持久化集成测试
- `chartWidth.test.ts`｜图表容器宽度监听（同步测量、`ResizeObserver`、window resize 回退与清理）及 SVG `viewBox` / `max-w-full` 防溢出回归单测
- `resilientFetch.test.ts`｜Safari/iOS `Load failed` 瞬断退避重试、503 恢复、挂起超时重试及后台/取消假错静默过滤回归单测
