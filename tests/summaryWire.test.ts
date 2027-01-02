/**
 * Input: vitest 与 deploy/remote-board/summaryWire.mjs。
 * Output: 验证首屏会话折叠后的主会话聚合数值精确保持。
 * Pos: 远程看板首屏载荷瘦身回归测试（tests/summaryWire.test.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { describe, expect, it } from "vitest";
import path from "node:path";
import { pathToFileURL } from "node:url";

describe("remote-board summary wire", () => {
  it("collapses subagent and same-thread rows while preserving exact rolled metrics", async () => {
    const { collapseConversationsForWire } = (await import(pathToFileURL(path.resolve("deploy/remote-board/summaryWire.mjs")).href)) as {
      collapseConversationsForWire: (items: Array<Record<string, unknown>>) => Array<Record<string, unknown>>;
    };
    const rows = [
      { conversationId: "root-old", t3ThreadId: "thread-1", title: "旧运行", lastModifiedAt: "2026-12-01T00:00:00.000Z", models: ["Gemini"], primaryModel: "Gemini", callCount: 2, inputTokens: 10, cacheReadTokens: 20, outputTokens: 5, thinkingTokens: 1, responseTokens: 4, totalTokens: 35, totalLatencyMs: 100, estimatedCostUsd: 0.1, cacheSavedUsd: 0.2, peakContextUsed: 30, contextLimit: 100, parentConversationId: "", subagentCount: 0 },
      { conversationId: "root-new", t3ThreadId: "thread-1", title: "新运行", lastModifiedAt: "2026-12-02T00:00:00.000Z", models: ["Gemini 2"], primaryModel: "Gemini 2", callCount: 3, inputTokens: 30, cacheReadTokens: 40, outputTokens: 6, thinkingTokens: 2, responseTokens: 4, totalTokens: 76, totalLatencyMs: 200, estimatedCostUsd: 0.3, cacheSavedUsd: 0.4, peakContextUsed: 50, contextLimit: 200, parentConversationId: "", subagentCount: 0 },
      { conversationId: "child-1", parentConversationId: "root-new", title: "子代理", lastModifiedAt: "2026-12-02T01:00:00.000Z", models: ["Gemini 2"], primaryModel: "Gemini 2", callCount: 1, inputTokens: 4, cacheReadTokens: 5, outputTokens: 2, thinkingTokens: 1, responseTokens: 1, totalTokens: 11, totalLatencyMs: 40, estimatedCostUsd: 0.05, cacheSavedUsd: 0.06, peakContextUsed: 12, contextLimit: 200, subagentCount: 0 },
    ];
    const wire = collapseConversationsForWire(rows);
    expect(wire).toHaveLength(1);
    expect(wire[0]).toMatchObject({ conversationId: "root-new", callCount: 6, inputTokens: 44, cacheReadTokens: 65, outputTokens: 13, totalTokens: 122, totalLatencyMs: 340, estimatedCostUsd: 0.45, subagentCount: 1, peakContextUsed: 50, contextLimit: 200 });
    expect(Number(wire[0].cacheSavedUsd)).toBeCloseTo(0.66, 10);
    expect(wire[0].models).toEqual(expect.arrayContaining(["Gemini", "Gemini 2"]));
    expect(wire[0].cacheHitRate).toBeCloseTo(65 / 109);
  });
});
