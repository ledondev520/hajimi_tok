/**
 * Input: vitest、node:fs、node:os、node:path、react-dom/server、@/lib/format、@/lib/useWeeklyCalibration、server/resetStore 与 @/components/KpiWeeklyQuotaBar。
 * Output: 验证另端消耗美元（externalCostUsd）反算口径、服务端校验与自动采样保值、输入解析/选择逻辑及底栏渲染行为。
 * Pos: 另端美元补录校准专项单测套件（tests/externalCalibration.test.tsx，独立新建以避免 engine.test.ts / uiSmoke.test.tsx 超 800 行上限）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { computeWeeklyQuotaProjection } from "@/lib/format";
import { classifyExternalCostInput, selectActiveWeeklyCalibration } from "@/lib/useWeeklyCalibration";
import { TooltipProvider } from "@/components/ui/tooltip";
import { KpiWeeklyQuotaBar } from "@/components/KpiWeeklyQuotaBar";
import { createCalibrationStore } from "../server/resetStore";
import { resolveSourceWeeklyFullCostUsd } from "../server/multiSourceHelpers";
import type { DashboardSummaryPayload } from "@/types/telemetry";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("externalCostUsd weekly quota calibration", () => {
  it("scales both USD and token projections when local spend exists, and stays USD-only when local spend is 0", () => {
    const scaled = computeWeeklyQuotaProjection(
      {
        remainingPct: 80,
        calibratedCostUsd: 2,
        calibratedTokens: 10_000_000,
        calibratedAt: "2026-12-21T02:00:00.000Z",
        externalCostUsd: 48,
      },
      2,
      10_000_000
    );
    expect(scaled).not.toBeNull();
    expect(scaled!.fullCostUsd).toBeCloseTo(250, 4);
    // 本机均价 5M / $1，合计 $50 折合 250M，按已用 20% 反算满额 1.25B
    expect(scaled!.fullTokens).toBeCloseTo(1_250_000_000, 0);
    expect(scaled!.estimatedRemainingPct).toBeCloseTo(80, 4);
    expect(scaled!.estimatedRemainingCostUsd).toBeCloseTo(200, 4);
    expect(scaled!.estimatedRemainingTokens).toBeCloseTo(1_000_000_000, 0);

    const usdOnly = computeWeeklyQuotaProjection(
      {
        remainingPct: 75,
        calibratedCostUsd: 0,
        calibratedTokens: 0,
        calibratedAt: "2026-12-21T02:00:00.000Z",
        externalCostUsd: 50,
      },
      0,
      0
    );
    expect(usdOnly).not.toBeNull();
    expect(usdOnly!.fullCostUsd).toBeCloseTo(200, 4);
    expect(usdOnly!.fullTokens).toBe(0);
    expect(usdOnly!.estimatedRemainingPct).toBeCloseTo(75, 4);
  });

  it("validates externalCostUsd, preserves it on auto updates, and clears it on manual saves without it", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ext-cal-"));
    tempDirs.push(tmpDir);
    const store = createCalibrationStore(path.join(tmpDir, "calibrations.json"));
    const key = "pool:gemini:2026-12-20T00:00:00.000Z";

    expect(() =>
      store.set(key, {
        remainingPct: 80,
        calibratedCostUsd: 2,
        calibratedTokens: 1000,
        calibratedAt: "2026-12-21T01:00:00.000Z",
        externalCostUsd: -5,
      })
    ).toThrow();

    const afterManual = store.set(
      key,
      {
        remainingPct: 80,
        calibratedCostUsd: 2,
        calibratedTokens: 1000,
        calibratedAt: "2026-12-21T01:00:00.000Z",
        externalCostUsd: 48,
      },
      { source: "manual" }
    );
    expect(afterManual[key]?.externalCostUsd).toBe(48);

    const afterAuto = store.set(
      key,
      {
        remainingPct: 78,
        calibratedCostUsd: 4,
        calibratedTokens: 2000,
        calibratedAt: "2026-12-21T02:00:00.000Z",
      },
      { source: "auto" }
    );
    expect(afterAuto[key]?.remainingPct).toBe(78);
    expect(afterAuto[key]?.externalCostUsd).toBe(48);

    const afterManualClear = store.set(
      key,
      {
        remainingPct: 78,
        calibratedCostUsd: 4,
        calibratedTokens: 2000,
        calibratedAt: "2026-12-21T03:00:00.000Z",
      },
      { source: "manual" }
    );
    expect(afterManualClear[key]?.externalCostUsd).toBeUndefined();
  });

  it("includes externalCostUsd in resolveSourceWeeklyFullCostUsd when computing from live quota", () => {
    const windowStart = "2026-12-20T00:00:00.000Z";
    const windowEnd = "2026-12-27T00:00:00.000Z";
    const full = resolveSourceWeeklyFullCostUsd({
      meta: {
        id: "src-1",
        label: "main",
        kind: "native",
        dataDir: "/tmp/none",
      },
      provider: {
        getCalibrations: () => ({
          [`pool:gemini:${windowStart}`]: {
            remainingPct: 80,
            calibratedCostUsd: 2,
            calibratedTokens: 1_000_000,
            calibratedAt: "2026-12-21T02:00:00.000Z",
            externalCostUsd: 48,
          },
        }),
        getSummary: (opts) =>
          ({
            totals: {
              estimatedCostUsd: opts?.model === "pool:gemini" ? 2 : 0,
              totalTokens: opts?.model === "pool:gemini" ? 1_000_000 : 0,
            },
            quotaWindow: { windowStart, windowEnd, mode: "7d" },
            liveQuota:
              opts?.model === "pool:gemini"
                ? {
                    "pool:gemini": {
                      remainingPct: 80,
                      poolCostUsdAtSample: 2,
                      poolTokensAtSample: 1_000_000,
                      updatedAt: "2026-12-21T02:05:00.000Z",
                    },
                  }
                : undefined,
          }) as unknown as DashboardSummaryPayload,
        getConversationDetail: () => null,
        getHealth: () => ({} as DashboardSummaryPayload["health"]),
      },
    });
    expect(full).toBeCloseTo(250, 4);
  });

  it("parses external USD drafts and carries stored externalCostUsd onto live snapshots", () => {
    expect(classifyExternalCostInput("")).toEqual({ kind: "valid", value: 0 });
    expect(classifyExternalCostInput(" $ 48.567 ")).toEqual({ kind: "valid", value: 48.57 });
    expect(classifyExternalCostInput("-1")).toEqual({ kind: "invalid" });
    expect(classifyExternalCostInput("abc")).toEqual({ kind: "invalid" });
    expect(classifyExternalCostInput("1000001")).toEqual({ kind: "invalid" });

    const merged = selectActiveWeeklyCalibration(
      {
        remainingPct: 80,
        calibratedCostUsd: 2,
        calibratedTokens: 1000,
        calibratedAt: "2026-12-21T01:00:00.000Z",
        externalCostUsd: 48,
      },
      {
        remainingPct: 79,
        calibratedCostUsd: 3,
        calibratedTokens: 1500,
        calibratedAt: "2026-12-21T02:00:00.000Z",
      },
      true
    );
    expect(merged?.remainingPct).toBe(79);
    expect(merged?.externalCostUsd).toBe(48);
  });

  it("renders external USD input in KpiWeeklyQuotaBar and omits · 0 when fullTokens is 0", () => {
    const htmlWritable = renderToStaticMarkup(
      <TooltipProvider>
        <KpiWeeklyQuotaBar
          canWriteWeeklyCalibration
          isCalibrationReadOnly={false}
          calibrationSyncError=""
          activeCalibration={{
            remainingPct: 75,
            calibratedCostUsd: 0,
            calibratedTokens: 0,
            calibratedAt: "2026-12-21T02:00:00.000Z",
            externalCostUsd: 50,
          }}
          draftPct="75"
          draftExternalCost="50"
          weeklyProjection={{ fullCostUsd: 200, fullTokens: 0 }}
          canRefreshQuota
          refreshingQuota={false}
          quotaRefreshNotice=""
          onRemainingPctChange={() => {}}
          onDraftBlur={() => {}}
          onExternalCostChange={() => {}}
          onExternalCostBlur={() => {}}
          onRefreshQuota={() => {}}
        />
      </TooltipProvider>
    );
    expect(htmlWritable).toContain("另端");
    expect(htmlWritable).toContain('value="50"');
    expect(htmlWritable).toContain("满额 ≈ $200.00");
    expect(htmlWritable).not.toContain("· 0");

    const htmlReadOnlyWithExt = renderToStaticMarkup(
      <TooltipProvider>
        <KpiWeeklyQuotaBar
          canWriteWeeklyCalibration={false}
          isCalibrationReadOnly
          calibrationSyncError=""
          activeCalibration={{
            remainingPct: 75,
            calibratedCostUsd: 10,
            calibratedTokens: 1_000_000,
            calibratedAt: "2026-12-21T02:00:00.000Z",
            externalCostUsd: 40,
          }}
          draftPct="75"
          draftExternalCost="40"
          weeklyProjection={{ fullCostUsd: 200, fullTokens: 20_000_000 }}
          canRefreshQuota={false}
          refreshingQuota={false}
          quotaRefreshNotice=""
          onRemainingPctChange={() => {}}
          onDraftBlur={() => {}}
          onRefreshQuota={() => {}}
        />
      </TooltipProvider>
    );
    expect(htmlReadOnlyWithExt).toContain("另端");
    expect(htmlReadOnlyWithExt).toContain("disabled");
  });
});
