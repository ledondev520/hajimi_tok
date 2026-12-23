/**
 * Input: vitest、node:{crypto,fs,os,path,sqlite}、server/{nativeAccountTimeline,sources,multiSource,quotaWake,index,protobuf} 以及 scripts/{native-account-probe,statusline-bridge,peer-push}.mjs。
 * Output: 覆盖原生 Antigravity 单目录多账号自动拆源、切号时间线回填、按步切片合并、配额归档镜像、热重绑、Hook 探针、官方刷新与 peer-push 脱敏拆源的 10 项测试。
 * Pos: 原生多账号自动分账专项测试套件（tests/nativeMultiAccount.test.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveAgyQuotaSyncTargets } from "../server/index";
import { createMultiSourceTelemetryService } from "../server/multiSource";
import {
  NATIVE_TIMELINE_FILE,
  formatNativeSplitLabel,
  nativeAccountSourceId,
  nativeAccountStateDir,
  readNativeAccountTimeline,
  scanCliLogAccountTransitions,
  syncNativeAccountTimeline,
} from "../server/nativeAccountTimeline";
import { concatBytes, encodeBytesField, encodeStringField, encodeVarintField } from "../server/protobuf";
import { executeAgyQuotaTarget, writeLiveQuotaFileAtomic } from "../server/quotaWake";
import { discoverLocalDataSources } from "../server/sources";
// @ts-expect-error ESM .mjs helper tested directly
import { probeAndRecordNativeAccountFromHook } from "../scripts/native-account-probe.mjs";
// @ts-expect-error ESM .mjs helper tested directly
import { mergeLiveQuotaFile } from "../scripts/statusline-bridge.mjs";
// @ts-expect-error ESM .mjs helper tested directly
import { buildPeerLedgerPayload } from "../scripts/peer-push.mjs";

const tempDirs: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    if (fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });
  }
});

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeCliLog(cliLogDir: string, fileName: string, email: string, mtimeMs?: number): string {
  fs.mkdirSync(cliLogDir, { recursive: true });
  const fp = path.join(cliLogDir, fileName);
  fs.writeFileSync(
    fp,
    `I1223 10:00:00.000000 1 server_oauth.go:322] applyAuthResult: email=${email}, authMethod=consumer\n`,
    "utf8"
  );
  if (mtimeMs !== undefined) {
    const sec = mtimeMs / 1000;
    fs.utimesSync(fp, sec, sec);
  }
  return fp;
}

function writeAppStorage(appStoragePath: string, email: string, mtimeMs: number): void {
  fs.mkdirSync(path.dirname(appStoragePath), { recursive: true });
  fs.writeFileSync(appStoragePath, JSON.stringify({ "agy.onboarding.lastLoginUsername": email }), "utf8");
  const sec = mtimeMs / 1000;
  fs.utimesSync(appStoragePath, sec, sec);
}

function writeLiveQuota(
  filePath: string,
  email: string,
  geminiPct: number,
  updatedAt: string,
  resetTime = "2026-12-27T00:00:00.000Z"
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(
    filePath,
    JSON.stringify({
      updatedAt,
      accountEmail: email,
      pools: {
        "pool:gemini": { remainingPct: geminiPct, resetTime, updatedAt },
      },
    }),
    "utf8"
  );
}

function buildGenBlob(input: number, cache: number, output: number, stepIndex: number): Uint8Array {
  const usage = concatBytes(
    encodeVarintField(2, input),
    encodeVarintField(3, output),
    encodeVarintField(5, cache),
    encodeVarintField(9, 0),
    encodeVarintField(10, output)
  );
  const mapStep = concatBytes(encodeStringField(1, "last_step_index"), encodeStringField(2, String(stepIndex)));
  return encodeBytesField(
    1,
    concatBytes(
      encodeBytesField(4, usage),
      encodeStringField(19, "gemini-4-neon"),
      encodeBytesField(20, mapStep),
      encodeStringField(21, "Gemini 4 Neon")
    )
  );
}

function seedConversation(
  dataDir: string,
  convId: string,
  title: string,
  steps: Array<{ stepIndex: number; ts: string; input: number; cache: number; output: number; errorMsg?: string }>
): void {
  const convDir = path.join(dataDir, "conversations");
  const logsDir = path.join(dataDir, "brain", convId, ".system_generated", "logs");
  fs.mkdirSync(convDir, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });

  const sumDb = new DatabaseSync(path.join(dataDir, "conversation_summaries.db"));
  sumDb.exec(`
    CREATE TABLE IF NOT EXISTS conversation_summaries (
      conversation_id text PRIMARY KEY, title text, step_count integer, last_modified_time text,
      workspace_uris text, status text, agent_name text, parent_conversation_id text, nesting_depth integer
    );
  `);
  const lastTs = steps[steps.length - 1].ts;
  sumDb
    .prepare("INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(convId, title, steps.length * 2, lastTs, JSON.stringify(["file:///Users/demo/proj"]), "done", "", "", 0);
  sumDb.close();

  const db = new DatabaseSync(path.join(convDir, `${convId}.db`));
  db.exec("CREATE TABLE IF NOT EXISTS gen_metadata (idx integer PRIMARY KEY, data blob, size integer);");
  const insert = db.prepare("INSERT OR REPLACE INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)");
  const jsonlLines: string[] = [];
  for (let i = 0; i < steps.length; i += 1) {
    const s = steps[i];
    const blob = buildGenBlob(s.input, s.cache, s.output, s.stepIndex - 1);
    insert.run(i, blob, blob.byteLength);
    jsonlLines.push(
      JSON.stringify({
        step_index: s.stepIndex,
        type: "PLANNER_RESPONSE",
        created_at: s.ts,
        input_tokens: s.input,
        cache_read_tokens: s.cache,
        output_tokens: s.output,
      })
    );
    if (s.errorMsg) {
      jsonlLines.push(
        JSON.stringify({
          step_index: s.stepIndex + 1,
          type: "ERROR",
          created_at: s.ts,
          model: "Gemini 4 Neon",
          error_message: s.errorMsg,
        })
      );
    }
  }
  db.close();
  fs.writeFileSync(path.join(logsDir, "transcript.jsonl"), `${jsonlLines.join("\n")}\n`, "utf8");
}

function seedT3Instance(t3Root: string, key: string, label: string, email: string, convId: string, ts: string): string {
  const hash = crypto.createHash("sha256").update(key).digest("hex");
  const profileDir = path.join(t3Root, "providers", "antigravity", hash);
  const acpDir = path.join(profileDir, "antigravity-acp");
  seedConversation(acpDir, convId, `${label} conv`, [{ stepIndex: 0, ts, input: 1000, cache: 500, output: 100 }]);
  writeCliLog(path.join(profileDir, "antigravity-cli", "log"), "cli-20261201_090000.log", email);
  const settingsPath = path.join(t3Root, "settings.json");
  const settings = fs.existsSync(settingsPath)
    ? (JSON.parse(fs.readFileSync(settingsPath, "utf8")) as { providerInstances: Record<string, unknown> })
    : { providerInstances: {} };
  settings.providerInstances[key] = { driver: "antigravity", displayName: label, enabled: true };
  fs.mkdirSync(t3Root, { recursive: true });
  fs.writeFileSync(settingsPath, JSON.stringify(settings), "utf8");
  return acpDir;
}

describe("native Antigravity multi-account auto-split", () => {
  it("1. keeps single native account untouched without creating sources/native_* dirs", () => {
    const homeDir = mkTempDir("mitok-nma-single-");
    const stateRoot = path.join(homeDir, ".hamiji-sta");
    const nativeDir = path.join(homeDir, ".gemini", "antigravity");
    seedConversation(nativeDir, "c-single", "Solo Chat", [{ stepIndex: 0, ts: "2026-12-01T02:00:00.000Z", input: 500, cache: 0, output: 50 }]);
    writeCliLog(path.join(homeDir, ".gemini", "antigravity-cli", "log"), "cli-20261201_090000.log", "alice@example.com");

    const sources = discoverLocalDataSources({ homeDir, stateRootDir: stateRoot, t3UserdataDir: path.join(homeDir, ".t3", "userdata") });
    expect(sources).toHaveLength(1);
    expect(sources[0].id).toBe("native");
    expect(sources[0].accountEmail).toBe("alice@example.com");
    expect(fs.existsSync(path.join(stateRoot, "sources"))).toBe(false);
  });

  it("2. backfills CLI log transitions via binary search (>120 logs) and advances incrementally", () => {
    const dir = mkTempDir("mitok-nma-cli-");
    const cliLogDir = path.join(dir, "log");
    for (let i = 0; i < 150; i += 1) {
      const day = String(Math.floor(i / 5) + 1).padStart(2, "0");
      const hour = String((i % 5) * 2 + 8).padStart(2, "0");
      const email = i < 93 ? "alice@example.com" : "bob@example.com";
      writeCliLog(cliLogDir, `cli-202611${day}_${hour}0000.log`, email);
    }
    const cold = scanCliLogAccountTransitions(cliLogDir);
    expect(cold.transitions.map((t) => t.email)).toEqual(["alice@example.com", "bob@example.com"]);
    expect(cold.latestLogName).toBe("cli-20261130_160000.log");
    expect(cold.transitions[1].at).toBe(new Date(2026, 10, 19, 14, 0, 0).toISOString());

    const stateRoot = path.join(dir, "state");
    syncNativeAccountTimeline({ stateRoot, homeDir: dir, cliLogDir, appStoragePath: path.join(dir, "missing-app.json") });
    writeCliLog(cliLogDir, "cli-20261201_100000.log", "carol@example.com");
    const inc = syncNativeAccountTimeline({ stateRoot, homeDir: dir, cliLogDir, appStoragePath: path.join(dir, "missing-app.json") });
    expect(inc.distinctEmails).toEqual(["alice@example.com", "bob@example.com", "carol@example.com"]);
    expect(inc.timeline.lastCliLogName).toBe("cli-20261201_100000.log");
  });

  it("3. arbitrates app_storage.json freshness against cli.log and live-quota.json", () => {
    const homeDir = mkTempDir("mitok-nma-app-");
    const stateRoot = path.join(homeDir, "state");
    const cliLogDir = path.join(homeDir, ".gemini", "antigravity-cli", "log");
    const appPath = path.join(homeDir, "app_storage.json");
    const rootQuota = path.join(stateRoot, "live-quota.json");

    writeCliLog(cliLogDir, "cli-20261201_090000.log", "alice@example.com");
    writeLiveQuota(rootQuota, "alice@example.com", 70, "2026-12-01T02:00:00.000Z");
    writeAppStorage(appPath, "bob@example.com", Date.parse("2026-12-05T10:00:00.000Z"));

    const res = syncNativeAccountTimeline({ stateRoot, homeDir, cliLogDir, appStoragePath: appPath, rootLiveQuotaPath: rootQuota });
    expect(res.currentEmail).toBe("bob@example.com");
    expect(res.distinctEmails).toEqual(["alice@example.com", "bob@example.com"]);
    expect(res.timeline.switches[res.timeline.switches.length - 1].source).toBe("app-storage");
    expect(formatNativeSplitLabel("alice1@gmail.com", ["alice1@gmail.com", "alice2@gmail.com"])).not.toBe(
      formatNativeSplitLabel("alice2@gmail.com", ["alice1@gmail.com", "alice2@gmail.com"])
    );
    expect(formatNativeSplitLabel("alice1@gmail.com", ["alice1@gmail.com", "alice2@gmail.com"])).not.toContain("@gmail.com");
  });

  it("4. splits separate & mid-conversation steps, preserves unique all-view conv, and isolates exhaustion", () => {
    const homeDir = mkTempDir("mitok-nma-split-");
    const stateRoot = path.join(homeDir, ".hamiji-sta");
    const nativeDir = path.join(homeDir, ".gemini", "antigravity");
    const cliLogDir = path.join(homeDir, ".gemini", "antigravity-cli", "log");
    const tA = "2026-12-01T01:00:00.000Z";
    const tSwitch = new Date(2026, 11, 2, 12, 0, 0).toISOString();
    const tB = "2026-12-03T01:00:00.000Z";

    writeCliLog(cliLogDir, "cli-20261201_080000.log", "alice@example.com");
    writeCliLog(cliLogDir, "cli-20261202_120000.log", "bob@example.com");
    seedConversation(nativeDir, "c-alice", "Alice Only", [
      { stepIndex: 0, ts: tA, input: 1000, cache: 0, output: 100 },
      { stepIndex: 2, ts: "2026-12-01T03:30:00.000Z", input: 0, cache: 0, output: 0, errorMsg: "Individual quota reached" },
    ]);
    seedConversation(nativeDir, "c-straddle", "Straddle Chat", [
      { stepIndex: 0, ts: "2026-12-01T02:00:00.000Z", input: 2000, cache: 0, output: 200 },
      { stepIndex: 1, ts: tB, input: 3000, cache: 0, output: 300 },
    ]);
    writeLiveQuota(path.join(nativeAccountStateDir(stateRoot, "alice@example.com"), "live-quota.json"), "alice@example.com", 40, "2026-12-01T03:00:00.000Z", "2026-12-08T01:00:00.000Z");
    writeLiveQuota(path.join(nativeAccountStateDir(stateRoot, "bob@example.com"), "live-quota.json"), "bob@example.com", 85, "2026-12-03T02:00:00.000Z", "2026-12-10T01:00:00.000Z");

    const svc = createMultiSourceTelemetryService(undefined, undefined, {
      homeDir,
      stateRootDir: stateRoot,
      t3UserdataDir: path.join(homeDir, ".t3", "userdata"),
      appStoragePath: path.join(homeDir, "missing-app.json"),
    });
    const nowMs = Date.parse("2026-12-03T04:00:00.000Z");
    const aliceSum = svc.getSummary({ source: nativeAccountSourceId("alice@example.com"), cycle: "all", nowMs });
    const bobSum = svc.getSummary({ source: nativeAccountSourceId("bob@example.com"), cycle: "all", nowMs });
    const allSum = svc.getSummary({ source: "all", cycle: "all", nowMs });

    expect(aliceSum.totals.totalTokens).toBe(3300);
    expect(bobSum.totals.totalTokens).toBe(3300);
    expect(allSum.totals.totalTokens).toBe(6600);
    expect(allSum.conversations.filter((c) => c.conversationId === "c-straddle")).toHaveLength(1);
    expect(allSum.conversations.find((c) => c.conversationId === "c-straddle")?.totalTokens).toBe(5500);
    expect(aliceSum.liveQuota?.["pool:gemini"]?.remainingPct).toBe(0);
    expect(bobSum.liveQuota?.["pool:gemini"]?.remainingPct).toBe(85);
    expect(tSwitch).toBeTruthy();
  });

  it("5. locks legacyStateOwnerEmail and archives/mirrors root live-quota on account switch", () => {
    const homeDir = mkTempDir("mitok-nma-quota-");
    const stateRoot = path.join(homeDir, ".hamiji-sta");
    const rootQuota = path.join(stateRoot, "live-quota.json");
    fs.mkdirSync(stateRoot, { recursive: true });
    fs.writeFileSync(path.join(stateRoot, "resets.json"), "[]", "utf8");

    writeLiveQuotaFileAtomic(
      rootQuota,
      { "pool:gemini": { remainingPct: 62, resetTime: "2026-12-27T00:00:00.000Z", resetInSeconds: 3600, bucketId: "gemini-weekly" } },
      "alice@example.com",
      "2026-12-01T01:00:00.000Z"
    );
    writeLiveQuotaFileAtomic(
      rootQuota,
      { "pool:gemini": { remainingPct: 91, resetTime: "2026-12-28T00:00:00.000Z", resetInSeconds: 7200, bucketId: "gemini-weekly" } },
      "bob@example.com",
      "2026-12-02T01:00:00.000Z"
    );
    // statusline-bridge 路径同样必须归档旧号并镜像新号
    mergeLiveQuotaFile(
      rootQuota,
      { "pool:claude": { remainingPct: 48, resetTime: "2026-12-29T00:00:00.000Z", resetInSeconds: 7200 } },
      "carol@example.com"
    );

    const tl = readNativeAccountTimeline(path.join(stateRoot, NATIVE_TIMELINE_FILE));
    expect(tl.legacyStateOwnerEmail).toBe("alice@example.com");
    const aliceSnap = JSON.parse(fs.readFileSync(path.join(nativeAccountStateDir(stateRoot, "alice@example.com"), "live-quota.json"), "utf8"));
    const bobSnap = JSON.parse(fs.readFileSync(path.join(nativeAccountStateDir(stateRoot, "bob@example.com"), "live-quota.json"), "utf8"));
    const carolSnap = JSON.parse(fs.readFileSync(path.join(nativeAccountStateDir(stateRoot, "carol@example.com"), "live-quota.json"), "utf8"));
    expect(aliceSnap.pools["pool:gemini"].remainingPct).toBe(62);
    expect(bobSnap.pools["pool:gemini"].remainingPct).toBe(91);
    expect(carolSnap.pools["pool:claude"].remainingPct).toBe(48);

    const sources = discoverLocalDataSources({ homeDir, stateRootDir: stateRoot, t3UserdataDir: path.join(homeDir, ".t3", "userdata"), appStoragePath: path.join(homeDir, "missing.json") });
    expect(sources.find((s) => s.accountEmail === "alice@example.com")?.legacyStateDir).toBe(stateRoot);
    expect(sources.find((s) => s.accountEmail === "bob@example.com")?.legacyStateDir).toBeUndefined();
  });

  it("6. hot-rebinds running provider when a second native account appears", () => {
    const homeDir = mkTempDir("mitok-nma-hot-");
    const stateRoot = path.join(homeDir, ".hamiji-sta");
    const nativeDir = path.join(homeDir, ".gemini", "antigravity");
    const cliLogDir = path.join(homeDir, ".gemini", "antigravity-cli", "log");
    const appPath = path.join(homeDir, "app_storage.json");

    seedConversation(nativeDir, "c-hot", "Hot Chat", [
      { stepIndex: 0, ts: "2026-12-01T01:00:00.000Z", input: 1000, cache: 0, output: 100 },
      { stepIndex: 1, ts: "2026-12-03T01:00:00.000Z", input: 2000, cache: 0, output: 200 },
    ]);
    writeCliLog(cliLogDir, "cli-20261201_080000.log", "alice@example.com");

    const svc = createMultiSourceTelemetryService(undefined, undefined, {
      homeDir,
      stateRootDir: stateRoot,
      t3UserdataDir: path.join(homeDir, ".t3", "userdata"),
      appStoragePath: appPath,
    });
    expect(svc.getSourceMetas?.()).toHaveLength(1);
    expect(svc.getSourceMetas?.()[0].id).toBe("native");

    writeAppStorage(appPath, "bob@example.com", Date.parse("2026-12-02T10:00:00.000Z"));
    const after = svc.getSummary({ source: "all", cycle: "all", forceRefresh: true });
    expect(after.sources?.map((s) => s.id).sort()).toEqual(
      [nativeAccountSourceId("alice@example.com"), nativeAccountSourceId("bob@example.com")].sort()
    );
  });

  it("7. hook probe records switches, is no-op on same email, and skips T3 transcripts", () => {
    const homeDir = mkTempDir("mitok-nma-hook-");
    const stateRoot = path.join(homeDir, ".hamiji-sta");
    const appPath = path.join(homeDir, "app_storage.json");
    const timelinePath = path.join(stateRoot, NATIVE_TIMELINE_FILE);

    writeAppStorage(appPath, "alice@example.com", Date.parse("2026-12-01T01:00:00.000Z"));
    expect(
      probeAndRecordNativeAccountFromHook(path.join(homeDir, ".t3", "userdata", "providers", "antigravity", "abc", "brain", "t.jsonl"), {
        homeDir, stateRoot, appStoragePath: appPath, atIso: "2026-12-01T02:00:00.000Z",
      })
    ).toBe(false);
    expect(
      probeAndRecordNativeAccountFromHook(path.join(homeDir, ".gemini", "antigravity", "brain", "1", "transcript.jsonl"), {
        homeDir, stateRoot, appStoragePath: appPath, atIso: "2026-12-01T02:00:00.000Z",
      })
    ).toBe(true);
    expect(
      probeAndRecordNativeAccountFromHook(path.join(homeDir, ".gemini", "antigravity", "brain", "1", "transcript.jsonl"), {
        homeDir, stateRoot, appStoragePath: appPath, atIso: "2026-12-01T02:05:00.000Z",
      })
    ).toBe(false);
    writeAppStorage(appPath, "bob@example.com", Date.parse("2026-12-01T03:00:00.000Z"));
    expect(
      probeAndRecordNativeAccountFromHook(path.join(homeDir, ".gemini", "antigravity", "brain", "1", "transcript.jsonl"), {
        homeDir, stateRoot, appStoragePath: appPath, atIso: "2026-12-01T03:01:00.000Z",
      })
    ).toBe(true);
    expect(readNativeAccountTimeline(timelinePath).switches.map((s) => s.email)).toEqual([
      "alice@example.com",
      "bob@example.com",
    ]);
  });

  it("8. resolves and executes official quota refresh for split native:<hash> targets", async () => {
    const homeDir = mkTempDir("mitok-nma-ref-");
    const stateRoot = path.join(homeDir, ".hamiji-sta");
    const nativeDir = path.join(homeDir, ".gemini", "antigravity");
    const cliDir = path.join(homeDir, ".gemini", "antigravity-cli");
    seedConversation(nativeDir, "c-r", "Refresh Chat", [{ stepIndex: 0, ts: "2026-12-01T01:00:00.000Z", input: 100, cache: 0, output: 10 }]);
    writeCliLog(path.join(cliDir, "log"), "cli-20261201_080000.log", "alice@example.com");
    writeCliLog(path.join(cliDir, "log"), "cli-20261202_080000.log", "bob@example.com");

    const usageJson = JSON.stringify({
      command: { data: { groups: [{ name: "Gemini", buckets: [{ id: "gemini-weekly", window: "weekly", remaining_fraction: 0.77, reset_time: "2026-12-27T00:00:00Z" }] }] } },
    });
    const fakeRunner = async () => ({ ok: true, stdout: usageJson, stderr: "" });

    const bobTargets = resolveAgyQuotaSyncTargets({
      homeDir, stateRootDir: stateRoot, t3UserdataDir: path.join(homeDir, ".t3", "userdata"), sourceId: nativeAccountSourceId("bob@example.com"),
    });
    expect(bobTargets).toHaveLength(1);
    const bobRes = await executeAgyQuotaTarget("agy", bobTargets[0], fakeRunner);
    expect(bobRes.ok).toBe(true);

    const aliceTargets = resolveAgyQuotaSyncTargets({
      homeDir, stateRootDir: stateRoot, t3UserdataDir: path.join(homeDir, ".t3", "userdata"), sourceId: nativeAccountSourceId("alice@example.com"),
    });
    expect(aliceTargets).toHaveLength(1);
    const aliceRes = await executeAgyQuotaTarget("agy", aliceTargets[0], fakeRunner);
    expect(aliceRes.ok).toBe(false);
    expect(aliceRes.error).toContain("切回该账号");
  });

  it("9. peer-push splits native accounts cleanly with masked labels and no raw email PII", () => {
    const homeDir = mkTempDir("mitok-nma-peer-");
    const stateRoot = path.join(homeDir, ".hamiji-sta");
    const nativeDir = path.join(homeDir, ".gemini", "antigravity");
    const cliLogDir = path.join(homeDir, ".gemini", "antigravity-cli", "log");
    const nowMs = Date.parse("2026-12-10T00:00:00.000Z");

    writeCliLog(cliLogDir, "cli-20261205_080000.log", "alice@example.com");
    writeCliLog(cliLogDir, "cli-20261208_080000.log", "bob@example.com");
    seedConversation(nativeDir, "c-peer", "Peer Split", [
      { stepIndex: 0, ts: "2026-12-06T01:00:00.000Z", input: 1000, cache: 0, output: 100 },
      { stepIndex: 1, ts: "2026-12-09T01:00:00.000Z", input: 2000, cache: 0, output: 200 },
    ]);

    const payload = buildPeerLedgerPayload(
      { PEER_ID: "laptop-1", PEER_LABEL: "Laptop", PEER_ANONYMIZE: "1", PEER_MAX_DAYS: "14" },
      { homeDir, stateRootDir: stateRoot, t3UserdataDir: path.join(homeDir, ".t3", "userdata"), appStoragePath: path.join(homeDir, "missing.json"), nowMs }
    );
    expect(payload.accounts).toHaveLength(2);
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain("alice@example.com");
    expect(serialized).not.toContain("bob@example.com");
    const tokens = payload.accounts.map((a: { lifetimeTotalTokens?: number }) => a.lifetimeTotalTokens).sort();
    expect(tokens).toEqual([1100, 2200]);
  });

  it("10. merges only matching native slice into T3 account while splitting other native email separately", () => {
    const homeDir = mkTempDir("mitok-nma-mix-");
    const stateRoot = path.join(homeDir, ".hamiji-sta");
    const t3Root = path.join(homeDir, ".t3", "userdata");
    const nativeDir = path.join(homeDir, ".gemini", "antigravity");
    const cliLogDir = path.join(homeDir, ".gemini", "antigravity-cli", "log");

    seedT3Instance(t3Root, "work", "Work Alice", "alice@example.com", "c-t3-alice", "2026-12-01T01:00:00.000Z");
    writeCliLog(cliLogDir, "cli-20261201_080000.log", "alice@example.com");
    writeCliLog(cliLogDir, "cli-20261202_080000.log", "bob@example.com");
    seedConversation(nativeDir, "c-nat-alice", "Native Alice", [{ stepIndex: 0, ts: "2026-12-01T05:00:00.000Z", input: 400, cache: 0, output: 40 }]);
    seedConversation(nativeDir, "c-nat-bob", "Native Bob", [{ stepIndex: 0, ts: "2026-12-03T05:00:00.000Z", input: 800, cache: 0, output: 80 }]);

    const svc = createMultiSourceTelemetryService(undefined, undefined, {
      homeDir, stateRootDir: stateRoot, t3UserdataDir: t3Root, appStoragePath: path.join(homeDir, "missing.json"),
    });
    const metas = svc.getSourceMetas?.() ?? [];
    expect(metas.map((m) => m.id).sort()).toEqual([nativeAccountSourceId("bob@example.com"), "t3:work"].sort());

    const aliceSum = svc.getSummary({ source: "t3:work", cycle: "all" });
    const bobSum = svc.getSummary({ source: nativeAccountSourceId("bob@example.com"), cycle: "all" });
    expect(aliceSum.totals.totalTokens).toBe(1600 + 440);
    expect(bobSum.totals.totalTokens).toBe(880);
  });
});
