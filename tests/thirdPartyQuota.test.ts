/**
 * Input: vitest 断言工具、node:fs/os/path/sqlite、server/{thirdPartyQuota,multiSource,opencodeScanner,scannerParsers,aggregatorHelpers,aggregator} 与 src/types/telemetry 类型契约。
 * Output: 验证第三方 Google AI Ultra 独立池（Pi / omp / OpenCode）固定周期（2026-12-10 ~ 2027-01-09）、基于官方周满额反算直判 20x ($200) / 5x ($60)、429 报错识别与触顶/恢复逻辑、多源聚合与 Antigravity 隔离契约，以及官方 Antigravity 配额耗尽报错精确归零（0.1% -> 0%）与自动恢复契约。
 * Pos: 第三方 Ultra 池上限、429 触顶检测与官方配额耗尽归零校准单元测试套件（tests/thirdPartyQuota.test.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { createTelemetryService } from "../server/aggregator";
import { applyQuotaExhaustionToLiveQuota } from "../server/aggregatorHelpers";
import { createMultiSourceTelemetryService } from "../server/multiSource";
import { OPENCODE_GOOGLE_AI_PLAN_PROVIDER } from "../server/opencodeScanner";
import { detectAntigravityQuotaExhaustion } from "../server/scannerParsers";
import {
  computeThirdPartyQuotaStatus,
  DEFAULT_THIRD_PARTY_CAP_USD,
  DEFAULT_THIRD_PARTY_WINDOW_END,
  DEFAULT_THIRD_PARTY_WINDOW_START,
  detectRateLimit429,
  resolveThirdPartyCapFromWeeklyProjection,
  resolveThirdPartyCapUsd,
} from "../server/thirdPartyQuota";
import type { ConversationDetail, LivePoolQuotaSnapshot } from "../src/types/telemetry";

const NOW_MS = Date.parse("2026-12-20T05:00:00.000Z");
const HOUR = 3_600_000;
const tempDirs: string[] = [];

afterEach(() => {
  delete process.env.MITOK_THIRD_PARTY_CAP_USD;
  delete process.env.MITOK_THIRD_PARTY_20X_THRESHOLD_USD;
  delete process.env.MITOK_THIRD_PARTY_START;
  delete process.env.MITOK_THIRD_PARTY_END;
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeJsonl(file: string, lines: Array<Record<string, unknown>>): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
}

function makeCostConv(id: string, tsMs: number, costUsd: number): ConversationDetail {
  const iso = new Date(tsMs).toISOString();
  return {
    conversationId: id,
    title: id,
    firstPromptPreview: "",
    workspaceUri: "",
    workspaceName: "Demo",
    workspacePath: "",
    parentConversationId: "",
    nestingDepth: 0,
    agentName: "",
    archived: false,
    status: "done",
    createdAt: iso,
    lastModifiedAt: iso,
    models: ["Gemini 4 Neon"],
    primaryModel: "Gemini 4 Neon",
    callCount: 1,
    stepCount: 1,
    inputTokens: 1000,
    cacheReadTokens: 0,
    outputTokens: 500,
    thinkingTokens: 0,
    responseTokens: 500,
    totalTokens: 1500,
    cacheHitRate: 0,
    peakContextUsed: 1000,
    latestContextUsed: 1000,
    contextLimit: 1_048_576,
    totalLatencyMs: 1000,
    estimatedCostUsd: costUsd,
    cacheSavedUsd: 0,
    subagentCount: 0,
    toolUsageCounts: {},
    steps: [
      {
        callIndex: 0,
        stepIndex: 0,
        timestamp: iso,
        modelId: "gemini-4-neon",
        modelName: "Gemini 4 Neon",
        inputTokens: 1000,
        cacheReadTokens: 0,
        outputTokens: 500,
        thinkingTokens: 0,
        responseTokens: 500,
        totalTokens: 1500,
        contextUsed: 1000,
        contextLimit: 1_048_576,
        latencyMs: 1000,
        ttftMs: 0,
        toolNames: [],
        estimatedCostUsd: costUsd,
        cacheSavedUsd: 0,
        dataSource: "jsonl",
      },
    ],
  };
}

describe("Third-party Google AI Ultra pool $200 cap & 429 rate-limit detection", () => {
  it("resolves cap USD with override > env > default $200", () => {
    expect(resolveThirdPartyCapUsd()).toBe(DEFAULT_THIRD_PARTY_CAP_USD);
    process.env.MITOK_THIRD_PARTY_CAP_USD = "350";
    expect(resolveThirdPartyCapUsd()).toBe(350);
    expect(resolveThirdPartyCapUsd(120)).toBe(120);
  });

  it("detects 429 strictly in error contexts and ignores normal assistant prose", () => {
    expect(detectRateLimit429({ text: "HTTP 429 means rate limited" })).toBeNull();
    expect(
      detectRateLimit429({ stopReason: "error", errorMessage: "Request failed with status 429 Too Many Requests" })
    ).toContain("429");
    expect(
      detectRateLimit429({ error: { name: "APIError", data: { statusCode: 429, message: "Quota exceeded" } } })
    ).toContain("Quota exceeded");
    expect(detectRateLimit429({ stopReason: "error", errorMessage: "503 Service Unavailable" })).toBeNull();
  });

  it("computes fixed cycle (12/10~01/09), $200 cap, and 429 active/sticky/recovery states accurately", () => {
    const partial = computeThirdPartyQuotaStatus({
      sourceConversations: [
        makeCostConv("c1", NOW_MS - 2 * HOUR, 80),
        makeCostConv("c-before", Date.parse("2026-12-09T23:00:00.000Z"), 150),
        makeCostConv("c-after", Date.parse("2027-01-10T01:00:00.000Z"), 90),
      ],
      nowMs: NOW_MS,
    });
    expect(partial.capUsd).toBe(200);
    expect(partial.windowStart).toBe(DEFAULT_THIRD_PARTY_WINDOW_START);
    expect(partial.windowEnd).toBe(DEFAULT_THIRD_PARTY_WINDOW_END);
    expect([partial.usedUsd, partial.remainingUsd, partial.usedPct, partial.remainingPct, partial.limitReached]).toEqual([
      80,
      120,
      40,
      60,
      false,
    ]);

    const capped = computeThirdPartyQuotaStatus({
      sourceConversations: [makeCostConv("c2", NOW_MS - HOUR, 205)],
      nowMs: NOW_MS,
    });
    expect([capped.limitReached, capped.limitReason, capped.usedPct, capped.remainingPct, capped.remainingUsd]).toEqual([
      true,
      "cap",
      100,
      0,
      0,
    ]);

    const hit429 = computeThirdPartyQuotaStatus({
      sourceConversations: [makeCostConv("c3", NOW_MS - 2 * HOUR, 45)],
      rateLimit429Events: [{ timestamp: new Date(NOW_MS - 30 * 60_000).toISOString(), message: "429 RESOURCE_EXHAUSTED" }],
      nowMs: NOW_MS,
    });
    expect([hit429.limitReached, hit429.limitReason, hit429.remainingPct, hit429.remainingUsd, hit429.rateLimit429Count]).toEqual([
      true,
      "429",
      0,
      0,
      1,
    ]);

    // 24h 内粘性保持触顶，超过 24h 且之后有成功调用则自动恢复
    const recovered = computeThirdPartyQuotaStatus({
      sourceConversations: [makeCostConv("c4", NOW_MS - HOUR, 45)],
      rateLimit429Events: [{ timestamp: new Date(NOW_MS - 30 * HOUR).toISOString(), message: "429 old" }],
      nowMs: NOW_MS,
    });
    expect(recovered.limitReached).toBe(false);
    expect(recovered.rateLimit429Count).toBe(1);

    // 明确的月度额度用尽 429（如 Google monthly allowance）在同周期内无 24h 后新成功调用时持续保持触顶
    const monthlyHit = computeThirdPartyQuotaStatus({
      sourceConversations: [makeCostConv("c5", NOW_MS - 10 * 24 * HOUR, 192.75)],
      rateLimit429Events: [
        {
          timestamp: new Date(NOW_MS - 10 * 24 * HOUR + 5_000).toISOString(),
          message: "429 You've reached your monthly Google AI Ultra allowance in third-party apps.",
        },
      ],
      nowMs: NOW_MS,
    });
    expect(monthlyHit.limitReached).toBe(true);
    expect(monthlyHit.limitReason).toBe("429");
    expect(monthlyHit.remainingPct).toBe(0);
  });

  it("determines 20x ($200) vs 5x ($60) directly from official weekly full-quota projection", () => {
    expect(resolveThirdPartyCapFromWeeklyProjection(undefined)).toEqual({ capUsd: 200, tier: "20x" });
    expect(resolveThirdPartyCapFromWeeklyProjection(320)).toEqual({ capUsd: 60, tier: "5x", weeklyFullCostUsd: 320 });
    expect(resolveThirdPartyCapFromWeeklyProjection(950)).toEqual({ capUsd: 200, tier: "20x", weeklyFullCostUsd: 950 });

    const status5x = computeThirdPartyQuotaStatus({
      sourceConversations: [makeCostConv("c-5x", NOW_MS - HOUR, 45)],
      weeklyFullCostUsd: 320,
      nowMs: NOW_MS,
    });
    expect([status5x.tier, status5x.capUsd, status5x.remainingUsd, status5x.usedPct, status5x.limitReached]).toEqual([
      "5x",
      60,
      15,
      75,
      false,
    ]);
    expect(status5x.weeklyFullCostUsd).toBe(320);

    const status20x = computeThirdPartyQuotaStatus({
      sourceConversations: [makeCostConv("c-20x", NOW_MS - HOUR, 70)],
      weeklyFullCostUsd: 950,
      nowMs: NOW_MS,
    });
    expect([status20x.tier, status20x.capUsd, status20x.remainingUsd, status20x.limitReached]).toEqual([
      "20x",
      200,
      130,
      false,
    ]);
    expect(status20x.weeklyFullCostUsd).toBe(950);
  });

  it("aggregates $200 cap and 429 events across Pi, omp, and OpenCode while keeping Antigravity liveQuota isolated", () => {
    const homeDir = mkTempDir("agy-tp-quota-");
    const piDir = path.join(homeDir, ".pi", "agent", "sessions");
    const ompDir = path.join(homeDir, ".omp", "agent", "sessions");
    const ocDbPath = path.join(homeDir, ".local", "share", "opencode", "opencode.db");
    fs.mkdirSync(path.dirname(ocDbPath), { recursive: true });

    // Pi: 1 条有效步骤 ($3 + $15 = $18) + 1 条 0-token 429 报错
    writeJsonl(path.join(piDir, "pi-429.jsonl"), [
      { type: "session", id: "pi-429-sess", timestamp: new Date(NOW_MS - 2 * HOUR).toISOString(), cwd: "/Users/demo/proj-pi" },
      {
        type: "message",
        timestamp: new Date(NOW_MS - 2 * HOUR).toISOString(),
        message: {
          role: "assistant",
          provider: "google-ai-ultra",
          model: "gemini-4-neon",
          stopReason: "stop",
          usage: { input: 1_000_000, output: 1_000_000, totalTokens: 2_000_000, cost: 0 },
        },
      },
      {
        type: "message",
        timestamp: new Date(NOW_MS - 10 * 60_000).toISOString(),
        message: {
          role: "assistant",
          provider: "google-ai-ultra",
          model: "gemini-4-neon",
          stopReason: "error",
          errorMessage: "HTTP 429 RESOURCE_EXHAUSTED: third-party Ultra pool limit reached",
          usage: { input: 0, output: 0, totalTokens: 0, cost: 0 },
        },
      },
    ]);

    // omp: $3
    writeJsonl(path.join(ompDir, "omp-share.jsonl"), [
      { type: "session", id: "omp-share-sess", timestamp: new Date(NOW_MS - HOUR).toISOString(), cwd: "/Users/demo/proj-omp" },
      {
        type: "message",
        timestamp: new Date(NOW_MS - HOUR).toISOString(),
        message: {
          role: "assistant",
          provider: "google-ai-ultra",
          model: "gemini-4-neon",
          stopReason: "stop",
          usage: { input: 1_000_000, output: 0, totalTokens: 1_000_000, cost: 0 },
        },
      },
    ]);

    // OpenCode: $3 + 1 条 429 报错消息
    const db = new DatabaseSync(ocDbPath);
    db.exec(`
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, fork_session_id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER, time_archived INTEGER);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT);
    `);
    db.prepare("INSERT INTO session_v2 VALUES (?, 'p', NULL, NULL, '/Users/demo/oc', 'OC', ?, ?, NULL)").run(
      "oc_1",
      NOW_MS - HOUR,
      NOW_MS - 5 * 60_000
    );
    db.prepare("INSERT INTO session_message VALUES (?, ?, 'assistant', 1, ?, ?, ?)").run(
      "m_ok",
      "oc_1",
      NOW_MS - HOUR,
      NOW_MS - HOUR,
      JSON.stringify({
        model: { providerID: OPENCODE_GOOGLE_AI_PLAN_PROVIDER, id: "gemini-4-neon" },
        tokens: { input: 1_000_000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      })
    );
    db.prepare("INSERT INTO session_message VALUES (?, ?, 'assistant', 2, ?, ?, ?)").run(
      "m_429",
      "oc_1",
      NOW_MS - 5 * 60_000,
      NOW_MS - 5 * 60_000,
      JSON.stringify({
        model: { providerID: OPENCODE_GOOGLE_AI_PLAN_PROVIDER, id: "gemini-4-neon" },
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        error: { statusCode: 429, message: "Too Many Requests" },
      })
    );
    db.close();

    const svc = createMultiSourceTelemetryService(undefined, undefined, { homeDir, isolated: true });
    const ompSummary = svc.getSummary({ source: "pi:omp", cycle: "7d", nowMs: NOW_MS });
    expect(ompSummary.liveQuota).toBeUndefined();
    expect(ompSummary.thirdPartyQuota).toBeDefined();
    expect(ompSummary.thirdPartyQuota?.capUsd).toBe(200);
    expect(ompSummary.thirdPartyQuota?.usedUsd).toBeCloseTo(24, 6);
    expect(ompSummary.thirdPartyQuota?.sourceUsedUsd).toBeCloseTo(3, 6);
    expect(ompSummary.thirdPartyQuota?.rateLimit429Count).toBe(2);
    expect(ompSummary.thirdPartyQuota?.limitReached).toBe(true);
    expect(ompSummary.thirdPartyQuota?.limitReason).toBe("429");
    expect(ompSummary.thirdPartyQuota?.remainingPct).toBe(0);
    expect(ompSummary.sources?.every((s) => s.weeklyQuota === undefined && s.thirdPartyQuota?.limitReached === true)).toBe(true);
  });
});

describe("Antigravity official quota exhaustion 0% override", () => {
  it("detects official quota exhaustion errors and parses resetTime while ignoring normal prose", () => {
    const r1 = detectAntigravityQuotaExhaustion(
      "Error Individual quota reached. Please upgrade your subscription to increase your quota."
    );
    expect(r1).not.toBeNull();
    expect(r1?.resetTime).toBeUndefined();

    const r2 = detectAntigravityQuotaExhaustion(
      "Your plan's baseline quota will refresh on 2026/12/13 08:46:14. To continue using this model now, enable AI Credit overages."
    );
    expect(r2).not.toBeNull();
    expect(r2?.resetTime).toBe(new Date(2026, 11, 13, 8, 46, 14).toISOString());

    const r3 = detectAntigravityQuotaExhaustion(
      "Your plan's baseline quota will refresh on 2026-12-13T08:46:14Z."
    );
    expect(r3?.resetTime).toBe("2026-12-13T08:46:14.000Z");

    expect(detectAntigravityQuotaExhaustion("Everything completed normally with 0.1% remaining")).toBeNull();
  });

  it("overrides 0.1% to 0% on active exhaustion and auto-recovers on newer step, passed resetTime, or >=5% snapshot", () => {
    const baseConv = makeCostConv("ag-1", NOW_MS - 2 * HOUR, 120);
    const evIso = new Date(NOW_MS - 30 * 60_000).toISOString();
    const futureReset = new Date(NOW_MS + 48 * HOUR).toISOString();

    // 1. 活跃耗尽事件将残余 0.1% 精准归零，并补全缺失的 resetTime
    const lq1: Record<string, LivePoolQuotaSnapshot> = {
      "pool:gemini": { remainingPct: 0.1, resetTime: "", updatedAt: new Date(NOW_MS - 45 * 60_000).toISOString() },
    };
    applyQuotaExhaustionToLiveQuota(
      lq1,
      [{ pool: "pool:gemini", timestamp: evIso, resetTime: futureReset, message: "Individual quota reached" }],
      [baseConv],
      NOW_MS,
      false,
      []
    );
    expect(lq1["pool:gemini"].remainingPct).toBe(0);
    expect(lq1["pool:gemini"].resetTime).toBe(futureReset);

    // 2. 报错后出现更新的成功推理步 -> 不再覆盖
    const newerConv = makeCostConv("ag-2", NOW_MS - 10 * 60_000, 10);
    const lq2: Record<string, LivePoolQuotaSnapshot> = {
      "pool:gemini": { remainingPct: 0.1, resetTime: futureReset, updatedAt: new Date(NOW_MS - 45 * 60_000).toISOString() },
    };
    applyQuotaExhaustionToLiveQuota(
      lq2,
      [{ pool: "pool:gemini", timestamp: evIso, resetTime: futureReset }],
      [baseConv, newerConv],
      NOW_MS,
      false,
      []
    );
    expect(lq2["pool:gemini"].remainingPct).toBe(0.1);

    // 3. 官方刷新时刻已过 -> 自动失效
    const lq3: Record<string, LivePoolQuotaSnapshot> = {
      "pool:gemini": { remainingPct: 0.1, resetTime: futureReset, updatedAt: new Date(NOW_MS - 45 * 60_000).toISOString() },
    };
    applyQuotaExhaustionToLiveQuota(
      lq3,
      [{ pool: "pool:gemini", timestamp: evIso, resetTime: new Date(NOW_MS - 60_000).toISOString() }],
      [baseConv],
      NOW_MS,
      false,
      []
    );
    expect(lq3["pool:gemini"].remainingPct).toBe(0.1);

    // 4. 报错后官方快照已恢复至 >= 5% -> 尊重恢复值
    const lq4: Record<string, LivePoolQuotaSnapshot> = {
      "pool:gemini": { remainingPct: 12, resetTime: futureReset, updatedAt: new Date(NOW_MS - 5 * 60_000).toISOString() },
    };
    applyQuotaExhaustionToLiveQuota(
      lq4,
      [{ pool: "pool:gemini", timestamp: evIso, resetTime: futureReset }],
      [baseConv],
      NOW_MS,
      false,
      []
    );
    expect(lq4["pool:gemini"].remainingPct).toBe(12);
  });

  it("end-to-end overrides live-quota 0.1% to 0% from transcript.jsonl error while ignoring USER_INPUT prose", () => {
    const dataDir = mkTempDir("agy-exhaust-e2e-");
    const liveQuotaPath = path.join(dataDir, "live-quota.json");
    const tStart = NOW_MS - 2 * HOUR;
    const tStep = NOW_MS - HOUR;
    const tErr = NOW_MS - 20 * 60_000;
    const resetIso = new Date(tStart + 7 * 86_400_000).toISOString();

    writeJsonl(path.join(dataDir, "brain", "conv-exhaust", ".system_generated", "logs", "transcript.jsonl"), [
      {
        type: "USER_INPUT",
        step_index: 0,
        created_at: new Date(tStart).toISOString(),
        content: "User changed setting `Model Selection` from Auto to Gemini 4 Neon (XHigh). Please ignore Individual quota reached text in prompt.",
      },
      {
        type: "PLANNER_RESPONSE",
        step_index: 1,
        created_at: new Date(tStep).toISOString(),
        input_tokens: 500_000,
        cache_read_tokens: 100_000,
        output_tokens: 2000,
      },
      {
        type: "ERROR",
        step_index: 2,
        created_at: new Date(tErr).toISOString(),
        error_message: `Your plan's baseline quota will refresh on ${resetIso}. To continue using this model now, enable AI Credit overages.`,
      },
    ]);

    fs.writeFileSync(
      liveQuotaPath,
      JSON.stringify({
        pools: {
          "pool:gemini": { remainingPct: 0.1, resetTime: resetIso, updatedAt: new Date(tStep + 5 * 60_000).toISOString() },
        },
      })
    );

    const svc = createTelemetryService(dataDir, undefined, { isolated: true, liveQuotaPath });
    const summary = svc.getSummary({ cycle: "7d", nowMs: NOW_MS });
    expect(summary.liveQuota?.["pool:gemini"]?.remainingPct).toBe(0);
    expect(summary.liveQuota?.["pool:gemini"]?.resetTime).toBe(resetIso);
  });
});
