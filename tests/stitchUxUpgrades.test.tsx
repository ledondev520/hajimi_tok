/**
 * Input: vitest、react-dom/server、@/lib/calibrationDraft、@/lib/quotaForecast、@/components/{DashboardScopeBar,KpiWeeklyQuotaBar,SourceSwitcherBar,DailyUsageCard,CacheHitRateCard} 与 @/components/ui/tooltip。
 * Output: 验证 Top 5 体验升级：周校准双框原子草稿合并防互踩、配额燃尽预测底栏与只读/同步鲜度渲染、统计口径条与独立池隔离提示、账号栏独立池分组标，以及按日图表显式 Token/费用切换与缓存低谷标注。
 * Pos: Stitch UI/UX 与校准边界修复专项回归测试套件（tests/stitchUxUpgrades.test.tsx）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { DashboardSummaryPayload, DataSourceInfo, UsageTimeBucket } from "@/types/telemetry";
import { mergeCalibrationDraftPatch } from "@/lib/calibrationDraft";
import { computeQuotaBurnForecast } from "@/lib/quotaForecast";
import { TooltipProvider } from "@/components/ui/tooltip";
import { CacheHitRateCard } from "@/components/CacheHitRateCard";
import { DailyUsageCard } from "@/components/DailyUsageCard";
import { DashboardScopeBar, ResetCountdownBadge, resolveScopeSummaryLabel } from "@/components/DashboardScopeBar";
import { KpiWeeklyQuotaBar } from "@/components/KpiWeeklyQuotaBar";
import { SourceSwitcherBar } from "@/components/SourceSwitcherBar";

describe("Top 5 UX, statistical clarity, and calibration boundary upgrades", () => {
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

    // 紧接着在 300ms 内修改另端美元：必须保留刚输入的 68.4%，不回滚旧值
    const step2 = mergeCalibrationDraftPatch(
      step1,
      { kind: "externalCost", externalCostUsd: 12.5 },
      "2026-12-26T10:00:00.150Z"
    );
    expect(step2).toEqual({
      remainingPct: 68.4,
      calibratedCostUsd: 46.4,
      calibratedTokens: 102_600_000,
      calibratedAt: "2026-12-26T10:00:00.150Z",
      externalCostUsd: 12.5,
    });

    // 再次修改 remainingPct：必须继续保留已填入的 externalCostUsd: 12.5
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

    // 另端归零时清除 externalCostUsd 字段
    const step4 = mergeCalibrationDraftPatch(step3, { kind: "externalCost", externalCostUsd: 0 });
    expect(step4?.externalCostUsd).toBeUndefined();

    // 无有效 remainingPct 基线时拒绝单独写入 externalCost
    expect(mergeCalibrationDraftPatch(null, { kind: "externalCost", externalCostUsd: 20 })).toBeNull();
  });

  it("renders burn-rate runway forecast, read-only mirror badge, ok notice, and enlarged mobile touch targets in KpiWeeklyQuotaBar", () => {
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
          calibrationSourceKind="live"
          lastSyncedAt="2026-12-26T13:55:00.000Z"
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
    expect(html).toContain("只读镜像");
    expect(html).toContain("日均");
    expect(html).toContain("可撑");
    expect(html).toContain("已同步官方周剩");
    expect(html).toContain("text-emerald-600");
    expect(html).toContain("h-8 w-16");
    expect(html).toContain("size-8");
  });

  it("clarifies statistical scope exclusion for isolated Claude pool, renders peer split, and renders countdown badge", () => {
    const sources: DataSourceInfo[] = [
      {
        id: "t3:primary", label: "Primary Pro", kind: "t3", dataDir: "", exists: true,
        conversationCount: 10, callCount: 100, totalTokens: 100_000_000,
        todayTotalTokens: 10_000_000, todayEstimatedCostUsd: 5, estimatedCostUsd: 40,
        cacheHitRate: 0.9, lastActiveAt: "2026-12-26T13:55:00.000Z",
      },
      {
        id: "claude:pool", label: "Claude Max Pool", kind: "claude", dataDir: "", exists: true,
        conversationCount: 5, callCount: 50, totalTokens: 50_000_000,
        todayTotalTokens: 5_000_000, todayEstimatedCostUsd: 4, estimatedCostUsd: 30,
        cacheHitRate: 0.92, lastActiveAt: "2026-12-26T13:56:00.000Z",
      },
    ];

    expect(
      resolveScopeSummaryLabel({
        sources,
        appliedSource: "all",
        isClaudePoolSource: false,
        isNonQuotaPoolSource: false,
      })
    ).toEqual({ scopeText: "Antigravity（不含独立 Claude 池）", excludesClaudeNote: true });

    expect(
      resolveScopeSummaryLabel({
        sources,
        appliedSource: "claude:pool",
        isClaudePoolSource: true,
        isNonQuotaPoolSource: true,
      })
    ).toEqual({ scopeText: "Claude Max Pool（与主总账隔离）", excludesClaudeNote: false });

    const summary = {
      health: { scannedAt: "2026-12-26T13:58:00.000Z" },
      totals: {
        totalTokens: 100_000_000,
        localTotalTokens: 74_000_000,
        peerTotalTokens: 26_000_000,
        callCount: 120,
        estimatedCostUsd: 40,
        cacheSavedUsd: 50,
      },
      peerStatuses: [{ peerId: "office-mac", label: "Office Mac", syncedAt: "2026-12-26T13:56:00.000Z", ageMs: 120_000, status: "online", conversationCount: 10, hasLifetimeBaseline: true }],
      quotaWindow: {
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
      },
      sources,
    } as unknown as DashboardSummaryPayload;

    const scopeHtml = renderToStaticMarkup(
      <TooltipProvider>
        <DashboardScopeBar
          summary={summary}
          appliedSource="all"
          appliedPeer=""
          activePoolKey=""
          isClaudePoolSource={false}
          isNonQuotaPoolSource={false}
        />
        <SourceSwitcherBar sources={sources} activeSource="all" onSelectSource={() => {}} />
        <ResetCountdownBadge quotaWindow={summary.quotaWindow} cycle="7d" hidden={false} />
      </TooltipProvider>
    );
    expect(scopeHtml).toContain("不含独立 Claude 池");
    expect(scopeHtml).toContain("本机 74%");
    expect(scopeHtml).toContain("1副机 26%");
    expect(scopeHtml).toContain("口径说明");
    expect(scopeHtml).toContain("独立池");
    expect(scopeHtml).toContain("后重置");
  });

  it("renders explicit Token/费用 segmented toggle in DailyUsageCard and low-cache dip callout in CacheHitRateCard", () => {
    const daily: UsageTimeBucket[] = [
      {
        bucketKey: "2026-12-24",
        label: "12-24",
        callCount: 40,
        inputTokens: 1_000_000,
        cacheReadTokens: 19_000_000,
        outputTokens: 500_000,
        thinkingTokens: 200_000,
        totalTokens: 20_500_000,
        estimatedCostUsd: 10,
        models: [
          {
            modelName: "Gemini 3.1 Pro (High)",
            modelId: "gemini-3-1-pro",
            callCount: 40,
            inputTokens: 1_000_000,
            cacheReadTokens: 19_000_000,
            outputTokens: 500_000,
            totalTokens: 20_500_000,
            estimatedCostUsd: 10,
          },
        ],
      },
      {
        bucketKey: "2026-12-25",
        label: "12-25",
        callCount: 30,
        inputTokens: 8_000_000,
        cacheReadTokens: 12_000_000,
        outputTokens: 400_000,
        thinkingTokens: 150_000,
        totalTokens: 20_400_000,
        estimatedCostUsd: 14,
        models: [
          {
            modelName: "Gemini 3.1 Pro (High)",
            modelId: "gemini-3-1-pro",
            callCount: 30,
            inputTokens: 8_000_000,
            cacheReadTokens: 12_000_000,
            outputTokens: 400_000,
            totalTokens: 20_400_000,
            estimatedCostUsd: 14,
          },
        ],
      },
    ];

    const html = renderToStaticMarkup(
      <TooltipProvider>
        <DailyUsageCard
          dailyTrend={daily}
          callTimeline={[]}
          byModel={[]}
          windowKey="60"
          onWindowKeyChange={() => {}}
          granularity="7d"
          manualGranularity
          hoveredSeq={null}
          onHoverSeq={() => {}}
          onSelectConversationId={() => {}}
        />
        <CacheHitRateCard
          dailyTrend={daily}
          callTimeline={[]}
          byModel={[]}
          windowKey="60"
          onWindowKeyChange={() => {}}
          granularity="7d"
          manualGranularity
          hoveredSeq={null}
          onHoverSeq={() => {}}
          onSelectConversationId={() => {}}
        />
      </TooltipProvider>
    );
    expect(html).toContain('aria-label="按日图表度量切换"');
    expect(html).toContain(">Token</button>");
    expect(html).toContain(">费用</button>");
    expect(html).toContain("低谷 12-25 60.0%");
  });
});
