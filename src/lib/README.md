若本文件夹结构或内容变化，请更新本文件。

- `utils.ts`｜`cn()` Tailwind 类名合并
- `avatarMilestones.ts`｜6 档周期 Token 用量解锁头像体系（按全部账号合并用量解锁基础 / 500M / 1B / 1.5B / 2B / 3B 日夜双套素材、自动跟随最高档与本地偏好钩子）
- `brandBlessings.ts`｜MiTok Logo 三连击隐藏彩蛋的 30 句吉祥话文案与无重复洗牌抽签状态机
- `models.ts`｜前后端共用的模型池判定（Claude / Gemini / 其他）、模型过滤匹配、紧凑短名与顶栏配额池快捷项生成器
- `format.ts`｜数值/时间格式化、今日摘要提取、周满额反算与重置日历生成
- `useWeeklyCalibration.ts`｜周配额剩余 `%` 抗瞬断同步、只读云端镜像实时快照跟随、按池隔离防抖写回与卸载立即刷盘 Hook
- `cacheTtl.ts`｜前后端共享的实测缓存 TTL 衰减、压缩剔除与热冷态推算
- `conversationGroups.ts`｜主会话表格分组聚合（递归折叠子代理与同一 T3 线程的多次运行）
- `chartPath.ts`｜基于 Fritsch-Carlson 单调三次贝塞尔插值的平滑 SVG 曲线与面积路径生成器
- `modelStyle.ts`｜全局共享的模型紧凑短名解析、联动 `--theme-chart-1..8` 主题色盘的系列配色与同图防撞色去重器
- `theme.ts`｜经典原版（默认亮色）+ 6 套视觉主题预设（极简黑白 / 东京夜幕 / 暖陶纸感 / 星云紫 / 北欧霜蓝 / 终端绿）、即时 localStorage 持久化、bfcache 回同步与旧预设迁移钩子
- `themeCss.ts`｜零物理 CSS 约束下的虚拟 Tailwind v4 样式与画布纹理/卡片材质/动态圆角/8 色数据图表色盘令牌生成器
- `resilientFetch.ts`｜抗 Safari/iOS WebKit 唤醒瞬断（`Load failed`）的退避重试、单次超时与后台中止静默过滤原语
