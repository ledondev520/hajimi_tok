/**
 * Input: vitest、node:child_process、node:fs、node:net、node:os、node:path、node:url、node:zlib 与 deploy/remote-board/{server,peerMerge,peerStore}.mjs。
 * Output: 针对远端看板 Codex CR 问题（P2 #1/#5/#6/#7/#8/#9/#10 与 P3 #2）的专项回归测试套件。
 * Pos: GCP Cloud Run / 自有 VPS 远程看板 CR 回归单测（tests/remoteBoardCr.test.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import zlib from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";

const SERVER_SCRIPT = path.resolve(process.cwd(), "deploy", "remote-board", "server.mjs");
const PEER_MERGE_URL = pathToFileURL(path.resolve(process.cwd(), "deploy", "remote-board", "peerMerge.mjs")).href;
const PEER_STORE_URL = pathToFileURL(path.resolve(process.cwd(), "deploy", "remote-board", "peerStore.mjs")).href;

const activeProcs: ChildProcess[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  while (activeProcs.length > 0) {
    const proc = activeProcs.pop();
    if (proc && proc.exitCode === null) {
      proc.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 120));
      if (proc.exitCode === null) proc.kill("SIGKILL");
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => {
        if (addr && typeof addr === "object") resolve(addr.port);
        else reject(new Error("failed to allocate free port"));
      });
    });
    srv.on("error", reject);
  });
}

async function waitForHealth(baseUrl: string): Promise<void> {
  for (let i = 0; i < 40; i += 1) {
    try {
      const res = await fetch(`${baseUrl}/api/healthz`);
      if (res.ok) return;
    } catch {
      /* waiting for startup */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`remote board did not become ready at ${baseUrl}`);
}

const makeStep = (idx: number, ts: string, modelName: string, modelId: string, tokens: number) => ({
  callIndex: idx,
  stepIndex: idx + 1,
  timestamp: ts,
  modelName,
  modelId,
  inputTokens: tokens,
  cacheReadTokens: 0,
  outputTokens: 0,
  thinkingTokens: 0,
  responseTokens: 0,
  totalTokens: tokens,
  estimatedCostUsd: 0.01 * tokens,
  cacheSavedUsd: 0,
  latencyMs: 50,
  ttftMs: 10,
});

describe("deploy/remote-board CR regressions (P2 #1/#5/#6/#7/#8/#9/#10 & P3 #2)", () => {
  it("P2 #1: trimmed callTimeline (1 kept of 3 summarized) does not double-count pre-trim steps", async () => {
    const pm = (await import(PEER_MERGE_URL)) as {
      mergePeerLedgersIntoSummary: (b: Record<string, unknown>, p: Record<string, unknown>, o?: Record<string, unknown>) => Record<string, unknown>;
    };
    const t1 = "2026-11-30T10:01:00.000Z";
    const t2 = "2026-11-30T10:02:00.000Z";
    const t3 = "2026-11-30T10:03:00.000Z";
    const t4 = "2026-11-30T10:04:00.000Z";
    const baseView = {
      quotaWindow: { mode: "all", windowStart: "", windowEnd: "" },
      totals: { conversationCount: 1, callCount: 3, inputTokens: 30, cacheReadTokens: 0, outputTokens: 0, totalTokens: 30, estimatedCostUsd: 0.3 },
      byModel: [{ modelName: "Claude Sonnet", modelId: "claude-sonnet", conversationCount: 1, callCount: 3, inputTokens: 30, cacheReadTokens: 0, outputTokens: 0, thinkingTokens: 0, responseTokens: 0, totalTokens: 30, estimatedCostUsd: 0.3, cacheSavedUsd: 0 }],
      byWorkspace: [{ workspaceName: "ws1", workspacePath: "", conversationCount: 1, subagentCount: 0, callCount: 3, inputTokens: 30, cacheReadTokens: 0, outputTokens: 0, totalTokens: 30, estimatedCostUsd: 0.3, lastActiveAt: t3 }],
      dailyTrend: [],
      sources: [{ id: "native", label: "Home", kind: "native", accountKey: "acct-1", conversationCount: 1, callCount: 3, totalTokens: 30, todayTotalTokens: 30, todayEstimatedCostUsd: 0.3, estimatedCostUsd: 0.3, lastActiveAt: t3 }],
      conversations: [{ conversationId: "c1", title: "C1", workspaceName: "ws1", models: ["Claude Sonnet"], primaryModel: "Claude Sonnet", callCount: 3, totalTokens: 30, lastModifiedAt: t3 }],
      // Only step #3 (t3) survived nodeLimit=300 trimming; steps #1 and #2 were trimmed
      callTimeline: [{ seq: 1, conversationId: "c1", callIndex: 2, timestamp: t3, modelName: "Claude Sonnet", totalTokens: 10 }],
    };
    const peerState = {
      peers: {
        mac2: {
          peerId: "mac2",
          label: "Mac2",
          accounts: [{
            sourceId: "native",
            accountKey: "acct-1",
            conversations: [{
              conversationId: "c1",
              title: "C1",
              workspaceName: "ws1",
              callCount: 4,
              totalTokens: 40,
              lastModifiedAt: t4,
              steps: [
                makeStep(0, t1, "Claude Sonnet", "claude-sonnet", 10),
                makeStep(1, t2, "Claude Sonnet", "claude-sonnet", 10),
                makeStep(2, t3, "Claude Sonnet", "claude-sonnet", 10),
                makeStep(3, t4, "Claude Sonnet", "claude-sonnet", 10),
              ],
            }],
          }],
        },
      },
    };
    const merged = pm.mergePeerLedgersIntoSummary(baseView, peerState, { nowMs: Date.parse("2026-11-30T11:00:00.000Z") }) as {
      totals: { callCount: number; totalTokens: number };
      conversations: Array<{ conversationId: string; callCount: number; totalTokens: number }>;
      sources: Array<{ id: string; callCount: number; totalTokens: number }>;
      callTimeline: Array<{ callIndex: number }>;
    };
    expect(merged.totals.callCount).toBe(4);
    expect(merged.totals.totalTokens).toBe(40);
    expect(merged.conversations[0]).toMatchObject({ conversationId: "c1", callCount: 4, totalTokens: 40 });
    expect(merged.sources[0]).toMatchObject({ id: "native", callCount: 4, totalTokens: 40 });
    expect(merged.callTimeline.map((n) => n.callIndex)).toEqual([2, 3]);

    // Mid-conversation backfill shifting callIndex (10@t1, 20@t2, 100@t4 kept=[100@t4]; backfill 50@t3 -> 100@t4 shifts 2->3)
    const t0 = "2026-11-30T10:00:00.000Z";
    const mkBackfillBase = () => ({
      quotaWindow: { mode: "all", windowStart: "", windowEnd: "" },
      totals: { conversationCount: 1, callCount: 3, inputTokens: 130, cacheReadTokens: 0, outputTokens: 0, totalTokens: 130, estimatedCostUsd: 1.3 },
      byModel: [{ modelName: "Neon", modelId: "neon", conversationCount: 1, callCount: 3, inputTokens: 130, cacheReadTokens: 0, outputTokens: 0, thinkingTokens: 0, responseTokens: 0, totalTokens: 130, estimatedCostUsd: 1.3, cacheSavedUsd: 0 }],
      byWorkspace: [{ workspaceName: "ws1", workspacePath: "", conversationCount: 1, subagentCount: 0, callCount: 3, inputTokens: 130, cacheReadTokens: 0, outputTokens: 0, totalTokens: 130, estimatedCostUsd: 1.3, lastActiveAt: t4 }],
      dailyTrend: [],
      sources: [{ id: "native", label: "Home", kind: "native", accountKey: "acct-1", conversationCount: 1, callCount: 3, totalTokens: 130, todayTotalTokens: 130, todayEstimatedCostUsd: 1.3, estimatedCostUsd: 1.3, lastActiveAt: t4 }],
      conversations: [{ conversationId: "c1", title: "C1", workspaceName: "ws1", models: ["Neon"], primaryModel: "Neon", callCount: 3, totalTokens: 130, lastModifiedAt: t4 }],
      callTimeline: [{ seq: 1, conversationId: "c1", callIndex: 2, timestamp: t4, modelName: "Neon", totalTokens: 100 }],
    });
    const mkBackfillPeer = (steps: ReturnType<typeof makeStep>[]) => ({
      peers: {
        mac2: {
          peerId: "mac2", label: "Mac2",
          accounts: [{
            sourceId: "native", accountKey: "acct-1",
            conversations: [{ conversationId: "c1", title: "C1", workspaceName: "ws1", callCount: 4, totalTokens: 180, lastModifiedAt: t4, steps }],
          }],
        },
      },
    });
    const midBackfill = pm.mergePeerLedgersIntoSummary(
      mkBackfillBase(),
      mkBackfillPeer([
        makeStep(0, t1, "Neon", "neon", 10),
        makeStep(1, t2, "Neon", "neon", 20),
        makeStep(2, t3, "Neon", "neon", 50),
        makeStep(3, t4, "Neon", "neon", 100),
      ]),
      { nowMs: Date.parse("2026-11-30T11:00:00.000Z") }
    ) as {
      totals: { callCount: number; totalTokens: number };
      conversations: Array<{ conversationId: string; callCount: number; totalTokens: number }>;
      sources: Array<{ id: string; callCount: number; totalTokens: number }>;
      callTimeline: Array<{ timestamp: string; totalTokens: number }>;
    };
    expect(midBackfill.totals).toMatchObject({ callCount: 4, totalTokens: 180 });
    expect(midBackfill.conversations[0]).toMatchObject({ conversationId: "c1", callCount: 4, totalTokens: 180 });
    expect(midBackfill.sources[0]).toMatchObject({ id: "native", callCount: 4, totalTokens: 180 });
    expect(midBackfill.callTimeline.map((n) => [n.timestamp, n.totalTokens])).toEqual([[t3, 50], [t4, 100]]);

    // Backfill at very start t0 (before t1) also resolves exact delta step without duplicating 100@t4
    const headBackfill = pm.mergePeerLedgersIntoSummary(
      mkBackfillBase(),
      mkBackfillPeer([
        makeStep(0, t0, "Neon", "neon", 50),
        makeStep(1, t1, "Neon", "neon", 10),
        makeStep(2, t2, "Neon", "neon", 20),
        makeStep(3, t4, "Neon", "neon", 100),
      ]),
      { nowMs: Date.parse("2026-11-30T11:00:00.000Z") }
    ) as typeof midBackfill;
    expect(headBackfill.totals).toMatchObject({ callCount: 4, totalTokens: 180 });
    expect(headBackfill.callTimeline.map((n) => [n.timestamp, n.totalTokens])).toEqual([[t0, 50], [t4, 100]]);

    // Multi-step backfill (40 + 60 ahead of 10, 20, kept=[100@t4]): totals, source card, conv row, and cost all equal 230 / $2.30
    const t0a = "2026-11-30T09:58:00.000Z", t0b = "2026-11-30T09:59:00.000Z";
    const twoStepBackfill = pm.mergePeerLedgersIntoSummary(mkBackfillBase(), {
      peers: {
        mac2: {
          peerId: "mac2", label: "Mac2",
          accounts: [{ sourceId: "native", accountKey: "acct-1", conversations: [{ conversationId: "c1", title: "C1", workspaceName: "ws1", callCount: 5, totalTokens: 230, estimatedCostUsd: 2.3, lastModifiedAt: t4, steps: [makeStep(0, t0a, "Neon", "neon", 40), makeStep(1, t0b, "Neon", "neon", 60), makeStep(2, t1, "Neon", "neon", 10), makeStep(3, t2, "Neon", "neon", 20), makeStep(4, t4, "Neon", "neon", 100)] }] }],
        },
      },
    }, { nowMs: Date.parse("2026-11-30T11:00:00.000Z") }) as { totals: { callCount: number; totalTokens: number; estimatedCostUsd: number }; conversations: Array<{ conversationId: string; callCount: number; totalTokens: number }>; sources: Array<{ id: string; callCount: number; totalTokens: number; estimatedCostUsd: number }> };
    expect(twoStepBackfill.totals).toMatchObject({ callCount: 5, totalTokens: 230 });
    expect(twoStepBackfill.totals.estimatedCostUsd).toBeCloseTo(2.3, 6);
    expect(twoStepBackfill.conversations[0]).toMatchObject({ conversationId: "c1", callCount: 5, totalTokens: 230 });
    expect(twoStepBackfill.sources[0].totalTokens).toBe(230);
    expect(twoStepBackfill.sources[0].estimatedCostUsd).toBeCloseTo(2.3, 6);
  });

  it("P2 #5: canonical owner is order-independent (native > localeCompare) and non-empty accountKey never hijacks targetSourceId", async () => {
    const pm = (await import(PEER_MERGE_URL)) as {
      mergePeerLedgersIntoSummary: (b: Record<string, unknown>, p: Record<string, unknown>, o?: Record<string, unknown>) => Record<string, unknown>;
      mergePeerLedgersIntoSources: (s: unknown[], p: Record<string, unknown>) => Array<Record<string, unknown>>;
    };
    const srcA = { id: "a-src", label: "A", kind: "t3", accountKey: "shared-key", conversationCount: 0, callCount: 0, totalTokens: 0, estimatedCostUsd: 0, lastActiveAt: "" };
    const srcB = { id: "b-src", label: "B", kind: "t3", accountKey: "shared-key", conversationCount: 0, callCount: 0, totalTokens: 0, estimatedCostUsd: 0, lastActiveAt: "" };
    const srcNative = { id: "native", label: "Native", kind: "native", accountKey: "shared-key", conversationCount: 0, callCount: 0, totalTokens: 0, estimatedCostUsd: 0, lastActiveAt: "" };
    const peerState = {
      peers: {
        mac2: {
          peerId: "mac2",
          label: "Mac2",
          accounts: [
            {
              sourceId: "peer-native",
              accountKey: "shared-key",
              weeklyQuota: { claude: { remainingPct: 77, source: "live", updatedAt: "2026-11-30T10:00:00.000Z" } },
              conversations: [{
                conversationId: "c-shared",
                title: "Shared",
                workspaceName: "ws",
                callCount: 1,
                totalTokens: 500,
                lastModifiedAt: "2026-11-30T10:00:00.000Z",
                steps: [makeStep(0, "2026-11-30T10:00:00.000Z", "Claude Sonnet", "claude-sonnet", 500)],
              }],
            },
            {
              // Unknown accountKey + targetSourceId pointing to a-src must NOT hijack a-src
              sourceId: "peer-foreign",
              label: "Foreign",
              accountKey: "unknown-email-hash",
              targetSourceId: "a-src",
              conversations: [{
                conversationId: "c-foreign",
                title: "Foreign",
                workspaceName: "ws",
                callCount: 1,
                totalTokens: 300,
                lastModifiedAt: "2026-11-30T10:05:00.000Z",
                steps: [makeStep(0, "2026-11-30T10:05:00.000Z", "Claude Sonnet", "claude-sonnet", 300)],
              }],
            },
          ],
        },
      },
    };
    const mkBase = (sources: unknown[]) => ({
      quotaWindow: { mode: "all", windowStart: "", windowEnd: "" },
      totals: { conversationCount: 0, callCount: 0, totalTokens: 0 },
      byModel: [], byWorkspace: [], dailyTrend: [], conversations: [], callTimeline: [],
      sources,
    });
    for (const ordered of [[srcA, srcB], [srcB, srcA]]) {
      const merged = pm.mergePeerLedgersIntoSummary(mkBase(ordered), peerState, { nowMs: Date.parse("2026-11-30T11:00:00.000Z") }) as {
        sources: Array<{ id: string; totalTokens: number }>;
        conversations: Array<{ conversationId: string; sourceId: string }>;
      };
      expect(merged.conversations.find((c) => c.conversationId === "c-shared")?.sourceId).toBe("a-src");
      expect(merged.conversations.find((c) => c.conversationId === "c-foreign")?.sourceId).toBe("peer:mac2:peer-foreign");
      expect(merged.sources.find((s) => s.id === "a-src")?.totalTokens).toBe(500);
      expect(merged.sources.find((s) => s.id === "b-src")?.totalTokens).toBe(0);
      expect(merged.sources.find((s) => s.id === "peer:mac2:peer-foreign")?.totalTokens).toBe(300);

      const mergedSources = pm.mergePeerLedgersIntoSources(ordered, peerState);
      expect((mergedSources.find((s) => s.id === "a-src")?.weeklyQuota as { claude?: { remainingPct: number } })?.claude?.remainingPct).toBe(77);
      expect(mergedSources.find((s) => s.id === "b-src")?.weeklyQuota).toBeUndefined();
      expect(mergedSources.find((s) => s.id === "peer:mac2:peer-foreign")?.totalTokens).toBe(300);
    }

    // "native" always beats alphabetically smaller "a-src" even when listed second
    const nativeMerged = pm.mergePeerLedgersIntoSummary(mkBase([srcA, srcNative]), peerState, { nowMs: Date.parse("2026-11-30T11:00:00.000Z") }) as {
      conversations: Array<{ conversationId: string; sourceId: string }>;
    };
    expect(nativeMerged.conversations.find((c) => c.conversationId === "c-shared")?.sourceId).toBe("native");
  });

  it("P2 #6: idle home 7d & peer shell populate quotaWindow windowStart/windowEnd (rolling & official resetTime) and active7d/active5h tokens", async () => {
    const pm = (await import(PEER_MERGE_URL)) as {
      buildEmptyPeerViewShell: (t: Record<string, unknown>, s: unknown[], l: string) => Record<string, unknown>;
      mergePeerLedgersIntoSummary: (b: Record<string, unknown>, p: Record<string, unknown>, o?: Record<string, unknown>) => Record<string, unknown>;
    };
    const nowMs = Date.parse("2026-11-30T12:00:00.000Z");
    const idleBase = () => ({
      quotaWindow: { mode: "7d", label: "7d", windowStart: "", windowEnd: "", isIdleReset: true, active5hTokens: 0, active7dTokens: 0 },
      totals: { conversationCount: 0, callCount: 0, totalTokens: 0 },
      byModel: [], byWorkspace: [], dailyTrend: [], conversations: [], callTimeline: [], sources: [],
    });
    const peerRolling = {
      peers: {
        mac2: {
          peerId: "mac2",
          label: "Mac2",
          accounts: [{
            sourceId: "s1",
            conversations: [{
              conversationId: "c-roll",
              title: "Roll",
              workspaceName: "ws",
              callCount: 2,
              totalTokens: 1500,
              lastModifiedAt: "2026-11-30T11:00:00.000Z",
              steps: [
                makeStep(0, "2026-11-28T10:00:00.000Z", "Claude Sonnet", "claude-sonnet", 1000), // in 7d, outside 5h
                makeStep(1, "2026-11-30T11:00:00.000Z", "Claude Sonnet", "claude-sonnet", 500),  // in 7d & 5h
              ],
            }],
          }],
        },
      },
    };
    const resRolling = pm.mergePeerLedgersIntoSummary(idleBase(), peerRolling, { nowMs }) as {
      quotaWindow: { windowStart: string; windowEnd: string; isIdleReset: boolean; active7dTokens: number; active5hTokens: number };
    };
    expect(resRolling.quotaWindow.windowStart).toBe("2026-11-28T10:00:00.000Z");
    expect(resRolling.quotaWindow.windowEnd).toBe("2026-12-05T10:00:00.000Z");
    expect(resRolling.quotaWindow.isIdleReset).toBe(false);
    expect(resRolling.quotaWindow.active7dTokens).toBe(1500);
    expect(resRolling.quotaWindow.active5hTokens).toBe(500);

    const officialReset = "2026-12-04T12:00:00.000Z";
    const peerOfficial = {
      peers: {
        mac2: {
          peerId: "mac2",
          label: "Mac2",
          accounts: [{
            sourceId: "s1",
            liveQuota: { "pool:claude": { remainingPct: 65, resetTime: officialReset, updatedAt: "2026-11-30T11:30:00.000Z" } },
            conversations: peerRolling.peers.mac2.accounts[0].conversations,
          }],
        },
      },
    };
    const shell = pm.buildEmptyPeerViewShell(idleBase(), [], "sync");
    const resOfficial = pm.mergePeerLedgersIntoSummary(shell, peerOfficial, {
      nowMs,
      sourceParam: "peer:mac2:s1",
      model: "pool:claude",
    }) as {
      quotaWindow: { windowStart: string; windowEnd: string; isIdleReset: boolean; active7dTokens: number; active5hTokens: number; active7dResetsAt: string };
    };
    expect(resOfficial.quotaWindow.windowEnd).toBe(officialReset);
    expect(resOfficial.quotaWindow.windowStart).toBe(new Date(Date.parse(officialReset) - 7 * 86_400_000).toISOString());
    expect(resOfficial.quotaWindow.active7dResetsAt).toBe(officialReset);
    expect(resOfficial.quotaWindow.isIdleReset).toBe(false);
    expect(resOfficial.quotaWindow.active7dTokens).toBe(1500);
    expect(resOfficial.quotaWindow.active5hTokens).toBe(500);

    // Pre-pass official 7d boundary excludes pre-cycle steps from totals/conversations/active7dTokens, and respects active5hResetsAt
    const resetDec5 = "2026-12-05T12:00:00.000Z"; // 7d window starts 2026-11-28T12:00:00.000Z
    const reset5h = "2026-11-30T16:00:00.000Z";   // 5h window starts 2026-11-30T11:00:00.000Z (1h ago)
    const peerCycleSplit = {
      peers: {
        mac2: {
          peerId: "mac2", label: "Mac2",
          accounts: [{
            sourceId: "s1",
            liveQuota: { "pool:claude": { remainingPct: 90, resetTime: resetDec5, updatedAt: "2026-11-30T11:50:00.000Z" } },
            conversations: [
              {
                conversationId: "c-old", title: "PreCycle", workspaceName: "ws", callCount: 1, totalTokens: 100,
                lastModifiedAt: "2026-11-25T12:00:00.000Z",
                steps: [makeStep(0, "2026-11-25T12:00:00.000Z", "Claude Sonnet", "claude-sonnet", 100)],
              },
              {
                conversationId: "c-new", title: "InCycle", workspaceName: "ws", callCount: 2, totalTokens: 50,
                lastModifiedAt: "2026-11-30T11:30:00.000Z",
                steps: [
                  makeStep(0, "2026-11-30T09:00:00.000Z", "Claude Sonnet", "claude-sonnet", 30), // 3h ago: in 7d, outside active5h [11:00, 16:00)
                  makeStep(1, "2026-11-30T11:30:00.000Z", "Claude Sonnet", "claude-sonnet", 20), // 30m ago: in 7d & active5h
                ],
              },
            ],
          }],
        },
      },
    };
    const idleWith5h = idleBase();
    (idleWith5h.quotaWindow as Record<string, unknown>).active5hResetsAt = reset5h;
    const resBoundary = pm.mergePeerLedgersIntoSummary(idleWith5h, peerCycleSplit, { nowMs, model: "pool:claude" }) as {
      totals: { totalTokens: number; callCount: number };
      conversations: Array<{ conversationId: string; totalTokens: number }>;
      quotaWindow: { windowStart: string; active7dTokens: number; active5hTokens: number };
    };
    expect(resBoundary.quotaWindow.windowStart).toBe("2026-11-28T12:00:00.000Z");
    expect(resBoundary.totals).toMatchObject({ totalTokens: 50, callCount: 2 });
    expect(resBoundary.quotaWindow.active7dTokens).toBe(50);
    expect(resBoundary.quotaWindow.active5hTokens).toBe(20);
    expect(resBoundary.conversations.map((c) => c.conversationId)).toEqual(["c-new"]);
  });

  it("P2 #7: server.mjs GCS 412 then 503 on full push does not advance snapshotGeneration or overwrite cache", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-gcs-gen-"));
    tempDirs.push(tmp);
    const distDir = path.join(tmp, "dist");
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, "index.html"), "<html><head><title>MiTok</title></head><body>ok</body></html>");
    const logFile = path.join(tmp, "gcs-log.jsonl");
    const preloadPath = path.join(tmp, "mock-gcs-preload.mjs");
    // Preload mocks GCS metadata + storage endpoints in-process for real server.mjs
    fs.writeFileSync(preloadPath, `
import fs from "node:fs";
const logFile = ${JSON.stringify(logFile)};
let gcsGen = 0;
let gcsSnapBuf = null;
let uploadIdx = 0;
const origFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = String(input);
  if (url.includes("metadata.google.internal")) {
    return new Response(JSON.stringify({ access_token: "fake-tok", expires_in: 3600 }), { status: 200 });
  }
  if (url.startsWith("https://storage.googleapis.com/")) {
    const u = new URL(url);
    const name = u.searchParams.get("name") || decodeURIComponent(u.pathname.split("/o/")[1] || "");
    if (name.includes("peer-ledgers")) {
      return new Response("not found", { status: 404 });
    }
    if (init?.method === "POST") {
      uploadIdx += 1;
      const ifGen = u.searchParams.get("ifGenerationMatch");
      fs.appendFileSync(logFile, JSON.stringify({ op: "upload", idx: uploadIdx, ifGen }) + "\\n");
      // Upload #1 (rev-1) succeeds at gen=1; #2 (rev-2 attempt 0) -> 412 (remote gen becomes 2); #3 (rev-2 attempt 1) -> 503; #4 (delta rev-3) -> inspect ifGen!
      if (uploadIdx === 2) { gcsGen = 2; return new Response("precondition", { status: 412 }); }
      if (uploadIdx === 3) { return new Response("unavailable", { status: 503 }); }
      gcsSnapBuf = Buffer.from(init.body);
      gcsGen += 1;
      return new Response(JSON.stringify({ generation: String(gcsGen) }), { status: 200 });
    }
    if (u.searchParams.get("fields") === "generation") {
      fs.appendFileSync(logFile, JSON.stringify({ op: "meta", gcsGen }) + "\\n");
      return gcsGen === 0 ? new Response("not found", { status: 404 }) : new Response(JSON.stringify({ generation: String(gcsGen) }), { status: 200 });
    }
    if (!gcsSnapBuf) return new Response("not found", { status: 404 });
    return new Response(new Uint8Array(gcsSnapBuf), { status: 200, headers: { "x-goog-generation": String(gcsGen) } });
  }
  return origFetch(input, init);
};
`);
    const port = await getFreePort();
    const proc = spawn(process.execPath, ["--import", pathToFileURL(preloadPath).href, SERVER_SCRIPT], {
      env: {
        ...process.env,
        HOST: "127.0.0.1",
        PORT: String(port),
        DIST_DIR: distDir,
        GCS_BUCKET: "mock-bkt",
        GCS_OBJECT: "snapshot-full.json.gz",
        VIEW_PASSWORD: "p7-pass",
        PUSH_TOKEN: "p7-tok",
      },
      stdio: "ignore",
    });
    activeProcs.push(proc);
    const base = `http://127.0.0.1:${port}`;
    await waitForHealth(base);

    const push1 = await fetch(`${base}/api/push`, {
      method: "POST",
      headers: { "X-Push-Token": "p7-tok", "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "full", revision: "rev-1", summaries: { "all|7d|": { totals: { totalTokens: 10 }, conversations: [], callTimeline: [] } } }),
    });
    expect(push1.status).toBe(200);

    // Full push rev-2 hits 412 (fetches remote gen=2) then 503 on retry
    const push2 = await fetch(`${base}/api/push`, {
      method: "POST",
      headers: { "X-Push-Token": "p7-tok", "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "full", revision: "rev-2", summaries: { "all|7d|": { totals: { totalTokens: 99 }, conversations: [], callTimeline: [] } } }),
    });
    expect(push2.status).toBe(503);

    // Cache must still hold rev-1
    const health = (await (await fetch(`${base}/api/healthz`)).json()) as { revision: string };
    expect(health.revision).toBe("rev-1");

    // Next delta push based on rev-1 must still send ifGenerationMatch="1" (NOT poisoned "2")
    const push3 = await fetch(`${base}/api/push`, {
      method: "POST",
      headers: { "X-Push-Token": "p7-tok", "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "delta", baseRevision: "rev-1", nextRevision: "rev-3", viewPatches: {} }),
    });
    expect(push3.status).toBe(200);

    const events = fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { op: string; idx?: number; ifGen?: string });
    const uploads = events.filter((e) => e.op === "upload");
    expect(uploads.map((u) => u.ifGen)).toEqual(["0", "1", "2", "1"]);
  });

  it("P2 #8: oversized merged state is rejected with 413 without mutating cache or storage", async () => {
    const ps = (await import(PEER_STORE_URL)) as {
      MAX_NETWORK_GUNZIP_BYTES: number;
      MAX_STORAGE_JSON_BYTES: number;
      encodeStorageJson: (v: unknown, maxBytes?: number) => Promise<{ ok: boolean; status?: number; persisted?: boolean; error?: string }>;
      createPeerLedgerStore: (opts: Record<string, unknown>) => {
        get: (f?: boolean) => Promise<{ peers: Record<string, unknown> }>;
        upsert: (p: Record<string, unknown>) => Promise<Record<string, unknown>>;
      };
    };
    expect(ps.MAX_NETWORK_GUNZIP_BYTES).toBe(64 * 1024 * 1024);
    expect(ps.MAX_STORAGE_JSON_BYTES).toBe(128 * 1024 * 1024);
    await expect(ps.encodeStorageJson({ big: "x".repeat(200) }, 100)).resolves.toEqual({
      ok: false,
      status: 413,
      persisted: false,
      error: "Merged state exceeds storage size limit",
    });

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-size-guard-"));
    tempDirs.push(tmp);
    const diskFile = path.join(tmp, "peer-ledgers.json.gz");
    const store = ps.createPeerLedgerStore({ diskFile, maxStorageBytes: 1024 });

    const okRes = await store.upsert({ peerId: "p1", revision: "r1", accounts: [] });
    expect(okRes).toMatchObject({ ok: true, persisted: true });
    const beforeDisk = fs.readFileSync(diskFile);

    const tooBig = await store.upsert({
      peerId: "p2",
      revision: "r2",
      accounts: [{ sourceId: "s1", label: "a".repeat(2048), conversations: [] }],
    });
    expect(tooBig).toEqual({
      ok: false,
      status: 413,
      persisted: false,
      error: "Merged state exceeds storage size limit",
    });
    const stateAfter = await store.get(false);
    expect(Object.keys(stateAfter.peers)).toEqual(["p1"]);
    expect(fs.readFileSync(diskFile).equals(beforeDisk)).toBe(true);
  });

  it("P2 #9: structurally invalid JSON {} keeps peerStore unready (503) and preserves prior cache on refresh", async () => {
    const ps = (await import(PEER_STORE_URL)) as {
      createPeerLedgerStore: (opts: Record<string, unknown>) => { isReady: () => boolean; get: (f?: boolean) => Promise<{ peers: Record<string, { revision: string }> }>; upsert: (p: Record<string, unknown>) => Promise<Record<string, unknown>> };
      handlePeerLedgerRoute: (req: Record<string, unknown>, res: Record<string, unknown>, pathname: string, store: unknown, deps: Record<string, unknown>) => Promise<boolean>;
    };
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-schema-guard-"));
    tempDirs.push(tmp);
    const badDisk = path.join(tmp, "bad.json.gz");
    fs.writeFileSync(badDisk, zlib.gzipSync(JSON.stringify({})));

    const badStore = ps.createPeerLedgerStore({ diskFile: badDisk });
    await badStore.get(false);
    expect(badStore.isReady()).toBe(false);
    expect(await badStore.upsert({ peerId: "p1", revision: "r1", accounts: [] })).toMatchObject({ ok: false, status: 503 });

    const probeGetStatus = async (store: unknown) => {
      let code = 0;
      await ps.handlePeerLedgerRoute({ method: "GET", url: "/api/peer-ledger", headers: {} }, {}, "/api/peer-ledger", store, {
        extractToken: () => "ok", isTokenValid: () => true, readBody: async () => Buffer.alloc(0), sendJson: (_res: unknown, s: number) => { code = s; },
      });
      return code;
    };
    expect(await probeGetStatus(badStore)).toBe(503);

    // Previously ready GCS store retains valid cache when remote object turns into {}
    let remoteBody: unknown = { epoch: "e1", seq: 1, revision: "rev1", peers: { p1: { schemaVersion: 1, peerId: "p1", label: "P1", revision: "r1", accounts: [] } } };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array(zlib.gzipSync(JSON.stringify(remoteBody))), { status: 200, headers: { "x-goog-generation": "5" } })));
    const gcsStore = ps.createPeerLedgerStore({ gcsBucket: "bkt", getGcpToken: async () => "tok" });
    expect((await gcsStore.get(false)).peers.p1?.revision).toBe("r1");
    expect(gcsStore.isReady()).toBe(true);
    remoteBody = {};
    expect((await gcsStore.get(true)).peers.p1?.revision).toBe("r1");

    // Partial corruption (1 valid peer + 1 peer with accounts: null) must keep store unready (503) and never expose partial 1-peer list
    const partialDisk = path.join(tmp, "partial-corrupt.json.gz");
    const partialPayload = { epoch: "e2", seq: 2, revision: "rev2", peers: { p1: { schemaVersion: 1, peerId: "p1", label: "P1", revision: "r1", accounts: [] }, p2: { schemaVersion: 1, peerId: "p2", label: "P2", revision: "r2", accounts: null } } };
    fs.writeFileSync(partialDisk, zlib.gzipSync(JSON.stringify(partialPayload)));
    const partialStore = ps.createPeerLedgerStore({ diskFile: partialDisk });
    await partialStore.get(false);
    expect(partialStore.isReady()).toBe(false);
    expect(await probeGetStatus(partialStore)).toBe(503);

    // Previously ready GCS store also refuses partial corruption and keeps prior valid cache
    remoteBody = partialPayload;
    const afterPartialRefresh = await gcsStore.get(true);
    expect(Object.keys(afterPartialRefresh.peers)).toEqual(["p1"]);
    expect(afterPartialRefresh.peers.p1?.revision).toBe("r1");
  });

  it("P2 #10: getClientIp ignores x-forwarded-for without trusted proxy and uses rightmost hop when trusted", async () => {
    const ps = (await import(PEER_STORE_URL)) as { getClientIp: (req: Record<string, unknown>, opts?: { trustProxy?: boolean }) => string };
    const origK = process.env.K_SERVICE, origTrust = process.env.TRUST_PROXY;
    try {
      delete process.env.K_SERVICE; delete process.env.TRUST_PROXY;
      const spoofedReq = { headers: { "x-forwarded-for": "1.1.1.1, ::ffff:203.0.113.9" }, socket: { remoteAddress: "::ffff:198.51.100.7" } };
      expect(ps.getClientIp(spoofedReq)).toBe("198.51.100.7");
      process.env.TRUST_PROXY = "1";
      expect(ps.getClientIp(spoofedReq)).toBe("203.0.113.9");
      delete process.env.TRUST_PROXY; process.env.K_SERVICE = "mitok-remote";
      expect(ps.getClientIp(spoofedReq)).toBe("203.0.113.9");
      expect(ps.getClientIp({ headers: {}, socket: { remoteAddress: "::ffff:10.0.0.5" } })).toBe("10.0.0.5");
    } finally {
      if (origK === undefined) delete process.env.K_SERVICE; else process.env.K_SERVICE = origK;
      if (origTrust === undefined) delete process.env.TRUST_PROXY; else process.env.TRUST_PROXY = origTrust;
    }
  });

  it("P3 #2: bare Argon and Carbon models are classified into pool:gemini", async () => {
    const pm = (await import(PEER_MERGE_URL)) as {
      mergePeerLedgersIntoSummary: (b: Record<string, unknown>, p: Record<string, unknown>, o?: Record<string, unknown>) => Record<string, unknown>;
    };
    const peerState = { peers: { mac2: { peerId: "mac2", label: "Mac2", accounts: [{ sourceId: "s1", conversations: [{ conversationId: "c-ac", title: "AC", workspaceName: "ws", callCount: 3, totalTokens: 300, lastModifiedAt: "2026-11-30T11:00:00.000Z", steps: [makeStep(0, "2026-11-30T10:00:00.000Z", "Argon", "argon", 100), makeStep(1, "2026-11-30T10:30:00.000Z", "Carbon", "carbon", 100), makeStep(2, "2026-11-30T11:00:00.000Z", "Claude Fable", "claude-fable", 100)] }] }] } } };
    const base = { quotaWindow: { mode: "all", windowStart: "", windowEnd: "" }, totals: { conversationCount: 0, callCount: 0, totalTokens: 0 }, byModel: [], byWorkspace: [], dailyTrend: [], conversations: [], callTimeline: [], sources: [] };
    const geminiOnly = pm.mergePeerLedgersIntoSummary(base, peerState, { nowMs: Date.parse("2026-11-30T12:00:00.000Z"), model: "pool:gemini" }) as { totals: { callCount: number; totalTokens: number }; byModel: Array<{ modelName: string }> };
    expect(geminiOnly.totals).toMatchObject({ callCount: 2, totalTokens: 200 });
    expect(geminiOnly.byModel.map((m) => m.modelName).sort()).toEqual(["Argon", "Carbon"]);
  });

  it("P2 #1/#3/#4 (signed breakdowns, 5-step cross-day ambiguity, quotaWindow.available7dCycles, expired 7d idle & per-pool 5h)", async () => {
    const pm = (await import(PEER_MERGE_URL)) as {
      buildEmptyPeerViewShell: (t: Record<string, unknown>, s: unknown[], l: string, reqCycle?: string) => Record<string, unknown>;
      mergePeerLedgersIntoSummary: (b: Record<string, unknown>, p: Record<string, unknown>, o?: Record<string, unknown>) => Record<string, unknown>;
    };
    const nowMs = Date.parse("2026-11-30T12:00:00.000Z");
    const tYest = "2026-11-29T10:00:00.000Z", tToday1 = "2026-11-30T08:00:00.000Z", tToday2 = "2026-11-30T10:00:00.000Z";
    // 1) Downward revision (all today, single model, active 7d & 5h, anonymized peer ws): totals/today/byModel/byWorkspace/active7d/active5h all 200, zero negative ws
    const revBase = {
      quotaWindow: { mode: "7d", windowStart: "2026-11-27T12:00:00.000Z", windowEnd: "2026-12-04T12:00:00.000Z", active7dTokens: 220, active7dResetsAt: "2026-12-04T12:00:00.000Z", active5hTokens: 220, active5hResetsAt: "2026-11-30T13:00:00.000Z" },
      totals: { conversationCount: 1, callCount: 2, inputTokens: 220, cacheReadTokens: 0, outputTokens: 0, totalTokens: 220, estimatedCostUsd: 2.2, todayTotalTokens: 220, todayEstimatedCostUsd: 2.2 },
      byModel: [{ modelName: "Neon", modelId: "neon", conversationCount: 1, callCount: 2, inputTokens: 220, cacheReadTokens: 0, outputTokens: 0, thinkingTokens: 0, responseTokens: 0, totalTokens: 220, estimatedCostUsd: 2.2, cacheSavedUsd: 0 }],
      byWorkspace: [{ workspaceName: "ws", workspacePath: "", conversationCount: 1, subagentCount: 0, callCount: 2, inputTokens: 220, cacheReadTokens: 0, outputTokens: 0, totalTokens: 220, estimatedCostUsd: 2.2, lastActiveAt: tToday2 }],
      dailyTrend: [{ bucketKey: "2026-11-30", label: "11-30", callCount: 2, inputTokens: 220, cacheReadTokens: 0, outputTokens: 0, thinkingTokens: 0, totalTokens: 220, estimatedCostUsd: 2.2, models: [{ modelName: "Neon", modelId: "neon", callCount: 2, inputTokens: 220, cacheReadTokens: 0, outputTokens: 0, totalTokens: 220, estimatedCostUsd: 2.2 }] }],
      sources: [{ id: "native", label: "Home", kind: "native", accountKey: "a1", conversationCount: 1, callCount: 2, totalTokens: 220, todayTotalTokens: 220, todayEstimatedCostUsd: 2.2, estimatedCostUsd: 2.2, lastActiveAt: tToday2 }],
      conversations: [{ conversationId: "c-rev", title: "R", workspaceName: "ws", models: ["Neon"], primaryModel: "Neon", callCount: 2, inputTokens: 220, outputTokens: 0, cacheReadTokens: 0, totalTokens: 220, estimatedCostUsd: 2.2, lastModifiedAt: tToday2 }],
      callTimeline: [{ seq: 1, conversationId: "c-rev", callIndex: 1, timestamp: tToday2, modelName: "Neon", totalTokens: 100 }],
    };
    const revMerged = pm.mergePeerLedgersIntoSummary(revBase, {
      peers: { m2: { peerId: "m2", label: "M2", accounts: [{ sourceId: "native", accountKey: "a1", conversations: [{ conversationId: "c-rev", title: "R", workspaceName: "M2", callCount: 3, totalTokens: 200, estimatedCostUsd: 2.0, lastModifiedAt: tToday2, steps: [makeStep(0, tToday1, "Neon", "neon", 80), makeStep(1, "2026-11-30T09:00:00.000Z", "Neon", "neon", 20), makeStep(2, tToday2, "Neon", "neon", 100)] }] }] } },
    }, { nowMs }) as { quotaWindow: { active7dTokens: number; active5hTokens: number }; totals: { callCount: number; totalTokens: number; todayTotalTokens: number; estimatedCostUsd: number }; byModel: Array<{ totalTokens: number; estimatedCostUsd: number }>; byWorkspace: Array<{ workspaceName: string; totalTokens: number }>; sources: Array<{ totalTokens: number; todayTotalTokens: number }>; callTimeline: Array<{ totalTokens: number }> };
    expect(revMerged.totals).toMatchObject({ callCount: 3, totalTokens: 200, todayTotalTokens: 200 });
    expect(revMerged.quotaWindow).toMatchObject({ active7dTokens: 200, active5hTokens: 200 });
    expect(revMerged.byModel[0].totalTokens).toBe(200);
    expect(revMerged.byWorkspace).toEqual([expect.objectContaining({ workspaceName: "ws", totalTokens: 200 })]);
    expect(revMerged.sources[0]).toMatchObject({ totalTokens: 200, todayTotalTokens: 200 });
    expect(revMerged.callTimeline.map((n) => n.totalTokens)).toEqual([100]);
    // 1b) Shorter peer (1 call/10 @ 11:00) NEVER overwrites 2-call/220 home; same-callCount revision with newer lastModifiedAt (11:00) DOES update 220->180; stale 09:30 peer skipped
    const shortRes = pm.mergePeerLedgersIntoSummary(revBase, { peers: { m2: { peerId: "m2", label: "M2", accounts: [{ sourceId: "native", accountKey: "a1", conversations: [{ conversationId: "c-rev", title: "R", workspaceName: "ws", callCount: 1, totalTokens: 10, lastModifiedAt: "2026-11-30T11:00:00.000Z", steps: [makeStep(0, "2026-11-30T11:00:00.000Z", "Neon", "neon", 10)] }] }] } } }, { nowMs }) as typeof revMerged;
    expect(shortRes.totals).toMatchObject({ callCount: 2, totalTokens: 220 });
    const sameCntRev = pm.mergePeerLedgersIntoSummary(revBase, { peers: { m2: { peerId: "m2", label: "M2", accounts: [{ sourceId: "native", accountKey: "a1", conversations: [{ conversationId: "c-rev", title: "R", workspaceName: "ws", callCount: 2, totalTokens: 180, estimatedCostUsd: 1.8, lastModifiedAt: "2026-11-30T11:00:00.000Z", steps: [makeStep(0, tToday1, "Neon", "neon", 80), makeStep(1, tToday2, "Neon", "neon", 100)] }] }] } } }, { nowMs }) as typeof revMerged;
    expect(sameCntRev.totals).toMatchObject({ callCount: 2, totalTokens: 180 });
    const staleRev = pm.mergePeerLedgersIntoSummary(revBase, { peers: { m2: { peerId: "m2", label: "M2", accounts: [{ sourceId: "native", accountKey: "a1", conversations: [{ conversationId: "c-rev", title: "R", workspaceName: "ws", callCount: 2, totalTokens: 180, lastModifiedAt: "2026-11-30T09:30:00.000Z", steps: [makeStep(0, tToday1, "Neon", "neon", 80), makeStep(1, tToday2, "Neon", "neon", 100)] }] }] } } }, { nowMs }) as typeof revMerged;
    expect(staleRev.totals).toMatchObject({ callCount: 2, totalTokens: 220 });

    // 2) 5-step cross-day ambiguity (old yest 10 + today 90 + today 100 = 200; backfill yest 40 + today 60 -> 300): total 300, byModel 300, today NOT guessed to 280
    const ambBase = { ...revBase, totals: { ...revBase.totals, callCount: 3, totalTokens: 200, inputTokens: 200, estimatedCostUsd: 2.0, todayTotalTokens: 190, todayEstimatedCostUsd: 1.9 }, byModel: [{ ...revBase.byModel[0], callCount: 3, totalTokens: 200, inputTokens: 200, estimatedCostUsd: 2.0 }], sources: [{ ...revBase.sources[0], callCount: 3, totalTokens: 200, todayTotalTokens: 190, estimatedCostUsd: 2.0 }], conversations: [{ ...revBase.conversations[0], conversationId: "c-amb", callCount: 3, totalTokens: 200, inputTokens: 200, estimatedCostUsd: 2.0 }], callTimeline: [{ seq: 1, conversationId: "c-amb", callIndex: 2, timestamp: tToday2, modelName: "Neon", totalTokens: 100 }] };
    const ambMerged = pm.mergePeerLedgersIntoSummary(ambBase, {
      peers: { m2: { peerId: "m2", label: "M2", accounts: [{ sourceId: "native", accountKey: "a1", conversations: [{ conversationId: "c-amb", title: "R", workspaceName: "ws", callCount: 5, totalTokens: 300, estimatedCostUsd: 3.0, lastModifiedAt: tToday2, steps: [makeStep(0, "2026-11-29T09:00:00.000Z", "Neon", "neon", 10), makeStep(1, tYest, "Neon", "neon", 40), makeStep(2, "2026-11-30T07:00:00.000Z", "Neon", "neon", 60), makeStep(3, tToday1, "Neon", "neon", 90), makeStep(4, tToday2, "Neon", "neon", 100)] }] }] } },
    }, { nowMs }) as { totals: { totalTokens: number; todayTotalTokens: number }; byModel: Array<{ totalTokens: number }> };
    expect(ambMerged.totals.totalTokens).toBe(300);
    expect(ambMerged.byModel[0].totalTokens).toBe(300);
    expect(ambMerged.totals.todayTotalTokens).toBe(190);

    // 3) Peer-only shell: quotaWindow.available7dCycles uses window:<start>:<end> (no home 9999), historical query keeps active7dTokens=30; expired 7d stays idle; mixed-pool 5h sums per pool (20)
    const homeTpl = (mode: string) => ({
      quotaWindow: { mode, windowStart: "2026-11-29T12:00:00.000Z", windowEnd: "2026-12-06T12:00:00.000Z", hasWindow: true, isIdleReset: false, resetsInMs: 6 * 86_400_000, active7dTokens: 9999, active7dResetsAt: "2026-12-06T12:00:00.000Z", active5hTokens: 500, active5hResetsAt: "2026-11-30T16:00:00.000Z", available7dCycles: [{ key: "7d", startMs: Date.parse("2026-11-29T12:00:00.000Z"), endMs: Date.parse("2026-12-06T12:00:00.000Z"), totalTokens: 9999, isCurrent: true }] },
      health: { dataDir: "home" }, liveQuota: { "pool:gemini": { remainingPct: 11, resetTime: "2026-12-06T12:00:00.000Z", updatedAt: "2026-11-30T11:55:00.000Z" } },
      sources: [{ id: "native", label: "Home", kind: "native", accountKey: "home-acct" }],
    });
    const peerOnly = { peers: { mac2: { peerId: "mac2", label: "Mac2", accounts: [{ sourceId: "s-only", accountKey: "peer-only-acct", liveQuota: { "pool:gemini": { remainingPct: 84, resetTime: "2026-12-04T12:00:00.000Z", updatedAt: "2026-11-30T11:50:00.000Z" } }, conversations: [{ conversationId: "c-po", title: "PO", workspaceName: "ws", callCount: 3, totalTokens: 100, lastModifiedAt: "2026-11-30T09:00:00.000Z", steps: [makeStep(0, "2026-11-25T12:00:00.000Z", "Neon", "neon", 70), makeStep(1, "2026-11-30T05:00:00.000Z", "Neon", "neon", 10), makeStep(2, "2026-11-30T09:00:00.000Z", "Neon", "neon", 20)] }] }] } } };
    const po7d = pm.mergePeerLedgersIntoSummary(pm.buildEmptyPeerViewShell(homeTpl("7d"), homeTpl("7d").sources, "remote", "7d"), peerOnly, { sourceParam: "peer:mac2:s-only", model: "pool:gemini", nowMs }) as { totals: { totalTokens: number }; quotaWindow: { active7dTokens: number; active5hTokens: number; available7dCycles: Array<{ key: string; totalTokens: number }> } };
    expect(po7d.totals.totalTokens).toBe(30);
    expect(po7d.quotaWindow.active5hTokens).toBe(0);
    const histKey = `window:${Date.parse("2026-11-20T12:00:00.000Z")}:${Date.parse("2026-11-27T12:00:00.000Z")}`;
    expect(po7d.quotaWindow.available7dCycles.map((c) => [c.key, c.totalTokens])).toEqual([["7d", 30], [histKey, 70]]);
    const poHist = pm.mergePeerLedgersIntoSummary(pm.buildEmptyPeerViewShell(homeTpl("7d"), homeTpl("7d").sources, "remote", histKey), peerOnly, { sourceParam: "peer:mac2:s-only", model: "pool:gemini", nowMs }) as { totals: { totalTokens: number }; quotaWindow: { active7dTokens: number } };
    expect(poHist.totals.totalTokens).toBe(70);
    expect(poHist.quotaWindow.active7dTokens).toBe(30);

    // 4) Expired 7d without official reset (Nov 21: 10, Nov 25: 20 -> expired Nov 28) stays idle on Nov 30; mixed-pool 5h (05:00 Claude 10 + 09:00 Gemini 20) -> active5hTokens=20
    const peerExp = { peers: { mac2: { peerId: "mac2", label: "Mac2", accounts: [{ sourceId: "s-exp", conversations: [{ conversationId: "c-e", title: "E", workspaceName: "ws", callCount: 2, totalTokens: 30, lastModifiedAt: "2026-11-25T12:00:00.000Z", steps: [makeStep(0, "2026-11-21T12:00:00.000Z", "Neon", "neon", 10), makeStep(1, "2026-11-25T12:00:00.000Z", "Neon", "neon", 20)] }] }] } } };
    const exp7d = pm.mergePeerLedgersIntoSummary(pm.buildEmptyPeerViewShell(homeTpl("7d"), homeTpl("7d").sources, "remote", "7d"), peerExp, { sourceParam: "peer:mac2:s-exp", nowMs }) as { totals: { totalTokens: number }; quotaWindow: { isIdleReset: boolean; active7dTokens: number; available7dCycles: Array<{ key: string; totalTokens: number; isCurrent: boolean }> } };
    expect(exp7d.totals.totalTokens).toBe(0);
    expect(exp7d.quotaWindow.isIdleReset).toBe(true);
    expect(exp7d.quotaWindow.active7dTokens).toBe(0);
    expect(exp7d.quotaWindow.available7dCycles.map((c) => [c.key, c.totalTokens, c.isCurrent])).toEqual([["7d", 0, true], [exp7d.quotaWindow.available7dCycles[1]?.key, 30, false]]);
    const expHist = pm.mergePeerLedgersIntoSummary(pm.buildEmptyPeerViewShell(homeTpl("7d"), homeTpl("7d").sources, "remote", exp7d.quotaWindow.available7dCycles[1].key), peerExp, { sourceParam: "peer:mac2:s-exp", nowMs }) as typeof exp7d;
    expect(expHist.totals.totalTokens).toBe(30);
    expect(expHist.quotaWindow.available7dCycles[0]).toMatchObject({ key: "7d", totalTokens: 0, isCurrent: true });

    const peerMix = { peers: { mac2: { peerId: "mac2", label: "Mac2", accounts: [{ sourceId: "s-mix", conversations: [{ conversationId: "c-m", title: "M", workspaceName: "ws", callCount: 2, totalTokens: 30, lastModifiedAt: "2026-11-30T09:00:00.000Z", steps: [makeStep(0, "2026-11-30T05:00:00.000Z", "Claude Sonnet", "claude-sonnet", 10), makeStep(1, "2026-11-30T09:00:00.000Z", "Neon", "neon", 20)] }] }] } } };
    const mix7d = pm.mergePeerLedgersIntoSummary(pm.buildEmptyPeerViewShell(homeTpl("7d"), homeTpl("7d").sources, "remote", "7d"), peerMix, { sourceParam: "peer:mac2:s-mix", nowMs }) as { quotaWindow: { active5hTokens: number; active5hResetsAt: string } };
    expect(mix7d.quotaWindow.active5hTokens).toBe(20);
    expect(mix7d.quotaWindow.active5hResetsAt).toBe("2026-11-30T14:00:00.000Z");
  });

  it("R7 P2 #1/#2: version comparison blocks stale high-token & window-filtered overrides; full timeline replaces revised steps, 5h & input/cache/cost splits", async () => {
    const pm = (await import(PEER_MERGE_URL)) as {
      mergePeerLedgersIntoSummary: (b: Record<string, unknown>, p: Record<string, unknown>, o?: Record<string, unknown>) => Record<string, unknown>;
    };
    const { createTelemetryService } = await import("../server/aggregator");
    const nowMs = Date.parse("2026-11-30T12:00:00.000Z");
    const t02 = "2026-11-30T02:00:00.000Z", t08 = "2026-11-30T08:00:00.000Z", t10 = "2026-11-30T10:00:00.000Z";
    const mkPeer = (conv: Record<string, unknown>) => ({ peers: { m2: { peerId: "m2", label: "M2", accounts: [{ sourceId: "native", accountKey: "a1", conversations: [conv] }] } } });
    const mkDetailStep = (idx: number, ts: string, inp: number, cr: number, cost: number) => ({
      callIndex: idx, timestamp: ts, modelId: "neon", modelName: "Neon", inputTokens: inp, cacheReadTokens: cr, outputTokens: 0, totalTokens: inp + cr, estimatedCostUsd: cost,
    });
    const mkHome = (tot: number, inp: number, cr: number, cost: number, ver: string, tl: Record<string, unknown>[], a7d = tot, a5h = tot) => ({
      quotaWindow: { mode: "7d", windowStart: "2026-11-27T12:00:00.000Z", windowEnd: "2026-12-04T12:00:00.000Z", active7dTokens: a7d, active7dResetsAt: "2026-12-04T12:00:00.000Z", active5hTokens: a5h, active5hResetsAt: "2026-11-30T13:00:00.000Z" },
      totals: { conversationCount: 1, callCount: tl.length, inputTokens: inp, cacheReadTokens: cr, outputTokens: 0, totalTokens: tot, estimatedCostUsd: cost, todayTotalTokens: tot, todayEstimatedCostUsd: cost },
      byModel: [{ modelName: "Neon", modelId: "neon", conversationCount: 1, callCount: tl.length, inputTokens: inp, cacheReadTokens: cr, outputTokens: 0, thinkingTokens: 0, responseTokens: 0, totalTokens: tot, estimatedCostUsd: cost, cacheSavedUsd: 0 }],
      byWorkspace: [{ workspaceName: "ws", workspacePath: "", conversationCount: 1, subagentCount: 0, callCount: tl.length, inputTokens: inp, cacheReadTokens: cr, outputTokens: 0, totalTokens: tot, estimatedCostUsd: cost, lastActiveAt: t10 }],
      dailyTrend: [{ bucketKey: "2026-11-30", label: "11-30", callCount: tl.length, inputTokens: inp, cacheReadTokens: cr, outputTokens: 0, thinkingTokens: 0, totalTokens: tot, estimatedCostUsd: cost, models: [{ modelName: "Neon", modelId: "neon", callCount: tl.length, inputTokens: inp, cacheReadTokens: cr, outputTokens: 0, totalTokens: tot, estimatedCostUsd: cost }] }],
      sources: [{ id: "native", label: "Home", kind: "native", accountKey: "a1", conversationCount: 1, callCount: tl.length, totalTokens: tot, todayTotalTokens: tot, todayEstimatedCostUsd: cost, estimatedCostUsd: cost, lastActiveAt: t10 }],
      conversations: [{ conversationId: "c1", title: "C1", workspaceName: "ws", models: ["Neon"], primaryModel: "Neon", callCount: tl.length, inputTokens: inp, cacheReadTokens: cr, outputTokens: 0, totalTokens: tot, estimatedCostUsd: cost, lastModifiedAt: t10, sourceUpdatedAt: ver }],
      callTimeline: tl.map((n, i) => ({ seq: i + 1, conversationId: "c1", ...n })),
    });

    // 1) Stale high-token peer (10:00, 220) MUST NOT overwrite newer home (11:00, 180)
    const home180 = mkHome(180, 180, 0, 1.8, "2026-11-30T11:00:00.000Z", [mkDetailStep(0, t08, 80, 0, 0.8), mkDetailStep(1, t10, 100, 0, 1.0)]);
    const staleHigh = pm.mergePeerLedgersIntoSummary(home180, mkPeer({ conversationId: "c1", title: "C1", workspaceName: "ws", callCount: 2, totalTokens: 220, estimatedCostUsd: 2.2, lastModifiedAt: t10, steps: [mkDetailStep(0, t08, 120, 0, 1.2), mkDetailStep(1, t10, 100, 0, 1.0)] }), { nowMs }) as { totals: { totalTokens: number }; conversations: Array<{ totalTokens: number }> };
    expect(staleHigh.totals.totalTokens).toBe(180);
    expect(staleHigh.conversations[0].totalTokens).toBe(180);

    // 2) Window-filtered host from aggregator.ts carries sourceUpdatedAt=12:00 while lastModifiedAt=10:00; older 11:00 peer blocked, newer 13:00 peer accepted keeping UI lastModifiedAt=10:00
    const aggSvc = createTelemetryService(undefined, undefined, {
      isolated: true,
      scanner: {
        scan: () => ({
          version: 1, health: { dataDir: "test", exists: true, summaryDbAvailable: true, conversationDbCount: 1, transcriptCount: 1, scanDurationMs: 1, scannedAt: "2026-11-30T12:00:00.000Z", sqliteReadMode: "wal-readonly" as const, warnings: [] },
          conversations: [{ conversationId: "c1", title: "C1", workspaceName: "ws", workspacePath: "", workspaceUri: "", firstPromptPreview: "", status: "completed", createdAt: t08, lastModifiedAt: "2026-11-30T12:00:00.000Z", parentConversationId: "", agentName: "", archived: false, stepCount: 2, subagentCount: 0, nestingDepth: 0, models: ["Neon"], primaryModel: "Neon", callCount: 2, inputTokens: 180, cacheReadTokens: 0, outputTokens: 0, thinkingTokens: 0, responseTokens: 0, totalTokens: 180, cacheHitRate: 0, peakContextUsed: 100, latestContextUsed: 100, contextLimit: 1000, totalLatencyMs: 0, estimatedCostUsd: 1.8, cacheSavedUsd: 0, toolUsageCounts: {}, steps: [
            { callIndex: 0, stepIndex: 0, timestamp: t08, modelId: "neon", modelName: "Neon", inputTokens: 80, cacheReadTokens: 0, outputTokens: 0, thinkingTokens: 0, responseTokens: 0, totalTokens: 80, contextUsed: 80, contextLimit: 1000, latencyMs: 0, ttftMs: 0, estimatedCostUsd: 0.8, cacheSavedUsd: 0, toolNames: [], dataSource: "jsonl" as const },
            { callIndex: 1, stepIndex: 1, timestamp: t10, modelId: "neon", modelName: "Neon", inputTokens: 100, cacheReadTokens: 0, outputTokens: 0, thinkingTokens: 0, responseTokens: 0, totalTokens: 100, contextUsed: 100, contextLimit: 1000, latencyMs: 0, ttftMs: 0, estimatedCostUsd: 1.0, cacheSavedUsd: 0, toolNames: [], dataSource: "jsonl" as const },
          ] }],
        }),
      },
    });
    const winSummary = aggSvc.getSummary({ cycle: "7d", nowMs });
    expect(winSummary.conversations[0].lastModifiedAt).toBe(t10);
    expect(winSummary.conversations[0].sourceUpdatedAt).toBe("2026-11-30T12:00:00.000Z");
    const winBase = { ...home180, conversations: [{ ...home180.conversations[0], lastModifiedAt: winSummary.conversations[0].lastModifiedAt, sourceUpdatedAt: winSummary.conversations[0].sourceUpdatedAt }] };
    const staleWinPeer = pm.mergePeerLedgersIntoSummary(winBase, mkPeer({ conversationId: "c1", title: "C1", workspaceName: "ws", callCount: 2, totalTokens: 220, estimatedCostUsd: 2.2, lastModifiedAt: "2026-11-30T11:00:00.000Z", steps: [mkDetailStep(0, t08, 120, 0, 1.2), mkDetailStep(1, t10, 100, 0, 1.0)] }), { nowMs }) as { totals: { totalTokens: number } };
    expect(staleWinPeer.totals.totalTokens).toBe(180);
    const newerWinPeer = pm.mergePeerLedgersIntoSummary(winBase, mkPeer({ conversationId: "c1", title: "C1", workspaceName: "ws", callCount: 2, totalTokens: 160, estimatedCostUsd: 1.6, lastModifiedAt: "2026-11-30T13:00:00.000Z", steps: [mkDetailStep(0, t08, 60, 0, 0.6), mkDetailStep(1, t10, 100, 0, 1.0)] }), { nowMs }) as { totals: { totalTokens: number }; conversations: Array<{ lastModifiedAt: string; sourceUpdatedAt?: string }> };
    expect(newerWinPeer.totals.totalTokens).toBe(160);
    expect(newerWinPeer.conversations[0].lastModifiedAt).toBe(t10);

    // 3) Untrimmed full timeline: 120+100 -> 80+100 updates BOTH totals and callTimeline to [80, 100]
    const home220 = mkHome(220, 220, 0, 2.2, t10, [mkDetailStep(0, t08, 120, 0, 1.2), mkDetailStep(1, t10, 100, 0, 1.0)]);
    const tlRev = pm.mergePeerLedgersIntoSummary(home220, mkPeer({ conversationId: "c1", title: "C1", workspaceName: "ws", callCount: 2, totalTokens: 180, estimatedCostUsd: 1.8, lastModifiedAt: "2026-11-30T11:00:00.000Z", steps: [mkDetailStep(0, t08, 80, 0, 0.8), mkDetailStep(1, t10, 100, 0, 1.0)] }), { nowMs }) as { totals: { totalTokens: number }; callTimeline: Array<{ totalTokens: number; cumulativeTokens: number }> };
    expect(tlRev.totals.totalTokens).toBe(180);
    expect(tlRev.callTimeline.map((n) => [n.totalTokens, n.cumulativeTokens])).toEqual([[80, 80], [100, 180]]);

    // 4) Untrimmed 3-step (02:00=50 unchanged, 08:00=120->80, 10:00=100 unchanged; 5h=[08:00,13:00)): 7d=230, active5h=180
    const home3 = mkHome(270, 270, 0, 2.7, t10, [mkDetailStep(0, t02, 50, 0, 0.5), mkDetailStep(1, t08, 120, 0, 1.2), mkDetailStep(2, t10, 100, 0, 1.0)], 270, 220);
    const rev3 = pm.mergePeerLedgersIntoSummary(home3, mkPeer({ conversationId: "c1", title: "C1", workspaceName: "ws", callCount: 3, totalTokens: 230, estimatedCostUsd: 2.3, lastModifiedAt: "2026-11-30T11:00:00.000Z", steps: [mkDetailStep(0, t02, 50, 0, 0.5), mkDetailStep(1, t08, 80, 0, 0.8), mkDetailStep(2, t10, 100, 0, 1.0)] }), { nowMs }) as { totals: { totalTokens: number }; quotaWindow: { active7dTokens: number; active5hTokens: number }; callTimeline: Array<{ totalTokens: number }> };
    expect(rev3.quotaWindow).toMatchObject({ active7dTokens: 230, active5hTokens: 180 });
    expect(rev3.callTimeline.map((n) => n.totalTokens)).toEqual([50, 80, 100]);

    // 5) Same-total input/cacheRead/cost re-split: step1 120 inp ($1.20) -> 20 inp + 100 cacheRead ($0.30); total=220, input=120, cacheRead=100, cost=$1.30
    const splitRes = pm.mergePeerLedgersIntoSummary(home220, mkPeer({ conversationId: "c1", title: "C1", workspaceName: "ws", callCount: 2, totalTokens: 220, estimatedCostUsd: 1.3, lastModifiedAt: "2026-11-30T11:00:00.000Z", steps: [mkDetailStep(0, t08, 20, 100, 0.3), mkDetailStep(1, t10, 100, 0, 1.0)] }), { nowMs }) as { totals: { totalTokens: number; inputTokens: number; cacheReadTokens: number; estimatedCostUsd: number }; callTimeline: Array<{ inputTokens: number; cacheReadTokens: number; estimatedCostUsd: number }> };
    expect(splitRes.totals).toMatchObject({ totalTokens: 220, inputTokens: 120, cacheReadTokens: 100 });
    expect(splitRes.totals.estimatedCostUsd).toBeCloseTo(1.3, 6);
    expect(splitRes.callTimeline[0]).toMatchObject({ inputTokens: 20, cacheReadTokens: 100, estimatedCostUsd: 0.3 });

    // 6) R8 P2 #1: Multi-peer version advancement (Home 10:00=180, Peer A 12:00=180, Peer B 11:00=220) returns 180 & 12:00 in BOTH A->B and B->A orders
    const homeOne = mkHome(180, 180, 0, 1.8, t10, [mkDetailStep(0, t10, 180, 0, 1.8)]);
    const peerA = { peerId: "pa", label: "PA", accounts: [{ sourceId: "native", accountKey: "a1", conversations: [{ conversationId: "c1", title: "C1", workspaceName: "ws", callCount: 1, totalTokens: 180, estimatedCostUsd: 1.8, lastModifiedAt: "2026-11-30T12:00:00.000Z", steps: [mkDetailStep(0, t10, 180, 0, 1.8)] }] }] };
    const peerB = { peerId: "pb", label: "PB", accounts: [{ sourceId: "native", accountKey: "a1", conversations: [{ conversationId: "c1", title: "C1", workspaceName: "ws", callCount: 1, totalTokens: 220, estimatedCostUsd: 2.2, lastModifiedAt: "2026-11-30T11:00:00.000Z", steps: [mkDetailStep(0, t10, 220, 0, 2.2)] }] }] };
    for (const peers of [{ pa: peerA, pb: peerB }, { pb: peerB, pa: peerA }]) {
      const r = pm.mergePeerLedgersIntoSummary(homeOne, { peers }, { nowMs }) as { totals: { totalTokens: number }; conversations: Array<{ totalTokens: number; sourceUpdatedAt?: string }> };
      expect(r.totals.totalTokens).toBe(180);
      expect(r.conversations[0]).toMatchObject({ totalTokens: 180, sourceUpdatedAt: "2026-11-30T12:00:00.000Z" });
    }

    // 7) R8 P2 #2: Truncated global timeline (3 calls, nodeLimit=2 -> seq 2..3, 10180 tot) preserves seq=3, cumulativeTokens=10180, modelCumulativeTokens=10180 & outputTps=50 after step replacement
    const mkAggStep = (callIndex: number, ts: string, inp: number, out: number, lat: number, cost: number) => ({ callIndex, stepIndex: callIndex, timestamp: ts, modelId: "neon", modelName: "Neon", inputTokens: inp, cacheReadTokens: 0, outputTokens: out, thinkingTokens: 0, responseTokens: out, totalTokens: inp + out, contextUsed: inp, contextLimit: 100000, latencyMs: lat, ttftMs: 100, estimatedCostUsd: cost, cacheSavedUsd: 0, toolNames: [], dataSource: "jsonl" as const });
    const mkAggConv = (id: string, last: string, steps: ReturnType<typeof mkAggStep>[]) => ({ conversationId: id, title: id, workspaceName: "ws", workspacePath: "", workspaceUri: "", firstPromptPreview: "", status: "completed", createdAt: steps[0].timestamp, lastModifiedAt: last, parentConversationId: "", agentName: "", archived: false, stepCount: steps.length, subagentCount: 0, nestingDepth: 0, models: ["Neon"], primaryModel: "Neon", callCount: steps.length, inputTokens: steps.reduce((a, s) => a + s.inputTokens, 0), cacheReadTokens: 0, outputTokens: steps.reduce((a, s) => a + s.outputTokens, 0), thinkingTokens: 0, responseTokens: steps.reduce((a, s) => a + s.outputTokens, 0), totalTokens: steps.reduce((a, s) => a + s.totalTokens, 0), cacheHitRate: 0, peakContextUsed: 10000, latestContextUsed: 100, contextLimit: 100000, totalLatencyMs: steps.reduce((a, s) => a + s.latencyMs, 0), estimatedCostUsd: steps.reduce((a, s) => a + s.estimatedCostUsd, 0), cacheSavedUsd: 0, toolUsageCounts: {}, steps });
    const tlSvc = createTelemetryService(undefined, undefined, { isolated: true, scanner: { scan: () => ({ version: 1, health: { dataDir: "test", exists: true, summaryDbAvailable: true, conversationDbCount: 2, transcriptCount: 2, scanDurationMs: 1, scannedAt: "2026-11-30T12:00:00.000Z", sqliteReadMode: "wal-readonly" as const, warnings: [] }, conversations: [mkAggConv("c0", "2026-11-30T09:00:00.000Z", [mkAggStep(0, t08, 9950, 0, 0, 99.5), mkAggStep(1, "2026-11-30T09:00:00.000Z", 50, 0, 0, 0.5)]), mkAggConv("c1", t10, [mkAggStep(0, t10, 130, 50, 1000, 1.8)])] }) } });
    const baseTrunc = { ...tlSvc.getSummary({ cycle: "7d", nodeLimit: 2, nowMs }), sources: [{ id: "native", label: "Home", kind: "native", accountKey: "a1", conversationCount: 2, callCount: 3, totalTokens: 10180, todayTotalTokens: 10180, todayEstimatedCostUsd: 101.8, estimatedCostUsd: 101.8, lastActiveAt: t10 }] };
    const tlFixed = pm.mergePeerLedgersIntoSummary(baseTrunc, mkPeer({ conversationId: "c1", title: "c1", workspaceName: "ws", callCount: 1, totalTokens: 180, estimatedCostUsd: 0.9, lastModifiedAt: "2026-11-30T11:00:00.000Z", steps: [{ callIndex: 0, timestamp: t10, modelId: "neon", modelName: "Neon", inputTokens: 30, cacheReadTokens: 100, outputTokens: 50, totalTokens: 180, latencyMs: 1000, ttftMs: 100, estimatedCostUsd: 0.9 }] }), { nowMs }) as { totals: { totalTokens: number; estimatedCostUsd: number }; callTimeline: Array<{ seq: number; cumulativeTokens: number; modelCumulativeTokens: number; outputTps: number; inputTokens: number; cacheReadTokens: number; estimatedCostUsd: number }> };
    expect(tlFixed.totals.totalTokens).toBe(10180);
    expect(tlFixed.totals.estimatedCostUsd).toBeCloseTo(100.9, 6);
    expect(tlFixed.callTimeline[tlFixed.callTimeline.length - 1]).toMatchObject({ seq: 3, cumulativeTokens: 10180, modelCumulativeTokens: 10180, outputTps: 50, inputTokens: 30, cacheReadTokens: 100, estimatedCostUsd: 0.9 });
  });
});
