/**
 * Input: vitest、node:child_process、node:fs、node:net、node:os、node:path、node:url、node:zlib、deploy/remote-board/familyStore.mjs、server/familyLocal.ts、server/supabaseFamily.ts、server/app.ts 与 scripts/family-budget-hook.mjs。
 * Output: 覆盖多人家庭车纯百分比平分总池、自动校准黑洞反推、重置前余量宽限期、远程看板成员令牌权限隔离与强制匿名、令牌轮换、车主停手下发、本地 PreInvocation 百分比提醒去重及通用 Supabase/PostgREST 云同步全链路回归单测。
 * Pos: 家庭拼车 / 共享配额池全链路自动化测试套件（tests/familyPool.test.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import zlib from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import { createTelemetryHttpServer } from "../server/app";
import { createLocalFamilyController } from "../server/familyLocal";
import {
  ARENA_ENTRIES_QUERY,
  buildArenaTabUrl,
  buildJoinCommandFromConfig, buildShortJoinCommand,
  computeArenaBoard,
  decodeConnectArenaHash,
  encodeConnectArenaUrl,
  parseArenaTabFromLocation,
  type ArenaRawEntry,
} from "../src/arena/arenaApi";
import type { DashboardSummaryPayload, TelemetryProvider } from "../src/types/telemetry";

const FAMILY_STORE_URL = pathToFileURL(path.resolve(process.cwd(), "deploy", "remote-board", "familyStore.mjs")).href;
const FAMILY_HOOK_URL = pathToFileURL(path.resolve(process.cwd(), "scripts", "family-budget-hook.mjs")).href;
const COMPACT_HOOK_URL = pathToFileURL(path.resolve(process.cwd(), "scripts", "compact-reminder-hook.mjs")).href;
const SERVER_SCRIPT = path.resolve(process.cwd(), "deploy", "remote-board", "server.mjs");

const tempDirs: string[] = [];
const childProcs: ChildProcess[] = [];

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

async function waitForHealth(baseUrl: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/healthz`);
      if (res.ok) return;
    } catch { /* retrying */ }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Remote server did not start in time: ${baseUrl}`);
}

afterAll(() => {
  for (const p of childProcs) {
    try { p.kill("SIGTERM"); } catch { /* ignore */ }
  }
  for (const d of tempDirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("Family pool pure-percentage splitting, calibrated hole detection, and grace window", () => {
  it("splits 7d official pool percentage automatically with zero manual USD cap, detects calibrated holes, and honors grace period", async () => {
    const mod = await import(FAMILY_STORE_URL);
    const nowMs = Date.parse("2026-12-07T10:00:00.000Z");
    const resetIso = new Date(nowMs + 48 * 3600_000).toISOString();
    const stepTs = new Date(nowMs - 2 * 3600_000).toISOString();

    const cfg = mod.normalizeFamilyConfig({
      enabled: true,
      rules: { poolName: "家庭拼车" },
      members: [
        { id: "owner", label: "车主", weight: 1, isOwner: true },
        { id: "alice", label: "Alice", weight: 1 },
        { id: "bob", label: "Bob", weight: 1 },
        { id: "carol", label: "Carol", weight: 1 },
      ],
    });
    expect(cfg.members).toHaveLength(4);
    expect(cfg.members.every((m: { token?: string }) => typeof m.token === "string" && m.token.startsWith("mtk_"))).toBe(true);
    // 场景 1：零手动配置 USD 上限，直接靠官方总池剩 60%（总池已用 40%）按全车实测比例自动折算每人已用总池 %
    const snapNoCal = {
      syncedAt: new Date(nowMs - 60_000).toISOString(),
      receivedAt: new Date(nowMs - 60_000).toISOString(),
      summaries: {
        "all|7d|": {
          liveQuota: { "pool:gemini": { remainingPct: 60, resetTime: resetIso, updatedAt: new Date(nowMs - 60_000).toISOString() } },
          quotaWindow: { windowStart: new Date(nowMs - 5 * 86_400_000).toISOString(), windowEnd: resetIso },
          conversations: [
            { conversationId: "c-owner", estimatedCostUsd: 20, totalTokens: 200_000, callCount: 2, inputTokens: 80_000, cacheReadTokens: 100_000, peakContextUsed: 120_000, lastModifiedAt: stepTs },
          ],
          callTimeline: [{ conversationId: "c-owner", timestamp: stepTs, estimatedCostUsd: 20, modelName: "Gemini 4" }],
        },
      },
    };
    const peerState = {
      peers: {
        "alice__mac": {
          peerId: "alice__mac",
          label: "Alice",
          syncedAt: new Date(nowMs - 300_000).toISOString(),
          receivedAt: new Date(nowMs - 300_000).toISOString(),
          accounts: [
            {
              sourceId: "native",
              conversations: [
                {
                  conversationId: "c-alice",
                  steps: [
                    { timestamp: stepTs, modelName: "Gemini 4", inputTokens: 120_000, cacheReadTokens: 320_000, outputTokens: 20_000, totalTokens: 460_000, estimatedCostUsd: 60 },
                  ],
                },
              ],
            },
          ],
        },
      },
    };

    const dash = mod.computeFamilyDashboard({ config: cfg, snap: snapNoCal, peerState, cycle: "7d", model: "", canManage: false, nowMs });
    expect(dash.configured).toBe(true);
    expect(dash.config.members.every((m: { token?: string; hasToken?: boolean }) => m.token === undefined && m.hasToken === true)).toBe(true);
    // 总池已用 40%：Alice 占全车 60/80 = 75% → 已用总池 30% / 应得 25% = 120% (over)；车主占 25% → 已用总池 10% / 25% = 40% (ok)
    const alice = dash.members.find((m: { id: string }) => m.id === "alice");
    const owner = dash.members.find((m: { id: string }) => m.id === "owner");
    expect(alice.baseSharePct).toBe(25);
    expect(alice.usedPoolPct).toBe(30);
    expect(alice.usedPctOfFairShare).toBe(120);
    expect(alice.status).toBe("over");
    expect(alice.highContextCalls).toBe(1);
    expect(owner.usedPoolPct).toBe(10);
    expect(owner.status).toBe("ok");
    // 场景 2：主看板已有校准满额（50% 剩 = $100 → 满额 $200），官方剩 40%（掉血 $120）而全员仅报 $80 → 自动检出 $40 (33.3%) 黑洞
    const snapCal = {
      ...snapNoCal,
      calibrations: { all: { calibrations: { "pool:gemini|w1": { remainingPct: 50, calibratedCostUsd: 100, calibratedTokens: 1_000_000, calibratedAt: new Date(nowMs - 3600_000).toISOString() } } } },
      summaries: {
        "all|7d|": {
          ...snapNoCal.summaries["all|7d|"],
          liveQuota: { "pool:gemini": { remainingPct: 40, resetTime: resetIso, updatedAt: new Date(nowMs - 60_000).toISOString() } },
        },
      },
    };
    const calDash = mod.computeFamilyDashboard({ config: cfg, snap: snapCal, peerState, cycle: "7d", model: "", canManage: false, nowMs });
    expect(calDash.pool.impliedPoolUsedUsd).toBe(120);
    expect(calDash.pool.unattributedCostUsd).toBe(40);
    expect(calDash.pool.unattributedPct).toBeCloseTo(33.3, 1);
    // 场景 3：距重置 10h 且总池剩 45% → 触发重置前宽限期，Alice 转为 grace
    const graceResetIso = new Date(nowMs + 10 * 3600_000).toISOString();
    const graceSnap = structuredClone(snapNoCal);
    graceSnap.summaries["all|7d|"].liveQuota["pool:gemini"] = { remainingPct: 45, resetTime: graceResetIso, updatedAt: new Date(nowMs - 60_000).toISOString() };
    const graceDash = mod.computeFamilyDashboard({ config: cfg, snap: graceSnap, peerState, cycle: "7d", model: "", canManage: false, nowMs });
    expect(graceDash.pool.graceActive).toBe(true);
    expect(graceDash.members.find((m: { id: string }) => m.id === "alice").status).toBe("grace");
  });
});

describe("deploy/remote-board/server.mjs family token isolation and owner controls", () => {
  it("enforces admin unlock, member token isolation, forced anonymization, pause action, and token rotation", async () => {
    const tmp = mkTmp("mitok-family-remote-");
    const distDir = path.join(tmp, "dist");
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, "index.html"), "<!doctype html><html><head><title>MiTok</title></head><body>ok</body></html>");

    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const proc = spawn(process.execPath, [SERVER_SCRIPT], {
      env: {
        ...process.env,
        PORT: String(port),
        HOST: "127.0.0.1",
        VIEW_PASSWORD: "view-secret",
        PUSH_TOKEN: "owner-push-token",
        ADMIN_PASSWORD: "owner-admin-secret",
        COOKIE_SECRET: "cookie-sec-123",
        DIST_DIR: distDir,
        SNAPSHOT_FILE: path.join(tmp, "data", "snapshot-full.json.gz"),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    childProcs.push(proc);

    await waitForHealth(baseUrl);

    const loginRes = await fetch(`${baseUrl}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "view-secret" }),
    });
    expect(loginRes.status).toBe(200);
    const viewCookie = (loginRes.headers.get("set-cookie") || "").split(";")[0];
    // 普通访客不能修改配置
    const forbiddenPut = await fetch(`${baseUrl}/api/family/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: viewCookie },
      body: JSON.stringify({ enabled: true, members: [{ id: "m1", label: "A", weight: 1 }] }),
    });
    expect(forbiddenPut.status).toBe(403);
    // 车主解锁并保存 2 人均分（每人 50%）
    const unlockRes = await fetch(`${baseUrl}/api/family/unlock`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: viewCookie },
      body: JSON.stringify({ password: "owner-admin-secret" }),
    });
    expect(unlockRes.status).toBe(200);
    const adminCookie = `${viewCookie}; ${(unlockRes.headers.get("set-cookie") || "").split(";")[0]}`;
    const saveRes = await fetch(`${baseUrl}/api/family/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: adminCookie },
      body: JSON.stringify({
        enabled: true,
        rules: { poolName: "家庭拼车" },
        members: [
          { id: "owner", label: "车主", weight: 1, isOwner: true },
          { id: "member-b", label: "乘客B", weight: 1 },
        ],
      }),
    });
    expect(saveRes.status).toBe(200);
    const savedDash = await saveRes.json();
    const memberB = savedDash.config.members.find((m: { id: string }) => m.id === "member-b");
    expect(memberB?.token).toMatch(/^mtk_/);
    // 普通只读访客不暴露任何成员 Token
    const readonlyDash = await fetch(`${baseUrl}/api/family`, { headers: { Cookie: viewCookie } }).then((r) => r.json());
    expect(readonlyDash.canManage).toBe(false);
    expect(readonlyDash.config.members.every((m: { token?: string }) => m.token === undefined)).toBe(true);
    // 成员 B 尝试读取或删除他人数据被 403 拦截
    expect((await fetch(`${baseUrl}/api/peer-ledger`, { headers: { "X-Push-Token": memberB.token } })).status).toBe(403);
    expect((await fetch(`${baseUrl}/api/peer-ledger/owner__mac`, { method: "DELETE", headers: { "X-Push-Token": memberB.token } })).status).toBe(403);
    // 成员 B 上报含敏感字段与官方总池剩 40% 的账本 → 强制脱敏并按总池已用 60% / 份额 50% 判为 over
    const nowIso = new Date().toISOString();
    const rawMemberLedger = {
      mode: "full",
      schemaVersion: 1,
      peerId: "macbook",
      label: "私人电脑",
      revision: "rev1",
      syncedAt: nowIso,
      accounts: [
        {
          sourceId: "native",
          label: "B账号",
          liveQuota: { "pool:gemini": { remainingPct: 40, resetTime: new Date(Date.now() + 72 * 3600_000).toISOString(), updatedAt: nowIso } },
          conversations: [
            {
              conversationId: "conv-b-1",
              title: "机密商业计划",
              firstPromptPreview: "绝密提示词正文",
              workspacePath: "/Users/secret/project",
              workspaceName: "secret-repo",
              lastModifiedAt: nowIso,
              steps: [
                { timestamp: nowIso, modelName: "Gemini 4", inputTokens: 100_000, cacheReadTokens: 100_000, outputTokens: 10_000, totalTokens: 210_000, estimatedCostUsd: 52, toolNames: ["secret_tool"] },
              ],
            },
          ],
        },
      ],
    };
    const postRes = await fetch(`${baseUrl}/api/peer-ledger`, {
      method: "POST",
      headers: { "X-Push-Token": memberB.token, "Content-Type": "application/json", "Content-Encoding": "gzip" },
      body: zlib.gzipSync(JSON.stringify(rawMemberLedger)),
    });
    expect(postRes.status).toBe(200);
    const postJson = await postRes.json();
    expect(postJson.memberId).toBe("member-b");
    expect(postJson.peerId).toBe("member-b__macbook");
    expect(postJson.familyBudget.usedPoolPct).toBe(60);
    expect(postJson.familyBudget.fairSharePct).toBe(50);
    expect(postJson.familyBudget.usedPctOfShare).toBe(120);
    expect(postJson.familyBudget.status).toBe("over");
    const storedPeers = await fetch(`${baseUrl}/api/peer-ledger`, { headers: { "X-Push-Token": "owner-push-token" } }).then((r) => r.json());
    const storedConv = storedPeers.peers["member-b__macbook"].accounts[0].conversations[0];
    expect(storedConv.firstPromptPreview).toBe("");
    expect(storedConv.workspacePath).toBe("");
    expect(storedConv.title).not.toContain("机密");
    expect(storedConv.steps[0].toolNames).toEqual([]);
    // 车主标记停手并验证心跳拉回
    const actRes = await fetch(`${baseUrl}/api/family/members/member-b/action`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: adminCookie },
      body: JSON.stringify({ action: "pause" }),
    });
    expect(actRes.status).toBe(200);
    const myBudget = await fetch(`${baseUrl}/api/family/my-budget`, { headers: { "X-Push-Token": memberB.token } }).then((r) => r.json());
    expect(myBudget.familyBudget.status).toBe("paused");
    // 重置令牌后旧令牌立即失效
    expect((await fetch(`${baseUrl}/api/family/members/member-b/rotate-token`, { method: "POST", headers: { Cookie: adminCookie } })).status).toBe(200);
    expect((await fetch(`${baseUrl}/api/family/my-budget`, { headers: { "X-Push-Token": memberB.token } })).status).toBe(401);
  });
});

describe("Local family controller + local Hook percentage reminders", () => {
  it("computes percentage split locally, writes budget snapshot, and deduplicates PreInvocation reminders", async () => {
    const tmp = mkTmp("mitok-family-local-");
    const stateRoot = path.join(tmp, "state");
    const configDir = path.join(tmp, "cfg");
    const nowIso = new Date().toISOString();

    const mockSummary: DashboardSummaryPayload = {
      health: { dataDir: tmp, exists: true, summaryDbAvailable: true, conversationDbCount: 1, transcriptCount: 1, sqliteReadMode: "wal-readonly", scanDurationMs: 1, scannedAt: nowIso, warnings: [] },
      totals: { conversationCount: 1, subagentCount: 0, callCount: 4, inputTokens: 100_000, cacheReadTokens: 200_000, outputTokens: 20_000, thinkingTokens: 0, responseTokens: 20_000, totalTokens: 320_000, cacheHitRate: 0.66, avgLatencyMs: 1000, avgTtftMs: 200, avgOutputTps: 20, avgStreamingTps: 25, estimatedCostUsd: 45, cacheSavedUsd: 5, todayTotalTokens: 320_000, todayEstimatedCostUsd: 45 },
      liveQuota: { "pool:gemini": { remainingPct: 55, resetTime: new Date(Date.now() + 72 * 3600_000).toISOString(), updatedAt: nowIso } },
      callTimeline: [{ seq: 1, conversationId: "c1", conversationTitle: "T", callIndex: 0, timestamp: nowIso, modelName: "Gemini 4", inputTokens: 100_000, cacheReadTokens: 200_000, outputTokens: 20_000, totalTokens: 320_000, cumulativeTokens: 320_000, modelCumulativeTokens: 320_000, latencyMs: 1000, ttftMs: 200, outputTps: 20, estimatedCostUsd: 45 }],
      dailyTrend: [],
      byModel: [],
      byWorkspace: [],
      conversations: [{ conversationId: "c1", title: "T", firstPromptPreview: "", workspaceUri: "", workspaceName: "proj", workspacePath: "", parentConversationId: "", nestingDepth: 0, agentName: "", archived: false, status: "done", createdAt: nowIso, lastModifiedAt: nowIso, models: ["Gemini 4"], primaryModel: "Gemini 4", callCount: 4, stepCount: 4, inputTokens: 100_000, cacheReadTokens: 200_000, outputTokens: 20_000, thinkingTokens: 0, responseTokens: 20_000, totalTokens: 320_000, cacheHitRate: 0.66, peakContextUsed: 200_000, contextLimit: 512_000, totalLatencyMs: 1000, estimatedCostUsd: 45, cacheSavedUsd: 5, subagentCount: 0 }],
      availableWorkspaces: [],
      availableModels: [],
    };
    const mockProvider: TelemetryProvider = {
      getSummary: (opts) => {
        if (opts?.source === "native") {
          return { ...mockSummary, totals: { ...mockSummary.totals, estimatedCostUsd: 12, todayEstimatedCostUsd: 5, totalTokens: 90_000, callCount: 3, cacheHitRate: 0.9 }, conversations: [{ ...mockSummary.conversations[0], conversationId: "c-native", peakContextUsed: 500_000 }] };
        }
        // 本用例全部为 Gemini 消耗，Claude 池为空
        if (opts?.model === "pool:claude") return { ...mockSummary, totals: { ...mockSummary.totals, totalTokens: 0, callCount: 0, estimatedCostUsd: 0 }, byModel: [] };
        return mockSummary;
      },
      getConversationDetail: () => null,
      getHealth: () => mockSummary.health,
    };

    const fc = createLocalFamilyController(mockProvider, { stateRootDir: stateRoot, configDir });
    const srv = createTelemetryHttpServer(mockProvider, { familyController: fc });
    const port = await getFreePort();
    await new Promise<void>((resolve) => srv.listen(port, "127.0.0.1", () => resolve()));

    try {
      // 2 人均分（每人 50%），当前官方总池剩 55%（已用 45% 全归车主 → 45% / 50% = 90% → warn）
      const putRes = await fetch(`http://127.0.0.1:${port}/api/family/config`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled: true,
          rules: { poolName: "家庭拼车" },
          members: [
            { id: "owner", label: "车主", weight: 1, isOwner: true },
            { id: "m-2", label: "成员 2", weight: 1 },
          ],
        }),
      });
      expect(putRes.status).toBe(200);
      const dash = await putRes.json();
      expect(dash.configured).toBe(true);
      const ownerRow = dash.members.find((m: { id: string }) => m.id === "owner");
      expect(ownerRow.usedPoolPct).toBe(45);
      expect(ownerRow.usedPctOfFairShare).toBe(90);
      expect(ownerRow.status).toBe("warn");

      const budgetPath = path.join(configDir, "family-budget.json");
      const hookStatePath = path.join(stateRoot, "family-hook-state.json");
      expect(fs.existsSync(budgetPath)).toBe(true);

      const compactHook = await import(COMPACT_HOOK_URL);
      const familyHook = await import(FAMILY_HOOK_URL);
      const res1 = compactHook.handlePreInvocation({}, { budgetPath, statePath: hookStatePath });
      expect(res1.injectSteps?.[0]?.systemMessage?.systemMessage).toContain("45% / 个人份额 50%");
      expect(res1.terminationBehavior).toBe("");
      expect(compactHook.handlePreInvocation({}, { budgetPath, statePath: hookStatePath })).toEqual({});

      familyHook.writeFamilyBudgetSnapshot({
        ...JSON.parse(fs.readFileSync(budgetPath, "utf8")),
        ownerAction: "pause",
        status: "paused",
        updatedAt: new Date().toISOString(),
      }, budgetPath);
      const resPause = compactHook.handlePreInvocation({}, { budgetPath, statePath: hookStatePath });
      expect(resPause.injectSteps?.[0]?.systemMessage?.systemMessage).toContain("暂停提醒");
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});

describe("Generic Supabase/PostgREST family cloud sync bridge", () => {
  it("supports config, OAuth session exchange, group creation, unfilled-seat share math, anonymized upsert, pause action, and logout cleanup", async () => {
    const tmp = mkTmp("mitok-family-supabase-");
    const stateRoot = path.join(tmp, "state");
    const configDir = path.join(tmp, "cfg");
    const nowIso = new Date().toISOString();

    const mockSummary: DashboardSummaryPayload = {
      health: { dataDir: tmp, exists: true, summaryDbAvailable: true, conversationDbCount: 1, transcriptCount: 1, sqliteReadMode: "wal-readonly", scanDurationMs: 1, scannedAt: nowIso, warnings: [] },
      totals: { conversationCount: 1, subagentCount: 0, callCount: 5, inputTokens: 80_000, cacheReadTokens: 120_000, outputTokens: 10_000, thinkingTokens: 0, responseTokens: 10_000, totalTokens: 210_000, cacheHitRate: 0.6, avgLatencyMs: 900, avgTtftMs: 180, avgOutputTps: 22, avgStreamingTps: 25, estimatedCostUsd: 30, cacheSavedUsd: 4, todayTotalTokens: 210_000, todayEstimatedCostUsd: 30 },
      liveQuota: { "pool:gemini": { remainingPct: 60, resetTime: new Date(Date.now() + 72 * 3600_000).toISOString(), updatedAt: nowIso } },
      callTimeline: [],
      dailyTrend: [],
      byModel: [],
      byWorkspace: [],
      conversations: [{ conversationId: "c1", title: "Secret Plan", firstPromptPreview: "Top secret", workspaceUri: "", workspaceName: "secret-repo", workspacePath: "/private/secret", parentConversationId: "", nestingDepth: 0, agentName: "", archived: false, status: "done", createdAt: nowIso, lastModifiedAt: nowIso, models: ["Gemini 4"], primaryModel: "Gemini 4", callCount: 5, stepCount: 5, inputTokens: 80_000, cacheReadTokens: 120_000, outputTokens: 10_000, thinkingTokens: 0, responseTokens: 10_000, totalTokens: 210_000, cacheHitRate: 0.6, peakContextUsed: 450_000, contextLimit: 512_000, totalLatencyMs: 900, estimatedCostUsd: 30, cacheSavedUsd: 4, subagentCount: 0 }],
      availableWorkspaces: [],
      availableModels: [],
    };
    const mockProvider: TelemetryProvider = {
      getSummary: (opts) => {
        if (opts?.source === "native") {
          return { ...mockSummary, totals: { ...mockSummary.totals, estimatedCostUsd: 12, todayEstimatedCostUsd: 5, totalTokens: 90_000, callCount: 3, cacheHitRate: 0.9 }, conversations: [{ ...mockSummary.conversations[0], conversationId: "c-native", peakContextUsed: 500_000 }] };
        }
        // 本用例全部为 Gemini 消耗，Claude 池为空
        if (opts?.model === "pool:claude") return { ...mockSummary, totals: { ...mockSummary.totals, totalTokens: 0, callCount: 0, estimatedCostUsd: 0 }, byModel: [] };
        return mockSummary;
      },
      getConversationDetail: () => null,
      getHealth: () => mockSummary.health,
    };

    // 内存模拟标准 Supabase GoTrue + PostgREST 端点
    const groups: Array<{ id: string; name: string; invite_code: string; seat_count: number; owner_uid: string; owner_label: string; created_at: string }> = [];
    const members: Array<{ group_id: string; user_uid: string; display_name: string; role: "owner" | "member"; weight: number; action: string; joined_at: string }> = [];
    const usageRows: Array<Record<string, unknown>> = [];
    const upsertedBodies: Array<Record<string, unknown>> = [];
    const arenaBodies: Array<Record<string, unknown>> = [];
    let arenaDeleted = false;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      const method = (init?.method || "GET").toUpperCase();
      const body = typeof init?.body === "string" && init.body ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      const jsonRes = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

      if (url.pathname === "/auth/v1/user") {
        return jsonRes({ id: "uid-owner", email: "owner@example.com", user_metadata: { name: "车主甲" } });
      }
      if (url.pathname === "/rest/v1/rpc/mitok_create_family_group" && method === "POST") {
        const g = {
          id: "grp-1",
          name: String(body.p_name || "家庭拼车"),
          invite_code: "ABCD1234",
          seat_count: Number(body.p_seat_count) || 5,
          owner_uid: "uid-owner",
          owner_label: String(body.p_owner_name || "车主"),
          created_at: nowIso,
        };
        groups.push(g);
        members.push(
          { group_id: g.id, user_uid: "uid-owner", display_name: g.owner_label, role: "owner", weight: 1, action: "normal", joined_at: nowIso },
          { group_id: g.id, user_uid: "uid-bob", display_name: "Bob", role: "member", weight: 1, action: "normal", joined_at: nowIso }
        );
        usageRows.push({
          group_id: g.id, user_uid: "uid-bob", device_id: "bob-mac", cycle_key: "7d", pool_key: "all",
          cost_usd: 10, today_cost_usd: 10, total_tokens: 100_000, call_count: 2, cache_hit_rate: 0.5,
          high_context_calls: 0, official_remaining_pct: 60, official_reset_time: null, synced_at: nowIso,
        });
        return jsonRes(g);
      }
      if (url.pathname === "/rest/v1/rpc/mitok_rotate_invite_code" && method === "POST") {
        groups[0].invite_code = "ZZZZ9999";
        return jsonRes("ZZZZ9999");
      }
      if (url.pathname === "/rest/v1/mitok_family_groups" && method === "GET") {
        return jsonRes(groups);
      }
      if (url.pathname === "/rest/v1/mitok_family_members" && method === "GET") {
        return jsonRes(members);
      }
      if (url.pathname === "/rest/v1/mitok_family_members" && method === "PATCH") {
        const target = url.searchParams.get("user_uid")?.replace(/^eq\./, "");
        const row = members.find((m) => m.user_uid === target);
        if (row && typeof body.action === "string") row.action = body.action;
        return new Response(null, { status: 204 });
      }
      if (url.pathname === "/rest/v1/mitok_family_usage" && method === "POST") {
        upsertedBodies.push(body);
        const idx = usageRows.findIndex((u) => u.user_uid === body.user_uid && u.device_id === body.device_id);
        if (idx >= 0) usageRows[idx] = body;
        else usageRows.push(body);
        return new Response("", { status: 201 });
      }
      if (url.pathname === "/rest/v1/mitok_family_usage" && method === "GET") {
        return jsonRes(usageRows);
      }
      if (url.pathname === "/rest/v1/mitok_arena_entries" && method === "POST") {
        arenaBodies.push(body);
        return new Response(null, { status: 201 });
      }
      if (url.pathname === "/rest/v1/mitok_arena_entries" && method === "DELETE") {
        arenaDeleted = true;
        return new Response(null, { status: 204 });
      }
      return jsonRes({ message: `Unexpected ${method} ${url.pathname}` }, 404);
    };

    const fc = createLocalFamilyController(mockProvider, { stateRootDir: stateRoot, configDir, fetchImpl: mockFetch });
    const srv = createTelemetryHttpServer(mockProvider, { familyController: fc });
    const port = await getFreePort();
    await new Promise<void>((resolve) => srv.listen(port, "127.0.0.1", () => resolve()));
    const base = `http://127.0.0.1:${port}`;

    try {
      // 1. 绑定通用 Supabase 地址与 Anon Key
      const cfgRes = await fetch(`${base}/api/family/cloud/config`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url: "https://demo.supabase.co",
          anonKey: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.demo-anon-key",
          authProvider: "github",
          providerLabel: "GitHub",
        }),
      });
      expect(cfgRes.status).toBe(200);

      // 2. 交换 OAuth Token 会话
      const sessRes = await fetch(`${base}/api/family/cloud/session`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accessToken: "fake-jwt-token", refreshToken: "fake-refresh" }),
      });
      expect(sessRes.status).toBe(200);
      const sessJson = await sessRes.json();
      expect(sessJson.cloud.loggedIn).toBe(true);
      expect(sessJson.cloud.userLabel).toBe("车主甲");

      // 3. 创建 5 人家庭车：虽仅 2 人入组，每人份额仍按 5 席位平分为 20%（不被误算成 50%）
      const createRes = await fetch(`${base}/api/family/cloud/groups`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ seatCount: 5, name: "5人家庭车" }),
      });
      expect(createRes.status).toBe(200);
      const dash = await createRes.json();
      expect(dash.cloud.inviteCode).toBe("ABCD1234");
      expect(dash.pool.memberCount).toBe(5);
      expect(dash.pool.activeMemberCount).toBe(2);
      const owner = dash.members.find((m: { id: string }) => m.id === "uid-owner");
      // 总池已用 40%，车主占全车 30/(30+10)=75% → 已用总池 30% / 应得 20% = 150% (over)
      expect(owner.effectiveSharePct).toBe(20);
      expect(owner.usedPoolPct).toBe(30);
      expect(owner.usedPctOfFairShare).toBe(150);
      expect(owner.status).toBe("over");

      // 验证匿名上报载荷绝不包含对话标题/提示词/目录路径
      const lastUpsertBody = upsertedBodies.at(-1);
      expect(lastUpsertBody).toBeTruthy();
      expect(JSON.stringify(lastUpsertBody)).not.toContain("Secret Plan");
      expect(JSON.stringify(lastUpsertBody)).not.toContain("/private/secret");
      expect(lastUpsertBody?.high_context_calls).toBe(1);

      // 4. 换邀请码 + 车主暂停成员 Bob
      const rotDash = await fetch(`${base}/api/family/cloud/rotate-invite`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }).then((r) => r.json());
      expect(rotDash.cloud.inviteCode).toBe("ZZZZ9999");

      const pauseDash = await fetch(`${base}/api/family/cloud/members/uid-bob/action`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "pause" }) }).then((r) => r.json());
      expect(pauseDash.members.find((m: { id: string }) => m.id === "uid-bob").status).toBe("paused");

      // 4.5. 校验家庭车单选/多选绑定账号（/source）与手动上报余量推演满额（/calibrate）：多选汇总上报、榜单保持 all
      const srcRes = await fetch(`${base}/api/family/cloud/source`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sourceId: "t3:family" }) }).then((r) => r.json());
      expect(srcRes.cloud.familySourceId).toBe("t3:family");
      expect(srcRes.cloud.familySourceIds).toEqual(["t3:family"]);
      const multiRes = await fetch(`${base}/api/family/cloud/source`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sourceIds: ["t3:family", "native"] }) }).then((r) => r.json());
      expect(multiRes.cloud.familySourceIds).toEqual(["t3:family", "native"]);
      const multiUpsert = upsertedBodies.at(-1);
      expect(multiUpsert?.cost_usd).toBe(42);
      expect(multiUpsert?.total_tokens).toBe(300_000);
      expect(multiUpsert?.high_context_calls).toBe(2);
      const calRes = await fetch(`${base}/api/family/cloud/calibrate`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ remainingPct: 40 }) }).then((r) => r.json());
      expect(calRes.pool.officialRemainingPct).toBe(40);
      expect(calRes.pool.estimatedPoolCapUsd).toBeGreaterThan(0);

      // 5. 自愿开启榜单竞技台（默认花名模式，无需显式传 anonymous），校验仅传聚合总值含缓存率与 TPS；关闭即删库下榜
      const arenaOn = await fetch(`${base}/api/family/cloud/arena`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ optIn: true, alias: "幽灵码农" }) });
      expect(arenaOn.status).toBe(200);
      const lastArena = arenaBodies.at(-1);
      expect(lastArena?.display_name).toBe("幽灵码农");
      expect(lastArena?.is_anonymous).toBe(true);
      expect(lastArena?.week_tokens).toBe(210_000);
      expect(lastArena?.week_cache_hit_rate).toBe(0.6);
      expect(lastArena?.week_avg_tps).toBe(22);
      expect(JSON.stringify(lastArena)).not.toContain("Secret Plan");

      // 数据无变化时首页再次拉取 /api/family 不重复上报（零空闲写入）
      const arenaCountBefore = arenaBodies.length;
      await fetch(`${base}/api/family`);
      expect(arenaBodies.length).toBe(arenaCountBefore);

      await fetch(`${base}/api/family/cloud/arena`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ optIn: false }) });
      expect(arenaDeleted).toBe(true);

      // 6. 本地 Hook 快照已写入，退出登录后自动清理云端预算快照
      const budgetPath = path.join(configDir, "family-budget.json");
      expect(fs.existsSync(budgetPath)).toBe(true);
      expect(JSON.parse(fs.readFileSync(budgetPath, "utf8")).source).toBe("supabase-cloud");

      await fetch(`${base}/api/family/cloud/logout`, { method: "POST" });
      expect(fs.existsSync(budgetPath)).toBe(false);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it("computes Arena leaderboard rankings, stale today filtering, and benchmark averages", () => {
    const entries: ArenaRawEntry[] = [
      {
        user_uid: "u1", display_name: "高产侠", is_anonymous: false, opted_in: true,
        today_date: "2026-12-07", today_tokens: 500_000, today_cost_usd: 12,
        week_tokens: 2_000_000, week_cost_usd: 40, week_call_count: 50, week_cache_hit_rate: 0.9, week_avg_tps: 80,
        lifetime_tokens: 9_000_000, lifetime_cache_hit_rate: 0.88, lifetime_avg_tps: 75,
        week_models: [{ m: "Gemini 4 Neon", t: 1_800_000, c: 38, n: 45, h: 0.92, tps: 76 }, { m: "Orchestrator", t: 500_000, c: 9, n: 10, h: 0.9, tps: 50 }, { m: "Gemini 3 Flash", t: 200_000, c: 2, n: 5, h: 0.72, tps: 150 }],
        synced_at: "2026-12-07T10:00:00Z",
      },
      {
        user_uid: "u2", display_name: "匿名极客 #B2", is_anonymous: true, opted_in: true,
        today_date: "2026-12-06", today_tokens: 9_999_999, today_cost_usd: 99, // 昨日陈旧数据：今日榜应归 0
        week_tokens: 1_000_000, week_cost_usd: 20, week_call_count: 25, week_cache_hit_rate: 0.7, week_avg_tps: 40,
        lifetime_tokens: 12_000_000, lifetime_cache_hit_rate: 0.72, lifetime_avg_tps: 45,
        week_models: [{ m: "Gemini 4 Neon", t: 600_000, c: 15, n: 15, h: 0.8, tps: 52 }, { m: "Claude Sonnet 4.6", t: 400_000, c: 5, n: 10, h: 0.55, tps: 30 }],
        synced_at: "2026-12-06T10:00:00Z",
      },
    ];
    const weekBoard = computeArenaBoard(entries, "7d", "tokens", "u2", "2026-12-07");
    expect(weekBoard.rows[0].userUid).toBe("u1");
    expect(weekBoard.rows[0].primaryModel).toBe("Gemini 4 Neon");
    expect(weekBoard.availableModels.some((m) => m.modelName === "Orchestrator")).toBe(false);
    expect(weekBoard.rows[0].primaryModelShare).toBeCloseTo(0.9, 3);
    expect(weekBoard.selfRow?.rank).toBe(2);
    // 全员均值按消耗量（Token）加权：(0.9*2M+0.7*1M)/3M=0.8333，TPS=(80*2M+40*1M)/3M=66.7；中位数按人头为 0.8 与 60
    expect(weekBoard.benchmarks.avgCacheHitRate).toBeCloseTo(2.5 / 3, 4);
    expect(weekBoard.benchmarks.medianCacheHitRate).toBeCloseTo(0.8, 4);
    expect(weekBoard.benchmarks.avgTps).toBe(66.7);
    expect(weekBoard.benchmarks.medianTps).toBe(60);
    // 筛选单个模型（Gemini 4 Neon）：按该模型用量重算排名、按量加权均值与中位数
    const neonBoard = computeArenaBoard(entries, "7d", "tokens", "u2", "2026-12-07", "Gemini 4 Neon");
    expect(neonBoard.rows).toHaveLength(2);
    expect(neonBoard.benchmarks.totalTokens).toBe(2_400_000);
    expect(neonBoard.benchmarks.avgCacheHitRate).toBeCloseTo((0.92 * 1.8 + 0.8 * 0.6) / 2.4, 4);
    expect(neonBoard.benchmarks.medianTps).toBe(64);
    expect(neonBoard.benchmarks.avgTps).toBe(70);
    // 奇数样本含极端高值时，中位数抗离群拉偏
    const skewedBoard = computeArenaBoard([
      ...entries, { ...entries[0], user_uid: "u3", week_tokens: 100_000, week_cache_hit_rate: 0.96, week_avg_tps: 300 },
    ], "7d", "tokens", "u1", "2026-12-07");
    expect(skewedBoard.benchmarks.medianCacheHitRate).toBeCloseTo(0.9, 4);
    expect(skewedBoard.benchmarks.medianTps).toBe(80);
    const todayBoard = computeArenaBoard(entries, "today", "tokens", "u1", "2026-12-07");
    expect([todayBoard.rows[0].userUid, todayBoard.rows[1].tokens, todayBoard.benchmarks.activeParticipants]).toEqual(["u1", 0, 1]);
    expect(computeArenaBoard(entries, "all", "tokens", "u2", "2026-12-07").rows[0].userUid).toBe("u2");
    // 校验 URL ?tab=family|arena 与深链构造（兼容 #family 并忽略 OAuth #access_token）
    expect([parseArenaTabFromLocation("?tab=family", ""), parseArenaTabFromLocation("?tab=arena", "#family"), parseArenaTabFromLocation("", "#family"), parseArenaTabFromLocation("", "#access_token=abc&token_type=bearer")]).toEqual(["family", "arena", "family", "arena"]);
    expect(buildArenaTabUrl("https://example.com/web/", "family")).toBe("https://example.com/web/?tab=family");
    expect(buildArenaTabUrl("https://example.com/web/?tab=family", "arena")).toBe("https://example.com/web/?tab=arena");
    // 校验本机一键直连编码/解码（含中文 label、非安全 URL 拦截）与公开版 1 行命令生成
    const demoCfg = { url: "https://demo.supabase.co", anonKey: "eyJhbGciOiJIUzI1NiJ9.public-anon-key-value", authProvider: "sso", providerLabel: "企业 SSO" };
    const decoded = decodeConnectArenaHash(new URL(encodeConnectArenaUrl({ ...demoCfg, arenaUrl: "https://arena.example.com/web/" })).hash);
    expect([decoded?.url, decoded?.providerLabel, decodeConnectArenaHash("#connect_arena=invalid")]).toEqual(["https://demo.supabase.co", "企业 SSO", null]);
    const joinCmd = buildJoinCommandFromConfig(demoCfg, "https://arena.example.com/web/", "https://mirror.example.com/mitok.git");
    expect(joinCmd).toContain("https://github.com/ledondev520/hajimi_tok.git");
    expect(joinCmd).toContain("scripts/join-arena.mjs --bootstrap --join");
    expect(joinCmd).toContain("https://mirror.example.com/mitok.git");
    expect(buildShortJoinCommand("https://arena.example.com/web/")).toBe(buildShortJoinCommand("https://arena.example.com/web"));
    expect(ARENA_ENTRIES_QUERY).toContain("opted_in");
    expect(ARENA_ENTRIES_QUERY).toContain("limit=200");
    // 校验 schema.sql 防恶意刷榜硬护栏（表级 CHECK、JSONB 校验、黑名单 RLS/RPC 与 devices 回收直写）
    const schemaSql = fs.readFileSync(path.resolve("deploy/supabase-family/schema.sql"), "utf8");
    for (const token of ["mitok_arena_bans", "mitok_platform_admins", "mitok_admin_family_overview", "mitok_admin_manage_role", "chk_arena_entries_sanity", "chk_arena_devices_sanity", "week_call_count::bigint * 2000000", "mitok_models_sane(", "mitok_is_arena_banned(", "Too many devices", "REVOKE ALL ON public.mitok_arena_bans", "REVOKE INSERT, UPDATE, DELETE ON public.mitok_arena_devices"]) {
      expect(schemaSql).toContain(token);
    }
    expect(schemaSql.match(/mitok_is_arena_banned/g)?.length).toBeGreaterThanOrEqual(6);
  });

  it("supports /api/family ETag 304, preserves online Arena edits/opt-out in backgroundSync, and sources today_tokens from sumAll", async () => {
    const tmp = mkTmp("mitok-arena-sync-");
    const stateRoot = path.join(tmp, "state");
    const configDir = path.join(tmp, "cfg");
    const nowIso = new Date().toISOString();
    let weekTokens = 500_000;
    const makeSummary = (todayTok: number, totTok: number): DashboardSummaryPayload => ({
      health: { dataDir: tmp, exists: true, summaryDbAvailable: true, conversationDbCount: 1, transcriptCount: 1, sqliteReadMode: "wal-readonly", scanDurationMs: 1, scannedAt: nowIso, warnings: [] },
      totals: { conversationCount: 1, subagentCount: 0, callCount: 5, inputTokens: totTok, cacheReadTokens: 0, outputTokens: 10_000, thinkingTokens: 0, responseTokens: 10_000, totalTokens: totTok, cacheHitRate: 0.7, avgLatencyMs: 900, avgTtftMs: 180, avgOutputTps: 60, avgStreamingTps: 120, estimatedCostUsd: 10, cacheSavedUsd: 2, todayTotalTokens: todayTok, todayEstimatedCostUsd: 3 },
      liveQuota: {}, callTimeline: [], dailyTrend: [],
      byModel: [
        { modelName: "Gemini 4 Neon (XHigh)", modelId: "neon", conversationCount: 1, callCount: 4, inputTokens: totTok * 0.7, cacheReadTokens: 0, outputTokens: 8000, thinkingTokens: 0, responseTokens: 8000, totalTokens: Math.round(totTok * 0.8), cacheHitRate: 0.9, avgLatencyMs: 800, avgOutputTps: 65, avgStreamingTps: 100, estimatedCostUsd: 8, cacheSavedUsd: 1, shareOfTotalTokens: 0.8 },
        { modelName: "Gemini 4 Neon (High)", modelId: "neon", conversationCount: 1, callCount: 1, inputTokens: totTok * 0.2, cacheReadTokens: 0, outputTokens: 2000, thinkingTokens: 0, responseTokens: 2000, totalTokens: Math.round(totTok * 0.2), cacheHitRate: 0.8, avgLatencyMs: 700, avgOutputTps: 85, avgStreamingTps: 110, estimatedCostUsd: 2, cacheSavedUsd: 0.2, shareOfTotalTokens: 0.2 },
        { modelName: "Orchestrator", modelId: "orchestrator", conversationCount: 1, callCount: 1, inputTokens: 1000, cacheReadTokens: 0, outputTokens: 500, thinkingTokens: 0, responseTokens: 500, totalTokens: 1500, cacheHitRate: 0.5, avgLatencyMs: 500, avgOutputTps: 40, avgStreamingTps: 60, estimatedCostUsd: 0.1, cacheSavedUsd: 0, shareOfTotalTokens: 0.01 },
      ],
      byWorkspace: [], conversations: [], availableWorkspaces: [], availableModels: [],
    });
    const mockProvider: TelemetryProvider = {
      // 模拟 Claude 池周期早于 Gemini 池：合并 7d 窗口（无 model）里看不到 Opus，只有 pool:claude 按自身周期才能取到
      getSummary: (opts) => {
        if (opts?.cycle === "all") return makeSummary(999_000, weekTokens + 1_000_000);
        if (opts?.model === "pool:claude") {
          const s = makeSummary(0, 50_000);
          return { ...s, totals: { ...s.totals, callCount: 2, estimatedCostUsd: 5, cacheHitRate: 0.5, avgOutputTps: 40 }, byModel: [{ ...s.byModel[0], modelName: "Claude Opus 5.5 (High)", modelId: "claude-opus-5-5-high", callCount: 2, totalTokens: 50_000, cacheHitRate: 0.5, avgOutputTps: 40, estimatedCostUsd: 5 }] };
        }
        return makeSummary(111_000, weekTokens);
      },
      getConversationDetail: () => null,
      getHealth: () => makeSummary(0, 0).health,
    };
    let cloudRow: { display_name: string; is_anonymous: boolean; opted_in: boolean } | null = null;
    const patchBodies: Array<Record<string, unknown>> = [];
    let postCount = 0;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      const method = (init?.method || "GET").toUpperCase();
      const body = typeof init?.body === "string" && init.body ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      const jsonRes = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
      if (url.pathname === "/auth/v1/user") return jsonRes({ id: "uid-u1", email: "u1@example.com", user_metadata: { name: "本地名" } });
      if (url.pathname === "/rest/v1/mitok_family_groups") return jsonRes([]);
      if (url.pathname === "/rest/v1/mitok_arena_entries" && method === "POST") {
        postCount++;
        cloudRow = { display_name: String(body.display_name || ""), is_anonymous: Boolean(body.is_anonymous), opted_in: true };
        return new Response(null, { status: 201 });
      }
      if (url.pathname === "/rest/v1/mitok_arena_entries" && method === "PATCH") {
        patchBodies.push(body);
        return jsonRes(cloudRow ? [cloudRow] : []);
      }
      return jsonRes({ message: "not found" }, 404);
    };

    const fc = createLocalFamilyController(mockProvider, { stateRootDir: stateRoot, configDir, fetchImpl: mockFetch });
    const srv = createTelemetryHttpServer(mockProvider, { familyController: fc });
    const port = await getFreePort();
    await new Promise<void>((resolve) => srv.listen(port, "127.0.0.1", () => resolve()));
    const base = `http://127.0.0.1:${port}`;
    try {
      const r1 = await fetch(`${base}/api/family`), etag = r1.headers.get("etag");
      expect([r1.status, Boolean(etag)]).toEqual([200, true]);
      expect((await fetch(`${base}/api/family`, { headers: { "If-None-Match": etag || "" } })).status).toBe(304);
      await fetch(`${base}/api/family/cloud/config`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ url: "https://demo.supabase.co", anonKey: "eyJhbGciOiJIUzI1NiJ9.demo-anon-key", authProvider: "sso", providerLabel: "SSO" }) });
      await fetch(`${base}/api/family/cloud/session`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ accessToken: "fake.jwt.tok", refreshToken: "ref-1" }) });
      await fetch(`${base}/api/family/cloud/arena`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ optIn: true, anonymous: false, alias: "本地旧名" }) });
      expect(postCount).toBe(1);

      // 模拟在线上网页改花名并切匿名，且本地有新消耗；backgroundSync 应只 PATCH 指标并把云端花名回写本地
      cloudRow = { display_name: "线上新花名", is_anonymous: true, opted_in: true };
      weekTokens = 650_000;
      const cfgPath = path.join(configDir, "supabase-family.json");
      await new Promise((r) => setTimeout(r, 5));
      // 新建 controller 绕过 45s 节流窗，模拟 3 分钟后后台定时触发
      const fc2 = createLocalFamilyController(mockProvider, { stateRootDir: stateRoot, configDir, fetchImpl: mockFetch });
      await fc2.backgroundSync();
      expect(postCount).toBe(1);
      expect(patchBodies).toHaveLength(1);
      expect(patchBodies[0].today_tokens).toBe(999_000);
      expect(patchBodies[0].display_name).toBeUndefined();
      const savedAfterEdit = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as { arenaAlias?: string; arenaAnonymous?: boolean; arenaOptIn?: boolean };
      expect(savedAfterEdit.arenaAlias).toBe("线上新花名");
      expect(savedAfterEdit.arenaAnonymous).toBe(true);

      // 模拟在线上网页点「退出榜单」（云端删行）；后台同步应感知并关停本地 arenaOptIn，绝不复活
      cloudRow = null;
      weekTokens = 700_000;
      const fc3 = createLocalFamilyController(mockProvider, { stateRootDir: stateRoot, configDir, fetchImpl: mockFetch });
      await fc3.backgroundSync();
      expect(postCount).toBe(1);
      expect(JSON.parse(fs.readFileSync(cfgPath, "utf8")).arenaOptIn).toBe(false);

      // 验证多机 RPC 优先路径：支持 mitok_sync_arena_device 时透传 p_device_id、回写云端花名并在 exists=false 时停止上报
      const rpcPayloads: Array<Record<string, unknown>> = [];
      let rpcExists = true;
      const rpcFetch: typeof fetch = async (input, init) => {
        const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
        const body = typeof init?.body === "string" && init.body ? (JSON.parse(init.body) as Record<string, unknown>) : {};
        if (u.pathname === "/rest/v1/rpc/mitok_sync_arena_device") {
          rpcPayloads.push(body);
          return new Response(JSON.stringify(rpcExists ? { exists: true, display_name: "双机侠", is_anonymous: false, device_count: 2 } : { exists: false }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
      };
      fs.writeFileSync(cfgPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(cfgPath, "utf8")), arenaOptIn: true, arenaRowCreated: true, deviceId: "mac-office" }));
      const fcRpc = createLocalFamilyController(mockProvider, { stateRootDir: stateRoot, configDir, fetchImpl: rpcFetch });
      await fcRpc.backgroundSync();
      expect(rpcPayloads).toHaveLength(1);
      expect(rpcPayloads[0].p_device_id).toBe("mac-office");
      expect(rpcPayloads[0].p_upsert_entry).toBe(false);
      // 校验去推理档位后缀归并后的分模型明细上报
      expect(rpcPayloads[0].p_week_models).toEqual([{ m: "Gemini 4 Neon", t: 700_000, c: 10, n: 5, h: 0.88, tps: 69 }, { m: "Claude Opus 5.5", t: 50_000, c: 5, n: 2, h: 0.5, tps: 40 }]);
      // 本周总量 = Claude 池周期 + Gemini 池周期（各自独立窗口）
      expect([rpcPayloads[0].p_week_tokens, rpcPayloads[0].p_week_cost_usd, rpcPayloads[0].p_week_call_count]).toEqual([750_000, 15, 7]);
      expect(JSON.parse(fs.readFileSync(cfgPath, "utf8")).arenaAlias).toBe("双机侠");
      rpcExists = false;
      const fcRpc2 = createLocalFamilyController(mockProvider, { stateRootDir: stateRoot, configDir, fetchImpl: rpcFetch });
      await fcRpc2.backgroundSync();
      expect(JSON.parse(fs.readFileSync(cfgPath, "utf8")).arenaOptIn).toBe(false);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});
