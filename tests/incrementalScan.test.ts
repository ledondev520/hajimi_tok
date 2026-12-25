/**
 * Input: vitest、node:fs/os/path/sqlite/http/zlib，以及 ../server/{aggregator,scannerParsers,scanner,piScanner,protobuf,app,multiSource}。
 * Output: 验证 transcript.jsonl 增量追加/半行/截断回退、SQLite gen_metadata 主键尾部增量扫描、主/Pi 扫描器闭包态磁盘种子防重复同步 gzipSync、已删会话自动转存永久历史账本保统计、conversation_summaries.db 瞬态失败保缓存防雪崩、getConversationDetail 15s~45s 后台异步刷新、GET /api/sources?lite=1 与静态 PNG ETag/304 缓存。
 * Pos: 活跃长会话增量解析与静态/元数据快路径单元测试套件（tests/incrementalScan.test.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import fs from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import zlib from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTelemetryService } from "../server/aggregator";
import { createTelemetryHttpServer } from "../server/app";
import { createMultiSourceTelemetryService } from "../server/multiSource";
import { createPiTelemetryScanner } from "../server/piScanner";
import { concatBytes, encodeBytesField, encodeStringField, encodeVarintField } from "../server/protobuf";
import { createTelemetryScanner } from "../server/scanner";
import { parseTranscriptJsonl, parseTranscriptJsonlIncremental } from "../server/scannerParsers";

const tempDirs: string[] = [];
const openServers: http.Server[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.clearAllTimers();
  vi.useRealTimers();
  while (openServers.length > 0) {
    const s = openServers.pop()!;
    await new Promise<void>((r) => s.close(() => r()));
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    if (fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });
  }
});

function makeGenBlob(input: number, cache: number, output: number, lastStepIndex: number): Uint8Array {
  const usage = concatBytes(
    encodeVarintField(2, input),
    encodeVarintField(3, output),
    encodeVarintField(5, cache),
    encodeVarintField(10, output),
  );
  const mapStep = concatBytes(encodeStringField(1, "last_step_index"), encodeStringField(2, String(lastStepIndex)));
  const inner = concatBytes(
    encodeStringField(2, "MODEL_CLAUDE_SONNET"),
    encodeBytesField(5, usage),
    encodeBytesField(13, mapStep),
    encodeStringField(21, "Claude Sonnet 4.6"),
  );
  return encodeBytesField(1, inner);
}

describe("parseTranscriptJsonlIncremental 增量尾部解析", () => {
  it("支持追加写、未封口半行安全合入与截断自动回退全量", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-inc-jsonl-"));
    tempDirs.push(dir);
    const file = path.join(dir, "transcript.jsonl");
    const fallback = "2026-12-08T01:00:00.000Z";
    const line1 = JSON.stringify({ type: "USER_INPUT", step_index: 0, created_at: "2026-12-08T01:00:01.000Z", content: "<user_request>hello world</user_request>" });
    const line2 = JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 1, created_at: "2026-12-08T01:00:05.000Z", input_tokens: 100, cache_read_tokens: 500, output_tokens: 40 });
    fs.writeFileSync(file, `${line1}\n${line2}\n`);

    const p1 = parseTranscriptJsonlIncremental(file, fallback, null);
    expect(p1.result.steps).toHaveLength(1);
    expect(p1.result.firstPromptPreview).toBe("hello world");

    // 1. 仅追加半行（无末尾换行），当前快照可见但游标不越界
    const line3 = JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 2, created_at: "2026-12-08T01:00:10.000Z", input_tokens: 120, cache_read_tokens: 800, output_tokens: 60 });
    const prevOffset = p1.tail!.byteOffset;
    fs.appendFileSync(file, line3);
    const p2 = parseTranscriptJsonlIncremental(file, fallback, p1.tail);
    expect(p2.result.steps).toHaveLength(2);
    expect(p2.tail!.byteOffset).toBe(prevOffset);

    // 2. 补齐换行并追加第 4 行，结果与全量解析严格一致（零重复）
    const line4 = JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 3, created_at: "2026-12-08T01:00:15.000Z", input_tokens: 150, cache_read_tokens: 900, output_tokens: 75 });
    fs.appendFileSync(file, `\n${line4}\n`);
    const p3 = parseTranscriptJsonlIncremental(file, fallback, p2.tail);
    const full = parseTranscriptJsonl(file, fallback);
    expect(p3.result.steps).toEqual(full.steps);
    expect(p3.result.maxStepIndex).toBe(full.maxStepIndex);
    expect(p3.result.latestAt).toBe(full.latestAt);

    // 3. 文件截断变小后自动回退全量解析
    fs.writeFileSync(file, `${line1}\n${line2}\n`);
    const p4 = parseTranscriptJsonlIncremental(file, fallback, p3.tail);
    expect(p4.result.steps).toHaveLength(1);
    expect(p4.result.steps[0].outputTokens).toBe(40);

    // 4. 同 inode 原地覆写且总字节变大（模拟头行改写），64B 尾部边界指纹命中失配并自动回退全量
    const line1Edited = JSON.stringify({ type: "USER_INPUT", step_index: 0, created_at: "2026-12-08T01:00:01.000Z", content: "<user_request>rewritten prompt with longer payload</user_request>" });
    fs.writeFileSync(file, `${line1Edited}\n${line2}\n`);
    const p5 = parseTranscriptJsonlIncremental(file, fallback, p4.tail);
    expect(p5.result.firstPromptPreview).toBe("rewritten prompt with longer payload");
    expect(p5.result.steps).toHaveLength(1);
  });
});

describe("createTelemetryScanner SQLite 主键尾部增量扫描", () => {
  it("活跃会话追加 gen_metadata 与 transcript 后增量结果与冷扫严格一致，截断重写自动回退", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-08T02:00:00.000Z"));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-inc-scan-"));
    tempDirs.push(root);
    const convId = "conv-tail-1";
    const convDir = path.join(root, "conversations");
    const logDir = path.join(root, "brain", convId, ".system_generated", "logs");
    fs.mkdirSync(convDir, { recursive: true });
    fs.mkdirSync(logDir, { recursive: true });

    const dbPath = path.join(convDir, `${convId}.db`);
    const jsonlPath = path.join(logDir, "transcript.jsonl");
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL DEFAULT 0)");
    db.prepare("INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)").run(0, makeGenBlob(100, 400, 50, 0), 1);
    db.prepare("INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)").run(1, makeGenBlob(120, 600, 60, 1), 1);
    db.close();
    fs.writeFileSync(
      jsonlPath,
      [
        JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 1, created_at: "2026-12-08T02:00:01.000Z", input_tokens: 100, cache_read_tokens: 400, output_tokens: 50 }),
        JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 2, created_at: "2026-12-08T02:00:02.000Z", input_tokens: 120, cache_read_tokens: 600, output_tokens: 60 }),
      ].join("\n") + "\n",
    );

    const scanner = createTelemetryScanner(root, undefined, null);
    const s1 = scanner.scan(false);
    expect(s1.conversations[0].callCount).toBe(2);

    // 1. 超过 4s TTL 后追加 1 条 gen_metadata 与 1 条 transcript 行，命中增量尾部路径
    vi.advanceTimersByTime(5000);
    const db2 = new DatabaseSync(dbPath);
    db2.prepare("INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)").run(2, makeGenBlob(140, 900, 80, 2), 1);
    db2.close();
    fs.appendFileSync(
      jsonlPath,
      JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 3, created_at: "2026-12-08T02:00:08.000Z", input_tokens: 140, cache_read_tokens: 900, output_tokens: 80 }) + "\n",
    );
    const s2 = scanner.scan(false);
    const fresh = createTelemetryScanner(root, undefined, null).scan(false);
    expect(s2.conversations[0].callCount).toBe(3);
    expect(s2.conversations[0].totalTokens).toBe(fresh.conversations[0].totalTokens);
    expect(s2.conversations[0].steps).toEqual(fresh.conversations[0].steps);

    // 2. 删除尾部行（maxIdx 回退）时自动回退全量读取
    vi.advanceTimersByTime(5000);
    const db3 = new DatabaseSync(dbPath);
    db3.exec("DELETE FROM gen_metadata WHERE idx >= 1");
    db3.close();
    fs.writeFileSync(
      jsonlPath,
      JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 1, created_at: "2026-12-08T02:00:01.000Z", input_tokens: 100, cache_read_tokens: 400, output_tokens: 50 }) + "\n",
    );
    const s3 = scanner.scan(false);
    expect(s3.conversations[0].callCount).toBe(1);
  });
});

describe("HTTP /api/sources?lite=1 与根静态 PNG ETag/304 缓存", () => {
  it("lite=1 仅返元数据不触发全历史聚合，静态 PNG 支持 max-age=86400 与 ETag 304", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-http-fast-"));
    tempDirs.push(dir);
    const staticDir = path.join(dir, "dist");
    fs.mkdirSync(staticDir, { recursive: true });
    fs.writeFileSync(path.join(staticDir, "icon.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    const dataDir = path.join(dir, "agy");
    fs.mkdirSync(dataDir, { recursive: true });
    const svc = createMultiSourceTelemetryService(dataDir, undefined, {
      isolated: true,
      sources: [{ id: "native", label: "本机账号", kind: "native", dataDir }],
    });
    const server = createTelemetryHttpServer(svc, { staticDir });
    openServers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;

    const liteRes = await fetch(`${base}/api/sources?lite=1`);
    expect(liteRes.status).toBe(200);
    const liteBody = (await liteRes.json()) as { sources: Array<{ id: string; label: string }> };
    expect(liteBody.sources).toEqual([{ id: "native", label: "本机账号", kind: "native", dataDir }]);

    const png1 = await fetch(`${base}/icon.png`);
    expect(png1.status).toBe(200);
    expect(png1.headers.get("cache-control")).toBe("public, max-age=86400");
    const etag = png1.headers.get("etag");
    expect(etag).toBeTruthy();

    const png2 = await fetch(`${base}/icon.png`, { headers: { "If-None-Match": etag! } });
    expect(png2.status).toBe(304);
  });
});

describe("扫描缓存防同步阻塞、summaryDb 容错与详情 stale-while-refresh 回归", () => {
  function writeSummaryDb(root: string, convId: string, title: string, stepCount = 1): string {
    const dbPath = path.join(root, "conversation_summaries.db");
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TABLE IF NOT EXISTS conversation_summaries (
      conversation_id TEXT PRIMARY KEY, title TEXT, step_count INTEGER, last_modified_time TEXT,
      workspace_uris TEXT, status TEXT, agent_name TEXT, parent_conversation_id TEXT, nesting_depth INTEGER
    );`);
    db.prepare("INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      convId, title, stepCount, "2026-12-08T02:00:00.000Z", "[]", "idle", "", "", 0
    );
    db.close();
    return dbPath;
  }

  function writeJsonlConv(root: string, convId: string, inputTokens = 100, ts = "2026-12-08T02:00:01.000Z"): string {
    const logDir = path.join(root, "brain", convId, ".system_generated", "logs");
    fs.mkdirSync(logDir, { recursive: true });
    const file = path.join(logDir, "transcript.jsonl");
    fs.writeFileSync(file, `${JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 1, created_at: ts, input_tokens: inputTokens, cache_read_tokens: 0, output_tokens: 10 })}\n`);
    return file;
  }

  it("主扫描器与 Pi 扫描器在首次冷建档或预热磁盘种子后，日常增量不再同步调用 gzipSync", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-08T02:00:00.000Z"));
    const gzipSpy = vi.spyOn(zlib, "gzipSync");

    // 1. 主扫描器：首次建档同步落盘 1 次，后续增量与重启加载种子后均为 0 次同步 gzipSync
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-seed-main-"));
    tempDirs.push(root);
    const cachePath = path.join(root, "scan-cache.json.gz");
    const jsonlPath = writeJsonlConv(root, "conv-seed-1");
    const sc1 = createTelemetryScanner(root, undefined, null, undefined, cachePath);
    expect(sc1.scan(false).conversations).toHaveLength(1);
    expect(gzipSpy).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(5000);
    fs.appendFileSync(jsonlPath, `${JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 2, created_at: "2026-12-08T02:00:06.000Z", input_tokens: 120, cache_read_tokens: 0, output_tokens: 12 })}\n`);
    expect(sc1.scan(false).conversations[0].callCount).toBe(2);
    expect(gzipSpy).toHaveBeenCalledTimes(1);

    gzipSpy.mockClear();
    const sc2 = createTelemetryScanner(root, undefined, null, undefined, cachePath);
    fs.appendFileSync(jsonlPath, `${JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 3, created_at: "2026-12-08T02:00:09.000Z", input_tokens: 130, cache_read_tokens: 0, output_tokens: 15 })}\n`);
    expect(sc2.scan(false).conversations[0].callCount).toBe(3);
    expect(gzipSpy).toHaveBeenCalledTimes(0);

    // 2. Pi 扫描器：同款闭包态种子保护
    gzipSpy.mockClear();
    const piDir = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-seed-pi-"));
    tempDirs.push(piDir);
    const piCache = path.join(piDir, "pi-cache.json.gz");
    const piFile = path.join(piDir, "s1.jsonl");
    const piLine = (id: string, input: number) => JSON.stringify({
      type: "message", id, timestamp: "2026-12-08T02:00:01.000Z",
      message: { role: "assistant", provider: "google-ai-ultra", model: "gemini-4-neon", usage: { input, output: 10, cacheRead: 0, cacheWrite: 0 } },
    });
    fs.writeFileSync(piFile, `${JSON.stringify({ type: "session", id: "pi-sess-1", timestamp: "2026-12-08T02:00:00.000Z", cwd: piDir })}\n${piLine("m1", 100)}\n`);
    const p1 = createPiTelemetryScanner(piDir, undefined, piCache);
    expect(p1.scan(false).conversations).toHaveLength(1);
    expect(gzipSpy).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(5000);
    fs.appendFileSync(piFile, `${piLine("m2", 150)}\n`);
    expect(p1.scan(false).conversations[0].callCount).toBe(2);
    expect(gzipSpy).toHaveBeenCalledTimes(1);

    gzipSpy.mockClear();
    const p2 = createPiTelemetryScanner(piDir, undefined, piCache);
    fs.appendFileSync(piFile, `${piLine("m3", 200)}\n`);
    expect(p2.scan(false).conversations[0].callCount).toBe(3);
    expect(gzipSpy).toHaveBeenCalledTimes(0);
  });

  it("conversation_summaries.db 瞬态读失败时热/冷扫描器均保留缓存标题、不写脏磁盘且恢复后清空告警", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-08T02:00:00.000Z"));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-sum-fail-"));
    tempDirs.push(root);
    const cachePath = path.join(root, "scan-cache.json.gz");
    const convId = "conv-sum-1";
    const sumDbPath = writeSummaryDb(root, convId, "原始标题", 1);
    const validSumBuf = fs.readFileSync(sumDbPath);
    writeJsonlConv(root, convId);

    const sc = createTelemetryScanner(root, undefined, null, undefined, cachePath);
    const s1 = sc.scan(false);
    expect(s1.conversations[0].title).toBe("原始标题");
    expect(s1.health.warnings).toEqual([]);

    // 破坏 summaryDb 模拟瞬态锁/校验失败（热扫描器复用 lastSummaryMap，冷扫描器走 baseFp# 前缀命中磁盘缓存）
    const gzipSpy = vi.spyOn(zlib, "gzipSync");
    fs.writeFileSync(sumDbPath, "corrupted sqlite bytes");
    vi.advanceTimersByTime(5000);
    const s2 = sc.scan(false);
    expect(s2.health.warnings.some((w) => w.includes("conversation_summaries.db"))).toBe(true);
    expect(s2.conversations[0].title).toBe("原始标题");
    expect(gzipSpy).toHaveBeenCalledTimes(0);

    const coldSc = createTelemetryScanner(root, undefined, null, undefined, cachePath);
    const sCold = coldSc.scan(false);
    expect(sCold.health.warnings.some((w) => w.includes("conversation_summaries.db"))).toBe(true);
    expect(sCold.conversations[0].title).toBe("原始标题");
    expect(gzipSpy).toHaveBeenCalledTimes(0);

    // 恢复有效库后再次扫描：告警自动清零且不丢标题
    fs.writeFileSync(sumDbPath, validSumBuf);
    vi.advanceTimersByTime(5000);
    const s3 = sc.scan(false);
    expect(s3.health.warnings).toEqual([]);
    expect(s3.conversations[0].title).toBe("原始标题");
  });

  it("getConversationDetail 在 15s~45s 内先直返快照并仅调度 1 次后台刷新，超过 45s 才同步扫盘", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-08T02:00:00.000Z"));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-detail-swr-"));
    tempDirs.push(root);
    const convId = "conv-swr-1";
    writeJsonlConv(root, convId, 5000);

    const scanner = createTelemetryScanner(root, undefined, null);
    let scanCalls = 0;
    const wrapped = {
      peek: (maxAgeMs?: number) => scanner.peek(maxAgeMs),
      scan: (force?: boolean) => { scanCalls += 1; return scanner.scan(force); },
    };
    const svc = createTelemetryService(undefined, undefined, { isolated: true, scanner: wrapped });
    expect(svc.getSummary({ cycle: "all" }).conversations).toHaveLength(1);
    expect(scanCalls).toBe(1);

    // 20s 后已超 15s 新鲜窗但仍在 45s 容旧窗内：连续两次调用均零阻塞直返，后台仅触发 1 次刷新
    vi.advanceTimersByTime(20_000);
    expect(svc.getConversationDetail(convId, undefined, true)?.inputTokens).toBe(5000);
    expect(svc.getConversationDetail(convId, undefined, true)?.inputTokens).toBe(5000);
    expect(scanCalls).toBe(1);
    vi.advanceTimersByTime(0);
    expect(scanCalls).toBe(2);

    // 再过 50s（超过 45s 容旧窗）则同步调用 scan()
    vi.advanceTimersByTime(50_000);
    expect(svc.getConversationDetail(convId, undefined, true)?.inputTokens).toBe(5000);
    expect(scanCalls).toBe(3);
  });

  it("清理磁盘删除旧会话后自动转存永久历史账本，重启且无 scan-cache 时仍保留累计 token", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-archive-keep-"));
    tempDirs.push(root);
    const cachePath = path.join(root, "state", "scan-cache", "demo.json.gz");
    writeJsonlConv(root, "conv-del-1", 4000);
    writeJsonlConv(root, "conv-keep-1", 1000);

    const scanner1 = createTelemetryScanner(root, undefined, null, undefined, cachePath);
    const s1 = scanner1.scan(true);
    expect(s1.conversations).toHaveLength(2);
    const delTokens = s1.conversations.find((c) => c.conversationId === "conv-del-1")!.totalTokens;
    expect(delTokens).toBeGreaterThan(0);

    // 模拟用户清理磁盘删除 conv-del-1，再次扫描应自动转存到 .archive.json.gz
    fs.rmSync(path.join(root, "brain", "conv-del-1"), { recursive: true, force: true });
    const s2 = scanner1.scan(true);
    expect(s2.conversations.map((c) => c.conversationId).sort()).toEqual(["conv-del-1", "conv-keep-1"]);
    expect(s2.conversations.find((c) => c.conversationId === "conv-del-1")?.archived).toBe(true);

    // 删除常规 scan-cache 模拟重启/代码升级，新扫描器仍从永久历史账本恢复已删会话统计
    if (fs.existsSync(cachePath)) fs.rmSync(cachePath, { force: true });
    const scanner2 = createTelemetryScanner(root, undefined, null, undefined, cachePath);
    const s3 = scanner2.scan(true);
    expect(s3.conversations.find((c) => c.conversationId === "conv-del-1")?.totalTokens).toBe(delTokens);
    expect(s3.conversations.find((c) => c.conversationId === "conv-keep-1")?.totalTokens).toBeGreaterThan(0);
  });
});
