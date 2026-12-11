/**
 * Input: vitest 断言工具、node:fs/os/path/sqlite、server/{thirdPartyQuota,multiSource,opencodeScanner} 与 src/types/telemetry 类型契约。
 * Output: 验证第三方 Google AI Ultra 独立池（Pi / omp / OpenCode）$200 美元上限、30 天滚动窗口、429 报错识别与触顶/恢复逻辑，以及多源聚合与 Antigravity 隔离契约。
 * Pos: 第三方 Ultra 池上限与 429 触顶检测独立单元测试套件（tests/thirdPartyQuota.test.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { createMultiSourceTelemetryService } from "../server/multiSource";
import { OPENCODE_GOOGLE_AI_PLAN_PROVIDER } from "../server/opencodeScanner";
import {
  computeThirdPartyQuotaStatus,
  DEFAULT_THIRD_PARTY_CAP_USD,
  detectRateLimit429,
  resolveThirdPartyCapUsd,
} from "../server/thirdPartyQuota";
import type { ConversationDetail } from "../src/types/telemetry";

const NOW_MS = Date.parse("2026-11-28T05:00:00.000Z");
const HOUR = 3_600_000;
const tempDirs: string[] = [];

afterEach(() => {
  delete process.env.MITOK_THIRD_PARTY_CAP_USD;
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

  it("computes $200 cap, 30-day rolling window, and 429 active/sticky/recovery states accurately", () => {
    const partial = computeThirdPartyQuotaStatus({
      sourceConversations: [
        makeCostConv("c1", NOW_MS - 2 * HOUR, 80),
        makeCostConv("c-old", NOW_MS - 35 * 24 * HOUR, 150),
      ],
      nowMs: NOW_MS,
    });
    expect(partial.capUsd).toBe(200);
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
