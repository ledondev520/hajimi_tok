/**
 * Input: @/types/telemetry WeeklyQuotaCalibration、GlobalKpiTotals、LivePoolQuotaSnapshot、QuotaCycleInfo 类型。
 * Output: 导出 resolveLiveWeeklyCalibration、selectActiveWeeklyCalibration、classifyExternalCostInput、classifyRemainingPctInput、applyRemainingPctInputGate 与 mergeCalibrationDraftPatch（双框原子合并纯函数，消除周剩%与另端$防抖互踩）。
 * Pos: 周配额校准纯校验、择优与双输入框原子草稿合并层（src/lib/calibrationDraft.ts），由 useWeeklyCalibration.ts 复用并透传导出以保持单文件 <=800 行。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import type {
  GlobalKpiTotals,
  LivePoolQuotaSnapshot,
  QuotaCycleInfo,
  WeeklyQuotaCalibration,
} from "@/types/telemetry";

/** 根据当前 7d 窗口与官方实时快照构造有效周校准对象（跨窗或非法值返回 null） */
export function resolveLiveWeeklyCalibration(
  liveQuota: LivePoolQuotaSnapshot | undefined,
  quotaWindow: QuotaCycleInfo | undefined,
  totals: Pick<GlobalKpiTotals, "estimatedCostUsd" | "totalTokens">
): WeeklyQuotaCalibration | null {
  if (!liveQuota || !quotaWindow?.windowStart || quotaWindow.mode !== "7d") return null;
  if (!Number.isFinite(liveQuota.remainingPct) || liveQuota.remainingPct < 0 || liveQuota.remainingPct >= 100) {
    return null;
  }
  if (liveQuota.windowStart && liveQuota.windowStart !== quotaWindow.windowStart) return null;
  const liveMs = Date.parse(liveQuota.updatedAt);
  const startMs = Date.parse(quotaWindow.windowStart);
  const endMs = quotaWindow.windowEnd ? Date.parse(quotaWindow.windowEnd) : 0;
  if (!Number.isFinite(liveMs) || (startMs > 0 && liveMs < startMs) || (endMs > 0 && liveMs >= endMs)) {
    return null;
  }
  const sampleCostUsd =
    typeof liveQuota.poolCostUsdAtSample === "number" && liveQuota.poolCostUsdAtSample >= 0
      ? liveQuota.poolCostUsdAtSample
      : totals.estimatedCostUsd;
  const sampleTokens =
    typeof liveQuota.poolTokensAtSample === "number" && liveQuota.poolTokensAtSample >= 0
      ? liveQuota.poolTokensAtSample
      : totals.totalTokens;
  if (sampleTokens <= 0) return null;
  return {
    remainingPct: Math.round(liveQuota.remainingPct * 10) / 10,
    calibratedCostUsd: sampleCostUsd,
    calibratedTokens: sampleTokens,
    calibratedAt: liveQuota.updatedAt,
  };
}

/** 在已保存校准与官方实时快照之间择优（只读镜像端优先采纳更新的实时快照，确保与顶栏一致） */
export function selectActiveWeeklyCalibration(
  stored: WeeklyQuotaCalibration | null,
  live: WeeklyQuotaCalibration | null,
  preferLive: boolean
): WeeklyQuotaCalibration | null {
  if (!preferLive || !live) return stored;
  if (!stored) return live;
  const liveMs = Date.parse(live.calibratedAt || "");
  const storedMs = Date.parse(stored.calibratedAt || "");
  const chosen = Number.isFinite(liveMs) && (!Number.isFinite(storedMs) || liveMs >= storedMs) ? live : stored;
  if (chosen === live && stored.externalCostUsd && stored.externalCostUsd > 0 && live.externalCostUsd === undefined) {
    return { ...live, externalCostUsd: stored.externalCostUsd };
  }
  return chosen;
}

/** 校验另端消耗美元输入：允许可选前置 $，空串归零，[0, 1_000_000] 保留两位小数 */
export function classifyExternalCostInput(
  raw: string
): { kind: "valid"; value: number } | { kind: "invalid" } {
  const cleaned = raw.trim().replace(/^\$\s*/, "");
  if (!cleaned) return { kind: "valid", value: 0 };
  const parsed = Number(cleaned);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1_000_000) return { kind: "invalid" };
  return { kind: "valid", value: Math.round(parsed * 100) / 100 };
}

export type RemainingPctInputAction =
  | { kind: "clear" }
  | { kind: "valid"; value: number }
  | { kind: "invalid" };

/** 校验周剩余百分比输入：空串清空，[0, 100) 有效，其余视为临时草稿 */
export function classifyRemainingPctInput(raw: string): RemainingPctInputAction {
  const trimmed = raw.trim();
  if (!trimmed) return { kind: "clear" };
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed >= 100) return { kind: "invalid" };
  return { kind: "valid", value: parsed };
}

/** 仅在输入为有效值或清空时才标记键已编辑并取消旧防抖定时器，防止非法草稿（如 100）误杀前一次有效写回 */
export function applyRemainingPctInputGate(
  raw: string,
  reqKey: string,
  userTouchedKeys: Set<string>,
  cancelPendingKey: (key: string) => void
): RemainingPctInputAction {
  const action = classifyRemainingPctInput(raw);
  if (action.kind === "invalid") return action;
  userTouchedKeys.add(reqKey);
  cancelPendingKey(reqKey);
  return action;
}

/**
 * 职责：在「周剩 %」与「另端 $」300ms 连续编辑或快速 Tab 切换时，以最新内存基线原子合并草稿字段，杜绝后编辑项覆写前一项未落盘值。
 * 参数：base — 当前最新已知校准记录（优先来自同步 Ref，退回 activeCalibration）；patch — 本次变更的字段补丁；nowIso — 校准时间戳。
 * 返回值：合并后的完整 WeeklyQuotaCalibration（缺少有效 remainingPct 时返回 null）。
 */
export function mergeCalibrationDraftPatch(
  base: WeeklyQuotaCalibration | null | undefined,
  patch:
    | {
        kind: "remainingPct";
        remainingPct: number;
        calibratedCostUsd: number;
        calibratedTokens: number;
      }
    | {
        kind: "externalCost";
        externalCostUsd: number;
      },
  nowIso = new Date().toISOString()
): WeeklyQuotaCalibration | null {
  if (patch.kind === "remainingPct") {
    const ext =
      base?.externalCostUsd && Number.isFinite(base.externalCostUsd) && base.externalCostUsd > 0
        ? base.externalCostUsd
        : undefined;
    return {
      remainingPct: patch.remainingPct,
      calibratedCostUsd: patch.calibratedCostUsd,
      calibratedTokens: patch.calibratedTokens,
      calibratedAt: nowIso,
      ...(ext !== undefined ? { externalCostUsd: ext } : {}),
    };
  }
  if (!base || !Number.isFinite(base.remainingPct) || base.remainingPct < 0 || base.remainingPct >= 100) {
    return null;
  }
  return {
    remainingPct: base.remainingPct,
    calibratedCostUsd: base.calibratedCostUsd,
    calibratedTokens: base.calibratedTokens,
    calibratedAt: nowIso,
    ...(patch.externalCostUsd > 0 ? { externalCostUsd: patch.externalCostUsd } : {}),
  };
}
