/**
 * Input: node:path、node:url、vitest、react-dom/server、@/lib/calibrationDraft、@/lib/quotaForecast、@/components/{ResetCountdownBadge,KpiWeeklyQuotaBar,ResetCalendarList}、@/components/ui/tooltip 与 deploy/remote-board/snapshotOps.mjs。
 * Output: 验证周校准双框原子草稿合并防互踩、极简单行配额底栏（无多余状态徽章）、60s 顶栏倒计时、远程只读重置日历隐藏删除按钮，以及远程筛选指标重算与 overlayLiveCalibrations 跨账号隔离与 externalCostUsd 保留。
 * Pos: 边界修复与克制减法专项回归测试套件（tests/stitchUxUpgrades.test.tsx）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import path from "node:path";
import { pathToFileURL } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { QuotaCycleInfo, QuotaResetEvent } from "@/types/telemetry";
import { mergeCalibrationDraftPatch } from "@/lib/calibrationDraft";
import { computeQuotaBurnForecast } from "@/lib/quotaForecast";
import { TooltipProvider } from "@/components/ui/tooltip";
import { KpiWeeklyQuotaBar } from "@/components/KpiWeeklyQuotaBar";
import { ResetCalendarList } from "@/components/ResetCalendarList";
import { ResetCountdownBadge } from "@/components/ResetCountdownBadge";

describe("Calibration draft atomic merge, restrained UI, and remote accuracy regressions", () => {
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

  it("renders ResetCountdownBadge and hides delete buttons in ResetCalendarList when readOnly", () => {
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
    const sampleReset: QuotaResetEvent = {
      id: "auto-live:gemini:2026-12-20T00:46:14.000Z",
      timestamp: "2026-12-20T00:46:14.000Z",
      pool: "gemini",
      note: "",
    };

    const readOnlyHtml = renderToStaticMarkup(
      <TooltipProvider>
        <ResetCountdownBadge quotaWindow={quotaWindow} cycle="7d" hidden={false} />
        <ResetCalendarList
          rows={[{ reset: sampleReset }]}
          loading={false}
          nowMs={Date.parse("2026-12-26T12:00:00.000Z")}
          readOnly
          selectedDayKey={null}
          onJumpToDay={() => {}}
          onDeleteReset={() => {}}
        />
      </TooltipProvider>
    );
    expect(readOnlyHtml).toContain("后重置");
    expect(readOnlyHtml).not.toContain("删除记录");
    expect(readOnlyHtml).not.toContain("lucide-trash-2");

    const localHtml = renderToStaticMarkup(
      <TooltipProvider>
        <ResetCalendarList
          rows={[{ reset: sampleReset }]}
          loading={false}
          nowMs={Date.parse("2026-12-26T12:00:00.000Z")}
          readOnly={false}
          selectedDayKey={null}
          onJumpToDay={() => {}}
          onDeleteReset={() => {}}
        />
      </TooltipProvider>
    );
    expect(localHtml).toContain("删除记录");
  });

  it("recomputes byModel/byWorkspace/dailyTrend/today/peer ratios in filterSummaryInMemory and isolates overlayLiveCalibrations per account while preserving externalCostUsd", async () => {
    const snapOpsUrl = pathToFileURL(path.resolve("deploy/remote-board/snapshotOps.mjs")).href;
    const { filterSummaryInMemory, overlayLiveCalibrations } = (await import(snapOpsUrl)) as {
      filterSummaryInMemory: (base: Record<string, unknown>, ws: string, q: string, arch: boolean, limit: number) => Record<string, unknown>;
      overlayLiveCalibrations: (
        base: Record<string, Record<string, unknown>>,
        snap: Record<string, unknown>,
        peerState: Record<string, unknown>,
        sourceParam?: string
      ) => Record<string, Record<string, unknown>>;
    };

    const todayIso = new Date().toISOString();
    const baseSummary = {
      conversations: [
        {
          conversationId: "c1", title: "Alpha task", workspaceName: "alpha", primaryModel: "Gemini Neon",
          callCount: 1, inputTokens: 1000, cacheReadTokens: 9000, outputTokens: 500, thinkingTokens: 100, responseTokens: 400,
          totalTokens: 10500, estimatedCostUsd: 1.5, cacheSavedUsd: 2.0, lastModifiedAt: todayIso, archived: false,
        },
        {
          conversationId: "c2", title: "Beta peer task", workspaceName: "beta", primaryModel: "Claude Opus",
          callCount: 1, inputTokens: 2000, cacheReadTokens: 18000, outputTokens: 1000, thinkingTokens: 200, responseTokens: 800,
          totalTokens: 21000, estimatedCostUsd: 9.0, cacheSavedUsd: 4.0, lastModifiedAt: todayIso, archived: false, peerId: "laptop",
        },
      ],
      callTimeline: [
        {
          conversationId: "c1", timestamp: todayIso, modelName: "Gemini Neon", modelId: "gemini-4-neon",
          inputTokens: 1000, cacheReadTokens: 9000, outputTokens: 500, thinkingTokens: 100, totalTokens: 10500, estimatedCostUsd: 1.5, cacheSavedUsd: 2.0,
        },
        {
          conversationId: "c2", timestamp: todayIso, modelName: "Claude Opus", modelId: "claude-opus",
          inputTokens: 2000, cacheReadTokens: 18000, outputTokens: 1000, thinkingTokens: 200, totalTokens: 21000, estimatedCostUsd: 9.0, cacheSavedUsd: 4.0,
        },
      ],
      totals: {
        totalTokens: 31500, localTotalTokens: 10500, peerTotalTokens: 21000,
        todayTotalTokens: 31500, todayEstimatedCostUsd: 10.5,
      },
      byModel: [{ modelName: "Gemini Neon", totalTokens: 10500 }, { modelName: "Claude Opus", totalTokens: 21000 }],
      byWorkspace: [{ workspaceName: "alpha", totalTokens: 10500 }, { workspaceName: "beta", totalTokens: 21000 }],
      dailyTrend: [{ bucketKey: "2026-12-26", totalTokens: 31500 }],
    };

    const filtered = filterSummaryInMemory(baseSummary, "alpha", "", true, 60) as {
      totals: Record<string, number>;
      byModel: Array<{ modelName: string; totalTokens: number }>;
      byWorkspace: Array<{ workspaceName: string; totalTokens: number }>;
      dailyTrend: Array<{ totalTokens: number }>;
    };
    expect(filtered.totals.totalTokens).toBe(10500);
    expect(filtered.totals.localTotalTokens).toBe(10500);
    expect(filtered.totals.peerTotalTokens).toBe(0);
    expect(filtered.totals.todayTotalTokens).toBe(10500);
    expect(filtered.totals.todayEstimatedCostUsd).toBeCloseTo(1.5, 4);
    expect(filtered.byModel.map((m) => m.modelName)).toEqual(["Gemini Neon"]);
    expect(filtered.byWorkspace.map((w) => w.workspaceName)).toEqual(["alpha"]);
    expect(filtered.dailyTrend.reduce((s, d) => s + d.totalTokens, 0)).toBe(10500);

    // overlayLiveCalibrations: 不得被其他账号副机采样污染，且更新同账号时必须保留 externalCostUsd
    const calKey = "pool:gemini:2026-12-20T00:00:00.000Z";
    const snap = {
      sources: [
        { id: "acctA", accountKey: "key-a" },
        { id: "acctB", accountKey: "key-b" },
      ],
      summaries: {
        "acctA|7d|pool:gemini": {
          quotaWindow: { mode: "7d", isIdleReset: false, windowStart: "2026-12-20T00:00:00.000Z", windowEnd: "2026-12-27T00:00:00.000Z" },
          totals: { estimatedCostUsd: 100, totalTokens: 1_000_000 },
          liveQuota: {
            "pool:gemini": {
              remainingPct: 60, updatedAt: "2026-12-26T10:00:00.000Z",
              windowStart: "2026-12-20T00:00:00.000Z", poolCostUsdAtSample: 100, poolTokensAtSample: 1_000_000,
            },
          },
        },
      },
    };
    const peerState = {
      peers: {
        office: {
          peerId: "office",
          accounts: [
            {
              sourceId: "acctB", accountKey: "key-b",
              liveQuota: {
                "pool:gemini": {
                  remainingPct: 12, updatedAt: "2026-12-26T12:00:00.000Z",
                  windowStart: "2026-12-20T00:00:00.000Z", poolCostUsdAtSample: 900, poolTokensAtSample: 9_000_000,
                },
              },
            },
            {
              sourceId: "acctA", accountKey: "key-a",
              liveQuota: {
                "pool:gemini": {
                  remainingPct: 55, updatedAt: "2026-12-26T11:00:00.000Z",
                  windowStart: "2026-12-20T00:00:00.000Z", poolCostUsdAtSample: 120, poolTokensAtSample: 1_200_000,
                },
              },
            },
          ],
        },
      },
    };
    const overlaid = overlayLiveCalibrations(
      {
        [calKey]: {
          remainingPct: 70, calibratedCostUsd: 80, calibratedTokens: 800_000,
          calibratedAt: "2026-12-25T10:00:00.000Z", externalCostUsd: 42.5,
        },
      },
      snap,
      peerState,
      "acctA"
    );
    expect(overlaid[calKey]?.remainingPct).toBe(55);
    expect(overlaid[calKey]?.calibratedCostUsd).toBe(120);
    expect(overlaid[calKey]?.externalCostUsd).toBe(42.5);
  });
});
