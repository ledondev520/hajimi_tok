/**
 * Input: vitest 测试框架、react-dom/server、deploy/remote-board/{claudePool,peerMerge,peerStore,snapshotOps,familyCore}.mjs、server/peerLedger.ts、scripts/claude-peer-push.mjs 与前端组件 SourceSwitcherBar / KpiCards / buildModelShortcuts。
 * Output: 验证独立 Claude 订阅池（A+B 合并）与 Antigravity / Gemini 池及“全部”总账的彻底隔离、双窗口 5h+7d 限额汇总、GET /api/peer-ledger 防旧推手拉取污染、增量 JSONL 扫描去重计费、以及前端 390px/桌面 SSR 渲染正确性。
 * Pos: 独立 Claude 订阅池端到端隔离与增量采集回归测试集（tests/claudePool.test.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import {
  createPeerLedgerScanner,
  isClaudePeerAccount,
  readPeerLiveQuotaSnapshots,
  readPeerSyncStatuses,
  writePeerLedgersToDir,
} from "../server/peerLedger";
import { buildModelShortcuts, resolveSourceAfterModelChange } from "../src/lib/models";
import { SourceSwitcherBar } from "../src/components/SourceSwitcherBar";
import { KpiCards } from "../src/components/KpiCards";
import { TooltipProvider } from "../src/components/ui/tooltip";
import type { ClaudePoolQuotaStatus, DataSourceInfo, GlobalKpiTotals } from "../src/types/telemetry";

const mjsUrl = (...parts: string[]) => pathToFileURL(path.resolve(process.cwd(), ...parts)).href;
const claudePoolMod = await import(mjsUrl("deploy", "remote-board", "claudePool.mjs"));
const familyCoreMod = await import(mjsUrl("deploy", "remote-board", "familyCore.mjs"));
const peerMergeMod = await import(mjsUrl("deploy", "remote-board", "peerMerge.mjs"));
const snapshotOpsMod = await import(mjsUrl("deploy", "remote-board", "snapshotOps.mjs"));
const claudePushMod = await import(mjsUrl("scripts", "claude-peer-push.mjs"));

const { CLAUDE_POOL_SOURCE_ID, aggregateClaudePoolQuota, buildClaudePoolSummaryCard, computeClaudePoolCacheTtl } = claudePoolMod;
const { computeFamilyDashboard, defaultFamilyConfig } = familyCoreMod;
const { buildEmptyPeerViewShell, createPeerLedgerStore, handlePeerLedgerRoute, mergePeerLedgersIntoSources, mergePeerLedgersIntoSummary } = peerMergeMod;
const { buildRemotePeerSyncStatuses, overlayLiveCalibrations } = snapshotOpsMod;
const { buildClaudePeerPayload, calculateClaudeStepCost, normalizeClaudeModelName, parseResetTimeIso } = claudePushMod;

const tmpDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeBaseSummary(nowIso: string) {
  return {
    health: { dataDir: "本地镜像", exists: true, summaryDbAvailable: true, conversationDbCount: 1, transcriptCount: 1 },
    totals: {
      conversationCount: 1, subagentCount: 0, callCount: 2,
      inputTokens: 1000, cacheReadTokens: 9000, outputTokens: 500,
      thinkingTokens: 100, responseTokens: 400, totalTokens: 10500,
      localTotalTokens: 10500, peerTotalTokens: 0,
      cacheHitRate: 0.9, avgLatencyMs: 1200, avgTtftMs: 300, avgOutputTps: 40, avgStreamingTps: 50,
      estimatedCostUsd: 0.5, cacheSavedUsd: 0.25, todayTotalTokens: 10500, todayEstimatedCostUsd: 0.5,
    },
    lifetimeTotalTokens: 10500,
    lifetimeBreakdown: { localTokens: 10500, peerTokens: 0 },
    quotaWindow: {
      mode: "7d", label: "当前 7d", windowStart: "2026-12-07T00:00:00.000Z", windowEnd: "2026-12-14T00:00:00.000Z",
      hasWindow: true, isIdleReset: false, resetsInMs: 86_400_000,
      active5hTokens: 10500, active5hResetsAt: "2026-12-13T12:00:00.000Z",
      active7dTokens: 10500, active7dResetsAt: "2026-12-14T00:00:00.000Z",
      available7dCycles: [],
    },
    callTimeline: [],
    dailyTrend: [{ bucketKey: "2026-12-13", label: "12-13", callCount: 2, inputTokens: 1000, cacheReadTokens: 9000, outputTokens: 500, thinkingTokens: 100, totalTokens: 10500, estimatedCostUsd: 0.5, models: [] }],
    byModel: [{ modelName: "Gemini 4 Neon", modelId: "gemini-4-neon", conversationCount: 1, callCount: 2, inputTokens: 1000, cacheReadTokens: 9000, outputTokens: 500, thinkingTokens: 100, responseTokens: 400, totalTokens: 10500, cacheHitRate: 0.9, avgLatencyMs: 1200, avgOutputTps: 40, avgStreamingTps: 50, estimatedCostUsd: 0.5, cacheSavedUsd: 0.25, shareOfTotalTokens: 1 }],
    byWorkspace: [],
    conversations: [{ conversationId: "agy-conv-1", title: "AGY Conv", primaryModel: "Gemini 4 Neon", models: ["Gemini 4 Neon"], callCount: 2, inputTokens: 1000, cacheReadTokens: 9000, outputTokens: 500, thinkingTokens: 100, responseTokens: 400, totalTokens: 10500, cacheHitRate: 0.9, estimatedCostUsd: 0.5, cacheSavedUsd: 0.25, lastModifiedAt: nowIso }],
    availableWorkspaces: ["demo"],
    availableModels: ["Gemini 4 Neon"],
    sources: [{
      id: "native", label: "主账号", kind: "native", dataDir: "", exists: true,
      conversationCount: 1, callCount: 2, totalTokens: 10500,
      todayTotalTokens: 10500, todayEstimatedCostUsd: 0.5, estimatedCostUsd: 0.5,
      cacheHitRate: 0.9, lastActiveAt: nowIso,
    }],
  };
}

function makeClaudePeer(host: "A" | "B", nowMs: number, sessionUsedPct: number, weekUsedPct: number) {
  const ts1 = new Date(nowMs - 10 * 60_000).toISOString();
  const ts2 = new Date(nowMs - 6 * 60_000).toISOString();
  return {
    schemaVersion: 1,
    peerId: `claude-${host.toLowerCase()}`,
    label: `Claude ${host}`,
    revision: `rev-${host}`,
    syncedAt: new Date(nowMs).toISOString(),
    accounts: [{
      sourceId: CLAUDE_POOL_SOURCE_ID,
      label: "Claude",
      kind: "claude",
      lifetimeTotalTokens: 80_000,
      claudeQuota: {
        host,
        label: host,
        sessionUsedPct,
        sessionRemainingPct: 100 - sessionUsedPct,
        sessionResetsAt: new Date(nowMs + 3 * 3600_000).toISOString(),
        weekUsedPct,
        weekRemainingPct: 100 - weekUsedPct,
        weekResetsAt: new Date(nowMs + (host === "A" ? 5 : 1) * 86_400_000).toISOString(),
        limitHit: null,
        source: "claude-usage",
        updatedAt: new Date(nowMs).toISOString(),
      },
      conversations: [{
        conversationId: `claude-${host.toLowerCase()}:sess-1`,
        title: `Claude ${host} 会话 (sess1)`,
        workspaceName: `Claude ${host}`,
        models: ["Claude Opus 5.5"],
        primaryModel: "Claude Opus 5.5",
        callCount: 2,
        inputTokens: 10_000,
        cacheReadTokens: 40_000,
        outputTokens: 2_000,
        thinkingTokens: 1_200,
        responseTokens: 800,
        totalTokens: 52_000,
        cacheHitRate: 0.8,
        estimatedCostUsd: 0.12,
        cacheSavedUsd: 0.15,
        lastModifiedAt: ts2,
        steps: [
          { callIndex: 0, timestamp: ts1, modelId: "claude-opus-5-5", modelName: "Claude Opus 5.5", inputTokens: 8_000, cacheReadTokens: 10_000, outputTokens: 1_000, thinkingTokens: 600, responseTokens: 400, totalTokens: 19_000, contextUsed: 18_000, contextLimit: 200_000, estimatedCostUsd: 0.06, cacheSavedUsd: 0.038 },
          { callIndex: 1, timestamp: ts2, modelId: "claude-opus-5-5", modelName: "Claude Opus 5.5", inputTokens: 2_000, cacheReadTokens: 30_000, outputTokens: 1_000, thinkingTokens: 600, responseTokens: 400, totalTokens: 33_000, contextUsed: 32_000, contextLimit: 200_000, estimatedCostUsd: 0.06, cacheSavedUsd: 0.114 },
        ],
      }],
    }],
  };
}

describe("independent Claude pool isolation & A+B unification", () => {
  it("merges A and B into ONE claude:pool source while keeping Antigravity 'all' view 100% isolated", () => {
    const nowMs = Date.parse("2026-12-13T08:00:00.000Z");
    const peerState = {
      peers: {
        "claude-a": makeClaudePeer("A", nowMs, 0, 26),
        "claude-b": makeClaudePeer("B", nowMs, 20, 39),
      },
    };
    const base = makeBaseSummary(new Date(nowMs).toISOString());

    // 1) Antigravity "all" view must NOT include ANY Claude A/B tokens, cost, conversations, or lifetimeTokens
    const allView = mergePeerLedgersIntoSummary(base, peerState, { sourceParam: "all", model: "", nowMs });
    expect(allView.totals.totalTokens).toBe(10500);
    expect(allView.totals.estimatedCostUsd).toBe(0.5);
    expect(allView.conversations).toHaveLength(1);
    expect(allView.lifetimeTotalTokens).toBe(10500);
    expect(allView.claudeQuota).toBeUndefined();

    // Under model="" (全部), claude:pool pill shows combined spend + cache hit rate + 5h/7d quota
    const claudePill = allView.sources.find((s: { id: string }) => s.id === CLAUDE_POOL_SOURCE_ID);
    expect(claudePill).toBeTruthy();
    expect(claudePill.kind).toBe("claude");
    expect(claudePill.totalTokens).toBe(104_000);
    expect(claudePill.estimatedCostUsd).toBeCloseTo(0.24, 5);
    expect(claudePill.cacheHitRate).toBeCloseTo(0.8, 5);
    expect(claudePill.claudeQuota.sessionRemainingPct).toBe(90);
    expect(claudePill.claudeQuota.weekRemainingPct).toBe(67.5);
    expect(claudePill.claudeQuota.accounts).toHaveLength(2);

    // Under model="pool:gemini" (顶栏选 Gemini), claude:pool has 0 Gemini traffic so frontend can hide it
    const geminiView = mergePeerLedgersIntoSummary(base, peerState, { sourceParam: "all", model: "pool:gemini", nowMs });
    const claudeUnderGemini = geminiView.sources.find((s: { id: string }) => s.id === CLAUDE_POOL_SOURCE_ID);
    expect(claudeUnderGemini?.totalTokens).toBe(0);
    expect(claudeUnderGemini?.callCount).toBe(0);
    expect(claudeUnderGemini?.estimatedCostUsd).toBe(0);

    // Under model="pool:claude" (顶栏选 Claude), claude:pool retains full Claude traffic
    const claudeFilterView = mergePeerLedgersIntoSummary(base, peerState, { sourceParam: "all", model: "pool:claude", nowMs });
    const claudeUnderClaude = claudeFilterView.sources.find((s: { id: string }) => s.id === CLAUDE_POOL_SOURCE_ID);
    expect(claudeUnderClaude?.totalTokens).toBe(104_000);

    // 2) Focusing claude:pool merges A + B cleanly and excludes AGY (and strips inherited peerStatuses)
    const baseWithPeer = { ...base, peerStatuses: [{ peerId: "office-mac", label: "公司", syncedAt: new Date(nowMs).toISOString(), ageMs: 1000, status: "online", conversationCount: 1, hasLifetimeBaseline: true }] };
    const shell = buildEmptyPeerViewShell(baseWithPeer, base.sources, "远程只读镜像", "7d", CLAUDE_POOL_SOURCE_ID);
    expect(shell.peerStatuses).toBeUndefined();
    const claudeView = mergePeerLedgersIntoSummary(shell, peerState, { sourceParam: CLAUDE_POOL_SOURCE_ID, model: "", nowMs });
    expect(claudeView.peerStatuses).toBeUndefined();
    expect(claudeView.activeSource).toBe(CLAUDE_POOL_SOURCE_ID);
    expect(claudeView.totals.totalTokens).toBe(104_000);
    expect(claudeView.totals.cacheHitRate).toBeCloseTo(0.8, 5);
    expect(claudeView.conversations).toHaveLength(2);
    expect(claudeView.byModel.map((m: { modelName: string }) => m.modelName)).toEqual(["Claude Opus 5.5"]);
    expect(claudeView.claudeQuota?.accounts.map((a: { host: string }) => a.host)).toEqual(["A", "B"]);
    expect(claudeView.cacheTtl?.sampleCount).toBe(2);
    expect(claudeView.liveQuota).toBeUndefined();

    // 3) Peer device row, calibration overlay, and family pool all exclude Claude peers
    expect(buildRemotePeerSyncStatuses(peerState, nowMs, { sourceParam: "all", baseSources: base.sources, modelQuery: "" })).toEqual([]);
    expect(buildRemotePeerSyncStatuses(peerState, nowMs, { sourceParam: CLAUDE_POOL_SOURCE_ID, baseSources: base.sources, modelQuery: "" })).toEqual([]);
    expect(overlayLiveCalibrations({}, { summaries: { "all|7d|": base }, sources: base.sources }, peerState, CLAUDE_POOL_SOURCE_ID)).toEqual({});

    const famCfg = { ...defaultFamilyConfig(), enabled: true, members: [{ id: "owner", label: "车主", weight: 1, isOwner: true }] };
    const fam = computeFamilyDashboard({ config: famCfg, snap: { summaries: { "all|7d|": base } }, peerState, nowMs });
    expect(fam.pool.reportedTotalTokens).toBe(10500);

    // 4) /api/sources merges A+B into one claude:pool card
    const mergedSources = mergePeerLedgersIntoSources(base.sources, peerState);
    expect(mergedSources.filter((s: { kind: string }) => s.kind === "claude")).toHaveLength(1);
  });

  it("hides Claude accounts from default GET /api/peer-ledger (protecting legacy Mac mini pullers) and preserves claudeQuota on delta upsert", async () => {
    const dir = makeTmpDir("mitok-claude-store-");
    const store = createPeerLedgerStore({ diskFile: path.join(dir, "peers.json.gz") });
    const nowMs = Date.parse("2026-12-13T08:00:00.000Z");
    const peerA = makeClaudePeer("A", nowMs, 0, 26);

    const up = await store.upsert(peerA);
    expect(up.ok).toBe(true);

    // Delta update changes claudeQuota
    const delta = await store.applyDelta({
      schemaVersion: 1,
      mode: "delta",
      peerId: "claude-a",
      label: "Claude A",
      baseRevision: "rev-A",
      nextRevision: "rev-A-2",
      syncedAt: new Date(nowMs + 60_000).toISOString(),
      accounts: [{
        sourceId: CLAUDE_POOL_SOURCE_ID,
        label: "Claude",
        kind: "claude",
        claudeQuota: { ...peerA.accounts[0].claudeQuota, sessionUsedPct: 15, sessionRemainingPct: 85 },
        upsert: [],
        removeIds: [],
      }],
    });
    expect(delta.ok).toBe(true);
    const agg = aggregateClaudePoolQuota(await store.get(false), nowMs + 60_000);
    expect(agg?.sessionRemainingPct).toBe(85);

    // Default GET /api/peer-ledger omits claude-only peers; ?includeClaude=1 includes them
    let defaultBody: { peers?: Record<string, unknown> } = {};
    let includeBody: { peers?: Record<string, unknown> } = {};
    const runGet = async (reqUrl: string) => {
      let captured: unknown = null;
      await handlePeerLedgerRoute(
        { method: "GET", url: reqUrl, headers: { authorization: "Bearer tok" } },
        { writeHead() {}, end() {} },
        "/api/peer-ledger",
        store,
        {
          extractToken: () => "tok",
          isTokenValid: () => true,
          readBody: async () => Buffer.alloc(0),
          sendJson: (_res: unknown, _code: number, obj: unknown) => { captured = obj; },
        }
      );
      return captured as { peers?: Record<string, unknown> };
    };
    defaultBody = await runGet("/api/peer-ledger");
    includeBody = await runGet("/api/peer-ledger?includeClaude=1");
    expect(Object.keys(defaultBody.peers || {})).toEqual([]);
    expect(Object.keys(includeBody.peers || {})).toEqual(["claude-a"]);
  });

  it("excludes kind='claude' peer files inside local server/peerLedger.ts", () => {
    const dir = makeTmpDir("mitok-local-peers-");
    const nowMs = Date.parse("2026-12-13T08:00:00.000Z");
    const peerA = makeClaudePeer("A", nowMs, 10, 30);
    writePeerLedgersToDir(dir, { "claude-a": peerA as never });

    expect(isClaudePeerAccount({ kind: "claude", sourceId: CLAUDE_POOL_SOURCE_ID })).toBe(true);
    const scanner = createPeerLedgerScanner(dir, { matchAll: true });
    expect(scanner.scan(true).conversations).toEqual([]);
    expect(readPeerLiveQuotaSnapshots(dir, { matchAll: true }, nowMs)).toEqual({});
    expect(readPeerSyncStatuses(dir, nowMs)).toEqual([]);
  });

  it("scans Claude Code JSONL incrementally with deduplication, pricing, cache savings, and reset parsing", () => {
    const dir = makeTmpDir("mitok-claude-scan-");
    const projDir = path.join(dir, "projects", "-root-demo");
    fs.mkdirSync(projDir, { recursive: true });
    const jsonlPath = path.join(projDir, "sess-abc123.jsonl");
    const nowMs = Date.parse("2026-12-13T08:00:00.000Z");
    const lines = [
      JSON.stringify({
        type: "assistant",
        sessionId: "sess-abc123",
        requestId: "req-1",
        timestamp: "2026-12-13T07:50:00.000Z",
        message: {
          id: "msg-1",
          model: "claude-opus-5-5",
          usage: { input_tokens: 100, cache_creation_input_tokens: 14_900, cache_read_input_tokens: 45_000, output_tokens: 500, output_tokens_details: { thinking_tokens: 300 } },
        },
      }),
      // Duplicate chunk with same (msg-1, req-1) must be deduplicated
      JSON.stringify({
        type: "assistant",
        sessionId: "sess-abc123",
        requestId: "req-1",
        timestamp: "2026-12-13T07:50:01.000Z",
        message: {
          id: "msg-1",
          model: "claude-opus-5-5",
          usage: { input_tokens: 100, cache_creation_input_tokens: 14_900, cache_read_input_tokens: 45_000, output_tokens: 500 },
        },
      }),
      // Synthetic entry must be ignored
      JSON.stringify({
        type: "assistant",
        sessionId: "sess-abc123",
        requestId: "req-2",
        timestamp: "2026-12-13T07:51:00.000Z",
        message: { id: "msg-2", model: "<synthetic>", usage: { input_tokens: 999, output_tokens: 999 } },
      }),
    ];
    fs.writeFileSync(jsonlPath, `${lines.join("\n")}\n`, "utf8");

    const latestFile = path.join(dir, ".usage-latest.json");
    fs.writeFileSync(
      latestFile,
      JSON.stringify({ session_pct: 20, week_pct: 39, session_resets_at: "12pm (UTC)", week_resets_at: "Dec 18, 11pm (UTC)", source: "claude-usage", ts: Math.floor(nowMs / 1000) }),
      "utf8"
    );
    const cachePath = path.join(dir, "scan-cache.json");

    const first = buildClaudePeerPayload({ host: "B", projectDirs: [path.join(dir, "projects")], cachePath, latestFile, nowMs });
    expect(first.stats.parsedFiles).toBe(1);
    expect(first.stats.cacheHits).toBe(0);
    const acc = first.payload.accounts[0];
    expect(acc.sourceId).toBe(CLAUDE_POOL_SOURCE_ID);
    expect(acc.kind).toBe("claude");
    expect(acc.conversations).toHaveLength(1);
    const conv = acc.conversations[0];
    expect(conv.callCount).toBe(1);
    expect(conv.inputTokens).toBe(15_000);
    expect(conv.cacheReadTokens).toBe(45_000);
    expect(conv.cacheHitRate).toBeCloseTo(0.75, 5);
    expect(conv.thinkingTokens).toBe(300);
    expect(acc.claudeQuota?.sessionRemainingPct).toBe(80);
    expect(acc.claudeQuota?.weekRemainingPct).toBe(61);
    expect(acc.claudeQuota?.weekResetsAt).toBe("2026-12-18T23:00:00.000Z");

    // Second run hits mtime+size cache with 0 files re-parsed
    const second = buildClaudePeerPayload({ host: "B", projectDirs: [path.join(dir, "projects")], cachePath, latestFile, nowMs });
    expect(second.stats.parsedFiles).toBe(0);
    expect(second.stats.cacheHits).toBe(1);

    expect(normalizeClaudeModelName("claude-opus-5-5")).toBe("Claude Opus 5.5");
    expect(parseResetTimeIso("12:40pm (UTC)", nowMs)).toBe("2026-12-13T12:40:00.000Z");
    const cost = calculateClaudeStepCost("claude-opus-5-5", 100, 14_900, 45_000, 500);
    expect(cost.estimatedCostUsd).toBeGreaterThan(0);
    expect(cost.cacheSavedUsd).toBeGreaterThan(0);

    // Cache TTL helper handles empty & valid steps
    expect(computeClaudePoolCacheTtl([])).toBeUndefined();
    const card = buildClaudePoolSummaryCard({ peers: { "claude-b": first.payload } }, { qwMode: "7d", nowMs });
    expect(card?.cacheHitRate).toBeCloseTo(0.75, 5);
  });

  it("renders SourceSwitcherBar (excluding Claude from All), KpiClaudeQuotaBar, and claudeOnly model shortcuts cleanly", () => {
    const claudeQuota: ClaudePoolQuotaStatus = {
      sessionRemainingPct: 90,
      weekRemainingPct: 67.5,
      sessionUsedPct: 10,
      weekUsedPct: 32.5,
      anyLimitHit: false,
      allLimitHit: false,
      earliestSessionResetAt: "2026-12-13T12:00:00.000Z",
      earliestWeekResetAt: "2026-12-13T11:00:00.000Z",
      updatedAt: "2026-12-13T08:00:00.000Z",
      accounts: [
        { host: "A", label: "A", sessionUsedPct: 0, sessionRemainingPct: 100, weekUsedPct: 26, weekRemainingPct: 74, limitHit: null, source: "claude-usage", updatedAt: "2026-12-13T08:00:00.000Z" },
        { host: "B", label: "B", sessionUsedPct: 20, sessionRemainingPct: 80, weekUsedPct: 39, weekRemainingPct: 61, limitHit: null, source: "claude-usage", updatedAt: "2026-12-13T08:00:00.000Z" },
      ],
    };
    const sources: DataSourceInfo[] = [
      { id: "native", label: "主账号", kind: "native", dataDir: "", exists: true, conversationCount: 2, callCount: 5, totalTokens: 10000, todayTotalTokens: 10000, todayEstimatedCostUsd: 1.5, estimatedCostUsd: 1.5, cacheHitRate: 0.9, lastActiveAt: "2026-12-13T08:00:00.000Z" },
      { id: CLAUDE_POOL_SOURCE_ID, label: "Claude", kind: "claude", dataDir: "", exists: true, conversationCount: 4, callCount: 12, totalTokens: 104000, todayTotalTokens: 52000, todayEstimatedCostUsd: 10, estimatedCostUsd: 25, cacheHitRate: 0.82, lastActiveAt: "2026-12-13T08:00:00.000Z", claudeQuota },
    ];
    const barHtml = renderToStaticMarkup(
      React.createElement(TooltipProvider, null,
        React.createElement(SourceSwitcherBar, { sources, activeSource: CLAUDE_POOL_SOURCE_ID, onSelectSource: () => {} })
      )
    );
    // When Claude is active, "全部" button shows ONLY mainSources cost ($1.50), NOT $26.50
    expect(barHtml).toContain("$1.50");
    expect(barHtml).not.toContain("$26.50");
    expect(barHtml).toContain("5h 90%");
    expect(barHtml).toContain("7d 67.5%");

    const totals: GlobalKpiTotals = {
      conversationCount: 4, subagentCount: 0, callCount: 12,
      inputTokens: 20000, cacheReadTokens: 80000, outputTokens: 4000,
      thinkingTokens: 2000, responseTokens: 2000, totalTokens: 104000,
      cacheHitRate: 0.8, avgLatencyMs: 0, avgTtftMs: 0, avgOutputTps: 0, avgStreamingTps: 0,
      estimatedCostUsd: 25, cacheSavedUsd: 30, todayTotalTokens: 52000, todayEstimatedCostUsd: 10,
    };
    const kpiHtml = renderToStaticMarkup(
      React.createElement(TooltipProvider, null,
        React.createElement(KpiCards, { totals, mainConversationCount: 4, activeSource: CLAUDE_POOL_SOURCE_ID, claudeQuota, isWorkspaceFiltered: true })
      )
    );
    expect(kpiHtml).toContain("Claude 池");
    expect(kpiHtml).toContain("余 90%");
    expect(kpiHtml).toContain("余 67.5%");

    // Top-level Gemini filter hides zero-traffic Claude pill; top-level Claude filter hides zero-traffic Pi pill
    const piZero: DataSourceInfo = { id: "pi:google-ai-ultra", label: "Pi Ultra", kind: "pi", dataDir: "", exists: true, conversationCount: 0, callCount: 0, totalTokens: 0, todayTotalTokens: 0, todayEstimatedCostUsd: 0, estimatedCostUsd: 0, cacheHitRate: 0, lastActiveAt: "2026-12-13T08:00:00.000Z" };
    const claudeZero: DataSourceInfo = { ...sources[1], conversationCount: 0, callCount: 0, totalTokens: 0, todayTotalTokens: 0, todayEstimatedCostUsd: 0, estimatedCostUsd: 0 };
    const piActive: DataSourceInfo = { ...piZero, conversationCount: 3, callCount: 10, totalTokens: 50000, estimatedCostUsd: 12 };

    const geminiBarHtml = renderToStaticMarkup(
      React.createElement(TooltipProvider, null,
        React.createElement(SourceSwitcherBar, { sources: [sources[0], piActive, claudeZero], activeSource: "all", activeModel: "pool:gemini", onSelectSource: () => {} })
      )
    );
    expect(geminiBarHtml).toContain("Pi Ultra");
    expect(geminiBarHtml).not.toContain("5h 90%");

    const claudeBarHtml = renderToStaticMarkup(
      React.createElement(TooltipProvider, null,
        React.createElement(SourceSwitcherBar, { sources: [sources[0], piZero, sources[1]], activeSource: "all", activeModel: "pool:claude", onSelectSource: () => {} })
      )
    );
    expect(claudeBarHtml).not.toContain("Pi Ultra");
    expect(claudeBarHtml).toContain("5h 90%");

    // Top-level pool switch has higher priority than incompatible single source
    expect(resolveSourceAfterModelChange("pool:claude", "pi:google-ai-ultra", [sources[0], piZero, sources[1]])).toBe("all");
    expect(resolveSourceAfterModelChange("pool:gemini", CLAUDE_POOL_SOURCE_ID, [sources[0], piActive, sources[1]])).toBe("all");
    expect(resolveSourceAfterModelChange("pool:claude", CLAUDE_POOL_SOURCE_ID, [sources[0], piZero, sources[1]])).toBe(CLAUDE_POOL_SOURCE_ID);

    const shortcuts = buildModelShortcuts(["Claude Opus 5.5", "Claude Sonnet 5.5", "Gemini 4 Neon"], { claudeOnly: true });
    expect(shortcuts.map((s) => s.label)).toEqual(["全部", "Opus 5.5", "Sonnet 5.5"]);
  });
});
