若本文件夹结构或内容变化，请更新本文件。

- `utils.ts`｜`cn()` Tailwind 类名合并
- `avatarMilestones.ts`｜18 档全机累计 Token 解锁头像体系（默认 / 500M / 1B / 3B / 5B / 7B / 10B / 12B / 15B / 17B / 20B / 25B / 28B / 30B / 33B / 36B / 40B / 45B 日夜双套素材、本机/同步/停用历史拆解持久化、不受周期与筛选影响、自动跟随最高档与本地偏好钩子）
- `brandBlessings.ts`｜MiTok Logo 三连击隐藏彩蛋的 30 句吉祥话文案与无重复洗牌抽签状态机
- `models.ts`｜复用 `deploy/remote-board/modelPools.mjs` 单一真源的模型池判定、主配额池选取（`pickPrimaryPoolQuota` / `isClaudeOnlyUsage`）、过滤匹配、元素系规范名归并（`canonicalizeModelName`）、紧凑短名、顶栏配额池快捷项生成器与顶栏优先切池时的源联动函数（`resolveSourceAfterModelChange`）
- `callChartModel.ts`｜单次调用节点曲线图纯数据建模层（多模型防撞色图例、TTL 缓存归因、断线分段路径与坐标刻度计算）
- `format.ts`｜数值/时间格式化、今日摘要提取、周满额反算、重置类型判定（自然重置 / 提前重置 / `keepCycleEnd` 中途重置沿用到期）与双轨重置日历生成
- `quotaForecast.ts`｜周配额燃尽速率预测（可撑至重置 / 预计触顶时长与日均预算）、副机同步滞后与周期环比格式化纯计算层
- `exportTelemetry.ts`｜当前筛选主会话列表的纯前端 CSV（含 UTF-8 BOM 与表格公式注入转义）与 JSON 序列化及离线下载工具
- `useWeeklyCalibration.ts`｜周配额剩余 `%` 抗瞬断同步、另端美元消耗补录、只读云端镜像实时快照跟随、按池隔离防抖写回与卸载立即刷盘 Hook
- `cacheTtl.ts`｜前后端共享的实测缓存 TTL 衰减、短间隔失效标注、压缩剔除、折线节点缓存归因与距上步间隔解析及热冷态推算
- `conversationGroups.ts`｜主会话表格与详情弹窗共享分组聚合（递归折叠子代理与同一 T3 线程的多次运行、详情 `groupMembers` 组装与逐成员独立 TTL 归并视图）
- `chartPath.ts`｜基于 Fritsch-Carlson 单调三次贝塞尔插值的平滑 SVG 曲线与面积路径生成器
- `modelStyle.ts`｜全局共享的模型紧凑短名解析、联动 `--theme-chart-1..8` 主题色盘的系列配色与同图防撞色去重器
- `theme.ts`｜经典原版（默认亮色）+ 7 套视觉主题预设（清灰晴蓝 Tremor / 极简黑白 / 东京夜幕 / 暖陶纸感 / 星云紫 / 北欧霜蓝 / 终端绿）、即时 localStorage 持久化、bfcache 回同步与旧预设迁移钩子
- `themePresetTokens.ts`｜8 套整站主题（浅/深双态独立画布色、氛围纹理、卡片材质、圆角几何与 8 色图表色盘）纯 CSS 变量令牌清单
- `themeCss.ts`｜零物理 CSS 约束下的虚拟 Tailwind v4 样式组装器，整合 `themePresetTokens.ts` 与基础层/组件层及 Tremor/Terminal 专属交互样式
- `resilientFetch.ts`｜抗 Safari/iOS WebKit 唤醒瞬断（`Load failed`）的退避重试、单次超时与后台中止静默过滤原语
- `summaryCache.ts`｜本机环回源判定（`isLoopbackOrigin`）、初始周期读取（`resolveInitialCycle`）、已封板历史周期浏览器 CacheStorage 持久缓存（LRU 上限与 401 清库）、首屏秒开快照无损 ETag 持久化与带超时/中止支持的早启动 fetch 一次性复用（`readBootSummarySnapshot`/`writeBootSummarySnapshot`/`consumeBootSummaryFetch`）、`/api/summary` 查询串组装与周期下拉预热目标选取辅助模块
