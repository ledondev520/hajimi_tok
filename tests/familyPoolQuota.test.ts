/**
 * Input: vitest、node:fs、node:os、node:path、node:url、scripts/family-budget-hook.mjs、deploy/remote-board/familyCore.mjs、deploy/remote-board/modelPools.mjs 与 server/supabaseFamily.ts。
 * Output: 验证家庭车 Hook 同周期每级别单次提醒（免疫 resetTime 抖动/缺失与兼容旧键）及共享总池主配额池选取（优先 Gemini、纯 Claude 回退、校准键 `:`/`|` 兼容与多成员一致上报）。
 * Pos: 家庭拼车配额池归属与提醒去重回归单测（tests/familyPoolQuota.test.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { createSupabaseFamilyBridge } from "../server/supabaseFamily";
import { isClaudeOnlyUsage, pickPrimaryPoolQuota } from "../src/lib/models";
import type { DashboardSummaryPayload, TelemetryProvider } from "../src/types/telemetry";

const FAMILY_HOOK_URL = pathToFileURL(path.resolve(process.cwd(), "scripts", "family-budget-hook.mjs")).href;
const FAMILY_CORE_URL = pathToFileURL(path.resolve(process.cwd(), "deploy", "remote-board", "familyCore.mjs")).href;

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

function makeBaseSummary(
  tmp: string,
  nowIso: string,
  overrides: Partial<DashboardSummaryPayload> = {}
): DashboardSummaryPayload {
  return {
    health: { dataDir: tmp, exists: true, summaryDbAvailable: true, conversationDbCount: 1, transcriptCount: 1, sqliteReadMode: "wal-readonly", scanDurationMs: 1, scannedAt: nowIso, warnings: [] },
    totals: { conversationCount: 1, subagentCount: 0, callCount: 5, inputTokens: 80_000, cacheReadTokens: 120_000, outputTokens: 10_000, thinkingTokens: 0, responseTokens: 10_000, totalTokens: 210_000, cacheHitRate: 0.6, avgLatencyMs: 900, avgTtftMs: 180, avgOutputTps: 22, avgStreamingTps: 25, estimatedCostUsd: 427.36, cacheSavedUsd: 2723.98, todayTotalTokens: 100_000, todayEstimatedCostUsd: 77.15 },
    liveQuota: {},
    callTimeline: [],
    dailyTrend: [],
    byModel: [],
    byWorkspace: [],
    conversations: [],
    availableWorkspaces: [],
    availableModels: [],
    ...overrides,
  };
}

describe("Family budget hook once-per-cycle-per-level reminders", () => {
  it("reminds once per cycle for over and paused, resists resetTime jitter/absence, honors legacy keys, and re-arms next cycle", async () => {
    const tmp = mkTmp("mitok-hook-once-");
    const budgetPath = path.join(tmp, "family-budget.json");
    const statePath = path.join(tmp, "family-hook-state.json");
    const hook = await import(FAMILY_HOOK_URL);

    const t0 = Date.parse("2026-12-23T08:00:00.000Z");
    const reset1 = "2026-12-28T08:00:00.000Z";
    const baseSnap = {
      poolName: "2 人家庭车",
      memberId: "u-1",
      memberLabel: "成员甲",
      usedPoolPct: 55.4,
      fairSharePct: 50,
      usedPctOfShare: 110.8,
      poolRemainingPct: 39.2,
      resetTime: reset1,
      resetInHours: 120,
      graceActive: false,
      ownerAction: "normal",
      status: "over",
      updatedAt: new Date(t0).toISOString(),
    };

    // 1. over 同周期仅提醒 1 次（+35m、+2h、+3d 均静默）
    hook.writeFamilyBudgetSnapshot(baseSnap, budgetPath);
    expect(hook.evaluateFamilyBudgetReminder({ budgetPath, statePath, nowMs: t0 })).toContain("已达个人份额");
    for (const deltaMs of [35 * 60_000, 2 * 3600_000, 3 * 86_400_000]) {
      hook.writeFamilyBudgetSnapshot({ ...baseSnap, updatedAt: new Date(t0 + deltaMs).toISOString() }, budgetPath);
      expect(hook.evaluateFamilyBudgetReminder({ budgetPath, statePath, nowMs: t0 + deltaMs })).toBeNull();
    }

    // 2. resetTime 秒级/时区格式微抖动或暂时缺失均不重复触发
    hook.writeFamilyBudgetSnapshot({ ...baseSnap, resetTime: "2026-12-28T16:00:05+08:00", updatedAt: new Date(t0 + 4 * 3600_000).toISOString() }, budgetPath);
    expect(hook.evaluateFamilyBudgetReminder({ budgetPath, statePath, nowMs: t0 + 4 * 3600_000 })).toBeNull();
    hook.writeFamilyBudgetSnapshot({ ...baseSnap, resetTime: "", updatedAt: new Date(t0 + 5 * 3600_000).toISOString() }, budgetPath);
    expect(hook.evaluateFamilyBudgetReminder({ budgetPath, statePath, nowMs: t0 + 5 * 3600_000 })).toBeNull();

    // 3. paused 为独立级别提醒 1 次，+15m / +2h 均不再重复
    const pausedSnap = { ...baseSnap, ownerAction: "pause", status: "paused", updatedAt: new Date(t0 + 6 * 3600_000).toISOString() };
    hook.writeFamilyBudgetSnapshot(pausedSnap, budgetPath);
    expect(hook.evaluateFamilyBudgetReminder({ budgetPath, statePath, nowMs: t0 + 6 * 3600_000 })).toContain("暂停提醒");
    for (const deltaMs of [15 * 60_000, 2 * 3600_000]) {
      hook.writeFamilyBudgetSnapshot({ ...pausedSnap, updatedAt: new Date(t0 + 6 * 3600_000 + deltaMs).toISOString() }, budgetPath);
      expect(hook.evaluateFamilyBudgetReminder({ budgetPath, statePath, nowMs: t0 + 6 * 3600_000 + deltaMs })).toBeNull();
    }

    // 4. 跨入下一个 7d 周期后允许重新提醒 1 次
    const tNext = Date.parse("2026-12-30T09:00:00.000Z");
    hook.writeFamilyBudgetSnapshot({ ...baseSnap, resetTime: "2027-01-04T08:00:00.000Z", updatedAt: new Date(tNext).toISOString() }, budgetPath);
    expect(hook.evaluateFamilyBudgetReminder({ budgetPath, statePath, nowMs: tNext })).toContain("已达个人份额");

    // 5. 兼容旧版纯数字时间戳状态键（同周期不重复打扰）
    const legacyStatePath = path.join(tmp, "legacy-state.json");
    fs.writeFileSync(legacyStatePath, JSON.stringify({ [`u-1|${reset1}|over`]: t0 }));
    hook.writeFamilyBudgetSnapshot(baseSnap, budgetPath);
    expect(hook.evaluateFamilyBudgetReminder({ budgetPath, statePath: legacyStatePath, nowMs: t0 + 3600_000 })).toBeNull();
  });
});

describe("Family pool primary quota selection (Gemini first, Claude-only fallback)", () => {
  it("picks Gemini over lower Claude in pickPrimaryPoolQuota and familyCore dashboard while honoring explicit pool:claude and calibration separators", async () => {
    const core = await import(FAMILY_CORE_URL);
    const nowMs = Date.parse("2026-12-23T08:00:00.000Z");
    const nowIso = new Date(nowMs).toISOString();
    const geminiReset = new Date(nowMs + 4 * 86_400_000).toISOString();
    const claudeReset = new Date(nowMs + 23 * 3600_000).toISOString();

    const geminiModels = [{ modelName: "Gemini Neon", modelId: "gemini-4-neon", estimatedCostUsd: 412.03 }];
    const claudeModels = [{ modelName: "Claude Opus 5.5", modelId: "claude-opus-5-5", estimatedCostUsd: 50 }];
    expect(isClaudeOnlyUsage(geminiModels)).toBe(false);
    expect(isClaudeOnlyUsage(claudeModels)).toBe(true);

    // 单元矩阵：主池 Gemini 未满血时全员统一取 Gemini；仅纯 Claude 且 Gemini 满血未使用时回退 Claude；Gemini 满血未用完残留 Claude 时保持 Gemini
    expect(pickPrimaryPoolQuota({ "pool:gemini": { remainingPct: 39.2 }, "pool:claude": { remainingPct: 1.9 } }, false)?.poolKey).toBe("pool:gemini");
    expect(pickPrimaryPoolQuota({ "pool:gemini": { remainingPct: 39.2 }, "pool:claude": { remainingPct: 1.9 } }, true)?.poolKey).toBe("pool:gemini");
    expect(pickPrimaryPoolQuota({ "pool:gemini": { remainingPct: 100 }, "pool:claude": { remainingPct: 40 } }, true)?.poolKey).toBe("pool:claude");
    expect(pickPrimaryPoolQuota({ "pool:gemini": { remainingPct: 100 }, "pool:claude": { remainingPct: 1.9 } }, false)?.poolKey).toBe("pool:gemini");

    const cfg = core.normalizeFamilyConfig({
      enabled: true,
      rules: { poolName: "2 人家庭车" },
      members: [
        { id: "owner", label: "车主", weight: 1, isOwner: true },
        { id: "member-b", label: "成员B", weight: 1 },
      ],
    });
    const snap = {
      syncedAt: nowIso,
      receivedAt: nowIso,
      calibrations: {
        all: {
          calibrations: {
            "pool:gemini:2026-12-20T00:00:00.000Z": { remainingPct: 40, calibratedCostUsd: 420, calibratedAt: new Date(nowMs - 3600_000).toISOString() },
            "pool:claude|w1": { remainingPct: 10, calibratedCostUsd: 90, calibratedAt: nowIso },
          },
        },
      },
      summaries: {
        "all|7d|": {
          liveQuota: {
            "pool:gemini": { remainingPct: 39.2, resetTime: geminiReset, updatedAt: nowIso },
            "pool:claude": { remainingPct: 1.9, resetTime: claudeReset, updatedAt: nowIso },
          },
          byModel: geminiModels,
          quotaWindow: { windowStart: new Date(nowMs - 3 * 86_400_000).toISOString(), windowEnd: geminiReset },
          conversations: [{ conversationId: "c1", estimatedCostUsd: 427.36, totalTokens: 1_000_000, callCount: 10, inputTokens: 100_000, cacheReadTokens: 890_000, peakContextUsed: 120_000, lastModifiedAt: nowIso }],
          callTimeline: [],
        },
      },
    };

    // 默认总池视图（model=""）：选中 Gemini 39.2% 与 Gemini 重置时间，并优先匹配 `:` 分隔的 Gemini 校准满额 ($700)
    const dash = core.computeFamilyDashboard({ config: cfg, snap, peerState: { peers: {} }, cycle: "7d", model: "", nowMs });
    expect(dash.pool.officialRemainingPct).toBe(39.2);
    expect(dash.pool.officialResetTime).toBe(geminiReset);
    expect(dash.pool.estimatedPoolCapUsd).toBe(700);

    // 显式切至 pool:claude：选中 Claude 1.9% 与 `|` 分隔的 Claude 校准满额 ($100)
    const claudeDash = core.computeFamilyDashboard({ config: cfg, snap, peerState: { peers: {} }, cycle: "7d", model: "pool:claude", nowMs });
    expect(claudeDash.pool.officialRemainingPct).toBe(1.9);
    expect(claudeDash.pool.officialResetTime).toBe(claudeReset);
    expect(claudeDash.pool.estimatedPoolCapUsd).toBe(100);
  });

  it("uploads Gemini quota and Gemini-preferred calibration fallback consistently from supabaseFamily", async () => {
    const tmp = mkTmp("mitok-sb-pool-");
    const nowIso = new Date().toISOString();
    const geminiReset = new Date(Date.now() + 4 * 86_400_000).toISOString();
    const claudeReset = new Date(Date.now() + 23 * 3600_000).toISOString();
    const upserts: Array<Record<string, unknown>> = [];

    const mkBridge = (summary: DashboardSummaryPayload, calibrations: Record<string, { remainingPct: number; calibratedCostUsd: number; calibratedTokens: number; calibratedAt: string }> = {}) => {
      const configDir = path.join(tmp, `cfg-${Math.random().toString(36).slice(2, 8)}`);
      fs.mkdirSync(configDir, { recursive: true });
      fs.writeFileSync(path.join(configDir, "supabase-family.json"), JSON.stringify({
        url: "https://demo.supabase.co",
        anonKey: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.demo-anon-key",
        authProvider: "github",
        providerLabel: "GitHub",
        accessToken: "fake-jwt",
        userUid: "u-self",
        userLabel: "测试员",
        activeGroupId: "grp-1",
      }));
      const provider: TelemetryProvider = {
        getSummary: () => summary,
        getConversationDetail: () => null,
        getHealth: () => summary.health,
        getCalibrations: () => calibrations,
      };
      const mockFetch: typeof fetch = async (input, init) => {
        const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
        if (u.pathname === "/rest/v1/mitok_family_usage" && (init?.method || "GET").toUpperCase() === "POST") {
          upserts.push(JSON.parse(String(init?.body || "{}")) as Record<string, unknown>);
          return new Response("", { status: 201 });
        }
        return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
      };
      return createSupabaseFamilyBridge(provider, { configDir, fetchImpl: mockFetch });
    };

    // 1. 主场景：Gemini 39.2% + Claude 1.9% -> 上报 Gemini 39.2% 与 Gemini resetTime
    await mkBridge(makeBaseSummary(tmp, nowIso, {
      liveQuota: {
        "pool:gemini": { remainingPct: 39.2, resetTime: geminiReset, updatedAt: nowIso },
        "pool:claude": { remainingPct: 1.9, resetTime: claudeReset, updatedAt: nowIso },
      },
      byModel: [{ modelName: "Gemini Neon", modelId: "gemini-4-neon", conversationCount: 1, callCount: 5, inputTokens: 80_000, cacheReadTokens: 120_000, outputTokens: 10_000, thinkingTokens: 0, responseTokens: 10_000, totalTokens: 210_000, cacheHitRate: 0.6, avgLatencyMs: 900, avgOutputTps: 22, avgStreamingTps: 25, estimatedCostUsd: 412.03, cacheSavedUsd: 0, shareOfTotalTokens: 1 }],
    })).backgroundSync();
    expect(upserts.at(-1)?.official_remaining_pct).toBe(39.2);
    expect(upserts.at(-1)?.official_reset_time).toBe(geminiReset);

    // 2. 多成员一致性：成员仅跑了 Claude 但 Gemini < 100% -> 仍上报 Gemini 39.2% 防车队数据来回跳变
    await mkBridge(makeBaseSummary(tmp, nowIso, {
      liveQuota: {
        "pool:gemini": { remainingPct: 39.2, resetTime: geminiReset, updatedAt: nowIso },
        "pool:claude": { remainingPct: 1.9, resetTime: claudeReset, updatedAt: nowIso },
      },
      byModel: [{ modelName: "Claude Opus 5.5", modelId: "claude-opus-5-5", conversationCount: 1, callCount: 2, inputTokens: 10_000, cacheReadTokens: 10_000, outputTokens: 1_000, thinkingTokens: 0, responseTokens: 1_000, totalTokens: 21_000, cacheHitRate: 0.5, avgLatencyMs: 900, avgOutputTps: 22, avgStreamingTps: 25, estimatedCostUsd: 24.18, cacheSavedUsd: 0, shareOfTotalTokens: 1 }],
    })).backgroundSync();
    expect(upserts.at(-1)?.official_remaining_pct).toBe(39.2);

    // 3. 无 liveQuota 兜底手工校准：即使 Claude 校准更新，只要当前非纯 Claude 账号仍优先 Gemini 校准
    await mkBridge(
      makeBaseSummary(tmp, nowIso, {
        liveQuota: {},
        byModel: [{ modelName: "Gemini Neon", modelId: "gemini-4-neon", conversationCount: 1, callCount: 5, inputTokens: 80_000, cacheReadTokens: 120_000, outputTokens: 10_000, thinkingTokens: 0, responseTokens: 10_000, totalTokens: 210_000, cacheHitRate: 0.6, avgLatencyMs: 900, avgOutputTps: 22, avgStreamingTps: 25, estimatedCostUsd: 200, cacheSavedUsd: 0, shareOfTotalTokens: 1 }],
      }),
      {
        "pool:gemini:2026-12-20T00:00:00.000Z": { remainingPct: 42.5, calibratedCostUsd: 200, calibratedTokens: 100_000, calibratedAt: new Date(Date.now() - 3600_000).toISOString() },
        "pool:claude:2026-12-20T00:00:00.000Z": { remainingPct: 3.1, calibratedCostUsd: 50, calibratedTokens: 10_000, calibratedAt: nowIso },
      }
    ).backgroundSync();
    expect(upserts.at(-1)?.official_remaining_pct).toBe(42.5);
  });
});
