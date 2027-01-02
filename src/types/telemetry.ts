/**
 * Input: 无外部运行时依赖，纯 TypeScript 领域契约定义。
 * Output: 导出 AntiGravity Token 遥测采集、单步记录、多维聚合、价格配置、独立 Claude 订阅双窗限额、家庭拼车配额分摊与服务接口类型。
 * Pos: 前后端与 CLI 共享的唯一核心数据契约层（Single Source of Truth）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */

/** 单模型每百万 Token 价格配置（单位：USD / 1M Tokens） */
export interface ModelPriceRate {
  modelPattern: string; // 模型匹配关键字或精确名称（小写匹配）
  label: string; // 展示名称
  inputPerMillion: number; // 未命中缓存输入单价（$/1M）
  cacheWritePerMillion?: number; // 可选：写入缓存单价（$/1M），设置后未命中输入按此计费（Claude 显式缓存每轮新输入都会写缓存）
  cacheReadPerMillion: number; // 缓存读取单价（$/1M）
  outputPerMillion: number; // 输出（含思考+回复）单价（$/1M）
}

/** 单次大模型推理步骤（Step / LLM Call）明细 */
export interface StepUsageRecord {
  callIndex: number; // 会话内第几次大模型调用（从 0 开始）
  stepIndex: number; // 对应 transcript / trajectory 中的 step_index
  timestamp: string; // ISO-8601 时间戳（UTC）
  modelId: string; // 内部模型标识（如 gemini-4-argon-d、claude-opus-5-5-medium）
  modelName: string; // 可读模型名称（如 Gemini 4 Argon (High)）
  inputTokens: number; // 本步新增未缓存输入 Token
  cacheReadTokens: number; // 本步命中缓存读取 Token
  outputTokens: number; // 本步总输出 Token（thinking + response）
  thinkingTokens: number; // 思考链消耗 Token（来自 gen_metadata，无则为 0）
  responseTokens: number; // 正文与工具调用输出 Token
  totalTokens: number; // 单步总处理量（inputTokens + cacheReadTokens + outputTokens）
  contextUsed: number; // 当前上下文已用 Token（优先实测 prompt = input + cacheRead，缺失时回退客户端预估/totalTokens）
  contextLimit: number; // 模型上下文窗口上限（如 256000，未知为 0）
  latencyMs: number; // 端到端生成耗时（毫秒）
  ttftMs: number; // 首 Token 延迟（毫秒）
  toolNames: string[]; // 本步触发的工具名称列表
  estimatedCostUsd: number; // 按等效 API 费率计算的本步成本（USD）
  cacheSavedUsd: number; // 因 Prompt 缓存命中而节省的等效 API 成本（USD）
  dataSource: "hybrid" | "db" | "jsonl"; // 数据来源标记
}

/** 单个会话（含主会话或 Subagent 子会话）汇总记录 */
export interface ConversationUsageSummary {
  conversationId: string; // 会话 UUID
  title: string; // 会话标题
  firstPromptPreview: string; // 首条用户请求摘要
  workspaceUri: string; // 原始工作区 URI
  workspaceName: string; // 提炼后的项目目录名（如 token、my-project）
  workspacePath: string; // 本地绝对路径
  parentConversationId: string; // 父会话 ID（子代理非空）
  nestingDepth: number; // 嵌套深度（0 表示顶层会话，>0 表示 Subagent）
  agentName: string; // 子代理角色名（若有）
  archived: boolean; // 是否已归档
  status: string; // 会话状态
  createdAt: string; // 首次活动时间（ISO-8601）
  lastModifiedAt: string; // 最近更新时间（ISO-8601，按周期过滤时为窗内末步时间）
  sourceUpdatedAt?: string; // 原始完整会话最近修订时间（ISO-8601，用于跨机同调用数版本比较）
  models: string[]; // 该会话使用过的可读模型列表
  primaryModel: string; // 消耗 Token 最多的主模型名称
  callCount: number; // LLM 调用总次数
  stepCount: number; // 轨迹总步数（含用户与工具步）
  inputTokens: number; // 累计未缓存输入 Token
  cacheReadTokens: number; // 累计缓存读取 Token
  outputTokens: number; // 累计总输出 Token
  thinkingTokens: number; // 累计思考 Token
  responseTokens: number; // 累计回复 Token
  totalTokens: number; // 累计总 Token（input + cacheRead + output）
  cacheHitRate: number; // 缓存命中率（0 ~ 1）
  peakContextUsed: number; // 峰值上下文占用
  latestContextUsed?: number; // 最近一步当前上下文占用（用于区分已压缩会话与当前偏胖会话）
  contextLimit: number; // 上下文窗口上限
  totalLatencyMs: number; // 累计模型推理耗时（毫秒）
  estimatedCostUsd: number; // 等效 API 总成本（USD）
  cacheSavedUsd: number; // 缓存累计节省成本（USD）
  subagentCount: number; // 直接挂载的子代理会话数量
  sourceId?: string; // 多数据源模式下归属源 ID（如 native / t3:antigravity）
  sourceLabel?: string; // 多数据源模式下归属源展示名称
  peerId?: string; // 若来自副机脱敏账本（如 office-mac），记录归属副机 ID（本机会话为空）
  t3ThreadId?: string; // 归属的 T3 Code 线程脱敏分组键（供同线程多次 fresh_session 运行折叠合并）
  runTitle?: string; // 被 T3 正式标题替换前保留的单次运行原始标题（展开同线程历史运行时展示）
  orchestrator?: boolean; // 是否为 Orchestrator 编排会话（plan_execute:true 或调用 Orchestrator 模型）
  swarm?: boolean; // 是否为 Swarm 多 Agent 协同会话（含 swarm 工具调用或 monitor 子代理）
  cacheTtl?: CacheTtlSummary; // 基于会话内相邻间隔实测反推的缓存 TTL 摘要
  activeDays?: string[]; // 跨多天或与末步本地日不同的实际调用日期列表（YYYY-MM-DD，供按日柱状图精准反筛）
}

/** 单个空闲间隔分桶的缓存 TTL 实测衰减点 */
export interface CacheTtlBucket {
  key: string; // 分桶键（"<2m" | "2-5m" | "5-10m" | "10-30m" | "30-60m" | ">60m"）
  label: string; // 展示标签（如 "2~5m"）
  sampleCount: number; // 同模型有效间隔样本数
  keptCount: number; // 命中率 >=50% 保活笔数
  expiredCount: number; // 命中率 <30% 失效笔数
  avgHitRate: number; // 该间隔档位平均缓存命中率（0 ~ 1）
}

/** 实测 Prompt 缓存有效期（TTL）统计摘要 */
export interface CacheTtlSummary {
  sampleCount: number; // >=30s 同模型有效间隔样本数
  expiredCount: number; // 判定为 TTL 失效的断崖次数
  maxKeptGapMs: number | null; // 最长实测缓存保活间隔（毫秒）
  minExpiredGapMs: number | null; // 最短实测缓存失效间隔（毫秒）
  medianExpiredGapMs?: number | null; // 实测失效中位间隔（毫秒，抗 1% 偶发副本漂移抖动）
  lastEventKind: "kept" | "expired" | null; // 最近一次有效间隔事件类型（>=2m 保活或失效）
  lastEventGapMs: number | null; // 最近一次事件间隔时长（毫秒）
  lastEventAt: string; // 最近一次事件时间 ISO-8601
  buckets?: CacheTtlBucket[]; // 6 档空闲间隔衰减曲线（全局与项目级附带）
}

/** 会话详情（汇总 + 全量单步时间线） */
export interface ConversationDetail extends ConversationUsageSummary {
  steps: StepUsageRecord[]; // 按时间/步序排列的推理明细
  toolUsageCounts: Record<string, number>; // 工具调用频次统计
  groupMembers?: ConversationDetail[]; // 按需附带的同组主会话与子代理/同线程成员明细（仅主会话含子项时返回）
}

/** 单日/时间桶内按模型维度的消耗与等效费用拆解项 */
export interface DailyModelUsage {
  modelName: string; // 可读模型名称（如 Gemini 4 Argon (High)、Claude Opus 5.5 (High)）
  modelId: string; // 原始模型标识
  callCount: number; // 桶内该模型调用次数
  inputTokens: number; // 桶内该模型未缓存输入 Token
  cacheReadTokens: number; // 桶内该模型缓存读取 Token
  outputTokens: number; // 桶内该模型输出 Token
  totalTokens: number; // 桶内该模型总 Token
  estimatedCostUsd: number; // 桶内该模型等效成本（USD）
}

/** 时间序列趋势桶（按日或按小时聚合） */
export interface UsageTimeBucket {
  bucketKey: string; // 时间桶键（如 2026-11-06 或 2026-11-06 17:00）
  label: string; // 展示标签（如 11-06 或 17:00）
  callCount: number; // 调用次数
  inputTokens: number; // 未缓存输入 Token
  cacheReadTokens: number; // 缓存读取 Token
  outputTokens: number; // 输出 Token
  thinkingTokens: number; // 思考 Token
  totalTokens: number; // 总 Token
  estimatedCostUsd: number; // 等效成本（USD）
  models?: DailyModelUsage[]; // 桶内按模型拆解的 Token 与费用明细（按费用降序排列）
}

/** 单次大模型增量调用节点（用于折线图逐节点趋势可视化） */
export interface CallNodePoint {
  seq: number; // 当前过滤范围内按时间递增的全局调用序号（从 1 开始）
  conversationId: string; // 实际执行本步的会话或子代理 UUID
  conversationTitle: string; // 实际会话或子代理标题
  rootConversationId?: string; // 所属顶层主会话 UUID
  rootConversationTitle?: string; // 所属顶层主会话标题
  agentName?: string; // 子代理或旁路角色标识（如 "btw"）
  callIndex: number; // 会话内推理轮次（从 0 开始）
  timestamp: string; // ISO-8601 调用时间戳
  modelName: string; // 可读模型名称
  inputTokens: number; // 本次新增未缓存输入 Token
  cacheReadTokens: number; // 本次缓存读取 Token
  outputTokens: number; // 本次输出 Token
  totalTokens: number; // 本次调用节点总处理 Token
  cumulativeTokens: number; // 截至该节点的全局累计总 Token
  modelCumulativeTokens: number; // 截至该节点的同模型累计总 Token
  latencyMs: number; // 本次调用端到端耗时（毫秒，未落库尾步为 0）
  ttftMs: number; // 本次调用首包延迟 TTFT（毫秒）
  outputTps: number; // 本次调用节点当下的端到端输出 TPS（tok/s）
  estimatedCostUsd: number; // 本次调用等效成本（USD）
  prevStepGapMs?: number; // 同会话距上一步的空闲间隔（毫秒；首步或时间无效时省略）
  cacheTtlStatus?: "normal" | "kept" | "expired" | "short-miss" | "model-switch" | "compacted"; // 基于完整会话原序判定的缓存状态
}

/** 按模型维度聚合项 */
export interface ModelUsageBreakdown {
  modelName: string; // 可读模型名
  modelId: string; // 代表性内部模型 ID
  conversationCount: number; // 涉及会话数
  callCount: number; // 调用次数
  inputTokens: number; // 未缓存输入 Token
  cacheReadTokens: number; // 缓存读取 Token
  outputTokens: number; // 总输出 Token
  thinkingTokens: number; // 思考 Token
  responseTokens: number; // 回复 Token
  totalTokens: number; // 总 Token
  cacheHitRate: number; // 缓存命中率（0 ~ 1）
  avgLatencyMs: number; // 平均单次推理耗时（毫秒）
  avgOutputTps: number; // 端到端平均输出速率（tok/s）
  avgStreamingTps: number; // 扣除首包等待后的流式吐字速率（tok/s）
  estimatedCostUsd: number; // 等效成本（USD）
  cacheSavedUsd: number; // 缓存节省成本（USD）
  shareOfTotalTokens: number; // 占全局总 Token 比例（0 ~ 1）
}

/** 按工作区/项目维度聚合项 */
export interface WorkspaceUsageBreakdown {
  workspaceName: string; // 项目短名称
  workspacePath: string; // 本地路径
  conversationCount: number; // 会话数
  subagentCount: number; // 子代理会话数
  callCount: number; // LLM 调用次数
  inputTokens: number; // 未缓存输入 Token
  cacheReadTokens: number; // 缓存读取 Token
  outputTokens: number; // 输出 Token
  totalTokens: number; // 总 Token
  cacheHitRate: number; // 缓存命中率（0 ~ 1）
  estimatedCostUsd: number; // 等效成本（USD）
  lastActiveAt: string; // 最近活跃时间
  shareOfTotalTokens: number; // 占全局总 Token 比例（0 ~ 1）
  cacheTtl?: CacheTtlSummary; // 该项目维度实测缓存 TTL 摘要与 6 档衰减曲线
}

/** 全局 KPI 汇总指标 */
export interface GlobalKpiTotals {
  conversationCount: number; // 命中筛选条件的会话总数
  subagentCount: number; // 其中子代理会话数
  callCount: number; // LLM 推理总次数
  inputTokens: number; // 累计未缓存输入 Token
  cacheReadTokens: number; // 累计缓存读取 Token
  outputTokens: number; // 累计总输出 Token
  thinkingTokens: number; // 累计思考 Token
  responseTokens: number; // 累计回复 Token
  totalTokens: number; // 累计总处理 Token
  localTotalTokens?: number; // 当前视图中本机产生的 Token（仅存在副机同步数据时返回）
  peerTotalTokens?: number; // 当前视图中远端副机同步上来的 Token（仅存在副机同步数据时返回）
  localEstimatedCostUsd?: number; // 当前视图中本机产生的等效 API 成本（USD，仅存在副机同步数据时返回）
  peerEstimatedCostUsd?: number; // 当前视图中远端副机同步上来的等效 API 成本（USD，仅存在副机同步数据时返回）
  cacheHitRate: number; // 全局 Prompt 缓存命中率（0 ~ 1）
  avgLatencyMs: number; // 平均单步推理耗时（毫秒）
  avgTtftMs: number; // 平均首包延迟 TTFT（毫秒）
  avgOutputTps: number; // 端到端平均输出速率（tok/s）
  avgStreamingTps: number; // 扣除首包等待后的流式吐字速率（tok/s）
  estimatedCostUsd: number; // 累计等效 API 成本（USD）
  cacheSavedUsd: number; // 累计因缓存节省的等效成本（USD）
  todayTotalTokens: number; // 今日消耗总 Token
  todayEstimatedCostUsd: number; // 今日等效成本（USD）
}

/** 数据源健康与扫描诊断信息 */
export interface DataSourceHealth {
  dataDir: string; // 实际扫描的 AntiGravity 数据根目录
  exists: boolean; // 目录是否存在
  summaryDbAvailable: boolean; // conversation_summaries.db 是否可读
  conversationDbCount: number; // 发现的 conversations/*.db 数量
  transcriptCount: number; // 发现的 transcript.jsonl 数量
  sqliteReadMode: "wal-readonly" | "immutable-fallback" | "none"; // SQLite 读取模式
  scanDurationMs: number; // 本次扫描聚合耗时（毫秒）
  scannedAt: string; // 本次扫描完成时间（ISO-8601）
  warnings: string[]; // 非致命告警列表
}

/** 上下文压缩提醒 Hook 运行健康等级 */
export type CompactHookHealthLevel = "ok" | "warn" | "error" | "disabled" | "unavailable";

/** 上下文压缩提醒 Hook 实时体检快照（配置 + 路径 + 多端日志状态 + 当前阈值） */
export interface CompactHookHealth {
  status: CompactHookHealthLevel; // ok 绿灯 / warn 黄灯 / error 红灯 / disabled 已关闭 / unavailable 无本机环境
  summary: string; // 一句话中文结论
  detail: string; // 详细说明与建议动作
  canRepair: boolean; // 是否支持点击一键修复或重新启用
  needsRestart: boolean; // 磁盘配置已更新但当前客户端尚未重启加载
  checkedAt: string; // 体检时间（ISO-8601）
  recentErrorCount: number; // 当前进程日志中命中的报错次数
  lastErrorAt?: string; // 最近一次报错时间（MM-DD HH:mm:ss）
  lastErrorSnippet?: string; // 最近一次报错摘要
  thresholdTokens?: number; // 当前生效提醒阈值（tokens，默认 400000）
  thresholdK?: number; // 当前生效提醒阈值（K，默认 400）
  thresholdSource?: "default" | "file" | "env"; // 阈值来源（默认 / 本地配置 / 环境变量）
  thresholdLockedByEnv?: boolean; // 是否被 MITOK_COMPACT_THRESHOLD_K 环境变量锁定
}

/** 配额周期筛选模式（对齐官方 5 小时短周期与 7 天周上限双层机制，并支持任意历史周周期窗口） */
export type QuotaCycleMode =
  | "5h"
  | "prev-5h"
  | "7d"
  | "prev-7d"
  | "today"
  | "all"
  | `window:${number}:${number}`;

/** 可选的 7 天周周期账期条目 */
export interface QuotaCycleOption {
  key: QuotaCycleMode; // 周期筛选键（当前周为 "7d"，历史周为 "window:<startMs>:<endMs>"）
  startMs: number; // 周期起点毫秒时间戳
  endMs: number; // 周期终点毫秒时间戳
  totalTokens: number; // 该周期内消耗总 Token
  isCurrent: boolean; // 是否为当前活跃 7d 周周期
}

/** 基于本地调用时间线推算的双层配额周期状态与重置倒计时摘要 */
export interface QuotaCycleInfo {
  mode: QuotaCycleMode; // 当前生效的周期模式
  label: string; // 当前周期可读名称
  windowStart: string; // 当前周期起点 ISO-8601（all 模式为空串）
  windowEnd: string; // 当前周期终点/预计重置时刻 ISO-8601（all 模式为空串）
  resetsInMs: number; // 距离当前活跃周期重置剩余毫秒数（已重置或历史周期为 0）
  isIdleReset: boolean; // 当前周期是否已过重置时刻、处于满血待下次调用触发态
  active5hTokens: number; // 当前活跃 5h 周期累计消耗 Token
  active5hResetsAt: string; // 当前活跃 5h 周期预计重置时刻 ISO（待触发态为空串）
  active7dTokens: number; // 当前活跃 7d 周周期累计消耗 Token
  active7dResetsAt: string; // 当前活跃 7d 周周期预计重置时刻 ISO（待触发态为空串）
  available7dCycles?: QuotaCycleOption[]; // 全部可选的 7 天周周期列表（按时间倒序）
}

/** 本地与云端数据源类型（原生 Antigravity / T3 Code 隔离账号实例 / Pi 独立会话源 / 独立 Claude 订阅池 / 自定义目录） */
export type DataSourceKind = "native" | "t3" | "pi" | "claude" | "custom";

/** 单账号下单个配额池的 7d 周剩余摘要（供顶部多账号卡片直接展示） */
export interface SourcePoolQuotaBadge {
  remainingPct: number; // 周剩余百分比（0 ~ 100，精确到 0.1）
  source: "live" | "calibrated"; // live: agy 官方实时同步；calibrated: 基于手工校准推算
  resetTime?: string; // 可选预计重置时刻 ISO-8601
  updatedAt?: string; // 采样或校准时刻 ISO-8601
}

/** 第三方 Google AI Ultra 独立池（Pi / omp / OpenCode）额度上限与 429 触顶状态 */
export interface ThirdPartyQuotaStatus {
  capUsd: number; // 周期内额度上限（由官方周满额反算判定：20x 为 200 USD，5x 为 60 USD；无周满额基线时默认 200）
  tier?: "20x" | "5x"; // 生效档位（由官方周满额反算判定或默认 20x）
  weeklyFullCostUsd?: number; // 用于判定档位的官方 7d 周满额反算参考值（USD）
  usedUsd: number; // 当前固定周期内该第三方池汇总已用等效成本（USD）
  sourceUsedUsd: number; // 当前数据源自身在当前固定周期内的等效成本（USD）
  remainingUsd: number; // 剩余可用等效金额（USD，触顶或 429 时为 0）
  usedPct: number; // 已用百分比（0 ~ 100，触顶或 429 时为 100）
  remainingPct: number; // 剩余百分比（0 ~ 100，精确到 0.1；触顶或 429 时为 0）
  limitReached: boolean; // 是否已达到上限（usedUsd >= capUsd 或命中活跃 429 报错）
  limitReason?: "cap" | "429" | "both"; // 达到上限的触发原因
  rateLimit429Count: number; // 周期内观测到的 429 报错次数
  lastRateLimit429At?: string; // 最近一次 429 报错时刻 ISO-8601
  lastRateLimit429Message?: string; // 最近一次 429 报错摘要（单行截断）
  windowDays: number; // 统计周期天数（默认 30）
  windowStart?: string; // 固定周期起点 ISO-8601（默认 2026-12-10T00:00:00.000Z）
  windowEnd?: string; // 固定周期终点 ISO-8601（默认 2027-01-09T23:59:59.999Z）
}

/** 单台/单账号独立 Claude 订阅 5h + 7d 官方限额快照 */
export interface ClaudeAccountQuotaSnapshot {
  host: string; // 账号/机器短标识（如 A / B）
  label: string; // 展示短名（如 A / B）
  sessionUsedPct: number | null; // 5h 官方已用百分比（0 ~ 100）
  sessionRemainingPct: number | null; // 5h 剩余百分比（0 ~ 100）
  sessionResetsAt?: string; // 5h 预计重置时刻 ISO-8601
  weekUsedPct: number | null; // 7d 官方已用百分比（0 ~ 100）
  weekRemainingPct: number | null; // 7d 剩余百分比（0 ~ 100）
  weekResetsAt?: string; // 7d 预计重置时刻 ISO-8601
  limitHit?: "session" | "week" | null; // 当前限流触顶类型
  limitResetsAt?: string; // 限流解除时刻 ISO-8601
  source?: "claude-usage" | "ccusage-fallback"; // 采样来源（官方 CLI / 本地兜底）
  sessionWindowCostUsd?: number; // 当前活跃 5h 窗口（对齐官方重置）累计等效成本（USD）
  sessionWindowTokens?: number; // 当前活跃 5h 窗口累计总 Token
  weekWindowCostUsd?: number; // 当前活跃 7d 窗口（对齐官方重置）累计等效成本（USD）
  weekWindowTokens?: number; // 当前活跃 7d 窗口累计总 Token
  updatedAt: string; // 采样时刻 ISO-8601
}

/** 合并后的独立 Claude 订阅池双窗口限额状态（A + B 统一展示，与 Antigravity / Gemini 池彻底隔离） */
export interface ClaudePoolQuotaStatus {
  sessionRemainingPct: number | null; // 合并 5h 剩余百分比（各有效账号均值）
  weekRemainingPct: number | null; // 合并 7d 剩余百分比（各有效账号均值）
  sessionUsedPct: number | null; // 合并 5h 已用百分比
  weekUsedPct: number | null; // 合并 7d 已用百分比
  sessionWindowCostUsd?: number; // 当前活跃 5h 窗口累计等效成本（USD，供反算 5h 预计满额）
  sessionWindowTokens?: number; // 当前活跃 5h 窗口累计总 Token
  weekWindowCostUsd?: number; // 当前活跃 7d 窗口累计等效成本（USD，供反算 7d 预计满额）
  weekWindowTokens?: number; // 当前活跃 7d 窗口累计总 Token
  anyLimitHit: boolean; // 任一账号处于触顶暂停态
  allLimitHit: boolean; // 全部账号均已触顶暂停
  earliestSessionResetAt?: string; // 最早 5h 重置时刻 ISO-8601
  earliestWeekResetAt?: string; // 最早 7d 重置时刻 ISO-8601
  updatedAt: string; // 最新一次上报时刻 ISO-8601
  accounts: ClaudeAccountQuotaSnapshot[]; // 各组成账号 5h/7d 明细
}

/** 单个本地数据源（账号实例）汇总信息 */
export interface DataSourceInfo {
  id: string; // 唯一数据源 ID（如 native、t3:antigravity）
  label: string; // 可读展示名称（如 原生 Antigravity 或 T3 settings.json displayName）
  kind: DataSourceKind; // 数据源类型
  dataDir: string; // 实际扫描目录绝对路径
  exists: boolean; // 目录是否存在
  conversationCount: number; // 当前筛选条件下命中会话数
  callCount: number; // 当前筛选条件下 LLM 调用数
  totalTokens: number; // 当前筛选条件下总 Token
  todayTotalTokens: number; // 今日消耗总 Token
  todayEstimatedCostUsd: number; // 今日等效 API 成本（USD）
  estimatedCostUsd: number; // 当前筛选条件下等效 API 成本（USD）
  cacheHitRate: number; // 当前筛选条件下缓存命中率（0 ~ 1）
  lastActiveAt: string; // 最近活跃时间 ISO-8601
  accountKey?: string; // 匿名 16 位邮箱单向哈希（供跨机同账号自动归并，不暴露明文邮箱）
  accountEmail?: string; // 仅本机看板展示用的完整账号邮箱（推送远端镜像与跨机账本前自动剥离）
  mergedKinds?: DataSourceKind[]; // 若按 Google 账号自动合并了多端目录（如 T3 + 原生），列出所含端类型
  weeklyQuota?: {
    gemini?: SourcePoolQuotaBadge; // Gemini 池当前 7d 周剩余摘要
    claude?: SourcePoolQuotaBadge; // Claude 池当前 7d 周剩余摘要
  };
  thirdPartyQuota?: ThirdPartyQuotaStatus; // 第三方 Google AI Ultra 独立池上限与 429 状态（仅 kind="pi" 源返回）
  claudeQuota?: ClaudePoolQuotaStatus; // 独立 Claude 订阅池 5h + 7d 双窗口限额状态（仅 kind="claude" 源返回）
}

/** 查询过滤参数 */
export interface TelemetryFilterOptions {
  source?: string; // 可选数据源 ID（"all" 表示合并全部本机数据源）
  cycle?: QuotaCycleMode; // 配额周期模式（5h / prev-5h / 7d / prev-7d / today / all）
  days?: number; // 最近 N 天（CLI 兼容参数，不传或 0 表示全部时间）
  workspace?: string; // 按项目名或路径过滤
  model?: string; // 按模型名或配额池过滤
  peer?: string; // 可选：仅查看指定远端副机（peerId）或本机（"local"）的独立统计
  search?: string; // 按标题/提示词/会话 ID 模糊搜索
  includeArchived?: boolean; // 是否包含归档会话（默认 true）
  forceRefresh?: boolean; // 是否跳过文件缓存强制重扫
  nodeLimit?: number; // 可选调用时间线尾节点上限（0 表示跳过生成，默认 5000）
  nowMs?: number; // 可选基准当前毫秒时间戳（供单测确定性校验周期切分）
}

/** 由 agy 官方 statusLine 桥接写入的单配额池实时周剩余快照 */
export interface LivePoolQuotaSnapshot {
  remainingPct: number; // 官方周剩余百分比（0 ~ 100，精确到 0.1）
  resetTime: string; // 官方预计重置时刻 ISO-8601
  updatedAt: string; // 最近一次由 agy statusLine 推送写入时刻 ISO-8601
  windowStart?: string; // 该采样归属的当前 7d 池周期起点 ISO-8601
  poolCostUsdAtSample?: number; // 截至采样时刻该池全工作区累计等效成本（USD）
  poolTokensAtSample?: number; // 截至采样时刻该池全工作区累计总 Token
}

/** 全机成就累计 Token 按来源拆解（本机在用 / 远端同步 / 本机停用历史） */
export interface LifetimeTokenBreakdown {
  localTokens: number; // 当前主机活跃账号全历史 Token
  peerTokens: number; // 全部副机同步累计 Token（含副机上报的窗外全历史）
  archivedTokens?: number; // 本机已停用/隐藏账号保留计入成就的历史 Token
}

/** 周期环比摘要（当前 7d 窗口对比紧邻上一 7d 窗口） */
export interface CycleComparisonSummary {
  prevWindowStart: string; // 上一对比周期起点 ISO-8601
  prevWindowEnd: string; // 上一对比周期终点 ISO-8601
  prevTotalTokens: number; // 上周期总 Token
  prevEstimatedCostUsd: number; // 上周期等效成本（USD）
  prevCacheHitRate: number; // 上周期缓存命中率（0 ~ 1）
  prevCallCount: number; // 上周期 LLM 调用总次数
  tokensDeltaPct: number | null; // 总 Token 环比增减百分比（上周期为 0 时为 null）
  costDeltaPct: number | null; // 等效成本环比增减百分比（上周期为 0 时为 null）
  cacheHitRateDeltaPp: number | null; // 缓存命中率环比百分点变化（如 +2.4 表示 +2.4pp）
  callsDeltaPct: number | null; // 调用次数环比增减百分比
}

/** 单台远端副机的同步健康状态摘要 */
export interface PeerSyncStatus {
  peerId: string; // 副机唯一标识（如 office-mac）
  label: string; // 副机展示名称（如 公司 Mac）
  syncedAt: string; // 最近一次上报时间 ISO-8601
  ageMs: number; // 距离当前时刻的同步滞后毫秒数
  status: "online" | "stale" | "offline"; // <=30m 在线 / <=6h 滞后 / >6h 离线
  conversationCount: number; // 当前同步在窗会话数
  hasLifetimeBaseline: boolean; // 是否已上报超出明细窗的全历史累计基线
  totalTokens?: number; // 当前视图下该副机在窗总 Token
  estimatedCostUsd?: number; // 当前视图下该副机在窗等效成本（USD）
}

/** 当前视图下本机（宿主主机）的独立汇总摘要（存在副机设备栏时透出，供本机/副机拆分切换） */
export interface HostDeviceSummary {
  conversationCount: number; // 当前视图下本机在窗会话数
  totalTokens: number; // 当前视图下本机在窗总 Token
  estimatedCostUsd: number; // 当前视图下本机在窗等效成本（USD）
}

/** /api/summary 返回的完整看板载荷 */
export interface DashboardSummaryPayload {
  health: DataSourceHealth; // 数据源健康状态
  totals: GlobalKpiTotals; // 顶部核心指标
  prevCycleComparison?: CycleComparisonSummary; // 当前 7d 周期相对上一 7d 周期的环比指标
  peerStatuses?: PeerSyncStatus[]; // 远端副机实时同步健康状态清单
  hostDevice?: HostDeviceSummary; // 存在副机设备栏时透出的本机在窗消耗摘要
  lifetimeTotalTokens?: number; // 全机全账号全历史累计总 Token（含本机、副机与本机停用历史，专供全局成就头像解锁）
  lifetimeBreakdown?: LifetimeTokenBreakdown; // 全机成就累计按本机/同步/停用历史拆解
  quotaWindow?: QuotaCycleInfo; // 当前选中配额池的 5h/7d 周期窗口与预计重置信息
  callTimeline: CallNodePoint[]; // 按时间升序排列的模型调用增量节点序列
  dailyTrend: UsageTimeBucket[]; // 按天趋势桶
  byModel: ModelUsageBreakdown[]; // 模型拆解列表
  byWorkspace: WorkspaceUsageBreakdown[]; // 项目工作区拆解列表
  conversations: ConversationUsageSummary[]; // 会话列表（默认按最近活跃或总消耗排序）
  availableWorkspaces: string[]; // 全量可选工作区筛选项
  availableModels: string[]; // 全量可选模型筛选项
  cacheTtl?: CacheTtlSummary; // 当前筛选范围全局实测缓存 TTL 摘要与 6 档衰减曲线
  liveQuota?: Record<string, LivePoolQuotaSnapshot>; // 若本机装有 agy CLI 并接入 statusLine，返回各池实时官方周剩余
  thirdPartyQuota?: ThirdPartyQuotaStatus; // 当前聚焦第三方 Google AI Ultra 独立池时的上限与 429 状态
  claudeQuota?: ClaudePoolQuotaStatus; // 当前聚焦独立 Claude 订阅池时的 5h + 7d 双窗口限额状态
  activeSource?: string; // 当前选中的数据源 ID（多源模式下为 "all" 或单账号 ID）
  sources?: DataSourceInfo[]; // 本机发现的全部数据源及各自消耗拆解（仅多源或显式启用时返回）
}

/** 供 HTTP 服务与 CLI 注入的遥测提供者接口 */
export interface QuotaResetEvent {
  id: string; // 重置记录唯一 ID
  timestamp: string; // 重置发生时刻 ISO-8601
  pool: "all" | "gemini" | "claude"; // 影响的配额池
  note: string; // 可选备注说明
  source?: "shared" | "local"; // 记录来源：仓库公共强制重置 / 本机个人登记
  keepCycleEnd?: boolean; // 仅重置/补满额度但沿用原周期既定到期时刻（不顺延至 timestamp + 7d）
}

/** 单配额池周满额反算校准快照（按 pool + windowStart 持久化至本机 ~/.hamiji-sta/calibrations.json） */
export interface WeeklyQuotaCalibration {
  remainingPct: number; // 校准时官方 Usage 面板显示的周剩余百分比（0 ~ 99.9）
  calibratedCostUsd: number; // 校准时刻本周期已消耗等效 API 成本（USD）
  calibratedTokens: number; // 校准时刻本周期已消耗总 Token
  calibratedAt: string; // 校准时间 ISO-8601
  externalCostUsd?: number; // 可选：本周期另一端手动补录消耗（USD），仅用于校准周满额反算
}

export interface TelemetryProvider {
  getSummary(options?: TelemetryFilterOptions): DashboardSummaryPayload;
  getConversationDetail(conversationId: string, source?: string, includeGroup?: boolean): ConversationDetail | null;
  getHealth(source?: string): DataSourceHealth;
  getSources?(): DataSourceInfo[];
  getSourceMetas?(): Array<Pick<DataSourceInfo, "id" | "label" | "kind" | "dataDir" | "accountEmail">>;
  getResets?(source?: string): QuotaResetEvent[];
  addReset?(
    input: { timestamp: string; pool: "all" | "gemini" | "claude"; note?: string },
    source?: string
  ): QuotaResetEvent[];
  deleteReset?(id: string, source?: string): QuotaResetEvent[];
  getCalibrations?(source?: string): Record<string, WeeklyQuotaCalibration>;
  getCalibrationsState?(source?: string):
    | { ok: true; calibrations: Record<string, WeeklyQuotaCalibration>; initialized: boolean }
    | { ok: false; error: string };
  isCalibrationsInitialized?(source?: string): boolean;
  setCalibration?(
    key: string,
    value: WeeklyQuotaCalibration,
    options?: { source?: "manual" | "auto" },
    sourceId?: string
  ): Record<string, WeeklyQuotaCalibration>;
  migrateCalibrationsBatch?(
    entries: Record<string, WeeklyQuotaCalibration>,
    sourceId?: string
  ): { conflict: boolean; calibrations: Record<string, WeeklyQuotaCalibration> };
  deleteCalibration?(key: string, deletedAt?: string, sourceId?: string): Record<string, WeeklyQuotaCalibration>;
}

/** 车主对单成员下发的轻量管控动作（正常 / 重点提醒 / 建议暂停） */
export type FamilyMemberAction = "normal" | "warn" | "pause";

/** 家庭拼车单个成员配置（支持 1 人自用或 2~N 人共享总池） */
export interface FamilyMemberConfig {
  id: string; // 成员稳定唯一标识（如 owner / m-a1b2c3）
  label: string; // 成员显示名称（如 车主 / 张三）
  weight: number; // 份额权重（>0，默认 1 表示均分，支持按出资比例自定义）
  bonusPct?: number; // 车主临时加额百分比（如 10 表示本周期个人预算临时上浮 +10%）
  action?: FamilyMemberAction; // 车主管控动作（normal / warn / pause）
  isOwner?: boolean; // 是否绑定主看板本机/车主快照消耗（免重复配置副机上报）
  token?: string; // 成员专属上报令牌（仅管理员解锁态可见，普通只读访客不返回）
  hasToken?: boolean; // 只读视图用：标记是否已签发专属上报令牌
  createdAt?: string; // 加入时间 ISO-8601
}

/** 家庭拼车总池规则配置（默认内置 80%/100% 提醒与重置前宽限，无需手动繁琐填写） */
export interface FamilyRulesConfig {
  poolName: string; // 车队/共享池可读名称（如 Google 5 人家庭车）
  warnPct: number; // 个人份额预警线（%，默认 80）
  limitPct: number; // 个人份额红线（%，默认 100）
  graceHoursBeforeReset: number; // 重置前宽限小时数（默认 24）
  graceMinPoolRemainingPct: number; // 重置前触发宽限放开的最低总池剩余（%，默认 40）
}

/** 单个家庭成员在当前筛选周期下的实时分摊统计行 */
export interface FamilyMemberSummary {
  id: string; // 成员 ID
  label: string; // 成员名称
  isOwner?: boolean; // 是否为车主本机绑定席位
  weight: number; // 基准份额权重
  bonusPct: number; // 临时加额百分比
  baseSharePct: number; // 基准应得总池占比（0 ~ 100，如 5 人均分为 20）
  effectiveSharePct: number; // 含临时加额后的有效占比（0 ~ 200）
  action: FamilyMemberAction; // 车主下发管控动作
  costUsd: number; // 本周期累计等效 API 成本（USD）
  todayCostUsd: number; // 今日等效成本（USD）
  totalTokens: number; // 本周期累计总 Token
  callCount: number; // 本周期调用次数
  cacheHitRate: number; // 本周期 Prompt 缓存命中率（0 ~ 1）
  highContextCalls: number; // 单步 Prompt ≥400K 的重上下文调用次数
  shareOfReportedPct: number; // 占全车已上报总消耗的百分比（0 ~ 100）
  usedPoolPct: number | null; // 占官方总池的百分比（结合官方总池已用%自动平分折算，无需填美元上限）
  usedPctOfFairShare: number | null; // 占个人应得份额的百分比（如已用 18% / 应得 20% = 90%）
  budgetUsd: number | null; // 可选：已校准总池时的个人参考美元上限
  status: "ok" | "warn" | "over" | "paused" | "grace"; // 当前公平状态
  deviceCount: number; // 已归集到此成员名下的设备数
  lastSeenAt: string; // 最近上报/活跃时间 ISO-8601
  offlineHours: number | null; // 距最近心跳的小时数（未上报过为 null）
}

/** 下发至成员本机 ~/.config/mitok/family-budget.json 的轻量预算护栏载荷 */
export interface FamilyBudgetStatus {
  poolName: string; // 车队名称
  memberId: string; // 当前成员 ID
  memberLabel: string; // 当前成员名称
  cycle: string; // 统计周期（默认 7d）
  usedCostUsd: number; // 本人本周期已用等效美元
  usedPoolPct: number | null; // 本人已占官方总池百分比
  fairSharePct: number; // 本人应得总池百分比（如 20）
  usedPctOfShare: number | null; // 本人已用占个人份额百分比
  shareOfReportedPct: number; // 本人占全车已报总消耗百分比
  poolRemainingPct: number | null; // 官方总池剩余百分比
  resetTime: string; // 官方总池预计重置时间 ISO-8601
  resetInHours: number | null; // 距重置剩余小时数
  warnPct: number; // 预警阈值 %
  limitPct: number; // 红线阈值 %
  graceActive: boolean; // 当前是否处于重置前余量宽限期
  ownerAction: FamilyMemberAction; // 车主管控动作
  bonusPct: number; // 车主临时加额 %
  status: "ok" | "warn" | "over" | "paused" | "grace"; // 综合状态
  remoteUrl?: string; // 远程看板地址（供本机一键跳转）
  updatedAt: string; // 生成时刻 ISO-8601
}

/** 通用 Supabase / PostgREST 兼容云端同步状态（SSO / OAuth 登录与家庭组邀请码元数据） */
export interface FamilyCloudState {
  configured: boolean; // 本机是否已配置云端 BaaS（Supabase 或兼容实例）地址
  loggedIn: boolean; // 当前用户是否已通过 OAuth/SSO/邮箱登录
  url: string; // 云端 BaaS API 地址（不含密钥）
  authProvider: string; // OAuth/SSO Provider 名称（留空则走邮箱密码登录）
  providerLabel: string; // 登录按钮展示名（如 云端账号 / Google / GitHub）
  userUid?: string; // 当前登录用户 UID
  userLabel?: string; // 当前登录用户显示名
  activeGroupId?: string; // 当前选中的云端家庭组 ID
  activeGroupName?: string; // 当前云端家庭组名称
  inviteCode?: string; // 当前家庭组 8 位邀请码（同组成员可见，供拉人入车）
  seatCount?: number; // 家庭组设定总人数（用于平分总池百分比）
  isGroupOwner?: boolean; // 当前用户是否为该家庭组车主
  arenaOptIn?: boolean; // 是否已开启自愿同步至线上 Token 榜单竞技台（默认 false）
  arenaAlias?: string; // 榜单竞技台显示花名（留空默认用 SSO 姓名或匿名代号）
  arenaAnonymous?: boolean; // 是否以匿名花名身份展示在榜单竞技台
  arenaUrl?: string; // 可选：统一线上竞技台与家庭车看板网址
  familySourceId?: string; // 兼容字段：单选时为源 ID，多选时为逗号拼接，留空或 "all" 表示全部账号
  familySourceIds?: string[]; // 家庭车上报绑定的本机数据源 ID 列表（空数组表示全部账号；支持多选合并上报；榜单始终统计全部）
  availableSources?: Array<{ id: string; label: string; accountEmail?: string }>; // 本机发现的本地数据源列表（多账号时供家庭车单独绑定，本机侧附带完整邮箱便于识别）
  error?: string; // 最近一次云端请求错误提示
  groups: Array<{ id: string; name: string; seatCount: number; inviteCode: string; isOwner: boolean }>;
}

/** GET /api/family 返回的家庭拼车完整看板载荷（本地、远程与云端 Supabase 统一契约） */
export interface FamilyDashboardPayload {
  mode: "remote" | "local"; // 当前服务运行模式
  configured: boolean; // 是否已启用家庭车配置
  canManage: boolean; // 当前会话是否具备车主管理写权限
  requiresAdminUnlock?: boolean; // 远程模式下需输入车主口令解锁管理时为 true
  remoteUrl?: string; // 已检测到的远程看板地址（供生成上车命令）
  localMemberBudget?: FamilyBudgetStatus | null; // 成员本机拉回的拼车预算状态快照
  cloud?: FamilyCloudState; // 可选：通用 Supabase / 兼容 BaaS 云同步与家庭组状态
  config: {
    enabled: boolean;
    rules: FamilyRulesConfig;
    members: FamilyMemberConfig[];
  };
  pool: {
    cycle: string;
    model: string;
    reportedTotalCostUsd: number;
    reportedTotalTokens: number;
    reportedCallCount: number;
    officialRemainingPct: number | null;
    officialResetTime: string;
    officialResetInHours: number | null;
    estimatedPoolCapUsd: number | null;
    capSource: "manual" | "calibrated" | "official" | "none";
    impliedPoolUsedUsd: number | null;
    unattributedCostUsd: number | null;
    unattributedPct: number | null;
    graceActive: boolean;
    memberCount: number;
    activeMemberCount: number;
    syncedAt: string;
  };
  members: FamilyMemberSummary[];
}
