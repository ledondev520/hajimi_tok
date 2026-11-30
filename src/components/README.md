若本文件夹结构或内容变化，请更新本文件。

- `BrandLogo.tsx`｜MiTok 2D 像素少女明暗双态与周期用量里程碑徽标（6 档日夜装扮自动切换）及 1/2/3 连击极简隐藏彩蛋组件（移动端单行胶囊 30 句短祝福、2 秒自动关闭）
- `SourceSwitcherBar.tsx`｜紧凑单行分段式多账号切换指令条、悬浮明细与 Google / Claude 品牌图标 7d 周剩余配额徽标
- `KpiCards.tsx`｜一体化建筑级四列核心指标条（含真实内联 Sparkline、3px 占比条、前三格点击跳转至对应图表与周剩余 `%` 满额反算）
- `SvgChartPrimitives.tsx`｜SVG 折线图共享底座（容器宽度监听、路径构造、网格坐标轴、渐变定义、准星与防溢出浮窗）
- `DailyUsageCard.tsx`｜按日分模型堆叠圆角柱状图（支持 Token / 费用切换）与今日单次消耗折线
- `CacheHitRateCard.tsx`｜缓存命中率（今日 / 按日 / TTL 衰减切换，含无冲突模型配色与扁平图例）
- `CacheTtlPanel.tsx`｜实测缓存 TTL 衰减曲线与各项目速览
- `ModelCallChart.tsx`｜单次节点折线（消耗 / 缓存率含冷启动去噪 / TPS，含稀疏分段防跨图拉直与模型色彩去重器）
- `ConversationExplorer.tsx`｜响应式主会话列表调度容器（搜索、极简图标筛选、移动端排序条与首屏分页展开）
- `ConversationDesktopTable.tsx`｜主会话列表桌面端（>=768px）精简 6 列表格（金额深色为主、Token 浅色为辅、消耗占比条与子行限流展开）
- `ConversationMobileList.tsx`｜主会话列表移动端（<768px）零横滑紧凑双行视图（金额深色加粗为主、Token 浅色为辅）与共享图标原语
- `ConversationDetailDialog.tsx`｜单会话响应式明细弹窗（2×2 汇总格、Top6 可展开工具条、触摸可点单步缓存率曲线）
- `ConversationStepList.tsx`｜会话单步明细响应式列表（移动端零横滑单步卡片流、桌面端零横滑精简表、TTL失效/工具快筛与分页加载）
- `ResetCalendarPage.tsx`｜`/calendar` 配额重置月历与在线登记页（移动端色点月历 + 点击展开当日明细，支持 SPA 无缝切回主面板）
- `ThemeSwitcher.tsx`｜顶栏主题配色弹窗（明暗切换、周期用量 6 档日夜头像装扮解锁栏、经典原版 + 6 套精简色卡实时预览、移动端视口安全定位）与一键明暗切换控件
- `GithubRepoButton.tsx`｜顶栏右上角极简 GitHub 仓库跳转图标按钮（新标签页直达本项目 GitHub 仓库）
- `ui/`｜`shadcn/ui` 基础无障碍组件
