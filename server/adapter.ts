/**
 * Input: ../src/types/telemetry 领域契约类型。
 * Output: 导出 TelemetryScanSnapshot、TelemetryAdapter 轻量数据源适配器契约与 createAdapterRegistry 适配器注册辅助器。
 * Pos: 面向开源多 CLI 遥测扩展的极简适配边界层（server/adapter.ts），兼容 combineScanners 与未来 Claude Code / Codex CLI 账本接入。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import type { ConversationDetail, DataSourceHealth, DataSourceKind } from "../src/types/telemetry";

/** 单次观测到的上游 429 限流/触顶报错事件 */
export interface RateLimit429Event {
  timestamp: string; // 报错发生时刻 ISO-8601
  message?: string; // 截断后的单行报错摘要
}

/** Antigravity 单池配额耗尽报错事件（如 Individual quota reached / baseline quota will refresh on ...） */
export interface PoolQuotaExhaustedEvent {
  pool: "pool:gemini" | "pool:claude"; // 归属配额池
  timestamp: string; // 报错发生时刻 ISO-8601
  resetTime?: string; // 若报错文案含官方刷新时刻（YYYY/MM/DD HH:mm:ss），解析为 ISO-8601
  message?: string; // 截断后的单行报错摘要
}

/** 单次遥测扫描快照结果 */
export interface TelemetryScanSnapshot {
  conversations: ConversationDetail[]; // 标准化会话明细列表
  health: DataSourceHealth; // 扫描健康状态与耗时
  version: number; // 变更单调递增版本号
  rateLimit429Events?: RateLimit429Event[]; // 可选：扫描过程中观测到的 429 限流报错事件
  quotaExhaustedEvents?: PoolQuotaExhaustedEvent[]; // 可选：Antigravity 会话中捕获的单池配额耗尽报错事件
}

/** 面向外部 CLI / 自定义日志源的轻量只读遥测适配器契约 */
export interface TelemetryAdapter {
  readonly id: string; // 适配器唯一标识（如 antigravity / claude-code / codex-cli）
  readonly label: string; // 展示名称
  readonly kind: DataSourceKind; // 归属数据源分类
  peek?(maxAgeMs?: number): TelemetryScanSnapshot | null; // 可选零阻塞内存快照读取
  scan(forceRefresh?: boolean): TelemetryScanSnapshot; // 执行增量或全量扫描
}

/** 创建轻量遥测适配器注册表（去重注册、按注册顺序遍历） */
export function createAdapterRegistry(initial: TelemetryAdapter[] = []) {
  const byId = new Map<string, TelemetryAdapter>();
  for (const item of initial) {
    if (item?.id) byId.set(item.id, item);
  }
  return {
    register(adapter: TelemetryAdapter): void {
      if (!adapter?.id) throw new Error("TelemetryAdapter 必须提供非空 id");
      byId.set(adapter.id, adapter);
    },
    get(id: string): TelemetryAdapter | undefined {
      return byId.get(id);
    },
    list(): TelemetryAdapter[] {
      return [...byId.values()];
    },
  };
}
