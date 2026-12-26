/**
 * Input: vitest、react-dom/server、@/lib/calibrationDraft、@/lib/quotaForecast、@/components/{ResetCountdownBadge,KpiWeeklyQuotaBar} 与 @/components/ui/tooltip。
 * Output: 验证底层边界修复与极简单行底栏：周校准双框原子草稿合并防互踩、单行克制配额底栏（无多余标签与徽章）、刷新成功绿字回执与 60s 顶栏倒计时组件渲染。
 * Pos: 周校准防互踩与底栏克制回归测试套件（tests/stitchUxUpgrades.test.tsx）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { QuotaCycleInfo } from "@/types/telemetry";
import { mergeCalibrationDraftPatch } from "@/lib/calibrationDraft";
import { computeQuotaBurnForecast } from "@/lib/quotaForecast";
import { TooltipProvider } from "@/components/ui/tooltip";
import { KpiWeeklyQuotaBar } from "@/components/KpiWeeklyQuotaBar";
import { ResetCountdownBadge } from "@/components/ResetCountdownBadge";

describe("Calibration draft atomic merge and restrained quota bar regressions", () => {
  it("merges remainingPct and externalCostUsd atomically without clobbering prior pending edits", () => {
    const step1 = mergeCalibrationDraftPatch(
      null,
      {
        kind: "remainingPct",
        remainingPct: 68.4,
        calibratedCostUsd: 46.4,
        calibratedTokens: 102_600_000,
      },
      "2026-12-26T10:00:00.000Z"
    );
    expect(step1).toEqual({
      remainingPct: 68.4,
      calibratedCostUsd: 46.4,
      calibratedTokens: 102_600_000,
      calibratedAt: "2026-12-26T10:00:00.000Z",
    });

    const step2 = mergeCalibrationDraftPatch(
      step1,
      { kind: "externalCost", externalCostUsd: 12.5 },
      "2026-12-26T10:00:00.150Z"
    );
    expect(step2?.remainingPct).toBe(68.4);
    expect(step2?.externalCostUsd).toBe(12.5);

    const step3 = mergeCalibrationDraftPatch(
      step2,
      {
        kind: "remainingPct",
        remainingPct: 64.0,
        calibratedCostUsd: 50.0,
        calibratedTokens: 110_000_000,
      },
      "2026-12-26T10:00:00.280Z"
    );
    expect(step3?.remainingPct).toBe(64.0);
    expect(step3?.externalCostUsd).toBe(12.5);

    const step4 = mergeCalibrationDraftPatch(step3, { kind: "externalCost", externalCostUsd: 0 });
    expect(step4?.externalCostUsd).toBeUndefined();
    expect(mergeCalibrationDraftPatch(null, { kind: "externalCost", externalCostUsd: 20 })).toBeNull();
  });

  it("keeps KpiWeeklyQuotaBar minimal without read-only/age pills while preserving refresh ok notice", () => {
    const nowMs = Date.parse("2026-12-26T14:00:00.000Z");
    const forecast = computeQuotaBurnForecast({
      remainingPct: 68.4,
      fullTokens: 412_000_000,
      fullCostUsd: 186.4,
      windowStart: new Date(nowMs - 4 * 86_400_000).toISOString(),
      windowEnd: new Date(nowMs + 3 * 86_400_000).toISOString(),
      nowMs,
    });
    expect(forecast).not.toBeNull();

    const html = renderToStaticMarkup(
      <TooltipProvider>
        <KpiWeeklyQuotaBar
          canWriteWeeklyCalibration={false}
          isCalibrationReadOnly
          calibrationSyncError=""
          activeCalibration={{
            remainingPct: 68.4,
            calibratedCostUsd: 46.4,
            calibratedTokens: 102_600_000,
            calibratedAt: "2026-12-26T13:55:00.000Z",
          }}
          draftPct="68.4"
          weeklyProjection={{ fullCostUsd: 186.4, fullTokens: 412_000_000 }}
          burnForecast={forecast}
          canRefreshQuota
          refreshingQuota={false}
          quotaRefreshNotice="已同步官方周剩"
          quotaRefreshNoticeTone="ok"
          onRemainingPctChange={() => {}}
          onDraftBlur={() => {}}
          onRefreshQuota={() => {}}
        />
      </TooltipProvider>
    );
    expect(html).not.toContain(">只读镜像");
    expect(html).not.toContain("日均");
    expect(html).toContain("满额 ≈ $186.40");
    expect(html).toContain("已同步官方周剩");
    expect(html).toContain("text-emerald-600");
  });

  it("renders ResetCountdownBadge with live countdown label", () => {
    const quotaWindow: QuotaCycleInfo = {
      mode: "7d",
      label: "当前 7d",
      windowStart: "2026-12-22T00:00:00.000Z",
      windowEnd: "2026-12-29T00:00:00.000Z",
      resetsInMs: 2 * 86_400_000,
      isIdleReset: false,
      active5hTokens: 0,
      active5hResetsAt: "",
      active7dTokens: 100_000_000,
      active7dResetsAt: "2026-12-29T00:00:00.000Z",
    };

    const html = renderToStaticMarkup(
      <TooltipProvider>
        <ResetCountdownBadge quotaWindow={quotaWindow} cycle="7d" hidden={false} />
      </TooltipProvider>
    );
    expect(html).toContain("后重置");
  });
});
