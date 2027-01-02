/**
 * Input: vitest、react-dom/server、node:child_process/fs/net/os/path/url/zlib、src/lib/quotaForecast、src/components/{KpiWeeklyQuotaBar,SourceSwitcherBar,DeviceSwitcherRow}、server/peerLedger 与 deploy/remote-board/{claudePool,localPeerScope,snapshotOps,server}.mjs。
 * Output: 验证独立 Claude 5h+7d 窗口消耗聚合与预计满额反算及底栏渲染、Gemini/全部默认隐藏已用完 Pi 池、多机设备栏拆分「全部 + 本机 + 各活跃副机」消耗与云端 ?peer=local 无损裁剪。
 * Pos: 独立 Claude 预计额度、Pi 用完优化与多机本机拆显回归测试套件（tests/quotaAndDeviceBar.test.tsx）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import zlib from "node:zlib";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { computeClaudeWindowProjection } from "../src/lib/quotaForecast";
import { KpiClaudeQuotaBar } from "../src/components/KpiWeeklyQuotaBar";
import { SourceSwitcherBar } from "../src/components/SourceSwitcherBar";
import { DeviceSwitcherRow } from "../src/components/DeviceSwitcherRow";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { collectActiveDeviceStats, readPeerSyncStatuses } from "../server/peerLedger";
import type {
  ClaudePoolQuotaStatus,
  DashboardSummaryPayload,
  DataSourceInfo,
  HostDeviceSummary,
  PeerSyncStatus,
} from "../src/types/telemetry";

const mjsUrl = (...parts: string[]) => pathToFileURL(path.resolve(process.cwd(), ...parts)).href;
const claudePoolMod = await import(mjsUrl("deploy", "remote-board", "claudePool.mjs"));
const localScopeMod = await import(mjsUrl("deploy", "remote-board", "localPeerScope.mjs"));
const snapshotOpsMod = await import(mjsUrl("deploy", "remote-board", "snapshotOps.mjs"));

const { aggregateClaudePoolQuota } = claudePoolMod;
const { buildLocalScopedView, computeHostDeviceSummary } = localScopeMod;
const { buildRemotePeerSyncStatuses } = snapshotOpsMod;

const tmpDirs: string[] = [];
const procs: ChildProcess[] = [];

afterEach(() => {
  while (procs.length > 0) {
    const p = procs.pop();
    if (p && !p.killed) {
      try { p.kill("SIGKILL"); } catch { /* ignore */ }
    }
  }
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop();
    if (d) fs.rmSync(d, { recursive: true, force: true });
  }
});

function getFreePort(): Promise<number> {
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

async function waitHealthz(baseUrl: string): Promise<void> {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/healthz`);
      if (res.ok) return;
    } catch { /* wait */ }
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error(`remote-board failed to boot at ${baseUrl}`);
}

describe("Claude 5h + 7d estimated full quota", () => {
  it("computes window projections accurately, handles 100%/0% boundaries, and separates 5h vs 7d window spend in claudePool.mjs", () => {
    // 1. 纯数学反算（复现截图 Claude A: $8.72, 5h 余 88%, 7d 余 98%）
    const p5 = computeClaudeWindowProjection(88, 8.72, 6_370_000);
    expect(p5).not.toBeNull();
    expect(p5?.usedPct).toBe(12);
    expect(p5?.fullCostUsd).toBeCloseTo(72.6667, 3);
    expect(p5?.remainingCostUsd).toBeCloseTo(63.9467, 3);
    expect(p5?.lowSample).toBe(false);

    const p7 = computeClaudeWindowProjection(98, 8.72, 6_370_000);
    expect(p7).not.toBeNull();
    expect(p7?.usedPct).toBe(2);
    expect(p7?.fullCostUsd).toBeCloseTo(436, 3);
    expect(p7?.lowSample).toBe(true);

    // 100% 满血未用返回 null；0% 触顶返回实耗满额
    expect(computeClaudeWindowProjection(100, 8.72, 1000)).toBeNull();
    expect(computeClaudeWindowProjection(80, 0, 0)).toBeNull();
    const hit = computeClaudeWindowProjection(0, 68.5, 50_000_000);
    expect(hit?.fullCostUsd).toBeCloseTo(68.5, 4);
    expect(hit?.remainingCostUsd).toBe(0);

    // 2. 后端按官方重置窗精准拆算 5h 与 7d 窗口消耗（2 天前的步骤仅计入 7d、绝不污染 5h）
    const nowMs = Date.parse("2027-01-02T09:50:00.000Z");
    const sessionResetsAt = new Date(nowMs + 3 * 3_600_000).toISOString(); // 5h 窗: [now - 2h, now + 3h)
    const weekResetsAt = new Date(nowMs + 5 * 86_400_000).toISOString();   // 7d 窗: [now - 2d, now + 5d)
    const peerState = {
      peers: {
        "claude-a": {
          peerId: "claude-a",
          label: "Claude A",
          syncedAt: new Date(nowMs).toISOString(),
          accounts: [
            {
              sourceId: "claude:a",
              label: "Claude A",
              kind: "claude",
              claudeQuota: {
                host: "A",
                label: "A",
                sessionUsedPct: 12,
                sessionRemainingPct: 88,
                sessionResetsAt,
                weekUsedPct: 20,
                weekRemainingPct: 80,
                weekResetsAt,
                limitHit: null,
                source: "claude-usage",
                updatedAt: new Date(nowMs).toISOString(),
              },
              conversations: [
                {
                  conversationId: "claude-a:s1",
                  steps: [
                    // 1 天前：落入 7d，不在当前 5h 内
                    { timestamp: new Date(nowMs - 24 * 3_600_000).toISOString(), totalTokens: 20_000_000, estimatedCostUsd: 30 },
                    // 30 分钟前：同时落入 5h 与 7d
                    { timestamp: new Date(nowMs - 30 * 60_000).toISOString(), totalTokens: 6_370_000, estimatedCostUsd: 8.72 },
                    // 10 天前：两个窗口之外
                    { timestamp: new Date(nowMs - 10 * 86_400_000).toISOString(), totalTokens: 99_000_000, estimatedCostUsd: 200 },
                  ],
                },
              ],
            },
          ],
        },
      },
    };
    const q = aggregateClaudePoolQuota(peerState, nowMs, "claude:a") as ClaudePoolQuotaStatus;
    expect(q.sessionWindowCostUsd).toBeCloseTo(8.72, 4);
    expect(q.sessionWindowTokens).toBe(6_370_000);
    expect(q.weekWindowCostUsd).toBeCloseTo(38.72, 4);
    expect(q.weekWindowTokens).toBe(26_370_000);

    // 3. KpiClaudeQuotaBar 仅直显 7d 周预计满额（不显示 5h 满额）
    const html = renderToStaticMarkup(
      React.createElement(TooltipProvider, null, React.createElement(KpiClaudeQuotaBar, { quota: q }))
    );
    expect(html).toContain("满额 ≈ $193.60");
    expect(html).not.toContain("5h ≈");
  });
});

describe("Exhausted Pi pool hiding & host/peer device switcher", () => {
  const agySource: DataSourceInfo = {
    id: "t3:antigravity",
    label: "antigravity",
    kind: "t3",
    dataDir: "",
    exists: true,
    conversationCount: 40,
    callCount: 1200,
    totalTokens: 1_956_000_000,
    todayTotalTokens: 100_000_000,
    todayEstimatedCostUsd: 45,
    estimatedCostUsd: 956.66,
    cacheHitRate: 0.94,
    lastActiveAt: "2027-01-02T09:50:00.000Z",
    weeklyQuota: { gemini: { remainingPct: 60.2, source: "live", updatedAt: "2027-01-02T09:50:00.000Z" } },
  };
  const piExhausted: DataSourceInfo = {
    id: "pi:google-ai-ultra",
    label: "Pi · Google AI Ultra",
    kind: "pi",
    dataDir: "",
    exists: true,
    conversationCount: 0,
    callCount: 0,
    totalTokens: 0,
    todayTotalTokens: 0,
    todayEstimatedCostUsd: 0,
    estimatedCostUsd: 0,
    cacheHitRate: 0,
    lastActiveAt: "2026-12-20T09:50:00.000Z",
    thirdPartyQuota: {
      capUsd: 200,
      tier: "20x",
      usedUsd: 192.75,
      sourceUsedUsd: 192.75,
      remainingUsd: 0,
      usedPct: 100,
      remainingPct: 0,
      limitReached: true,
      limitReason: "429",
      rateLimit429Count: 3,
      windowDays: 30,
    },
  };
  const piAvailable: DataSourceInfo = {
    ...piExhausted,
    thirdPartyQuota: {
      ...piExhausted.thirdPartyQuota!,
      usedUsd: 40,
      remainingUsd: 160,
      usedPct: 20,
      remainingPct: 80,
      limitReached: false,
      limitReason: undefined,
    },
  };
  const claudeA: DataSourceInfo = {
    id: "claude:a",
    label: "Claude A",
    kind: "claude",
    dataDir: "",
    exists: true,
    conversationCount: 3,
    callCount: 45,
    totalTokens: 6_370_000,
    todayTotalTokens: 6_370_000,
    todayEstimatedCostUsd: 8.72,
    estimatedCostUsd: 8.72,
    cacheHitRate: 0.939,
    lastActiveAt: "2027-01-02T09:50:00.000Z",
  };
  const peers: PeerSyncStatus[] = [
    { peerId: "office-mac", label: "公司", syncedAt: "2027-01-02T09:30:00.000Z", ageMs: 1_200_000, status: "online", conversationCount: 1, hasLifetimeBaseline: true, totalTokens: 632_229, estimatedCostUsd: 1.04 },
    { peerId: "peer-2", label: "微软", syncedAt: "2027-01-02T09:10:00.000Z", ageMs: 2_400_000, status: "online", conversationCount: 4, hasLifetimeBaseline: true, totalTokens: 8_500_000, estimatedCostUsd: 12.5 },
  ];
  const hostDevice: HostDeviceSummary = { conversationCount: 40, totalTokens: 1_956_000_000, estimatedCostUsd: 956.66 };

  it("hides exhausted Pi pool under Gemini (leaving only the clean device row with 本机 + peers), folds it behind +1 under All, and keeps non-exhausted Pi visible", () => {
    const geminiHtml = renderToStaticMarkup(
      React.createElement(
        TooltipProvider,
        null,
        React.createElement(SourceSwitcherBar, {
          sources: [agySource, piExhausted, claudeA],
          activeSource: "all",
          activeModel: "pool:gemini",
          onSelectSource: () => {},
          peerStatuses: peers,
          hostDevice,
          activePeer: "",
          onSelectPeer: () => {},
        })
      )
    );
    // 已用完的 Pi 池不再出现，且只剩 1 个 Gemini 账号时自动收起冗余账号行，只留多机设备栏
    expect(geminiHtml).not.toContain("Pi Ultra");
    expect(geminiHtml).not.toContain("多账号数据源切换");
    expect(geminiHtml).toContain("多机设备切换");
    expect(geminiHtml).toContain("全部");
    expect(geminiHtml).toContain("本机");
    expect(geminiHtml).toContain("$956.66");
    expect(geminiHtml).toContain("公司");
    expect(geminiHtml).toContain("$1.04");
    expect(geminiHtml).toContain("微软");
    expect(geminiHtml).toContain("$12.50");

    // 全部顶栏保留多账号行时，已用完的 Pi 默认折叠并给出 +1 展开开关
    const allHtml = renderToStaticMarkup(
      React.createElement(
        TooltipProvider,
        null,
        React.createElement(SourceSwitcherBar, {
          sources: [agySource, piExhausted, claudeA],
          activeSource: "all",
          activeModel: "",
          onSelectSource: () => {},
          peerStatuses: peers,
          hostDevice,
        })
      )
    );
    expect(allHtml).not.toContain("Pi Ultra");
    expect(allHtml).toContain("+1");
    expect(allHtml).toContain("显示 1 个已隐藏的 Pi 池");

    // 仍有剩余额度的 Pi 池自动正常显示，并自带一键手动隐藏按钮
    const activePiHtml = renderToStaticMarkup(
      React.createElement(
        TooltipProvider,
        null,
        React.createElement(SourceSwitcherBar, {
          sources: [agySource, piAvailable, claudeA],
          activeSource: "all",
          activeModel: "pool:gemini",
          onSelectSource: () => {},
        })
      )
    );
    expect(activePiHtml).toContain("Pi Ultra");
    expect(activePiHtml).toContain("80%");
    expect(activePiHtml).toContain("隐藏 Pi Ultra");

    // 单看本机视角时，全部胶囊回显合集金额且本机胶囊高亮带退出按钮
    const localActiveHtml = renderToStaticMarkup(
      React.createElement(
        TooltipProvider,
        null,
        React.createElement(DeviceSwitcherRow, {
          peerStatuses: peers,
          hostDevice,
          activePeer: "local",
          onSelectPeer: () => {},
        })
      )
    );
    expect(localActiveHtml).toContain("退出本机独立视图");
    expect(localActiveHtml).toContain("$970.20");
  });

  it("collects host & per-peer device cost/tokens in server/peerLedger.ts and supports lossless ?peer=local on remote-board", async () => {
    // 1. 本地 collectActiveDeviceStats + readPeerSyncStatuses
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-dev-stats-"));
    tmpDirs.push(dir);
    const peersDir = path.join(dir, "peers");
    fs.mkdirSync(peersDir, { recursive: true });
    fs.writeFileSync(
      path.join(peersDir, "office-mac.json.gz"),
      zlib.gzipSync(JSON.stringify({
        schemaVersion: 1,
        peerId: "office-mac",
        label: "公司",
        syncedAt: "2027-01-02T09:30:00.000Z",
        accounts: [{ sourceId: "native", label: "公司", conversations: [{ conversationId: "c-peer", totalTokens: 5000, callCount: 2, estimatedCostUsd: 1.25 }] }],
      }))
    );
    const stats = collectActiveDeviceStats([
      { totalTokens: 80_000, callCount: 10, estimatedCostUsd: 24.5 },
      { peerId: "office-mac", totalTokens: 5_000, callCount: 2, estimatedCostUsd: 1.25 },
    ]);
    expect(stats.hostDevice).toEqual({ conversationCount: 1, totalTokens: 80_000, estimatedCostUsd: 24.5 });
    const statuses = readPeerSyncStatuses(peersDir, Date.parse("2027-01-02T09:40:00.000Z"), stats.peerStats);
    expect(statuses).toHaveLength(1);
    expect(statuses[0].estimatedCostUsd).toBe(1.25);
    expect(statuses[0].totalTokens).toBe(5000);

    // 2. 纯函数 buildLocalScopedView：即使 callTimeline 已截断，扣除混入快照的副机会话仍无损保留本机大账期 dailyTrend
    const embeddedSnap = {
      quotaWindow: { mode: "7d", windowStart: "2026-12-26T00:00:00.000Z", windowEnd: "2027-01-02T23:59:59.000Z" },
      totals: {
        conversationCount: 2, subagentCount: 0, callCount: 102,
        inputTokens: 10_500, cacheReadTokens: 90_000, outputTokens: 2_500, thinkingTokens: 500, responseTokens: 2_000,
        totalTokens: 103_000, localTotalTokens: 100_000, peerTotalTokens: 3_000,
        cacheHitRate: 0.8955, estimatedCostUsd: 51.5, cacheSavedUsd: 20, todayTotalTokens: 3_000, todayEstimatedCostUsd: 1.5,
      },
      byModel: [{ modelName: "Gemini 4 Neon", callCount: 102, inputTokens: 10_500, cacheReadTokens: 90_000, outputTokens: 2_500, thinkingTokens: 500, responseTokens: 2_000, totalTokens: 103_000, estimatedCostUsd: 51.5, cacheSavedUsd: 20 }],
      byWorkspace: [
        { workspaceName: "host-proj", conversationCount: 1, callCount: 100, inputTokens: 10_000, cacheReadTokens: 90_000, outputTokens: 2_000, totalTokens: 100_000, estimatedCostUsd: 50 },
        { workspaceName: "office-proj", conversationCount: 1, callCount: 2, inputTokens: 500, cacheReadTokens: 0, outputTokens: 500, totalTokens: 3_000, estimatedCostUsd: 1.5 },
      ],
      dailyTrend: [
        { bucketKey: "2026-12-28", label: "12-28", callCount: 100, inputTokens: 10_000, cacheReadTokens: 90_000, outputTokens: 2_000, thinkingTokens: 500, totalTokens: 100_000, estimatedCostUsd: 50, models: [{ modelName: "Gemini 4 Neon", callCount: 100, inputTokens: 10_000, cacheReadTokens: 90_000, outputTokens: 2_000, totalTokens: 100_000, estimatedCostUsd: 50 }] },
        { bucketKey: "2027-01-02", label: "01-02", callCount: 2, inputTokens: 500, cacheReadTokens: 0, outputTokens: 500, thinkingTokens: 0, totalTokens: 3_000, estimatedCostUsd: 1.5, models: [{ modelName: "Gemini 4 Neon", callCount: 2, inputTokens: 500, cacheReadTokens: 0, outputTokens: 500, totalTokens: 3_000, estimatedCostUsd: 1.5 }] },
      ],
      conversations: [
        { conversationId: "host-1", workspaceName: "host-proj", primaryModel: "Gemini 4 Neon", callCount: 100, inputTokens: 10_000, cacheReadTokens: 90_000, outputTokens: 2_000, thinkingTokens: 500, responseTokens: 1_500, totalTokens: 100_000, estimatedCostUsd: 50, cacheSavedUsd: 20, lastModifiedAt: "2026-12-28T10:00:00.000Z" },
        { conversationId: "peer-1", peerId: "office-mac", workspaceName: "office-proj", primaryModel: "Gemini 4 Neon", callCount: 2, inputTokens: 500, cacheReadTokens: 0, outputTokens: 500, thinkingTokens: 0, responseTokens: 500, totalTokens: 3_000, estimatedCostUsd: 1.5, cacheSavedUsd: 0, lastModifiedAt: "2027-01-02T08:00:00.000Z" },
      ],
      // 模拟 callTimeline 仅截留了最近 1 步（不含 12-28 的 100 步）
      callTimeline: [{ conversationId: "peer-1", timestamp: "2027-01-02T08:00:00.000Z", modelName: "Gemini 4 Neon", inputTokens: 500, cacheReadTokens: 0, outputTokens: 500, totalTokens: 3_000, estimatedCostUsd: 1.5 }],
      liveQuota: { "pool:gemini": { remainingPct: 60 } },
    };
    const localOnly = buildLocalScopedView(embeddedSnap, { peers: {} }, { nowMs: Date.parse("2027-01-02T09:50:00.000Z") });
    expect(localOnly.totals.totalTokens).toBe(100_000);
    expect(localOnly.totals.estimatedCostUsd).toBeCloseTo(50, 4);
    expect(localOnly.totals.localTotalTokens).toBeUndefined();
    expect(localOnly.liveQuota).toBeUndefined();
    expect(localOnly.conversations.map((c: { conversationId: string }) => c.conversationId)).toEqual(["host-1"]);
    // 12-28 的 100 步趋势完整无损保留，01-02 纯副机桶已扣除
    expect(localOnly.dailyTrend.map((d: { bucketKey: string; totalTokens: number }) => [d.bucketKey, d.totalTokens])).toEqual([
      ["2026-12-28", 100_000],
    ]);
    expect(computeHostDeviceSummary(embeddedSnap)).toEqual({ conversationCount: 1, totalTokens: 100_000, estimatedCostUsd: 50 });

    // 3. 真实启动 remote-board server.mjs 验证 ?peer=local、?peer=office-mac、hostDevice 与 peerStatuses 金额
    const distDir = path.join(dir, "dist");
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, "index.html"), "<!doctype html><title>MiTok</title><body></body>");
    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const child = spawn(process.execPath, [path.resolve("deploy/remote-board/server.mjs")], {
      env: {
        ...process.env,
        PORT: String(port),
        HOST: "127.0.0.1",
        VIEW_PASSWORD: "pass-local-test",
        PUSH_TOKEN: "push-local-test",
        DIST_DIR: distDir,
        SNAPSHOT_FILE: path.join(dir, "snapshot.json.gz"),
      },
      stdio: "ignore",
    });
    procs.push(child);
    await waitHealthz(baseUrl);

    const pushSnap = await fetch(`${baseUrl}/api/push`, {
      method: "POST",
      headers: { "X-Push-Token": "push-local-test", "Content-Type": "application/json", "Content-Encoding": "gzip" },
      body: zlib.gzipSync(JSON.stringify({
        mode: "full",
        schemaVersion: 2,
        revision: "rev-l1",
        syncedAt: "2027-01-02T09:50:00.000Z",
        sources: [{ id: "t3:antigravity", label: "antigravity", kind: "t3", accountKey: "acct-1" }],
        sourcesByFilter: {},
        resets: { all: { resets: [] } },
        calibrations: { all: { calibrations: {}, initialized: true } },
        health: { all: { dataDir: "", exists: true } },
        summaries: {
          "all|7d|pool:gemini": {
            health: { dataDir: "", exists: true, summaryDbAvailable: true, conversationDbCount: 1, transcriptCount: 1 },
            totals: {
              conversationCount: 1, subagentCount: 0, callCount: 5,
              inputTokens: 10_000, cacheReadTokens: 90_000, outputTokens: 2_000, thinkingTokens: 500, responseTokens: 1_500,
              totalTokens: 102_000, cacheHitRate: 0.9, avgLatencyMs: 500, avgTtftMs: 100, avgOutputTps: 40, avgStreamingTps: 45,
              estimatedCostUsd: 25, cacheSavedUsd: 10, todayTotalTokens: 102_000, todayEstimatedCostUsd: 25,
            },
            quotaWindow: { mode: "7d", label: "当前 7d", windowStart: "2026-12-27T00:00:00.000Z", windowEnd: "2027-01-03T00:00:00.000Z", hasWindow: true, isIdleReset: false, resetsInMs: 86_400_000, active5hTokens: 102_000, active5hResetsAt: "", active7dTokens: 102_000, active7dResetsAt: "2027-01-03T00:00:00.000Z", available7dCycles: [] },
            callTimeline: [],
            dailyTrend: [{ bucketKey: "2027-01-02", label: "01-02", callCount: 5, inputTokens: 10_000, cacheReadTokens: 90_000, outputTokens: 2_000, thinkingTokens: 500, totalTokens: 102_000, estimatedCostUsd: 25, models: [] }],
            byModel: [{ modelName: "Gemini 4 Neon", modelId: "gemini-4-neon", conversationCount: 1, callCount: 5, inputTokens: 10_000, cacheReadTokens: 90_000, outputTokens: 2_000, thinkingTokens: 500, responseTokens: 1_500, totalTokens: 102_000, cacheHitRate: 0.9, avgLatencyMs: 500, avgOutputTps: 40, avgStreamingTps: 45, estimatedCostUsd: 25, cacheSavedUsd: 10, shareOfTotalTokens: 1 }],
            byWorkspace: [],
            conversations: [{ conversationId: "host-conv", workspaceName: "demo", primaryModel: "Gemini 4 Neon", models: ["Gemini 4 Neon"], callCount: 5, inputTokens: 10_000, cacheReadTokens: 90_000, outputTokens: 2_000, thinkingTokens: 500, responseTokens: 1_500, totalTokens: 102_000, cacheHitRate: 0.9, estimatedCostUsd: 25, cacheSavedUsd: 10, lastModifiedAt: "2027-01-02T08:00:00.000Z" }],
            availableWorkspaces: ["demo"],
            availableModels: ["Gemini 4 Neon"],
            sources: [{ id: "t3:antigravity", label: "antigravity", kind: "t3", accountKey: "acct-1" }],
          },
        },
      })),
    });
    expect(pushSnap.status).toBe(200);

    const pushPeer = await fetch(`${baseUrl}/api/peer-ledger`, {
      method: "POST",
      headers: { "X-Push-Token": "push-local-test", "Content-Type": "application/json" },
      body: JSON.stringify({
        peerId: "peer-2",
        label: "微软",
        revision: "r-win",
        syncedAt: "2027-01-02T09:45:00.000Z",
        accounts: [{
          sourceId: "native",
          label: "微软",
          accountKey: "acct-1",
          conversations: [{
            conversationId: "win-conv",
            title: "Win Conv",
            primaryModel: "Gemini 4 Neon",
            lastModifiedAt: "2027-01-02T09:00:00.000Z",
            steps: [{ callIndex: 0, timestamp: "2027-01-02T09:00:00.000Z", modelName: "Gemini 4 Neon", inputTokens: 10_000, cacheReadTokens: 0, outputTokens: 500, totalTokens: 10_500, estimatedCostUsd: 3.2, latencyMs: 1000 }],
          }],
        }],
      }),
    });
    expect(pushPeer.status).toBe(200);

    const pushClaudeA = await fetch(`${baseUrl}/api/peer-ledger`, {
      method: "POST",
      headers: { "X-Push-Token": "push-local-test", "Content-Type": "application/json" },
      body: JSON.stringify({
        peerId: "claude-a",
        label: "Claude A",
        revision: "r-ca",
        syncedAt: "2027-01-02T09:46:00.000Z",
        accounts: [{
          sourceId: "claude:a",
          label: "Claude A",
          kind: "claude",
          claudeQuota: { host: "A", label: "A", sessionUsedPct: 12, sessionRemainingPct: 88, weekUsedPct: 2, weekRemainingPct: 98, updatedAt: "2027-01-02T09:46:00.000Z" },
          conversations: [{
            conversationId: "claude-a:s1",
            title: "CA",
            primaryModel: "Claude Opus 5.6",
            lastModifiedAt: "2027-01-02T09:00:00.000Z",
            steps: [{ callIndex: 0, timestamp: "2027-01-02T09:00:00.000Z", modelName: "Claude Opus 5.6", inputTokens: 1000, cacheReadTokens: 9000, outputTokens: 200, totalTokens: 10200, estimatedCostUsd: 8.72 }],
          }],
        }],
      }),
    });
    expect(pushClaudeA.status).toBe(200);

    const login = await fetch(`${baseUrl}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "pass-local-test" }),
    });
    const cookie = (login.headers.get("set-cookie") || "").split(";")[0];

    const rAll = await fetch(`${baseUrl}/api/summary?source=all&cycle=7d&model=pool%3Agemini`, { headers: { Cookie: cookie } });
    const allBody = (await rAll.json()) as DashboardSummaryPayload;
    expect(allBody.totals.totalTokens).toBe(112_500);
    expect(allBody.hostDevice).toEqual({ conversationCount: 1, totalTokens: 102_000, estimatedCostUsd: 25 });
    expect(allBody.peerStatuses?.[0].peerId).toBe("peer-2");
    expect(allBody.peerStatuses?.[0].estimatedCostUsd).toBeCloseTo(3.2, 4);
    expect(allBody.peerStatuses?.[0].totalTokens).toBe(10_500);

    const rLocal = await fetch(`${baseUrl}/api/summary?source=all&cycle=7d&model=pool%3Agemini&peer=local`, { headers: { Cookie: cookie } });
    const localBody = (await rLocal.json()) as DashboardSummaryPayload;
    expect(localBody.totals.totalTokens).toBe(102_000);
    expect(localBody.totals.estimatedCostUsd).toBeCloseTo(25, 4);
    expect(localBody.conversations.map((c) => c.conversationId)).toEqual(["host-conv"]);
    expect(localBody.hostDevice).toEqual({ conversationCount: 1, totalTokens: 102_000, estimatedCostUsd: 25 });
    expect(localBody.peerStatuses?.[0].peerId).toBe("peer-2");
    expect(localBody.peerStatuses?.[0].estimatedCostUsd).toBeCloseTo(3.2, 4);
    // 回归：单设备 ?peer=local 下仍保留独立 Claude 账号卡片，不因单机筛选丢失
    expect(localBody.sources?.some((s) => s.id === "claude:a")).toBe(true);
    expect(rLocal.headers.get("etag")).not.toBe(rAll.headers.get("etag"));

    // buildRemotePeerSyncStatuses unit sanity
    const statusesDirect = buildRemotePeerSyncStatuses(
      { peers: { "peer-2": { peerId: "peer-2", label: "微软", syncedAt: "2027-01-02T09:45:00.000Z", accounts: [{ sourceId: "native", conversations: [{ conversationId: "w1", totalTokens: 500, estimatedCostUsd: 0.25 }] }] } } },
      Date.parse("2027-01-02T09:50:00.000Z")
    );
    expect(statusesDirect[0].estimatedCostUsd).toBe(0.25);
    expect(statusesDirect[0].totalTokens).toBe(500);
  });
});
