/**
 * Input: vitest、node:fs、node:os、node:path、node:url、server/quotaCycle.ts、server/aggregatorHelpers.ts、server/aggregator.ts、server/multiSource.ts、server/resetStore.ts、server/sharedResetSync.ts、deploy/remote-board/{peerMerge,snapshotOps}.mjs 与 src/lib/format.ts。
 * Output: 验证同到期中途重置（keepCycleEnd: true）及周期准确性全链路：周期终点继承、零值历史周过滤、共识过滤保护与已证实 7d 锚点对屏蔽历史共识、+15pp 自动补满检测与墓碑、补满后自然到期防误标提前重置及旧误标自愈、聚合层 liveQuota/校准隔离、日历双轨继承展示、Supabase 共建 RPC 载荷、多源单活跃账号 all 视图对齐及远端副机直合裁剪与校准防倒跳。
 * Pos: 同到期中途重置/补满与周期准确性全链路自动化回归测试（tests/midCycleRefill.test.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { createTelemetryService } from "../server/aggregator";
import { detectMidCycleRefills, filterContradictedSharedResets } from "../server/aggregatorHelpers";
import { createMultiSourceTelemetryService } from "../server/multiSource";
import { computeQuotaCycleWindow, resolveQuotaCycleBlocks } from "../server/quotaCycle";
import { createCalibrationStore, createResetStore } from "../server/resetStore";
import { extractVerifiedEarlyResetReports, reportOfficialResetsToSupabase } from "../server/sharedResetSync";
import { buildResetCalendarItems, filterCalendarGridItems, resolveResetCalendarItemMeta, resolveWeeklyCalibration } from "../src/lib/format";
import type { ConversationDetail, QuotaResetEvent, StepUsageRecord } from "../src/types/telemetry";

const tempDirs: string[] = [];
function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const d of tempDirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function makeStep(ts: string, cost: number, totalTokens: number): StepUsageRecord {
  return {
    stepIndex: 0,
    callIndex: 0,
    timestamp: ts,
    modelName: "Gemini Neon",
    modelId: "gemini-4-neon",
    inputTokens: Math.round(totalTokens * 0.1),
    cacheReadTokens: Math.round(totalTokens * 0.89),
    outputTokens: Math.round(totalTokens * 0.01),
    thinkingTokens: 0,
    responseTokens: Math.round(totalTokens * 0.01),
    totalTokens,
    latencyMs: 500,
    ttftMs: 100,
    contextUsed: Math.round(totalTokens * 0.99),
    contextLimit: 512_000,
    toolNames: [],
    estimatedCostUsd: cost,
    cacheSavedUsd: 0,
    dataSource: "db",
  };
}

function makeConv(id: string, steps: StepUsageRecord[]): ConversationDetail {
  const lastTs = steps[steps.length - 1]?.timestamp || new Date().toISOString();
  const totalTokens = steps.reduce((s, st) => s + st.totalTokens, 0);
  const estimatedCostUsd = steps.reduce((s, st) => s + st.estimatedCostUsd, 0);
  return {
    conversationId: id,
    title: id,
    firstPromptPreview: "",
    workspaceUri: "",
    workspaceName: "proj",
    workspacePath: "",
    parentConversationId: "",
    nestingDepth: 0,
    agentName: "",
    archived: false,
    status: "done",
    createdAt: steps[0]?.timestamp || lastTs,
    lastModifiedAt: lastTs,
    models: ["Gemini Neon"],
    primaryModel: "Gemini Neon",
    callCount: steps.length,
    stepCount: steps.length,
    inputTokens: Math.round(totalTokens * 0.1),
    cacheReadTokens: Math.round(totalTokens * 0.89),
    outputTokens: Math.round(totalTokens * 0.01),
    thinkingTokens: 0,
    responseTokens: Math.round(totalTokens * 0.01),
    totalTokens,
    cacheHitRate: 0.9,
    peakContextUsed: 100_000,
    contextLimit: 512_000,
    totalLatencyMs: 500,
    estimatedCostUsd,
    cacheSavedUsd: 0,
    subagentCount: 0,
    toolUsageCounts: {},
    steps,
  };
}

describe("keepCycleEnd mid-cycle quota refill", () => {
  it("keeps original cycle end across both explicit anchor and natural call-started block, then rolls over naturally", () => {
    const startMs = Date.parse("2026-12-20T00:46:14.000Z");
    const refillMs = Date.parse("2026-12-25T00:00:00.000Z");
    const expectedEndMs = Date.parse("2026-12-27T00:46:14.000Z");
    const nowMs = Date.parse("2026-12-25T01:00:00.000Z");
    const entries = [
      { tsMs: Date.parse("2026-12-20T01:00:00.000Z"), totalTokens: 500_000 },
      { tsMs: Date.parse("2026-12-25T00:14:10.000Z"), totalTokens: 120_000 },
    ];

    // 1. 显式起点锚点 + keepCycleEnd 补满锚点：起点切至 12-25，到期仍锁定 12-27
    const withAnchor = resolveQuotaCycleBlocks(entries, 7 * 86_400_000, nowMs, [
      { tsMs: startMs },
      { tsMs: refillMs, keepCycleEnd: true },
    ]);
    expect(withAnchor.active.startMs).toBe(refillMs);
    expect(withAnchor.active.endMs).toBe(expectedEndMs);
    expect(withAnchor.active.totalTokens).toBe(120_000);
    expect(withAnchor.prev?.endMs).toBe(refillMs);

    // 2. 无前置锚点（自然首调起算）+ keepCycleEnd：不得在预截断阶段丢掉原 +7d 到期
    const naturalStartMs = entries[0].tsMs;
    const naturalBlocks = resolveQuotaCycleBlocks(entries, 7 * 86_400_000, nowMs, [
      { tsMs: refillMs, keepCycleEnd: true },
    ]);
    expect(naturalBlocks.active.startMs).toBe(refillMs);
    expect(naturalBlocks.active.endMs).toBe(naturalStartMs + 7 * 86_400_000);

    // 3. 越过原到期时刻（12-27）后自动滚入闲置态
    const afterExpiry = resolveQuotaCycleBlocks(entries, 7 * 86_400_000, expectedEndMs + 60_000, [
      { tsMs: startMs },
      { tsMs: refillMs, keepCycleEnd: true },
    ]);
    expect(afterExpiry.active.isIdleReset).toBe(true);

    // 4. computeQuotaCycleWindow 透传 keepCycleEnd
    const convs = [makeConv("c1", [makeStep("2026-12-20T01:00:00.000Z", 50, 500_000), makeStep("2026-12-25T00:14:10.000Z", 12, 120_000)])];
    const resets: QuotaResetEvent[] = [
      { id: "r1", timestamp: "2026-12-20T00:46:14.000Z", pool: "gemini", note: "" },
      { id: "r2", timestamp: "2026-12-25T00:00:00.000Z", pool: "gemini", note: "中途重置", keepCycleEnd: true },
    ];
    const win = computeQuotaCycleWindow(convs, "pool:gemini", "7d", undefined, nowMs, false, resets).quotaWindow;
    expect(win.windowStart).toBe("2026-12-25T00:00:00.000Z");
    expect(win.windowEnd).toBe("2026-12-27T00:46:14.000Z");
  });

  it("retains keepCycleEnd shared resets in filterContradictedSharedResets while filtering normal contradicted ones", () => {
    const nowMs = Date.parse("2026-12-25T01:00:00.000Z");
    const live = {
      "pool:gemini": { remainingPct: 97.8, resetTime: "2026-12-27T00:46:14.000Z", updatedAt: "2026-12-25T00:59:51.000Z" },
    };
    const resets: QuotaResetEvent[] = [
      { id: "crowd-bad", timestamp: "2026-12-20T23:00:06.000Z", pool: "gemini", note: "误报", source: "shared" },
      { id: "shared-refill", timestamp: "2026-12-25T00:00:00.000Z", pool: "gemini", note: "中途重置", source: "shared", keepCycleEnd: true },
    ];
    const filtered = filterContradictedSharedResets(resets, live, nowMs);
    expect(filtered.map((r) => r.id)).toEqual(["shared-refill"]);
  });

  it("detects +15pp refill (97.8% and 100%) via aggregator, keeps liveQuota, isolates calibration, and honors tombstones", () => {
    const tmp = mkTmp("mitok-refill-");
    const resetsPath = path.join(tmp, "resets.json");
    const calPath = path.join(tmp, "calibrations.json");
    const livePath = path.join(tmp, "live-quota.json");
    const nowMs = Date.parse("2026-12-25T01:00:00.000Z");

    fs.writeFileSync(resetsPath, JSON.stringify([
      { id: "auto-live:gemini:2026-12-20T00:46:14.000Z", timestamp: "2026-12-20T00:46:14.000Z", pool: "gemini", note: "官方重置" },
    ]));
    fs.writeFileSync(calPath, JSON.stringify({
      "pool:gemini:2026-12-20T00:46:14.000Z": {
        remainingPct: 32.4,
        calibratedCostUsd: 462.53,
        calibratedTokens: 1_131_370_558,
        calibratedAt: "2026-12-23T03:44:05.451Z",
        externalCostUsd: 2074.8,
      },
    }));
    fs.writeFileSync(livePath, JSON.stringify({
      updatedAt: "2026-12-25T00:59:51.000Z",
      pools: {
        "pool:gemini": { remainingPct: 97.8, resetTime: "2026-12-27T00:46:14.000Z", updatedAt: "2026-12-25T00:59:51.000Z" },
      },
    }));

    const convs = [
      makeConv("c-old", [makeStep("2026-12-20T01:00:00.000Z", 500, 1_000_000_000), makeStep("2026-12-24T15:09:26.000Z", 25, 100_000_000)]),
      makeConv("c-new", [makeStep("2026-12-25T00:14:10.000Z", 10, 20_000_000), makeStep("2026-12-25T00:50:00.000Z", 2.58, 7_000_000)]),
    ];
    // 直接验证 100% 满血情况也能被检测
    const refills100 = detectMidCycleRefills(
      { "pool:gemini": { remainingPct: 100, resetTime: "2026-12-27T00:46:14.000Z", updatedAt: "2026-12-25T00:10:00.000Z" } },
      convs,
      [{ id: "r0", timestamp: "2026-12-20T00:46:14.000Z", pool: "gemini", note: "" }],
      JSON.parse(fs.readFileSync(calPath, "utf8")),
      nowMs,
      false
    );
    expect(refills100.gemini?.refillAtMs).toBe(Date.parse("2026-12-25T00:10:00.000Z"));

    const svc = createTelemetryService(tmp, undefined, {
      resetsPath,
      calibrationsPath: calPath,
      liveQuotaPath: livePath,
      useEnvAnchors: false,
      scanner: {
        scan: () => ({
          conversations: convs,
          version: 1,
          health: { dataDir: tmp, exists: true, summaryDbAvailable: true, conversationDbCount: 2, transcriptCount: 0, sqliteReadMode: "wal-readonly", scanDurationMs: 1, scannedAt: new Date(nowMs).toISOString(), warnings: [] },
        }),
      },
    });
    const sum = svc.getSummary({ cycle: "7d", model: "pool:gemini", nowMs });
    expect(sum.quotaWindow?.windowStart).toBe("2026-12-25T00:14:10.000Z");
    expect(sum.quotaWindow?.windowEnd).toBe("2026-12-27T00:46:14.000Z");
    expect(sum.liveQuota?.["pool:gemini"]?.remainingPct).toBe(97.8);
    expect(sum.liveQuota?.["pool:gemini"]?.poolCostUsdAtSample).toBeCloseTo(12.58, 2);

    const savedResets = JSON.parse(fs.readFileSync(resetsPath, "utf8")) as Array<{ id: string; keepCycleEnd?: boolean; prevTimestamp?: string }>;
    const refillEntry = savedResets.find((r) => r.id.startsWith("auto-live:refill:gemini:"));
    expect(refillEntry?.keepCycleEnd).toBe(true);
    expect(refillEntry?.prevTimestamp).toBe("2026-12-20T00:46:14.000Z");

    const savedCals = JSON.parse(fs.readFileSync(calPath, "utf8")) as Record<string, { calibratedCostUsd: number; externalCostUsd?: number }>;
    const newCal = savedCals["pool:gemini:2026-12-25T00:14:10.000Z"];
    expect(newCal?.calibratedCostUsd).toBeCloseTo(12.58, 2);
    expect(newCal?.externalCostUsd).toBeUndefined();

    // 删除该自动补满记录后写入墓碑，再次 syncFromLiveQuota 不会重复复活
    svc.deleteReset?.(refillEntry!.id);
    const store = createResetStore(resetsPath);
    const afterSync = store.syncFromLiveQuota(
      { "pool:gemini": { remainingPct: 97.8, resetTime: "2026-12-27T00:46:14.000Z", updatedAt: "2026-12-25T00:59:51.000Z" } },
      nowMs,
      undefined,
      undefined,
      { gemini: { refillAtMs: Date.parse("2026-12-25T00:14:10.000Z"), prevWindowStartMs: Date.parse("2026-12-20T00:46:14.000Z") } }
    );
    expect(afterSync.some((r) => r.keepCycleEnd)).toBe(false);
  });

  it("inherits expiry in Reset Calendar and sends/parses keepCycleEnd for Supabase co-build sync", async () => {
    const nowMs = Date.parse("2026-12-25T01:00:00.000Z");
    const items = buildResetCalendarItems([
      { id: "r1", timestamp: "2026-12-20T00:46:14.000Z", pool: "gemini", note: "" },
      { id: "r2", timestamp: "2026-12-25T00:00:00.000Z", pool: "gemini", note: "周五中途重置（到期不变）", source: "shared", keepCycleEnd: true },
    ], nowMs);
    const refillActual = items.find((i) => i.key === "actual-r2")!;
    expect(resolveResetCalendarItemMeta(refillActual, nowMs).statusLabel).toBe("中途重置（到期不变）");
    const gridItems = filterCalendarGridItems(items);
    const upcoming = gridItems.filter((i) => i.kind === "natural");
    expect(upcoming).toHaveLength(1);
    expect(new Date(upcoming[0].timestampMs).toISOString()).toBe("2026-12-27T00:46:14.000Z");

    // 跨越多轮自然 7d 滚期（如 12-06 锚点后连续自然滚期至 12-20 未额外落盘）时，12-25 中途重置仍沿原周相位继承 12-27 到期而非顺延至 01-01
    const multiWeekItems = buildResetCalendarItems([
      { id: "shared-2026-12-06-gemini", timestamp: "2026-12-06T00:46:14.000Z", pool: "gemini", note: "周日提前重置", source: "shared" },
      { id: "shared-2026-12-25-gemini", timestamp: "2026-12-25T00:00:00.000Z", pool: "gemini", note: "周五中途重置（到期不变）", source: "shared", keepCycleEnd: true },
    ], nowMs);
    const multiWeekNatural = multiWeekItems.find((i) => i.key === "natural-shared-2026-12-25-gemini")!;
    expect(new Date(multiWeekNatural.timestampMs).toISOString()).toBe("2026-12-27T00:46:14.000Z");

    const signals = extractVerifiedEarlyResetReports([
      { id: "auto-live:refill:gemini:2026-12-25T00:14:10.000Z", timestamp: "2026-12-25T00:14:10.000Z", prevTimestamp: "2026-12-20T00:46:14.000Z", pool: "gemini", keepCycleEnd: true },
      { id: "auto-live:gemini:2026-12-24T00:00:00.000Z", timestamp: "2026-12-24T00:00:00.000Z", prevTimestamp: "2026-12-20T00:46:14.000Z", pool: "gemini" },
    ], nowMs);
    expect(signals).toHaveLength(2);
    expect(signals[0].keepCycleEnd).toBe(true);
    expect(signals[1].keepCycleEnd).toBeUndefined();

    const rpcBodies: Array<Record<string, unknown>> = [];
    const sent = await reportOfficialResetsToSupabase({
      rawEntries: [
        { id: "auto-live:refill:gemini:2026-12-25T00:14:10.000Z", timestamp: "2026-12-25T00:14:10.000Z", prevTimestamp: "2026-12-20T00:46:14.000Z", pool: "gemini", keepCycleEnd: true },
        { id: "auto-live:claude:2026-12-24T00:00:00.000Z", timestamp: "2026-12-24T00:00:00.000Z", prevTimestamp: "2026-12-20T00:46:14.000Z", pool: "claude" },
      ],
      config: { url: "https://demo.supabase.co", anonKey: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.demo-anon-key", accessToken: "tok", userUid: "u1", shareResetSignals: true },
      nowMs,
      dedupeSet: new Set(),
      fetchImpl: async (_url, init) => {
        rpcBodies.push(JSON.parse(String(init?.body || "{}")) as Record<string, unknown>);
        return new Response("{}", { status: 200 });
      },
    });
    expect(sent).toBe(2);
    const geminiRpc = rpcBodies.find((b) => b.p_pool === "gemini");
    const claudeRpc = rpcBodies.find((b) => b.p_pool === "claude");
    expect(geminiRpc?.p_keep_cycle_end).toBe(true);
    expect("p_keep_cycle_end" in (claudeRpc || {})).toBe(false);

    // 验证 remote-shared-resets 兼容解析 snake_case keep_cycle_end
    const tmp = mkTmp("mitok-snake-");
    const remotePath = path.join(tmp, "remote.json");
    fs.writeFileSync(remotePath, JSON.stringify([
      { id: "crowd:gemini:2026-12-25T00:00:00Z", timestamp: "2026-12-25T00:00:00Z", pool: "gemini", note: "全网共识中途重置", keep_cycle_end: true },
    ]));
    const loaded = createResetStore(path.join(tmp, "local.json"), undefined, remotePath).list();
    expect(loaded[0]?.keepCycleEnd).toBe(true);
  });

  it("clamps remote peerMerge 7d idle-fallback window by keepCycleEnd resets and blocks +15pp jumps in overlayLiveCalibrations", async () => {
    const { mergePeerLedgersIntoSummary } = await import(pathToFileURL(path.resolve(process.cwd(), "deploy/remote-board/peerMerge.mjs")).href);
    const { overlayLiveCalibrations } = await import(pathToFileURL(path.resolve(process.cwd(), "deploy/remote-board/snapshotOps.mjs")).href);
    const nowMs = Date.parse("2026-12-25T01:00:00.000Z");
    const nowIso = new Date(nowMs).toISOString();
    const resetIso = "2026-12-27T00:46:14.000Z";
    const baseView = {
      sources: [{ id: "native", label: "主账号", kind: "native" }],
      totals: { conversationCount: 0, callCount: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostUsd: 0, cacheHitRate: 0 },
      conversations: [],
      callTimeline: [],
      dailyTrend: [],
      byModel: [],
      byWorkspace: [],
      quotaWindow: { mode: "7d", windowStart: "", windowEnd: "", isIdleReset: true, hasWindow: false, resetsInMs: 0, active5hTokens: 0, active7dTokens: 0 },
    };
    const peerState = {
      peers: {
        "laptop-b": {
          peerId: "laptop-b",
          label: "副机B",
          syncedAt: nowIso,
          accounts: [{
            sourceId: "native",
            liveQuota: { "pool:gemini": { remainingPct: 97.8, resetTime: resetIso, updatedAt: nowIso } },
            conversations: [{
              conversationId: "c-peer",
              title: "peer-conv",
              primaryModel: "Gemini Neon",
              lastModifiedAt: nowIso,
              steps: [
                { timestamp: "2026-12-24T15:00:00.000Z", modelName: "Gemini Neon", modelId: "gemini-4-neon", inputTokens: 100_000, cacheReadTokens: 400_000, outputTokens: 5_000, totalTokens: 505_000, estimatedCostUsd: 50 },
                { timestamp: "2026-12-25T00:20:00.000Z", modelName: "Gemini Neon", modelId: "gemini-4-neon", inputTokens: 20_000, cacheReadTokens: 80_000, outputTokens: 1_000, totalTokens: 101_000, estimatedCostUsd: 12 },
              ],
            }],
          }],
        },
      },
    };
    const merged = mergePeerLedgersIntoSummary(baseView, peerState, {
      sourceParam: "all",
      model: "pool:gemini",
      nowMs,
      resets: [{ id: "shared-refill", timestamp: "2026-12-25T00:00:00.000Z", pool: "gemini", note: "中途重置", keepCycleEnd: true }],
    });
    expect(merged.quotaWindow.windowStart).toBe("2026-12-25T00:00:00.000Z");
    expect(merged.quotaWindow.windowEnd).toBe(resetIso);
    expect(merged.totals.totalTokens).toBe(101_000);
    expect(merged.totals.estimatedCostUsd).toBeCloseTo(12, 2);

    const calKey = "pool:gemini:2026-12-20T00:46:14.000Z";
    const baseCals = { [calKey]: { remainingPct: 32.4, calibratedCostUsd: 462.53, calibratedTokens: 1_000_000, calibratedAt: "2026-12-23T03:44:05.000Z" } };
    const snap = {
      sources: [{ id: "native" }],
      summaries: {
        "all|7d|pool:gemini": {
          quotaWindow: { mode: "7d", isIdleReset: false, windowStart: "2026-12-20T00:46:14.000Z", windowEnd: resetIso },
          totals: { estimatedCostUsd: 537, totalTokens: 1_300_000 },
          liveQuota: { "pool:gemini": { remainingPct: 97.8, resetTime: resetIso, updatedAt: nowIso, poolCostUsdAtSample: 537, poolTokensAtSample: 1_300_000 } },
        },
      },
    };
    expect(overlayLiveCalibrations(baseCals, snap, { peers: {} }, "all")[calKey].remainingPct).toBe(32.4);
    const normalDropSnap = structuredClone(snap);
    normalDropSnap.summaries["all|7d|pool:gemini"].liveQuota["pool:gemini"].remainingPct = 28.0;
    expect(overlayLiveCalibrations(baseCals, normalDropSnap, { peers: {} }, "all")[calKey].remainingPct).toBe(28.0);
  });

  it("blocks local auto-calibration +15pp jumps, rejects post-window calibrations, and drops zero-token historical cycles", async () => {
    const tmp = mkTmp("mitok-cal-zero-");
    const calStore = createCalibrationStore(path.join(tmp, "calibrations.json"));
    const calKey = "pool:gemini:2026-12-20T00:53:53.000Z";
    calStore.set(calKey, {
      remainingPct: 2.5,
      calibratedCostUsd: 2180,
      calibratedTokens: 5_500_000_000,
      calibratedAt: "2026-12-24T22:00:00.000Z",
    }, { source: "auto" });

    // 1. 同周期键内 auto 采样跳升 >=15pp（官方中途补满未拆窗前）必须拒覆盖，保留旧校准
    const afterJump = calStore.set(calKey, {
      remainingPct: 96.6,
      calibratedCostUsd: 2676.37,
      calibratedTokens: 6_858_052_570,
      calibratedAt: "2026-12-25T01:17:26.607Z",
    }, { source: "auto" });
    expect(afterJump[calKey]?.remainingPct).toBe(2.5);

    // 正常下降与手工覆盖（source: "manual"）不受阻断
    const afterDrop = calStore.set(calKey, {
      remainingPct: 0.4,
      calibratedCostUsd: 2184,
      calibratedTokens: 5_597_000_000,
      calibratedAt: "2026-12-24T23:50:00.000Z",
    }, { source: "auto" });
    expect(afterDrop[calKey]?.remainingPct).toBe(0.4);
    const afterManual = calStore.set(calKey, {
      remainingPct: 50,
      calibratedCostUsd: 1000,
      calibratedTokens: 2_500_000_000,
      calibratedAt: "2026-12-24T23:55:00.000Z",
    }, { source: "manual" });
    expect(afterManual[calKey]?.remainingPct).toBe(50);

    // 2. 精确命中键若 calibratedAt 晚于被中途重置截断后的 windowEnd，resolveWeeklyCalibration 必须拦截
    const postWindowMap = {
      [calKey]: {
        remainingPct: 96.6,
        calibratedCostUsd: 2676.37,
        calibratedTokens: 6_858_052_570,
        calibratedAt: "2026-12-25T01:17:26.607Z",
      },
    };
    expect(
      resolveWeeklyCalibration(postWindowMap, "pool:gemini", "2026-12-20T00:53:53.000Z", "2026-12-25T00:00:00.000Z")
    ).toBeNull();
    const inWindowMap = {
      [calKey]: {
        remainingPct: 0,
        calibratedCostUsd: 2184.23,
        calibratedTokens: 5_597_158_147,
        calibratedAt: "2026-12-24T23:59:59.000Z",
      },
    };
    expect(
      resolveWeeklyCalibration(inWindowMap, "pool:gemini", "2026-12-20T00:53:53.000Z", "2026-12-25T00:00:00.000Z")?.calibration.remainingPct
    ).toBe(0);

    // 3. available7dCycles 剔除 totalTokens === 0 的历史空窗，但保留当前 7d（即使为 0）
    const resets: QuotaResetEvent[] = [
      { id: "r0", timestamp: "2026-11-18T00:00:00.000Z", pool: "gemini", note: "启用前重置" },
      { id: "r1", timestamp: "2026-11-21T09:00:00.000Z", pool: "gemini", note: "首次使用期" },
      { id: "r2", timestamp: "2026-12-03T07:41:50.000Z", pool: "gemini", note: "间隔前" },
      { id: "r3", timestamp: "2026-12-03T09:34:08.000Z", pool: "claude", note: "间隔后" },
    ];
    const convs = [
      makeConv("c-hist", [makeStep("2026-11-22T01:00:00.000Z", 10, 100_000)]),
    ];
    const idleNowMs = Date.parse("2026-12-05T00:00:00.000Z");
    const winAll = computeQuotaCycleWindow(convs, "", "7d", undefined, idleNowMs, false, resets).quotaWindow;
    expect(winAll.available7dCycles?.map((c) => [c.isCurrent, c.totalTokens])).toEqual([
      [true, 0],
      [false, 100_000],
    ]);

    // 4. remote-push collectPoolHistoricalWindows 也跳过显式 totalTokens === 0 的历史空窗
    const { collectPoolHistoricalWindows } = (await import(
      pathToFileURL(path.resolve(process.cwd(), "scripts/remote-push.mjs")).href
    )) as { collectPoolHistoricalWindows: (s: unknown, maxPerPool?: number) => string[] };
    expect(
      collectPoolHistoricalWindows({
        quotaWindow: {
          available7dCycles: [
            { key: "7d", isCurrent: true, totalTokens: 0 },
            { key: "window:1:2", isCurrent: false, totalTokens: 0 },
            { key: "window:3:4", isCurrent: false, totalTokens: 500 },
          ],
        },
      })
    ).toEqual(["window:3:4"]);
  });

  it("suppresses contradicted non-keepCycleEnd shared resets inside proven 7d local auto-live pairs even after rollover", () => {
    const nowMs = Date.parse("2026-12-27T01:00:00.000Z");
    const resets: QuotaResetEvent[] = [
      { id: "auto-live:gemini:2026-12-20T00:46:14.000Z", timestamp: "2026-12-20T00:46:14.000Z", pool: "gemini", note: "", source: "local" },
      { id: "crowd:gemini:2026-12-20T23:00:06Z", timestamp: "2026-12-20T23:00:06.000Z", pool: "gemini", note: "", source: "shared" },
      { id: "shared-2026-12-25-gemini", timestamp: "2026-12-25T00:00:00.000Z", pool: "gemini", note: "", source: "shared", keepCycleEnd: true },
      { id: "crowd:gemini:2026-12-26T21:51:21Z", timestamp: "2026-12-26T21:51:21.000Z", pool: "gemini", note: "", source: "shared" },
      { id: "auto-live:gemini:2026-12-27T00:46:14.000Z", timestamp: "2026-12-27T00:46:14.000Z", pool: "gemini", note: "", source: "local" },
    ];
    const filtered = filterContradictedSharedResets(
      resets,
      { "pool:gemini": { remainingPct: 99.5, resetTime: "2027-01-03T00:46:14.000Z", updatedAt: new Date(nowMs).toISOString() } },
      nowMs
    );
    expect(filtered.map((r) => r.id)).toEqual([
      "auto-live:gemini:2026-12-20T00:46:14.000Z",
      "shared-2026-12-25-gemini",
      "auto-live:gemini:2026-12-27T00:46:14.000Z",
    ]);
  });

  it("prevents natural 7d rollover after keepCycleEnd from reporting early reset, self-heals corrupted entries, and persists anchor over foreign shared reset", () => {
    const tmp = mkTmp("mitok-rollover-");
    const nowMs = Date.parse("2026-12-27T01:00:00.000Z");
    const convs = [
      makeConv("c-1", [
        makeStep("2026-12-21T02:00:00.000Z", 50, 200_000_000),
        makeStep("2026-12-25T00:30:00.000Z", 120, 450_000_000),
        makeStep("2026-12-27T00:50:00.000Z", 2, 1_000_000),
      ]),
    ];
    const health = { dataDir: tmp, exists: true, summaryDbAvailable: true, conversationDbCount: 1, transcriptCount: 0, sqliteReadMode: "wal-readonly" as const, scanDurationMs: 1, scannedAt: new Date(nowMs).toISOString(), warnings: [] };
    const sharedPath = path.join(tmp, "shared.json");
    fs.writeFileSync(sharedPath, JSON.stringify([
      { id: "crowd-bad", timestamp: "2026-12-20T23:00:06.000Z", pool: "gemini", note: "共识" },
      { id: "shared-refill", timestamp: "2026-12-25T00:00:00.000Z", pool: "gemini", note: "中途重置", keepCycleEnd: true },
    ]));
    const livePath = path.join(tmp, "live-quota.json");
    fs.writeFileSync(livePath, JSON.stringify({
      updatedAt: new Date(nowMs).toISOString(),
      pools: { "pool:gemini": { remainingPct: 99.5, resetTime: "2027-01-03T00:46:14.000Z", updatedAt: new Date(nowMs).toISOString() } },
    }));

    // 1. 全新自然到期（未落盘 12-27 锚点）：因 7d 内有外来共识重置，须落盘自然锚点但绝不带 prevTimestamp
    const resetsFresh = path.join(tmp, "resets-fresh.json");
    fs.writeFileSync(resetsFresh, JSON.stringify([
      { id: "auto-live:gemini:2026-12-20T00:46:14.000Z", timestamp: "2026-12-20T00:46:14.000Z", pool: "gemini", note: "官方重置" },
    ]));
    const svcFresh = createTelemetryService(tmp, undefined, {
      isolated: true, resetsPath: resetsFresh, sharedResetsPath: sharedPath, liveQuotaPath: livePath,
      scanner: { scan: () => ({ conversations: convs, health, version: 1 }) },
    });
    const sumFresh = svcFresh.getSummary({ cycle: "7d", model: "pool:gemini", nowMs });
    expect(sumFresh.quotaWindow?.windowStart).toBe("2026-12-27T00:46:14.000Z");
    const savedFresh = JSON.parse(fs.readFileSync(resetsFresh, "utf8")) as Array<{ id: string; note: string; prevTimestamp?: string }>;
    const freshDec27 = savedFresh.find((r) => r.id === "auto-live:gemini:2026-12-27T00:46:14.000Z");
    expect(freshDec27?.note).toBe("官方周周期重置（自动检测）");
    expect(freshDec27?.prevTimestamp).toBeUndefined();
    expect(extractVerifiedEarlyResetReports(savedFresh, nowMs)).toEqual([]);

    // 2. 已落盘的旧误标条目：自动清除 prevTimestamp 并修正文案为自然周周期重置
    const resetsCorrupt = path.join(tmp, "resets-corrupt.json");
    fs.writeFileSync(resetsCorrupt, JSON.stringify([
      { id: "auto-live:gemini:2026-12-20T00:46:14.000Z", timestamp: "2026-12-20T00:46:14.000Z", pool: "gemini", note: "官方重置" },
      { id: "auto-live:gemini:2026-12-27T00:46:14.000Z", timestamp: "2026-12-27T00:46:14.000Z", pool: "gemini", note: "官方提前重置（自动检测）", prevTimestamp: "2026-12-25T00:00:00.000Z" },
    ]));
    const svcCorrupt = createTelemetryService(tmp, undefined, {
      isolated: true, resetsPath: resetsCorrupt, sharedResetsPath: sharedPath, liveQuotaPath: livePath,
      scanner: { scan: () => ({ conversations: convs, health, version: 1 }) },
    });
    svcCorrupt.getSummary({ cycle: "7d", model: "pool:gemini", nowMs });
    const savedCorrupt = JSON.parse(fs.readFileSync(resetsCorrupt, "utf8")) as Array<{ id: string; note: string; prevTimestamp?: string }>;
    const healedDec27 = savedCorrupt.find((r) => r.id === "auto-live:gemini:2026-12-27T00:46:14.000Z");
    expect(healedDec27?.note).toBe("官方周周期重置（自动检测）");
    expect(healedDec27?.prevTimestamp).toBeUndefined();
    expect(extractVerifiedEarlyResetReports(savedCorrupt, nowMs)).toEqual([]);
  });

  it("aligns source=all quotaWindow to the sole active non-Pi account and merges earlier non-zero historical cycles", () => {
    const tmp = mkTmp("mitok-ms-align-");
    const oldDir = path.join(tmp, "old");
    const activeDir = path.join(tmp, "active");
    const oldState = path.join(tmp, "state-old");
    const activeState = path.join(tmp, "state-active");
    const sharedPath = path.join(tmp, "shared.json");
    const seedTranscript = (root: string, convId: string, ts: string, input: number, output: number) => {
      const logDir = path.join(root, "brain", convId, ".system_generated", "logs");
      fs.mkdirSync(logDir, { recursive: true });
      fs.writeFileSync(path.join(logDir, "transcript.jsonl"), [
        JSON.stringify({ step_index: 0, type: "USER_INPUT", created_at: ts, content: "changed setting `Model Selection` from None to Gemini 4 Neon (High)." }),
        JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", created_at: ts, input_tokens: input, cache_read_tokens: 0, output_tokens: output }),
      ].join("\n"), "utf8");
    };
    seedTranscript(oldDir, "c-old", "2026-11-28T02:00:00.000Z", 50_000, 1_000);
    seedTranscript(activeDir, "c-prev", "2026-12-21T02:00:00.000Z", 20_000, 500);
    seedTranscript(activeDir, "c-refill", "2026-12-25T02:00:00.000Z", 40_000, 500);
    seedTranscript(activeDir, "c-cur", "2026-12-27T01:00:00.000Z", 3_000, 200);
    fs.mkdirSync(activeState, { recursive: true });
    fs.mkdirSync(oldState, { recursive: true });
    fs.writeFileSync(sharedPath, JSON.stringify([
      { id: "s-nov26", timestamp: "2026-11-26T07:04:48.000Z", pool: "gemini", note: "旧重置" },
      { id: "s-crowd-20", timestamp: "2026-12-20T23:00:06.000Z", pool: "gemini", note: "外来共识" },
      { id: "s-refill", timestamp: "2026-12-25T00:00:00.000Z", pool: "gemini", note: "中途重置", keepCycleEnd: true },
    ]));
    fs.writeFileSync(path.join(activeState, "resets.json"), JSON.stringify([
      { id: "auto-live:gemini:2026-12-20T00:46:14.000Z", timestamp: "2026-12-20T00:46:14.000Z", pool: "gemini", note: "官方重置" },
      { id: "auto-live:gemini:2026-12-27T00:46:14.000Z", timestamp: "2026-12-27T00:46:14.000Z", pool: "gemini", note: "官方周周期重置（自动检测）" },
    ]));
    const nowMs = Date.parse("2026-12-27T02:00:00.000Z");
    const livePath = path.join(activeState, "live-quota.json");
    fs.writeFileSync(livePath, JSON.stringify({
      updatedAt: new Date(nowMs).toISOString(),
      pools: { "pool:gemini": { remainingPct: 99, resetTime: "2027-01-03T00:46:14.000Z", updatedAt: new Date(nowMs).toISOString() } },
    }));
    const ms = createMultiSourceTelemetryService(undefined, undefined, {
      homeDir: tmp,
      t3UserdataDir: path.join(tmp, "no-t3"),
      stateRootDir: path.join(tmp, "state-root"),
      sharedResetsPath: sharedPath,
      sources: [
        { id: "native:old", label: "old", kind: "native", dataDir: oldDir, stateDir: oldState },
        { id: "native:active", label: "active", kind: "native", dataDir: activeDir, stateDir: activeState, liveQuotaPath: livePath },
      ],
    });
    const all7d = ms.getSummary({ source: "all", cycle: "7d", model: "pool:gemini", nowMs });
    expect(all7d.quotaWindow?.windowStart).toBe("2026-12-27T00:46:14.000Z");
    expect(all7d.quotaWindow?.windowEnd).toBe("2027-01-03T00:46:14.000Z");
    const cycleTotals = (all7d.quotaWindow?.available7dCycles ?? []).map((c) => c.totalTokens);
    expect(cycleTotals).toEqual([3_200, 40_500, 20_500, 51_000]);
    expect(all7d.quotaWindow?.available7dCycles?.slice(1).every((c) => c.totalTokens > 0)).toBe(true);
    const allHist = ms.getSummary({ source: "all", cycle: "all", model: "pool:gemini", nowMs });
    expect((allHist.quotaWindow?.available7dCycles ?? []).map((c) => c.totalTokens)).toEqual([3_200, 40_500, 20_500, 51_000]);
  });
});
