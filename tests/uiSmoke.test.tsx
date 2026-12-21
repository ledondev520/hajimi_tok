/**
 * Input: vitest、react-dom/server、@/components 核心视图组件、@/lib/{models,callChartModel,cacheTtl} 与 deploy/remote-board/{modelPools,peerMerge}.mjs。
 * Output: 验证本地 TS 与云端 MJS 模型池分类单一真源一致性、折线图纯数据模型，以及全部核心 React 组件在正常与空态下的无崩溃 SSR 冒烟渲染。
 * Pos: 前端核心 UI 组件与跨端单一真源回归测试套件（tests/uiSmoke.test.tsx）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import path from "node:path";
import { pathToFileURL } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type {
  CallNodePoint,
  ConversationUsageSummary,
  DataSourceInfo,
  GlobalKpiTotals,
  ModelUsageBreakdown,
  StepUsageRecord,
  UsageTimeBucket,
} from "@/types/telemetry";
import { analyzeStepCacheTtl, resolveCallNodeCacheMeta } from "@/lib/cacheTtl";
import { buildModelCallChartData } from "@/lib/callChartModel";
import { matchesModelQuery, resolveModelPool } from "@/lib/models";
import { THEME_PRESETS } from "@/lib/theme";
import { TooltipProvider } from "@/components/ui/tooltip";
import { CacheHitRateCard } from "@/components/CacheHitRateCard";
import { ConversationCacheRateChart } from "@/components/ConversationCacheRateChart";
import { ConversationExplorer } from "@/components/ConversationExplorer";
import { DailyUsageCard } from "@/components/DailyUsageCard";
import { KpiCards } from "@/components/KpiCards";
import { ModelCallChart } from "@/components/ModelCallChart";
import { FamilyCloudPanel } from "@/components/FamilyCloudPanel";
import { maskAccountEmail, SourceSwitcherBar } from "@/components/SourceSwitcherBar";
import { ThemeSwitcher } from "@/components/ThemeSwitcher";
import { computeArenaBoard, type ArenaRawEntry } from "@/arena/arenaApi";
import { ArenaLeaderboardTab } from "@/arena/ArenaLeaderboardTab";

const MODEL_POOLS_URL = pathToFileURL(
  path.resolve(process.cwd(), "deploy", "remote-board", "modelPools.mjs")
).href;
const PEER_MERGE_URL = pathToFileURL(
  path.resolve(process.cwd(), "deploy", "remote-board", "peerMerge.mjs")
).href;

function sampleTotals(overrides: Partial<GlobalKpiTotals> = {}): GlobalKpiTotals {
  return {
    conversationCount: 12,
    subagentCount: 4,
    callCount: 120,
    inputTokens: 123_000_000,
    cacheReadTokens: 2_300_000_000,
    outputTokens: 13_180_000,
    thinkingTokens: 5_840_000,
    responseTokens: 7_340_000,
    totalTokens: 2_436_180_000,
    localTotalTokens: 649_960_000,
    peerTotalTokens: 1_786_220_000,
    cacheHitRate: 0.949,
    avgLatencyMs: 2400,
    avgTtftMs: 900,
    avgOutputTps: 53.6,
    avgStreamingTps: 112.4,
    estimatedCostUsd: 872.82,
    cacheSavedUsd: 6337.34,
    todayTotalTokens: 450_000_000,
    todayEstimatedCostUsd: 151.76,
    ...overrides,
  };
}

function sampleByModel(): ModelUsageBreakdown[] {
  return [
    {
      modelName: "Gemini 4 Neon",
      modelId: "gemini-4-neon",
      conversationCount: 9,
      callCount: 90,
      inputTokens: 100_000_000,
      cacheReadTokens: 2_000_000_000,
      outputTokens: 10_000_000,
      thinkingTokens: 4_500_000,
      responseTokens: 5_500_000,
      totalTokens: 2_110_000_000,
      cacheHitRate: 0.952,
      avgLatencyMs: 2200,
      avgOutputTps: 55,
      avgStreamingTps: 118,
      estimatedCostUsd: 833.18,
      cacheSavedUsd: 5900,
      shareOfTotalTokens: 0.866,
    },
    {
      modelName: "Gemini 4 Hydrogen",
      modelId: "gemini-4-hydrogen",
      conversationCount: 3,
      callCount: 30,
      inputTokens: 23_000_000,
      cacheReadTokens: 300_000_000,
      outputTokens: 3_180_000,
      thinkingTokens: 1_340_000,
      responseTokens: 1_840_000,
      totalTokens: 326_180_000,
      cacheHitRate: 0.929,
      avgLatencyMs: 1400,
      avgOutputTps: 72,
      avgStreamingTps: 140,
      estimatedCostUsd: 39.64,
      cacheSavedUsd: 437.34,
      shareOfTotalTokens: 0.134,
    },
  ];
}

function sampleDaily(): UsageTimeBucket[] {
  return [
    {
      bucketKey: "2026-12-04",
      label: "12-04",
      callCount: 50,
      inputTokens: 50_000_000,
      cacheReadTokens: 1_000_000_000,
      outputTokens: 6_000_000,
      thinkingTokens: 2_500_000,
      totalTokens: 1_056_000_000,
      estimatedCostUsd: 400,
      models: [
        {
          modelName: "Gemini 4 Neon",
          modelId: "gemini-4-neon",
          callCount: 40,
          inputTokens: 40_000_000,
          cacheReadTokens: 850_000_000,
          outputTokens: 5_000_000,
          totalTokens: 895_000_000,
          estimatedCostUsd: 380,
        },
      ],
    },
    {
      bucketKey: "2026-12-05",
      label: "12-05",
      callCount: 70,
      inputTokens: 73_000_000,
      cacheReadTokens: 1_300_000_000,
      outputTokens: 7_180_000,
      thinkingTokens: 3_340_000,
      totalTokens: 1_380_180_000,
      estimatedCostUsd: 472.82,
      models: [
        {
          modelName: "Gemini 4 Neon",
          modelId: "gemini-4-neon",
          callCount: 50,
          inputTokens: 60_000_000,
          cacheReadTokens: 1_150_000_000,
          outputTokens: 5_000_000,
          totalTokens: 1_215_000_000,
          estimatedCostUsd: 453.18,
        },
      ],
    },
  ];
}

function sampleNodes(): CallNodePoint[] {
  const base = Date.parse("2026-12-05T10:00:00.000Z");
  return [
    {
      seq: 1,
      timestamp: new Date(base).toISOString(),
      conversationId: "conv-1",
      conversationTitle: "主会话 A",
      modelName: "Gemini 4 Neon",
      inputTokens: 5000,
      cacheReadTokens: 0,
      outputTokens: 600,
      totalTokens: 5600,
      cumulativeTokens: 5600,
      modelCumulativeTokens: 5600,
      estimatedCostUsd: 0.03,
      latencyMs: 1200,
      ttftMs: 400,
      outputTps: 50,
      callIndex: 0,
    },
    {
      seq: 2,
      timestamp: new Date(base + 30_000).toISOString(),
      conversationId: "conv-1",
      conversationTitle: "主会话 A",
      modelName: "Gemini 4 Neon",
      inputTokens: 1000,
      cacheReadTokens: 50_000,
      outputTokens: 800,
      totalTokens: 51_800,
      cumulativeTokens: 57_400,
      modelCumulativeTokens: 57_400,
      estimatedCostUsd: 0.02,
      latencyMs: 1400,
      ttftMs: 350,
      outputTps: 58,
      callIndex: 1,
    },
    {
      seq: 3,
      timestamp: new Date(base + 45 * 60_000).toISOString(),
      conversationId: "conv-1",
      conversationTitle: "主会话 A",
      modelName: "Gemini 4 Hydrogen",
      inputTokens: 40_000,
      cacheReadTokens: 1000,
      outputTokens: 700,
      totalTokens: 41_700,
      cumulativeTokens: 99_100,
      modelCumulativeTokens: 41_700,
      estimatedCostUsd: 0.06,
      latencyMs: 900,
      ttftMs: 250,
      outputTps: 75,
      callIndex: 2,
    },
  ];
}

function sampleStep(idx: number, modelName: string, tsMs: number): StepUsageRecord {
  return {
    callIndex: idx,
    stepIndex: idx + 1,
    timestamp: new Date(tsMs).toISOString(),
    modelId: modelName.toLowerCase().replace(/\s+/g, "-"),
    modelName,
    inputTokens: idx === 0 ? 10_000 : 1_000,
    cacheReadTokens: idx === 0 ? 0 : 90_000,
    outputTokens: 500,
    thinkingTokens: 200,
    responseTokens: 300,
    totalTokens: idx === 0 ? 10_500 : 91_500,
    contextUsed: 91_000,
    contextLimit: 1_000_000,
    latencyMs: 1200,
    ttftMs: 400,
    estimatedCostUsd: 0.05,
    cacheSavedUsd: 0.25,
    toolNames: idx % 2 === 0 ? ["read_file"] : [],
    dataSource: "hybrid",
  };
}

describe("single-source modelPools parity & chart model", () => {
  it("classifies every model identically across src/lib/models.ts, modelPools.mjs, and peerMerge.mjs", async () => {
    const pools = (await import(MODEL_POOLS_URL)) as {
      resolveModelPool: (text: string) => string;
      matchesModelQuery: (name: string, id: string, q: string) => boolean;
    };
    const pm = (await import(PEER_MERGE_URL)) as {
      mergePeerLedgersIntoSummary: (
        base: unknown,
        peers: Record<string, unknown>,
        opts: Record<string, unknown>
      ) => { totals: { totalTokens: number } };
    };

    const cases = [
      ["Gemini Pro Orchestrator", "gemini-pro-orchestrator", "gemini"],
      ["Orchestrator (Neon)", "orchestrator-neon", "gemini"],
      ["Gemini 4 Neon", "gemini-4-neon", "gemini"],
      ["Gemini 4 Argon", "gemini-4-argon", "gemini"],
      ["Gemini 4 Carbon", "gemini-4-carbon", "gemini"],
      ["Claude Opus 5.5", "claude-opus-5-5", "claude"],
      ["Claude Fable 5", "claude-fable-5", "claude"],
      ["Unknown Experimental", "custom-x1", "other"],
    ] as const;

    for (const [name, id, expected] of cases) {
      expect(resolveModelPool(`${name} ${id}`)).toBe(expected);
      expect(pools.resolveModelPool(`${name} ${id}`)).toBe(expected);
      expect(matchesModelQuery(name, id, "pool:gemini")).toBe(expected === "gemini");
      expect(pools.matchesModelQuery(name, id, "pool:gemini")).toBe(expected === "gemini");
      expect(matchesModelQuery(name, id, "pool:claude")).toBe(expected === "claude");
      expect(pools.matchesModelQuery(name, id, "pool:claude")).toBe(expected === "claude");
    }

    // 确认云端 peerMerge 对 Orchestrator 步骤同样归入 pool:gemini（防止回归漂移）
    const baseView = {
      totals: sampleTotals({ totalTokens: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0 }),
      conversations: [],
      callTimeline: [],
      byModel: [],
      dailyTrend: [],
      quotaWindow: {
        mode: "all",
        label: "全量",
        windowStart: "2026-12-01T00:00:00.000Z",
        windowEnd: "2026-12-10T00:00:00.000Z",
        resetsInMs: 0,
      },
    };
    const merged = pm.mergePeerLedgersIntoSummary(
      baseView,
      {
        peers: {
          office: {
            peerId: "office",
            label: "Office",
            accounts: [
              {
                sourceId: "t3:minyi_anti",
                accountKey: "acc1",
                conversations: [
                  {
                    conversationId: "c-orch",
                    title: "Orchestrator Run",
                    steps: [
                      {
                        callIndex: 0,
                        stepIndex: 1,
                        timestamp: "2026-12-05T10:00:00.000Z",
                        modelName: "Orchestrator",
                        modelId: "orchestrator-v1",
                        inputTokens: 1000,
                        cacheReadTokens: 4000,
                        outputTokens: 500,
                      },
                    ],
                  },
                ],
              },
            ],
          },
        },
      },
      { sourceParam: "all", cycle: "all", model: "pool:gemini" }
    );
    expect(merged.totals.totalTokens).toBe(5500);
  });

  it("buildModelCallChartData computes distinct colors, series paths, and TPS stats cleanly", () => {
    const nodes = sampleNodes();
    const res = buildModelCallChartData({
      allNodes: nodes,
      visibleNodes: nodes,
      byModel: sampleByModel(),
      isTps: true,
      isCacheRate: false,
      hiddenFamilies: new Set(),
      svgWidth: 560,
      chartHeight: 188,
      padLeft: 48,
      padRight: 14,
      padTop: 12,
      padBottom: 22,
    });
    expect(res.legend).toHaveLength(2);
    expect(res.legend[0].color).not.toBe(res.legend[1].color);
    expect(res.legend[0].poolCostUsd).toBeCloseTo(833.18, 2);
    expect(res.legend[1].poolCostUsd).toBeCloseTo(39.64, 2);
    expect(res.plotted).toHaveLength(3);
    expect(res.windowPeakTps).toBe(75);
    expect(res.seriesPaths.some((s) => s.drawnSegments.length > 0)).toBe(true);
  });
});

describe("core UI components SSR smoke render", () => {
  it("renders KpiCards with local/peer breakdown, mobile output declutter, and zero-state safety", () => {
    const html = renderToStaticMarkup(
      <TooltipProvider>
        <KpiCards
          totals={sampleTotals()}
          byModel={sampleByModel()}
          dailyTrend={sampleDaily()}
          callTimeline={sampleNodes()}
          mainConversationCount={8}
        />
      </TooltipProvider>
    );
    expect(html).toContain("2.44B");
    expect(html).toContain("649.96M");
    expect(html).toContain("1.79B");
    expect(html).toContain("hidden items-center gap-1 whitespace-nowrap sm:inline-flex");

    const emptyHtml = renderToStaticMarkup(
      <TooltipProvider>
        <KpiCards
          totals={sampleTotals({
            totalTokens: 0,
            inputTokens: 0,
            cacheReadTokens: 0,
            outputTokens: 0,
            localTotalTokens: undefined,
            peerTotalTokens: undefined,
            estimatedCostUsd: 0,
            cacheSavedUsd: 0,
            cacheHitRate: 0,
          })}
          mainConversationCount={0}
        />
      </TooltipProvider>
    );
    expect(emptyHtml).not.toContain("NaN");
  });

  it("renders SourceSwitcherBar, DailyUsageCard, CacheHitRateCard, ModelCallChart, ConversationExplorer, ConversationCacheRateChart, and ThemeSwitcher without runtime errors", () => {
    const sources: DataSourceInfo[] = [
      {
        id: "t3:a",
        label: "自用",
        kind: "t3",
        dataDir: "",
        exists: true,
        conversationCount: 10,
        callCount: 100,
        totalTokens: 2_000_000_000,
        todayTotalTokens: 300_000_000,
        todayEstimatedCostUsd: 100,
        estimatedCostUsd: 700,
        cacheHitRate: 0.95,
        lastActiveAt: "2026-12-05T10:00:00.000Z",
        weeklyQuota: { gemini: { remainingPct: 58.5, source: "live" } },
      },
      {
        id: "t3:b",
        label: "备用",
        kind: "t3",
        dataDir: "",
        exists: true,
        conversationCount: 2,
        callCount: 20,
        totalTokens: 100_000_000,
        todayTotalTokens: 0,
        todayEstimatedCostUsd: 0,
        estimatedCostUsd: 30,
        cacheHitRate: 0.9,
        lastActiveAt: "2026-12-05T08:00:00.000Z",
      },
    ];
    const convs: ConversationUsageSummary[] = [
      {
        conversationId: "conv-1",
        title: "架构重构与冒烟测试",
        workspaceName: "hajimi_tok",
        workspacePath: "/tmp/hajimi_tok",
        workspaceUri: "",
        status: "done",
        archived: false,
        orchestrator: true,
        primaryModel: "Gemini 4 Neon",
        models: ["Gemini 4 Neon", "Gemini 4 Hydrogen"],
        callCount: 12,
        stepCount: 24,
        inputTokens: 100_000,
        cacheReadTokens: 2_000_000,
        outputTokens: 20_000,
        thinkingTokens: 8_000,
        responseTokens: 12_000,
        totalTokens: 2_120_000,
        cacheHitRate: 0.952,
        peakContextUsed: 200_000,
        latestContextUsed: 180_000,
        contextLimit: 1_000_000,
        totalLatencyMs: 18_000,
        estimatedCostUsd: 1.5,
        cacheSavedUsd: 6.0,
        firstPromptPreview: "",
        createdAt: "2026-12-05T09:00:00.000Z",
        lastModifiedAt: "2026-12-05T10:00:00.000Z",
        subagentCount: 1,
        nestingDepth: 0,
        agentName: "",
        parentConversationId: "",
      },
      {
        conversationId: "conv-low-fat",
        title: "低缓存且超 400K 压测会话",
        workspaceName: "hajimi_tok",
        workspacePath: "/tmp/hajimi_tok",
        workspaceUri: "",
        status: "done",
        archived: false,
        primaryModel: "Claude Opus 5.5 (High)",
        models: ["Claude Opus 5.5 (High)"],
        callCount: 6,
        stepCount: 12,
        inputTokens: 80_000,
        cacheReadTokens: 40_000,
        outputTokens: 10_000,
        thinkingTokens: 4_000,
        responseTokens: 6_000,
        totalTokens: 130_000,
        cacheHitRate: 0.333,
        peakContextUsed: 460_000,
        latestContextUsed: 420_000,
        contextLimit: 1_000_000,
        totalLatencyMs: 12_000,
        estimatedCostUsd: 2.4,
        cacheSavedUsd: 0.2,
        firstPromptPreview: "",
        createdAt: "2026-12-05T08:00:00.000Z",
        lastModifiedAt: "2026-12-05T09:30:00.000Z",
        subagentCount: 0,
        nestingDepth: 0,
        agentName: "",
        parentConversationId: "",
      },
    ];

    const baseTs = Date.parse("2026-12-05T08:00:00.000Z");
    const longSteps: StepUsageRecord[] = Array.from({ length: 160 }, (_, i) =>
      sampleStep(i, i % 3 === 0 ? "Gemini 4 Hydrogen" : "Gemini 4 Neon", baseTs + i * 20_000)
    );
    const ttl = analyzeStepCacheTtl(longSteps);
    const peerStatuses = [
      {
        peerId: "office-mac",
        label: "公司 Mac",
        syncedAt: "2026-12-05T10:00:00.000Z",
        ageMs: 180_000,
        status: "online" as const,
        conversationCount: 25,
        hasLifetimeBaseline: true,
      },
    ];

    const html = renderToStaticMarkup(
      <TooltipProvider>
        <SourceSwitcherBar sources={sources} activeSource="all" onSelectSource={() => {}} peerStatuses={peerStatuses} localTotalTokens={98_660_000} />
        <SourceSwitcherBar sources={[sources[0]]} activeSource="native" onSelectSource={() => {}} peerStatuses={peerStatuses} activePeer="office-mac" onSelectPeer={() => {}} />
        <KpiCards
          totals={sampleTotals()}
          prevCycleComparison={{
            prevWindowStart: "2026-11-22T00:00:00.000Z",
            prevWindowEnd: "2026-11-29T00:00:00.000Z",
            prevTotalTokens: 300_000_000,
            prevEstimatedCostUsd: 100,
            prevCacheHitRate: 0.92,
            prevCallCount: 40,
            tokensDeltaPct: 26.7,
            costDeltaPct: 25.5,
            cacheHitRateDeltaPp: 2.3,
            callsDeltaPct: 30,
          }}
          byModel={sampleByModel()}
          dailyTrend={sampleDaily()}
          callTimeline={sampleNodes()}
          mainConversationCount={2}
        />
        <DailyUsageCard
          dailyTrend={sampleDaily()}
          callTimeline={sampleNodes()}
          byModel={sampleByModel()}
          windowKey="60"
          onWindowKeyChange={() => {}}
          hoveredSeq={null}
          onHoverSeq={() => {}}
          onSelectConversationId={() => {}}
        />
        <CacheHitRateCard
          dailyTrend={sampleDaily()}
          callTimeline={sampleNodes()}
          byModel={sampleByModel()}
          windowKey="60"
          onWindowKeyChange={() => {}}
          hoveredSeq={null}
          onHoverSeq={() => {}}
          onSelectConversationId={() => {}}
        />
        <ModelCallChart nodes={sampleNodes()} byModel={sampleByModel()} totalCallCount={3} onSelectConversationId={() => {}} variant="tokens" />
        <ModelCallChart
          nodes={sampleNodes()}
          byModel={sampleByModel()}
          totalCallCount={3}
          onSelectConversationId={() => {}}
          variant="cacheRate"
        />
        <ConversationExplorer
          conversations={convs}
          selectedWorkspace=""
          onWorkspaceChange={() => {}}
          selectedModel=""
          onModelChange={() => {}}
          onInspectConversation={() => {}}
        />
        <ConversationCacheRateChart
          steps={longSteps}
          annotations={ttl.annotations}
          ttlSummary={ttl.summary}
          overallCacheHitRate={0.94}
          onSelectCallIndex={() => {}}
        />
        <ThemeSwitcher
          theme={{
            preset: "classic",
            presetMeta: THEME_PRESETS[0],
            mode: "light",
            resolvedMode: "light",
            setPreset: () => {},
            setMode: () => {},
            toggleQuickMode: () => {},
          }}
        />
      </TooltipProvider>
    );

    expect(html).toContain("58.5%");
    expect(html).toContain("公司 Mac");
    expect(html).toContain("+27%");
    expect(html).toContain("+2.3pp");
    expect(html).toContain("仅看低缓存异常会话");
    expect(html).toContain("仅看超 400K 上下文会话");
    expect(html).toContain("导出当前筛选会话为 CSV 或 JSON");
    expect(html).toContain("架构重构与冒烟测试");
    expect(html).toContain("<svg");
    expect(html).toContain('aria-label="单步缓存率区间滑块"');
    expect(html).toContain("2.11B · $833.18");
    expect(html).toContain("326.18M · $39.64");
    expect(html).not.toContain("NaN");
  });

  it("renders ArenaLeaderboardTab with top-3 MiTok IP podium and #4+ ordered list", () => {
    const entries: ArenaRawEntry[] = [1, 2, 3, 4].map((idx) => ({
      user_uid: `u${idx}`,
      display_name: `选手${idx}`,
      is_anonymous: false,
      opted_in: true,
      today_date: "2026-12-08",
      today_tokens: (5 - idx) * 100_000,
      today_cost_usd: 5 - idx,
      week_tokens: (5 - idx) * 1_000_000,
      week_cost_usd: (5 - idx) * 10,
      week_call_count: 20,
      week_cache_hit_rate: 0.9,
      week_avg_tps: 100 + idx,
      lifetime_tokens: (5 - idx) * 2_000_000,
      lifetime_cache_hit_rate: 0.9,
      lifetime_avg_tps: 100 + idx,
      synced_at: "2026-12-08T00:00:00Z",
    }));
    const board = computeArenaBoard(entries, "7d", "tokens", "u1", "2026-12-08");
    const html = renderToStaticMarkup(
      <ArenaLeaderboardTab
        board={board}
        period="7d"
        sortKey="tokens"
        userLabel="选手1"
        isLoggedIn
        providerLabel="SSO"
        busy={false}
        onPeriodChange={() => {}}
        onSortChange={() => {}}
        onOpenJoinGuide={() => {}}
        onLoginClick={() => {}}
        onUpdateProfile={async () => {}}
        onLeaveArena={async () => {}}
      />
    );
    expect(html).toContain('aria-label="前三名领奖台"');
    expect(html).toContain('data-podium-rank="1"');
    expect(html).toContain('data-podium-rank="2"');
    expect(html).toContain('data-podium-rank="3"');
    expect(html).toContain("mitok-logo-3b.png");
    expect(html).toContain("mitok-logo-2b.png");
    expect(html).toContain("mitok-logo-1_5b.png");
    expect(html).toContain("#4");
    expect(html).toContain("选手4");

    // 仅 1 人上榜时，领奖台仍保留 2/3 虚位以待席位且不渲染多余空表
    const soloBoard = computeArenaBoard([entries[0]], "7d", "tokens", "u1", "2026-12-08");
    const soloHtml = renderToStaticMarkup(
      <ArenaLeaderboardTab
        board={soloBoard}
        period="7d"
        sortKey="tokens"
        userLabel="选手1"
        isLoggedIn
        providerLabel="SSO"
        busy={false}
        onPeriodChange={() => {}}
        onSortChange={() => {}}
        onOpenJoinGuide={() => {}}
        onLoginClick={() => {}}
        onUpdateProfile={async () => {}}
        onLeaveArena={async () => {}}
      />
    );
    expect(soloHtml).toContain("抢占 #2");
    expect(soloHtml).toContain("抢占 #3");
    expect(soloHtml).not.toContain('aria-label="Token 排行榜"');
  });

  it("does not misclassify high prefix-retention steps diluted by large new inputs as cache misses", () => {
    const mkStep = (callIndex: number, offsetSec: number, inputTokens: number, cacheReadTokens: number): StepUsageRecord => ({
      callIndex, stepIndex: callIndex * 2 + 1, timestamp: new Date(Date.parse("2026-12-08T03:17:56.000Z") + offsetSec * 1000).toISOString(),
      modelId: "gemini-4-neon", modelName: "Gemini 4 Neon (XHigh)", inputTokens, cacheReadTokens, outputTokens: 350, thinkingTokens: 175, responseTokens: 175,
      totalTokens: inputTokens + cacheReadTokens + 350, contextUsed: inputTokens + cacheReadTokens, contextLimit: 512_000,
      latencyMs: 10_000, ttftMs: 500, estimatedCostUsd: 0.17, cacheSavedUsd: 0.01, toolNames: [], dataSource: "hybrid",
    });

    // 复现子代理第 2 轮（20.7K 前缀 100% 命中 + 55.3K 新输入 → 占比 27.3%）、>=2m 稀释、真实部分掉缓存与同家族切思考档位
    const steps = [
      mkStep(0, 0, 20_745, 0),
      mkStep(1, 8, 55_310, 20_746),     // +8s: 留存 100%，占比 27.3% -> normal（不得报 short-miss）
      mkStep(2, 138, 190_000, 76_057),  // +130s: 留存 100%，占比 28.6% -> kept（不得报 expired）
      mkStep(3, 155, 238_000, 28_000),  // +17s: 留存 10.5%（真掉缓存仅剩系统提示词）-> short-miss
      { ...mkStep(4, 185, 266_500, 0), modelName: "Gemini 4 Neon (High)" }, // +30s: 同家族 XHigh->High 切档位清缓存 -> model-switch
    ];
    const { annotations, summary } = analyzeStepCacheTtl(steps, false);
    expect(annotations.map((a) => a.status)).toEqual(["normal", "normal", "kept", "short-miss", "model-switch"]);
    expect([summary.sampleCount, summary.expiredCount, summary.maxKeptGapMs]).toEqual([1, 0, 130_000]);
    const stepChartHtml = renderToStaticMarkup(
      <ConversationCacheRateChart steps={steps} annotations={annotations} ttlSummary={summary} overallCacheHitRate={0.5} onSelectCallIndex={() => {}} />
    );
    expect(stepChartHtml).toContain("#f59e0b");

    // 覆盖折线归因：同窗稀释、跨窗稀释、前步 <10K 稀释均不得涂红；真实短失效仍标 miss
    const mkNode = (over: Partial<CallNodePoint>): CallNodePoint => ({
      seq: 3233, conversationId: "conv-sub", conversationTitle: "子代理", rootConversationId: "conv-root", rootConversationTitle: "主会话",
      callIndex: 0, timestamp: "2026-12-08T03:17:56.000Z", modelName: "Gemini 4 Neon (XHigh)",
      inputTokens: 20_745, cacheReadTokens: 0, outputTokens: 350, totalTokens: 21_095, cumulativeTokens: 21_095, modelCumulativeTokens: 21_095,
      latencyMs: 8_000, ttftMs: 500, outputTps: 40, estimatedCostUsd: 0.17, ...over,
    });
    const subFirst = mkNode({});
    const subDiluted = mkNode({ seq: 3235, callIndex: 1, timestamp: "2026-12-08T03:18:04.000Z", inputTokens: 55_310, cacheReadTokens: 20_746, prevStepGapMs: 8_000 });
    const smallPrev = mkNode({ seq: 100, conversationId: "conv-small", timestamp: "2026-11-30T09:00:40.000Z", inputTokens: 6_959 });
    const smallDiluted = mkNode({ seq: 101, conversationId: "conv-small", callIndex: 1, timestamp: "2026-11-30T09:00:50.000Z", inputTokens: 56_224, cacheReadTokens: 6_960, prevStepGapMs: 10_000 });
    const realShortMiss = mkNode({ seq: 3239, callIndex: 3, timestamp: "2026-12-08T03:20:31.000Z", inputTokens: 238_000, cacheReadTokens: 28_000, prevStepGapMs: 17_000, cacheTtlStatus: "short-miss" });

    expect(resolveCallNodeCacheMeta([subFirst, subDiluted], [subFirst, subDiluted]).map((m) => m.kind)).toEqual(["cold-start", "normal"]);
    expect(resolveCallNodeCacheMeta([subDiluted], [subDiluted])[0].kind).toBe("normal");
    expect(resolveCallNodeCacheMeta([smallPrev, smallDiluted], [smallDiluted])[0].kind).toBe("normal");
    expect(resolveCallNodeCacheMeta([smallDiluted], [smallDiluted])[0].kind).toBe("normal");
    expect(resolveCallNodeCacheMeta([realShortMiss], [realShortMiss])[0]).toEqual({ kind: "miss", gapMs: 17_000, ttlStatus: "short-miss" });
  });

  it("masks accountEmail by default in SourceSwitcherBar and FamilyCloudPanel with multi-source chips & eye toggle", () => {
    const baseSrc = {
      dataDir: "", exists: true, conversationCount: 1, callCount: 2, totalTokens: 1000,
      todayTotalTokens: 0, todayEstimatedCostUsd: 0, estimatedCostUsd: 1, cacheHitRate: 0.9, lastActiveAt: "",
    };
    const switcherHtml = renderToStaticMarkup(
      <TooltipProvider>
        <SourceSwitcherBar
          sources={[
            { ...baseSrc, id: "t3:41afae33", label: "T3 (41afae33)", kind: "t3", accountEmail: "alice@example.com" },
            { ...baseSrc, id: "native", label: "Agy · bob@example.com", kind: "native", accountEmail: "bob@example.com" },
          ]}
          activeSource="all"
          onSelectSource={() => {}}
        />
      </TooltipProvider>
    );
    expect(switcherHtml).not.toContain("alice@example.com");
    expect(switcherHtml).not.toContain("bob@example.com");
    expect(switcherHtml).toContain("bo***@example.com");
    expect(switcherHtml).toContain("显示完整邮箱");
    expect(switcherHtml).toContain("自定义名称");
    expect(maskAccountEmail("alice123456@example.com")).toBe("al***@example.com");
    expect(maskAccountEmail("ab@x.io")).toBe("a***@x.io");

    const familyHtml = renderToStaticMarkup(
      <FamilyCloudPanel
        cloud={{
          configured: true, loggedIn: true, url: "https://example.supabase.co", authProvider: "google",
          providerLabel: "Google", userUid: "u1", userLabel: "Alice", activeGroupId: "g1", isGroupOwner: true,
          familySourceIds: ["t3:41afae33", "native"],
          availableSources: [
            { id: "t3:41afae33", label: "T3 (41afae33)", accountEmail: "alice@example.com" },
            { id: "native", label: "原生 Antigravity" },
            { id: "t3:dup", label: "bob@example.com", accountEmail: "bob@example.com" },
          ],
          groups: [{ id: "g1", name: "拼车群", seatCount: 2, inviteCode: "ABCD1234", isOwner: true }],
        }}
        data={{
          mode: "local", configured: true, canManage: true,
          config: { enabled: true, rules: { poolName: "拼车群", warnPct: 80, limitPct: 100, graceHoursBeforeReset: 24, graceMinPoolRemainingPct: 40 }, members: [] },
          pool: {
            cycle: "7d", model: "all", reportedTotalCostUsd: 10, reportedTotalTokens: 1000, reportedCallCount: 2,
            officialRemainingPct: 50, officialResetTime: "", officialResetInHours: 48, estimatedPoolCapUsd: 20,
            capSource: "official", impliedPoolUsedUsd: 10, unattributedCostUsd: 0, unattributedPct: 0,
            graceActive: false, memberCount: 2, activeMemberCount: 1, syncedAt: "",
          },
          members: [],
        }}
        busy={false}
        onCall={async () => {}}
        onClose={() => {}}
      />
    );
    expect(familyHtml).toContain("已选 2/3");
    expect(familyHtml).toContain("al***@example.com");
    expect(familyHtml).toContain("bo***@example.com");
    expect(familyHtml).not.toContain("alice@example.com");
    expect(familyHtml).not.toContain("bob@example.com");
  });
});
