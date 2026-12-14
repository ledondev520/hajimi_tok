/**
 * Input: vitest 断言工具、node:crypto/fs/os/path/sqlite/zlib/url、server/{piScanner,opencodeScanner,scannerParsers,protobuf,sources,multiSource,peerLedger} 与 scripts/peer-push.mjs 导出纯函数。
 * Output: 验证 Pi/omp JSONL 解析（含 omp 标题、inheritedThroughEntryId 防复算、标记缺失 fail-open 与旧版 tan-fork-boundary）与 OpenCode SQLite（providerID=google-ai-plan）只读采集、四模型官方牌价核算与增量缓存、零凭证发现与多源服务严格拆源隔离、副机账本隔离及脱敏 peer-push 载荷与增量补丁。
 * Pos: Pi Google AI Ultra 独立数据源（server/piScanner.ts 链路）端到端单元测试套件（tests/piSource.test.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import zlib from "node:zlib";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMultiSourceTelemetryService } from "../server/multiSource";
import {
  createPeerLedgerScanner, hashAccountEmail, readPeerLiveQuotaSnapshots, writePeerLedgersToDir,
} from "../server/peerLedger";
import {
  OMP_GOOGLE_AI_ULTRA_LABEL,
  OMP_GOOGLE_AI_ULTRA_SOURCE_ID,
  createPiTelemetryScanner,
  hasPiGoogleAiUltraSessions,
  listPiSessionFiles,
  parsePiSessionFile,
} from "../server/piScanner";
import {
  OPENCODE_GOOGLE_AI_PLAN_LABEL,
  OPENCODE_GOOGLE_AI_PLAN_PROVIDER,
  OPENCODE_GOOGLE_AI_PLAN_SOURCE_ID,
  createOpenCodeTelemetryScanner,
  hasOpenCodeGoogleAiPlanSessions,
  scanOpenCodeGoogleAiPlanDb,
} from "../server/opencodeScanner";
import { concatBytes, encodeBytesField, encodeStringField, encodeVarintField } from "../server/protobuf";
import { getFileSig } from "../server/scannerParsers";
import { discoverLocalDataSources } from "../server/sources";
import type { ConversationDetail } from "../src/types/telemetry";

const NOW_MS = Date.parse("2026-11-28T05:00:00.000Z"); // 全部断言共用的固定观测时刻
const HOUR = 3_600_000;
const realSetTimeout = globalThis.setTimeout.bind(globalThis); // 假时钟下仍可等待真实 I/O 完成
const tempDirs: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

/** 构造临时沙箱目录并纳入自动清理 */
function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** 逐行 JSON 序列化写入 JSONL 会话文件（自动建父目录，末尾恒有换行） */
function writeJsonl(file: string, lines: Array<Record<string, unknown>>): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
}

/** 构造单条 Pi assistant 消息行（usage.cost 恒为 999，用于验证解析层彻底忽略 Pi 自带费用） */
function piAssistant(o: {
  tsMs: number; provider?: string; model?: string; thinkingLevel?: string; stopReason?: string;
  input?: number; cacheWrite?: number; cacheRead?: number; output?: number; reasoning?: number;
  totalTokens?: number; durationMs?: number; content?: unknown[];
}): Record<string, unknown> {
  return {
    type: "message", timestamp: new Date(o.tsMs).toISOString(),
    message: {
      role: "assistant", provider: o.provider ?? "google-ai-ultra",
      ...(o.model ? { model: o.model } : {}), ...(o.thinkingLevel ? { thinkingLevel: o.thinkingLevel } : {}),
      stopReason: o.stopReason ?? "stop", durationMs: o.durationMs ?? 0, content: o.content ?? [],
      usage: {
        input: o.input ?? 0, cacheWrite: o.cacheWrite ?? 0, cacheRead: o.cacheRead ?? 0,
        output: o.output ?? 0, reasoning: o.reasoning ?? 0, totalTokens: o.totalTokens ?? 0, cost: 999,
      },
    },
  };
}

/** 构造单步 google-ai-ultra Pi 会话（供多源与 peer-push 场景复用） */
function piSingleSessionLines(convId: string, tsMs: number): Array<Record<string, unknown>> {
  return [
    { type: "session", id: convId, timestamp: new Date(tsMs - HOUR).toISOString(), cwd: "/Users/demo/proj-pi" },
    piAssistant({ tsMs, model: "gemini-4-neon", input: 1000, output: 500, totalTokens: 1500 }),
  ];
}

/** 生成最小合法 gen_metadata Protobuf 二进制（复用 multiSource.test.ts 同构编码） */
function buildMockGenBlob(o: { input: number; cache: number; output: number; thinking: number; response: number; modelId: string; modelName: string }): Uint8Array {
  const usage = concatBytes(encodeVarintField(2, o.input), encodeVarintField(3, o.output), encodeVarintField(5, o.cache), encodeVarintField(9, o.thinking), encodeVarintField(10, o.response));
  const mapStep = concatBytes(encodeStringField(1, "last_step_index"), encodeStringField(2, "0"));
  const inner = concatBytes(encodeBytesField(4, usage), encodeStringField(19, o.modelId), encodeBytesField(20, mapStep), encodeStringField(21, o.modelName));
  return encodeBytesField(1, inner);
}

/** 在指定 AntiGravity 数据目录下写入 1 条真实可读 SQLite 会话 */
function seedAntigravityDataDir(dataDir: string, o: {
  conversationId: string; title: string; workspace: string; modelId: string; modelName: string;
  input: number; cache: number; output: number; timestampMs: number;
}): void {
  const convDir = path.join(dataDir, "conversations");
  fs.mkdirSync(convDir, { recursive: true });
  const summaryDb = new DatabaseSync(path.join(dataDir, "conversation_summaries.db"));
  summaryDb.exec(`CREATE TABLE IF NOT EXISTS conversation_summaries (
    conversation_id text PRIMARY KEY, title text, step_count integer, last_modified_time text,
    workspace_uris text, status text, agent_name text, parent_conversation_id text, nesting_depth integer);`);
  summaryDb.prepare("INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(o.conversationId, o.title, 1, new Date(o.timestampMs).toISOString(), JSON.stringify([`file:///Users/demo/${o.workspace}`]), "done", "", "", 0);
  summaryDb.close();
  const convDb = new DatabaseSync(path.join(convDir, `${o.conversationId}.db`));
  convDb.exec("CREATE TABLE IF NOT EXISTS gen_metadata (idx integer PRIMARY KEY, data blob, size integer);");
  const blob = buildMockGenBlob({ input: o.input, cache: o.cache, output: o.output, thinking: Math.floor(o.output * 0.4), response: o.output - Math.floor(o.output * 0.4), modelId: o.modelId, modelName: o.modelName });
  convDb.prepare("INSERT INTO gen_metadata VALUES (0, ?, ?)").run(blob, blob.byteLength);
  convDb.close();
}

/** 构造副机账本所需的最小脱敏会话明细 */
function makePeerConv(id: string, tsMs: number, tokens: number): ConversationDetail {
  const iso = new Date(tsMs).toISOString();
  return {
    conversationId: id, title: id, firstPromptPreview: "", workspaceUri: "", workspaceName: "Office", workspacePath: "",
    parentConversationId: "", nestingDepth: 0, agentName: "", archived: false, status: "done",
    createdAt: iso, lastModifiedAt: iso, models: ["Gemini 4 Neon (High)"], primaryModel: "Gemini 4 Neon (High)",
    callCount: 1, stepCount: 1, inputTokens: tokens, cacheReadTokens: 0, outputTokens: 0,
    thinkingTokens: 0, responseTokens: 0, totalTokens: tokens, cacheHitRate: 0,
    peakContextUsed: tokens, latestContextUsed: tokens, contextLimit: 0, totalLatencyMs: 0,
    estimatedCostUsd: 0.01, cacheSavedUsd: 0, subagentCount: 0, toolUsageCounts: {},
    steps: [{ callIndex: 0, stepIndex: 0, timestamp: iso, modelId: "gemini-4-neon-high", modelName: "Gemini 4 Neon (High)", inputTokens: tokens, cacheReadTokens: 0, outputTokens: 0, thinkingTokens: 0, responseTokens: 0, totalTokens: tokens, contextUsed: tokens, contextLimit: 0, latencyMs: 0, ttftMs: 0, toolNames: [], estimatedCostUsd: 0.01, cacheSavedUsd: 0, dataSource: "db" as const }],
  };
}

/** 解压扫描缓存 gz 并返回逐条 tuple（跳过 header 行） */
function readCacheTuples(cachePath: string): unknown[][] {
  const buf = zlib.gunzipSync(fs.readFileSync(cachePath));
  return buf.toString("utf8").split("\n").filter(Boolean).slice(1).map((l) => JSON.parse(l) as unknown[]);
}

/** 双金额断言（9 位精度容差，规避二进制浮点尾差） */
function expectPair(a: number, b: number, ea: number, eb: number): void {
  expect(a).toBeCloseTo(ea, 9);
  expect(b).toBeCloseTo(eb, 9);
}
describe("Pi JSONL parsing, provider filter & pricing (server/piScanner.ts)", () => {
  it("recursively scans nested sessions, filters qwen4 strictly, skips error timeouts, and matches official pricing exactly", () => {
    const root = mkTempDir("agy-pi-parse-");
    const sessionsDir = path.join(root, "sessions");
    const qwenFile = path.join(sessionsDir, "qwen-only.jsonl");
    const file = path.join(sessionsDir, "nested", "deep", "pi-multi.jsonl");
    writeJsonl(qwenFile, [
      { type: "session", id: "pi-sess-qwen", timestamp: new Date(NOW_MS - 6 * HOUR).toISOString(), cwd: "/Users/demo/qwen" },
      piAssistant({ tsMs: NOW_MS - 6 * HOUR, provider: "qwen4", model: "qwen4-max", input: 888000, cacheRead: 888000, output: 888000, totalTokens: 2664000 }),
    ]);
    writeJsonl(file, [
      { type: "session", id: "pi-sess-multimodel", timestamp: new Date(NOW_MS - 5 * HOUR).toISOString(), cwd: "/Users/demo/.t3/worktrees/hajimi_tok/feat-x" },
      { type: "session_info", name: "Secret Pi Title" },
      { type: "model_change", provider: "qwen4", modelId: "qwen4-max" },
      { type: "model_change", provider: "google-ai-ultra", modelId: "google-ai-ultra/gemini-4-neon" },
      { type: "message", timestamp: new Date(NOW_MS - 5 * HOUR + 1000).toISOString(), message: { role: "user", content: "<t3_code_instructions>INSTR</t3_code_instructions>Hello <runtime_info>RI</runtime_info> world" } },
      piAssistant({ tsMs: NOW_MS - 4 * HOUR, model: "google-ai-ultra/gemini-4-neon", thinkingLevel: "high", input: 1200, cacheRead: 50000, output: 4000, reasoning: 8000, totalTokens: 63200, durationMs: 1000, content: [{ type: "toolCall", name: "read" }, { type: "text", text: "ok" }] }),
      piAssistant({ tsMs: NOW_MS - 3 * HOUR, model: "gemini-4-hydrogen", input: 800, cacheWrite: 200, cacheRead: 20000, output: 2000, reasoning: 5000, totalTokens: 28000, durationMs: 2000, content: [{ type: "toolCall", name: "bash" }] }),
      piAssistant({ tsMs: NOW_MS - 2 * HOUR, model: "gemini-4-carbon", input: 5000, cacheRead: 10000, output: 2000, reasoning: 0, totalTokens: 17000, durationMs: 1500, content: [{ type: "toolCall", name: "bash" }, { type: "toolCall", name: "read" }] }),
      piAssistant({ tsMs: NOW_MS - 1 * HOUR, model: "google-ai-ultra/gemini-3.5-flash-lite", input: 100000, cacheRead: 200000, output: 5000, reasoning: 1000, totalTokens: 305000, durationMs: 3000, content: [{ type: "toolCall", name: "edit" }] }),
      piAssistant({ tsMs: NOW_MS - 50 * 60_000, provider: "qwen4", model: "qwen4-max", input: 999000, cacheRead: 999000, output: 999000, totalTokens: 2997000 }),
      piAssistant({ tsMs: NOW_MS - 40 * 60_000, model: "gemini-4-neon", stopReason: "error", durationMs: 45000 }),
    ]);

    // 递归扫描：嵌套子目录 .jsonl 全部收集且按路径升序
    expect(listPiSessionFiles(sessionsDir)).toEqual([qwenFile, file].sort());
    // 纯 qwen4 会话：解析返回 null，快速探测返回 false
    expect(parsePiSessionFile(qwenFile)).toBeNull();
    const qwenRoot = mkTempDir("agy-pi-qwen-root-");
    writeJsonl(path.join(qwenRoot, "q.jsonl"), [
      { type: "session", id: "q", timestamp: new Date(NOW_MS).toISOString(), cwd: "" },
      piAssistant({ tsMs: NOW_MS, provider: "qwen4", model: "qwen4-max", input: 100, output: 100, totalTokens: 200 }),
    ]);
    expect(hasPiGoogleAiUltraSessions(qwenRoot)).toBe(false);
    expect(hasPiGoogleAiUltraSessions(sessionsDir)).toBe(true);

    const conv = parsePiSessionFile(file)!;
    // 严格 provider 过滤：qwen4 的 2,997,000 token 与 model_change 全部排除
    expect(conv.conversationId).toBe("pi-sess-multimodel");
    expect([conv.callCount, conv.stepCount, conv.totalTokens, conv.inputTokens, conv.cacheReadTokens, conv.outputTokens, conv.thinkingTokens, conv.responseTokens])
      .toEqual([4, 4, 413200, 107200, 280000, 26000, 14000, 12000]);
    expect(conv.cacheHitRate).toBeCloseTo(280000 / 387200, 9);
    // 忽略 usage.cost 全 999，直接按官方牌价重算：0.1911 + 0.0555 + 0.062 + 0.017
    expect(conv.estimatedCostUsd).toBeCloseTo(0.3256, 9);
    expect(conv.cacheSavedUsd).toBeCloseTo(0.224, 9);
    expect([conv.contextLimit, conv.peakContextUsed, conv.latestContextUsed]).toEqual([1_048_576, 300000, 300000]);
    // 超时 error 且 0 token 的记录被跳过：45000ms 不拉高总时延
    expect(conv.totalLatencyMs).toBe(7500);
    expect(conv.toolUsageCounts).toEqual({ read: 2, bash: 2, edit: 1 });
    expect(conv.models[0]).toBe("Gemini 3.5 Flash-Lite");
    expect(conv.primaryModel).toBe("Gemini 3.5 Flash-Lite");
    expect(conv.models.some((m) => m.toLowerCase().includes("qwen"))).toBe(false);
    expect(conv.status).toBe("done");
    expect([conv.sourceId, conv.sourceLabel, conv.title, conv.firstPromptPreview]).toEqual(["pi:google-ai-ultra", "Pi · Google AI Ultra", "Secret Pi Title", "Hello world"]);
    // 工作区归一化：T3 worktree 路径归并到项目名
    expect([conv.workspaceName, conv.workspacePath]).toEqual(["hajimi_tok", "/Users/demo/.t3/worktrees/hajimi_tok/feat-x"]);
    // 步级精确核算：gemini-4-neon $3/$0.15/$15（thinkingLevel 后缀 + 前缀剥离）
    expect([conv.steps[0].modelName, conv.steps[0].modelId, conv.steps[0].contextUsed, conv.steps[0].contextLimit, conv.steps[0].toolNames])
      .toEqual(["Gemini 4 Neon (High)", "google-ai-ultra/gemini-4-neon", 51200, 1_048_576, ["read"]]);
    expect([conv.steps[0].inputTokens, conv.steps[0].cacheReadTokens, conv.steps[0].outputTokens, conv.steps[0].thinkingTokens, conv.steps[0].responseTokens, conv.steps[0].totalTokens])
      .toEqual([1200, 50000, 12000, 8000, 4000, 63200]);
    expectPair(conv.steps[0].estimatedCostUsd, conv.steps[0].cacheSavedUsd, 0.1911, 0.1425);
    // gemini-4-hydrogen $1.5/$0.075/$7.5（cacheWrite 并入 inputTokens）
    expect(conv.steps[1].modelName).toBe("Gemini 4 Hydrogen");
    expect([conv.steps[1].inputTokens, conv.steps[1].outputTokens, conv.steps[1].thinkingTokens, conv.steps[1].responseTokens, conv.steps[1].toolNames])
      .toEqual([1000, 7000, 5000, 2000, ["bash"]]);
    expectPair(conv.steps[1].estimatedCostUsd, conv.steps[1].cacheSavedUsd, 0.0555, 0.0285);
    // gemini-4-carbon $4/$0.20/$20（reasoning 0 走 min/max 拆分分支）
    expect(conv.steps[2].modelName).toBe("Gemini 4 Carbon");
    expect([conv.steps[2].thinkingTokens, conv.steps[2].responseTokens, conv.steps[2].outputTokens, conv.steps[2].toolNames])
      .toEqual([0, 2000, 2000, ["bash", "read"]]);
    expectPair(conv.steps[2].estimatedCostUsd, conv.steps[2].cacheSavedUsd, 0.062, 0.038);
    // gemini-3.5-flash-lite $0.10/$0.025/$0.40
    expect(conv.steps[3].modelName).toBe("Gemini 3.5 Flash-Lite");
    expect([conv.steps[3].inputTokens, conv.steps[3].outputTokens, conv.steps[3].thinkingTokens, conv.steps[3].responseTokens, conv.steps[3].toolNames])
      .toEqual([100000, 5000, 1000, 4000, ["edit"]]);
    expectPair(conv.steps[3].estimatedCostUsd, conv.steps[3].cacheSavedUsd, 0.017, 0.015);
  });

  it("incrementally scans by file fingerprint, persists to disk cache, and evicts deleted files", async () => {
    const root = mkTempDir("agy-pi-inc-");
    const sessionsDir = path.join(root, "sessions");
    const file = path.join(sessionsDir, "a", "s1.jsonl");
    writeJsonl(file, [
      { type: "session", id: "pi-sess-inc", timestamp: new Date(NOW_MS - HOUR).toISOString(), cwd: "/Users/demo/proj-inc" },
      piAssistant({ tsMs: NOW_MS - HOUR, model: "gemini-4-neon", input: 1000, output: 500, totalTokens: 1500 }),
    ]);
    const cachePath = path.join(root, "scan-cache", "pi.json.gz");
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const scanner = createPiTelemetryScanner(sessionsDir, undefined, cachePath);

    const snap1 = scanner.scan();
    expect(snap1.version).toBe(1);
    expect(snap1.conversations).toHaveLength(1);
    expect(snap1.conversations[0].totalTokens).toBe(1500);
    // 首次扫描同步落盘：缓存条目指纹与总量正确
    let tuples = readCacheTuples(cachePath);
    expect(tuples).toHaveLength(1);
    expect(tuples[0][0]).toBe(file);
    expect(tuples[0][1]).toBe(getFileSig(file));
    expect((tuples[0][3] as { totalTokens: number }).totalTokens).toBe(1500);

    // 未改动文件命中指纹缓存：TTL 过后重扫仍不递增 version
    vi.advanceTimersByTime(4100);
    expect(scanner.scan().version).toBe(1);

    // 追加新步：指纹变化触发重解析，version 递增并反映新总量
    fs.appendFileSync(file, JSON.stringify(piAssistant({ tsMs: NOW_MS, model: "gemini-4-neon", input: 2000, output: 1000, totalTokens: 3000 })) + "\n");
    vi.advanceTimersByTime(4100);
    const snap3 = scanner.scan();
    expect([snap3.version, snap3.conversations[0].callCount, snap3.conversations[0].totalTokens]).toEqual([2, 2, 4500]);

    // 防抖异步落盘完成后：磁盘缓存反映新指纹与新总量
    await vi.advanceTimersByTimeAsync(8200);
    await new Promise((resolve) => realSetTimeout(resolve, 250));
    tuples = readCacheTuples(cachePath);
    expect(tuples).toHaveLength(1);
    expect(tuples[0][1]).toBe(getFileSig(file));
    expect((tuples[0][3] as { totalTokens: number }).totalTokens).toBe(4500);

    // 删除文件自动淘汰：version 递增且会话清零
    fs.rmSync(file);
    vi.advanceTimersByTime(4100);
    const snap4 = scanner.scan();
    expect([snap4.version, snap4.conversations.length, snap4.health.transcriptCount]).toEqual([3, 0, 0]);
  });
});

describe("Zero-credential discovery & strict source isolation (server/sources.ts + server/multiSource.ts)", () => {
  /** 搭建 t3:antigravity + pi:google-ai-ultra 双源沙箱（含非法 JSON auth.json 诱饵） */
  function setupDualSourceHome(): { homeDir: string; t3Root: string; stateRoot: string; sessionsDir: string; sharedFile: string } {
    const homeDir = mkTempDir("agy-pi-home-");
    const t3Root = path.join(homeDir, ".t3", "userdata");
    const stateRoot = path.join(homeDir, ".hamiji-sta");
    const sessionsDir = path.join(homeDir, ".pi", "agent", "sessions");
    const hash = crypto.createHash("sha256").update("antigravity").digest("hex");
    const acpDir = path.join(t3Root, "providers", "antigravity", hash, "antigravity-acp");
    fs.mkdirSync(t3Root, { recursive: true });
    fs.writeFileSync(path.join(t3Root, "settings.json"), JSON.stringify({ providerInstances: { antigravity: { driver: "antigravity", displayName: "Main Account" } } }));
    fs.mkdirSync(path.join(acpDir, "log"), { recursive: true });
    fs.writeFileSync(path.join(acpDir, "log", "acp.log"), "applyAuthResult: email=me@example.com, authMethod=consumer\n");
    // 非法 JSON 诱饵：含敏感 token 与 T3 相同邮箱，发现层绝不读取
    fs.mkdirSync(path.join(homeDir, ".pi", "agent"), { recursive: true });
    fs.writeFileSync(path.join(homeDir, ".pi", "agent", "auth.json"), '{"oauth":"ya29.SECRET-TOKEN","email":"me@example.com",,}\n');
    writeJsonl(path.join(sessionsDir, "nested", "pi-ms.jsonl"), piSingleSessionLines("pi-ms-sess", NOW_MS - HOUR));
    fs.mkdirSync(stateRoot, { recursive: true });
    fs.writeFileSync(
      path.join(stateRoot, "live-quota.json"),
      JSON.stringify({
        updatedAt: new Date(NOW_MS - 60_000).toISOString(), accountEmail: "me@example.com",
        pools: { "pool:gemini": { remainingPct: 62.1, resetTime: "2026-12-03T07:05:28Z", updatedAt: new Date(NOW_MS - 60_000).toISOString() } },
      })
    );
    const sharedFile = path.join(homeDir, "shared-resets.json");
    fs.writeFileSync(sharedFile, JSON.stringify([{ id: "s-1126", timestamp: "2026-11-26T07:04:48.000Z", pool: "gemini", note: "周四提前重置" }]));
    seedAntigravityDataDir(acpDir, { conversationId: "conv-ag-1", title: "AG Task", workspace: "ws-ag", modelId: "gemini-4-neon-high", modelName: "Gemini 4 Neon (High)", input: 20000, cache: 180000, output: 5000, timestampMs: NOW_MS - 30 * 60_000 });
    return { homeDir, t3Root, stateRoot, sessionsDir, sharedFile };
  }

  it("never reads auth.json: pi source carries no accountEmail/liveQuotaPath/stateDir and never merges with t3:antigravity", () => {
    const { homeDir, t3Root, stateRoot, sessionsDir } = setupDualSourceHome();
    const discovered = discoverLocalDataSources({ homeDir, t3UserdataDir: t3Root, stateRootDir: stateRoot });
    expect(discovered.map((d) => d.id).sort()).toEqual(["pi:google-ai-ultra", "t3:antigravity"]);
    const piSrc = discovered.find((d) => d.id === "pi:google-ai-ultra")!;
    expect(piSrc.kind).toBe("pi");
    expect(piSrc.dataDir).toBe(sessionsDir);
    // auth.json 诱饵与 T3 同邮箱：即使被读取也不得产生 accountEmail，更不得与 t3 归并
    expect(piSrc.accountEmail).toBeUndefined();
    expect(piSrc.liveQuotaPath).toBeUndefined();
    expect(piSrc.stateDir).toBeUndefined();
    const t3Src = discovered.find((d) => d.id === "t3:antigravity")!;
    expect(t3Src.accountEmail).toBe("me@example.com");
    expect(t3Src.liveQuotaPath).toBe(path.join(stateRoot, "live-quota.json"));
  });

  it("binds live quota and shared resets to Antigravity only while Pi stays quota-free", () => {
    const { homeDir, t3Root, stateRoot, sharedFile } = setupDualSourceHome();
    const svc = createMultiSourceTelemetryService("", undefined, { homeDir, t3UserdataDir: t3Root, stateRootDir: stateRoot, sharedResetsPath: sharedFile });

    // t3:antigravity 正常绑定 liveQuota 与周配额，7d 消耗完全不含 Pi token
    const t3Summary = svc.getSummary({ source: "t3:antigravity", cycle: "7d", nowMs: NOW_MS });
    expect(t3Summary.totals.totalTokens).toBe(205000);
    expect(t3Summary.quotaWindow?.windowStart).toBe("2026-11-26T07:04:48.000Z");
    expect(t3Summary.liveQuota?.["pool:gemini"]?.remainingPct).toBe(62.1);
    expect(t3Summary.liveQuota?.["pool:gemini"]?.poolTokensAtSample).toBe(205000);

    // Pi 源单账号视图：无 liveQuota，仅含自身 1500 token
    const piSummary = svc.getSummary({ source: "pi:google-ai-ultra", cycle: "7d", nowMs: NOW_MS });
    expect(piSummary.totals.totalTokens).toBe(1500);
    expect(piSummary.liveQuota).toBeUndefined();
    expect(piSummary.conversations.map((c) => c.sourceId)).toEqual(["pi:google-ai-ultra"]);
    // 全源视图：Pi 卡片无 weeklyQuota，t3 卡片照常带 live 周剩徽章；仅 1 个非 Pi 账号时对齐唯一 quotaWindow 且有 Pi 混入时不透传 liveQuota 防污染
    const all7d = svc.getSummary({ source: "all", cycle: "7d", nowMs: NOW_MS });
    const piCard = all7d.sources?.find((s) => s.id === "pi:google-ai-ultra");
    const t3Card = all7d.sources?.find((s) => s.id === "t3:antigravity");
    expect(piCard?.weeklyQuota).toBeUndefined();
    expect(t3Card?.weeklyQuota?.gemini?.remainingPct).toBe(62.1);
    expect(t3Card?.weeklyQuota?.gemini?.source).toBe("live");
    expect(all7d.quotaWindow?.windowStart).toBe("2026-11-26T07:04:48.000Z");
    expect(all7d.liveQuota).toBeUndefined();
    // 当筛选模型下 Pi 无消耗时，全源视图透传唯一非 Pi 账号的 liveQuota 供周校准复用
    const allClaude7d = svc.getSummary({ source: "all", cycle: "7d", model: "pool:claude", nowMs: NOW_MS });
    expect(allClaude7d.liveQuota?.["pool:gemini"]?.remainingPct).toBe(62.1);

    // 公共重置只落到 t3，Pi 源重置记录恒为空
    expect(svc.getResets?.("t3:antigravity").map((r) => r.id)).toEqual(["s-1126"]);
    expect(svc.getResets?.("pi:google-ai-ultra")).toEqual([]);
  });

  it("discovers Pi-only hosts without an empty native shell and never reads live-quota.json in single-source mode", () => {
    const homeDir = mkTempDir("agy-pi-only-");
    const stateRoot = path.join(homeDir, ".hamiji-sta");
    const t3Root = path.join(homeDir, ".t3", "userdata");
    writeJsonl(path.join(homeDir, ".pi", "agent", "sessions", "deep", "pi-only.jsonl"), piSingleSessionLines("pi-only-sess", NOW_MS - HOUR));
    fs.mkdirSync(stateRoot, { recursive: true });
    fs.writeFileSync(
      path.join(stateRoot, "live-quota.json"),
      JSON.stringify({ updatedAt: new Date(NOW_MS - 60_000).toISOString(), accountEmail: "me@example.com", pools: { "pool:gemini": { remainingPct: 99.9, resetTime: "", updatedAt: new Date(NOW_MS - 60_000).toISOString() } } })
    );
    const opts = { homeDir, t3UserdataDir: t3Root, stateRootDir: stateRoot };
    const discovered = discoverLocalDataSources(opts);
    expect(discovered.map((d) => d.id)).toEqual(["pi:google-ai-ultra"]);
    const svc = createMultiSourceTelemetryService("", undefined, opts);
    const summary = svc.getSummary({ cycle: "7d", nowMs: NOW_MS });
    expect(summary.activeSource).toBe("pi:google-ai-ultra");
    expect(summary.totals.totalTokens).toBe(1500);
    // 单源模式同样绝不读入 live-quota.json，也不产生空壳 native
    expect(summary.liveQuota).toBeUndefined();
    expect(summary.sources).toHaveLength(1);
    expect(summary.sources?.[0].weeklyQuota).toBeUndefined();
    expect(svc.getResets?.()).toEqual([]);
  });

  it("keeps Pi peer ledger accounts out of Antigravity scanners and live quota snapshots", () => {
    const root = mkTempDir("agy-pi-peer-");
    const peersDir = path.join(root, "peers");
    const key = hashAccountEmail("me@example.com")!;
    const iso = new Date(NOW_MS - 60_000).toISOString();
    writePeerLedgersToDir(peersDir, {
      "office-mac": {
        schemaVersion: 1, peerId: "office-mac", label: "Office", revision: "rev-pi-iso", syncedAt: iso,
        accounts: [
          {
            sourceId: "pi:google-ai-ultra", label: "Pi · Google AI Ultra", kind: "pi", accountKey: key,
            liveQuota: { "pool:pi": { remainingPct: 40, resetTime: "", updatedAt: iso } },
            conversations: [makePeerConv("pi-peer-conv", NOW_MS - HOUR, 1200)],
          },
          {
            sourceId: "t3:antigravity", label: "Main Account", accountKey: key,
            liveQuota: { "pool:gemini": { remainingPct: 55, resetTime: "", updatedAt: iso } },
            conversations: [makePeerConv("ag-peer-conv", NOW_MS - HOUR, 800)],
          },
        ],
      },
    });
    // matchAll 与 excludePi 双路径下，readPeerLiveQuotaSnapshots 均忽略 Pi 副机记录
    expect(Object.keys(readPeerLiveQuotaSnapshots(peersDir, { matchAll: true }, NOW_MS))).toEqual(["pool:gemini"]);
    expect(Object.keys(readPeerLiveQuotaSnapshots(peersDir, { accountKey: key, sourceId: "t3:antigravity", excludePi: true }, NOW_MS))).toEqual(["pool:gemini"]);
    // 副机扫描器：excludePi 与同 accountKey 混入两条路径均排除 Pi 账号，仅 sourceId 精确匹配可命中
    expect(createPeerLedgerScanner(peersDir, { accountKey: key, sourceId: "t3:antigravity", excludePi: true }).scan(true).conversations.map((c) => c.conversationId)).toEqual(["ag-peer-conv"]);
    expect(createPeerLedgerScanner(peersDir, { accountKey: key }).scan(true).conversations.map((c) => c.conversationId)).toEqual(["ag-peer-conv"]);
    expect(createPeerLedgerScanner(peersDir, { sourceId: "pi:google-ai-ultra" }).scan(true).conversations.map((c) => c.conversationId)).toEqual(["pi-peer-conv"]);
  });
});

describe("Anonymized peer-push payload & delta patches (scripts/peer-push.mjs)", () => {
  /** 脱敏副机账载荷最小类型契约（供 peer-push.mjs 动态导入断言复用） */
  interface PeerPushPayload {
    peerId: string; label: string; revision: string;
    accounts: Array<Record<string, unknown> & { sourceId: string; conversations: ConversationDetail[] }>;
  }
  it("keeps kind pi without accountKey/targetSourceId/liveQuota/weeklyQuota and fully anonymizes conversations", async () => {
    const mod = (await import(pathToFileURL(path.resolve("scripts/peer-push.mjs")).href)) as {
      buildPeerLedgerPayload: (cfg: Record<string, string>, discoverOpts: { homeDir: string; t3UserdataDir: string; stateRootDir: string; piSessionsDir: string; nowMs: number }) => PeerPushPayload;
      buildStateIndex: (remoteUrl: string, payload: Record<string, unknown>, cfgMeta: Record<string, unknown>) => { accounts: Record<string, { hasWeeklyQuota: boolean; hasLiveQuota: boolean }> };
      buildPeerAccountDelta: (prevAccounts: Record<string, Record<string, unknown>> | undefined, nextPayloadAccounts: PeerPushPayload["accounts"], nextStateAccounts: Record<string, Record<string, unknown>>) => { accountPatches: Array<Record<string, unknown>> };
    };

    const homeDir = mkTempDir("agy-pi-push-");
    const sessionsDir = path.join(homeDir, ".pi", "agent", "sessions");
    const t3Root = path.join(homeDir, ".t3", "userdata");
    const stateRoot = path.join(homeDir, ".hamiji-sta");
    const hash = crypto.createHash("sha256").update("antigravity").digest("hex");
    fs.mkdirSync(path.join(t3Root, "providers", "antigravity", hash, "antigravity-acp"), { recursive: true });
    fs.writeFileSync(path.join(t3Root, "settings.json"), JSON.stringify({ providerInstances: { antigravity: { driver: "antigravity", displayName: "Main Account" } } }));
    writeJsonl(path.join(sessionsDir, "pi-push.jsonl"), [
      { type: "session", id: "pi-sess-push", timestamp: new Date(NOW_MS - HOUR).toISOString(), cwd: "/Users/demo/.t3/worktrees/hajimi_tok/feat-x" },
      { type: "session_info", name: "Private Pi Notes" },
      { type: "message", timestamp: new Date(NOW_MS - HOUR + 1000).toISOString(), message: { role: "user", content: "Private prompt body" } },
      piAssistant({ tsMs: NOW_MS - HOUR + 2000, model: "gemini-4-neon", input: 1000, output: 500, totalTokens: 1500, durationMs: 500, content: [{ type: "toolCall", name: "bash" }] }),
    ]);

    const payload = mod.buildPeerLedgerPayload(
      { PEER_ID: "office-mac", PEER_LABEL: "Office", PEER_ANONYMIZE: "1", PEER_TARGET_SOURCE: "t3:antigravity" },
      { homeDir, t3UserdataDir: t3Root, stateRootDir: stateRoot, piSessionsDir: sessionsDir, nowMs: NOW_MS }
    );
    const piAcc = payload.accounts.find((a) => a.sourceId === "pi:google-ai-ultra")!;
    expect(piAcc).toBeDefined();
    // 即使配置 PEER_TARGET_SOURCE 且完全匿名，Pi 账号仍携带 kind 且四字段全缺
    expect(piAcc.kind).toBe("pi");
    expect(["accountKey", "targetSourceId", "liveQuota", "weeklyQuota"].some((k) => k in piAcc)).toBe(false);
    // 对照组：非 Pi 账号照常携带 targetSourceId
    const agAcc = payload.accounts.find((a) => a.sourceId === "t3:antigravity")!;
    expect(agAcc.targetSourceId).toBe("t3:antigravity");

    // 完全脱敏：零正文、零路径、零标题、零工具名
    const conv = piAcc.conversations[0];
    expect([conv.firstPromptPreview, conv.workspaceUri, conv.workspacePath]).toEqual(["", "", ""]);
    expect(conv.title).toBe(`Office 会话 (${conv.conversationId.slice(0, 6)})`);
    expect(conv.title).not.toContain("Private Pi Notes");
    expect(conv.toolUsageCounts).toEqual({});
    expect(conv.steps.every((s) => Array.isArray(s.toolNames) && s.toolNames.length === 0)).toBe(true);

    // 增量补丁：变更时正确透传 kind: "pi"，且状态索引不携带任何配额标记
    const nextState = mod.buildStateIndex("https://board.example.com", payload as unknown as Record<string, unknown>, { anonymize: true, maxDays: 14 });
    expect([nextState.accounts["pi:google-ai-ultra"].hasLiveQuota, nextState.accounts["pi:google-ai-ultra"].hasWeeklyQuota]).toEqual([false, false]);
    const delta = mod.buildPeerAccountDelta(undefined, payload.accounts, nextState.accounts as unknown as Record<string, Record<string, unknown>>);
    const piPatch = delta.accountPatches.find((p) => p.sourceId === "pi:google-ai-ultra")!;
    expect(piPatch).toBeDefined();
    expect([piPatch.kind, piPatch.accountKey, piPatch.targetSourceId]).toEqual(["pi", undefined, undefined]);
  });

  it("hides peer status chips that have zero conversations in the active source or model pool", () => {
    const homeDir = mkTempDir("pi-peer-filter-home-");
    const t3Root = path.join(homeDir, ".t3", "userdata");
    const stateRoot = path.join(homeDir, ".hamiji-sta");
    const sessionsDir = path.join(homeDir, ".pi", "agent", "sessions");
    const peersDir = path.join(stateRoot, "peers");
    const email = "owner@example.com";
    const t3Hash = crypto.createHash("sha256").update("antigravity").digest("hex");
    const t3Dir = path.join(t3Root, "providers", "antigravity", t3Hash, "antigravity-acp");
    fs.mkdirSync(t3Dir, { recursive: true });
    fs.writeFileSync(path.join(t3Root, "settings.json"), JSON.stringify({ providerInstances: { antigravity: { driver: "antigravity", displayName: "AGY Main", enabled: true } } }));
    fs.writeFileSync(path.join(t3Dir, "cli.log"), `applyAuthResult: email=${email}\nUsing file-based token storage\n`);
    seedAntigravityDataDir(t3Dir, {
      conversationId: "agy-local-1", title: "AGY Local", workspace: "app",
      modelId: "gemini-4-neon", modelName: "Gemini 4 Neon (High)", input: 8000, cache: 0, output: 2000, timestampMs: NOW_MS - HOUR,
    });
    writeJsonl(path.join(sessionsDir, "proj", "pi-local.jsonl"), piSingleSessionLines("pi-local-1", NOW_MS - HOUR));

    const tsMs = NOW_MS - 30 * 60_000;
    const tsIso = new Date(tsMs).toISOString();
    const claudeConv = {
      ...makePeerConv("air-agy", tsMs, 1200),
      models: ["Claude Opus 5.5 (High)"],
      primaryModel: "Claude Opus 5.5 (High)",
      steps: makePeerConv("air-agy", tsMs, 1200).steps.map((s) => ({ ...s, modelId: "claude-opus-5-5", modelName: "Claude Opus 5.5 (High)" })),
    };
    writePeerLedgersToDir(peersDir, {
      "office-mac": {
        schemaVersion: 1, peerId: "office-mac", label: "公司", revision: "r-off", syncedAt: tsIso,
        accounts: [
          { sourceId: "t3:antigravity", label: "AGY", accountKey: hashAccountEmail(email), conversations: [makePeerConv("off-agy", tsMs, 1200)] },
          { sourceId: "pi:google-ai-ultra", label: "Pi", kind: "pi", conversations: [makePeerConv("off-pi", tsMs, 1200)] },
        ],
      },
      "helena-macbook-air": {
        schemaVersion: 1, peerId: "helena-macbook-air", label: "air", revision: "r-air", syncedAt: tsIso,
        accounts: [
          { sourceId: "t3:antigravity", label: "AGY", accountKey: hashAccountEmail(email), conversations: [claudeConv] },
        ],
      },
    });

    const svc = createMultiSourceTelemetryService(undefined, undefined, { homeDir, t3UserdataDir: t3Root, stateRootDir: stateRoot, piSessionsDir: sessionsDir });
    const piSum = svc.getSummary({ source: "pi:google-ai-ultra", cycle: "7d", model: "pool:gemini", nowMs: NOW_MS });
    expect(piSum.peerStatuses?.map((p) => [p.peerId, p.conversationCount])).toEqual([["office-mac", 1]]);
    const piClaudeSum = svc.getSummary({ source: "pi:google-ai-ultra", cycle: "7d", model: "pool:claude", nowMs: NOW_MS });
    expect(piClaudeSum.peerStatuses).toBeUndefined();
    const agySum = svc.getSummary({ source: "t3:antigravity", cycle: "7d", nowMs: NOW_MS });
    expect(agySum.peerStatuses?.map((p) => p.peerId)).toEqual(["helena-macbook-air", "office-mac"]);
  });
});

describe("omp (Oh My Pi) & OpenCode Google AI Ultra sources (zero-guess upstream schemas)", () => {
  it("parses omp JSONL titles & inheritedThroughEntryId fork dedupe and isolates pi:omp from Antigravity quota", () => {
    const homeDir = mkTempDir("agy-omp-source-");
    const ompSessionsDir = path.join(homeDir, ".omp", "agent", "sessions");
    // 创建不可读 agent.db 凭证库模拟零凭证读取约束
    const agentDbPath = path.join(homeDir, ".omp", "agent", "agent.db");
    fs.mkdirSync(path.dirname(agentDbPath), { recursive: true });
    fs.writeFileSync(agentDbPath, "secret-dpop-key", { mode: 0o000 });

    try {
      const forkFile = path.join(ompSessionsDir, "omp-fork.jsonl");
      writeJsonl(forkFile, [
        { type: "session", id: "omp-sess-fork", title: "Initial OMP Title", inheritedThroughEntryId: "e-parent-2", timestamp: new Date(NOW_MS - 2 * HOUR).toISOString(), cwd: "/Users/demo/proj-omp" },
        { type: "title_change", title: "Renamed OMP Fork" },
        { type: "message", id: "e-parent-1", timestamp: new Date(NOW_MS - 2 * HOUR + 1000).toISOString(), message: { role: "user", content: "Parent user prompt" } },
        { ...piAssistant({ tsMs: NOW_MS - 2 * HOUR + 2000, model: "gemini-4-neon", input: 99_000, output: 9_000, totalTokens: 108_000 }), id: "e-parent-2" },
        // fork 之后的新步骤应被计费，付费 google provider 仍被严格排除
        { ...piAssistant({ tsMs: NOW_MS - HOUR, provider: "google", model: "gemini-4-neon", input: 50_000, output: 5_000, totalTokens: 55_000 }), id: "e-paid-key" },
        { ...piAssistant({ tsMs: NOW_MS - HOUR + 5000, model: "gemini-flash-lite-latest", input: 2_000, output: 1_000, totalTokens: 3_000, thinkingLevel: "low" }), id: "e-child-1" },
      ]);

      const parsed = parsePiSessionFile(forkFile, undefined, { id: OMP_GOOGLE_AI_ULTRA_SOURCE_ID, label: OMP_GOOGLE_AI_ULTRA_LABEL })!;
      expect(parsed).not.toBeNull();
      expect(parsed.sourceId).toBe("pi:omp");
      expect(parsed.sourceLabel).toBe("omp · Google AI Ultra");
      expect(parsed.title).toBe("Renamed OMP Fork");
      expect(parsed.steps).toHaveLength(1);
      expect(parsed.totalTokens).toBe(3_000);
      expect(parsed.steps[0].modelName).toBe("Gemini Flash-Lite (Low)");

      const sources = discoverLocalDataSources({ homeDir });
      expect(sources).toHaveLength(1);
      expect(sources[0]).toMatchObject({ id: "pi:omp", label: "omp · Google AI Ultra", kind: "pi", dataDir: ompSessionsDir });

      const svc = createMultiSourceTelemetryService(undefined, undefined, { homeDir, isolated: true });
      const sum = svc.getSummary({ source: "pi:omp", cycle: "7d", nowMs: NOW_MS });
      expect(sum.totals.totalTokens).toBe(3_000);
      expect(sum.liveQuota).toBeUndefined();
    } finally {
      fs.chmodSync(agentDbPath, 0o600);
    }
  });

  it("keeps new omp usage when inheritedThroughEntryId is absent, and skips only the legacy tan-fork prefix", () => {
    const dir = mkTempDir("agy-omp-inherit-");
    const missingFile = path.join(dir, "missing-marker.jsonl");
    writeJsonl(missingFile, [
      { type: "session", id: "omp-missing", inheritedThroughEntryId: "e-not-in-file", timestamp: new Date(NOW_MS - HOUR).toISOString() },
      { ...piAssistant({ tsMs: NOW_MS - 30 * 60_000, model: "gemini-4-neon", input: 4_000, output: 1_000, totalTokens: 5_000 }), id: "e-new" },
    ]);
    const missing = parsePiSessionFile(missingFile, undefined, { id: OMP_GOOGLE_AI_ULTRA_SOURCE_ID, label: OMP_GOOGLE_AI_ULTRA_LABEL });
    expect(missing?.totalTokens).toBe(5_000);
    expect(missing?.steps).toHaveLength(1);

    const legacyFile = path.join(dir, "tan-boundary.jsonl");
    writeJsonl(legacyFile, [
      { type: "session", id: "omp-tan", parentSession: "parent-sess", timestamp: new Date(NOW_MS - 2 * HOUR).toISOString() },
      { ...piAssistant({ tsMs: NOW_MS - 2 * HOUR + 1000, model: "gemini-4-neon", input: 80_000, output: 8_000, totalTokens: 88_000 }), id: "e-copied" },
      { type: "custom", id: "tan-boundary", customType: "tan-fork-boundary" },
      { type: "model_change", id: "e-model", provider: "google-ai-ultra", modelId: "gemini-4-hydrogen" },
      { ...piAssistant({ tsMs: NOW_MS - HOUR, input: 2_500, output: 500, totalTokens: 3_000 }), id: "e-after" },
    ]);
    const legacy = parsePiSessionFile(legacyFile, undefined, { id: OMP_GOOGLE_AI_ULTRA_SOURCE_ID, label: OMP_GOOGLE_AI_ULTRA_LABEL });
    expect(legacy?.steps).toHaveLength(1);
    expect(legacy?.totalTokens).toBe(3_000);
    expect(legacy?.steps[0].modelName).toBe("Gemini 4 Hydrogen");
  });

  it("reads OpenCode opencode.db google-ai-plan rows read-only with fork dedupe, reasoning output split, and peer-push isolation", async () => {
    const homeDir = mkTempDir("agy-opencode-source-");
    const dbPath = path.join(homeDir, ".local", "share", "opencode", "opencode.db");
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE session_v2 (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        parent_id TEXT,
        fork_session_id TEXT,
        directory TEXT NOT NULL,
        title TEXT,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        time_archived INTEGER
      );
      CREATE TABLE session_message (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        type TEXT NOT NULL,
        seq INTEGER NOT NULL,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE TABLE credential (id TEXT PRIMARY KEY, secret TEXT);
      INSERT INTO credential VALUES ('cred_1', 'must-never-be-read');
    `);

    const tBase = NOW_MS - 2 * HOUR;
    const insSess = db.prepare("INSERT INTO session_v2 VALUES (?, 'proj1', ?, ?, ?, ?, ?, ?, ?)");
    const insMsg = db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)");

    // 1. 主会话（含 Neon Ultra + 付费 google API Key + 0-token 报错）
    insSess.run("ses_main", null, null, "/Users/demo/app-oc", "OpenCode Main", tBase, tBase + 10_000, null);
    insMsg.run("msg_1", "ses_main", "assistant", 1, tBase + 1000, tBase + 4000, JSON.stringify({
      model: { providerID: OPENCODE_GOOGLE_AI_PLAN_PROVIDER, id: "gemini-4-neon", variant: "xhigh" },
      tokens: { input: 1000, output: 400, reasoning: 600, cache: { read: 2000, write: 500 } },
      time: { created: tBase + 1000, firstToken: tBase + 1500, completed: tBase + 4000 },
      finish: "stop",
      content: [{ type: "tool", name: "bash" }, { type: "text", text: "done" }],
    }));
    insMsg.run("msg_paid", "ses_main", "assistant", 2, tBase + 5000, tBase + 6000, JSON.stringify({
      model: { providerID: "google", id: "gemini-4-neon" },
      tokens: { input: 99_000, output: 9_000, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: tBase + 5000, completed: tBase + 6000 },
    }));
    insMsg.run("msg_err0", "ses_main", "assistant", 3, tBase + 7000, tBase + 7000, JSON.stringify({
      model: { providerID: OPENCODE_GOOGLE_AI_PLAN_PROVIDER, id: "gemini-4-neon" },
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      error: { name: "TimeoutError" },
    }));

    // 2. Fork 会话：早于 fork time_created 的继承消息不复算，仅统计之后的新消息
    insSess.run("ses_fork", null, "ses_main", "/Users/demo/app-oc", null, tBase + 20_000, tBase + 25_000, null);
    insMsg.run("msg_fu", "ses_fork", "user", 1, tBase + 19_000, tBase + 19_000, JSON.stringify({ text: "Fallback OpenCode Prompt" }));
    insMsg.run("msg_f_old", "ses_fork", "assistant", 2, tBase + 10_000, tBase + 10_000, JSON.stringify({
      model: { providerID: OPENCODE_GOOGLE_AI_PLAN_PROVIDER, id: "gemini-4-carbon" },
      tokens: { input: 88_000, output: 8_000, reasoning: 0, cache: { read: 0, write: 0 } },
    }));
    insMsg.run("msg_f_new", "ses_fork", "assistant", 3, tBase + 22_000, tBase + 23_000, JSON.stringify({
      model: { providerID: OPENCODE_GOOGLE_AI_PLAN_PROVIDER, id: "gemini-4-hydrogen", variant: "high" },
      tokens: { input: 500, output: 200, reasoning: 300, cache: { read: 0, write: 0 } },
    }));

    // 3. 关联子会话与孤儿子会话（父会话未走 Ultra）
    insSess.run("ses_child", "ses_main", null, "/Users/demo/app-oc", "Subagent", tBase + 30_000, tBase + 31_000, null);
    insMsg.run("msg_c1", "ses_child", "assistant", 1, tBase + 30_500, tBase + 31_000, JSON.stringify({
      model: { providerID: OPENCODE_GOOGLE_AI_PLAN_PROVIDER, id: "gemini-3.5-flash-lite" },
      tokens: { input: 400, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
    }));
    insSess.run("ses_orphan", "ses_non_ultra_parent", null, "/Users/demo/app-oc", "Orphan Child", tBase + 32_000, tBase + 33_000, null);
    insMsg.run("msg_o1", "ses_orphan", "assistant", 1, tBase + 32_500, tBase + 33_000, JSON.stringify({
      model: { providerID: OPENCODE_GOOGLE_AI_PLAN_PROVIDER, id: "gemini-4-carbon" },
      tokens: { input: 300, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
    }));
    db.close();

    expect(hasOpenCodeGoogleAiPlanSessions(dbPath)).toBe(true);
    const { conversations } = scanOpenCodeGoogleAiPlanDb(dbPath);
    const byId = new Map(conversations.map((c) => [c.conversationId, c]));
    expect(byId.size).toBe(4);

    // 主会话：input=1000+500=1500, cacheRead=2000, output=400+600=1000 (thinking=600, response=400), total=4500
    const main = byId.get("ses_main")!;
    expect([main.inputTokens, main.cacheReadTokens, main.outputTokens, main.thinkingTokens, main.responseTokens, main.totalTokens]).toEqual([1500, 2000, 1000, 600, 400, 4500]);
    expect([main.steps[0].modelName, main.steps[0].latencyMs, main.steps[0].ttftMs]).toEqual(["Gemini 4 Neon (XHigh)", 3000, 500]);
    expect(main.toolUsageCounts).toEqual({ bash: 1 });
    expect(main.subagentCount).toBe(1);
    expect(main.sourceId).toBe(OPENCODE_GOOGLE_AI_PLAN_SOURCE_ID);
    expect(main.sourceLabel).toBe(OPENCODE_GOOGLE_AI_PLAN_LABEL);
    // Neon 官方价：$3/1M input, $0.15/1M cacheRead, $15/1M output
    expect(main.estimatedCostUsd).toBeCloseTo((1500 * 3 + 2000 * 0.15 + 1000 * 15) / 1e6, 8);

    // Fork 仅统计 22_000 的新消息，且无标题时回退 user 文本预览
    const fork = byId.get("ses_fork")!;
    expect([fork.totalTokens, fork.title, fork.steps[0].modelName]).toEqual([1000, "Fallback OpenCode Prompt", "Gemini 4 Hydrogen (High)"]);

    // 关联子会话保持 parentConversationId；孤儿子会话提升为顶层防丢失
    expect([byId.get("ses_child")!.parentConversationId, byId.get("ses_child")!.nestingDepth]).toEqual(["ses_main", 1]);
    expect([byId.get("ses_orphan")!.parentConversationId, byId.get("ses_orphan")!.nestingDepth]).toEqual(["", 0]);

    // 自动发现仅出现 OpenCode 源，不误建空 native 源；扫描器指纹缓存生效
    const discovered = discoverLocalDataSources({ homeDir });
    expect(discovered).toHaveLength(1);
    expect(discovered[0]).toMatchObject({ id: "pi:opencode", label: "OpenCode · Google AI Ultra", kind: "pi", dataDir: dbPath });
    const scanner = createOpenCodeTelemetryScanner(dbPath);
    const s1 = scanner.scan(false);
    expect(scanner.scan(false)).toBe(s1);

    // peer-push 脱敏推送同样保持 kind="pi" 严格隔离
    const pushMod = (await import(pathToFileURL(path.resolve("scripts/peer-push.mjs")).href)) as {
      buildPeerLedgerPayload: (cfg: Record<string, string>, opts: { homeDir: string; stateRootDir: string; nowMs: number }) => { accounts: Array<Record<string, unknown>> };
    };
    const payload = pushMod.buildPeerLedgerPayload(
      { PEER_ID: "laptop", PEER_LABEL: "Laptop", PEER_ANONYMIZE: "1", PEER_TARGET_SOURCE: "native" },
      { homeDir, stateRootDir: path.join(homeDir, ".hamiji-sta"), nowMs: NOW_MS }
    );
    const ocAcc = payload.accounts.find((a) => a.sourceId === "pi:opencode")!;
    expect(ocAcc).toBeDefined();
    expect(ocAcc.kind).toBe("pi");
    expect(["accountKey", "targetSourceId", "liveQuota", "weeklyQuota"].some((k) => k in ocAcc)).toBe(false);
  });
});