若本文件夹结构或内容变化，请更新本文件。

- `main.tsx`｜独立线上「MiTok Token 竞技台 & 家庭车」前端挂载入口
- `ArenaApp.tsx`｜线上统一双标签应用壳（MiTok 捧杯像素徽标、`?tab=arena|family` 网址直达定位、OAuth/SSO/邮箱鉴权与令牌自动续期落态、请求代次防乱序覆盖、瞬断保现场不清空家庭车、明暗主题切换与一条命令极省 Token 加入指引弹窗）
- `arenaApi.ts`｜零依赖 Supabase/PostgREST 浏览器客户端、URL 标签路由辅助、极短一键直连脚本命令生成（`buildShortJoinCommand`）、排行榜聚合（含 `today` 与 `7d` 过期快照清零校验）与全员均值（缓存率 / TPS）计算引擎及家庭车分摊算法
- `ArenaLeaderboardTab.tsx`｜Token 榜单竞技台视图（本周 7d / 今日 / 累计周期切换、全员均值基准 KPI、我的排名高亮与在线改花名/匿名/退榜、前三名阶梯式 MiTok IP 领奖台与第 4 名起顺序榜单）
- `ArenaFamilyTab.tsx`｜线上私密家庭车视图（RLS 隔离、8 位邀请码建组/入组、7d 百分比分摊进度、成员在线心跳指示、单处校准条回车直提、切组确认态重置及车主停手/二次确认换码/调席位）
