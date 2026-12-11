/**
 * Input: vitest 断言原语、node:child_process/crypto/fs/net/os/path、../server/{app,index,multiSource,peerLedger,resetStore,sources} 及 deploy/remote-board/{server,peerMerge}.mjs。
 * Output: 校验官方周剩本机/远程刷新队列、换号最新隔离邮箱识别、100% 满血滑动重置过滤、同账号副机实时配额合入、远程看板单账号顶栏口径与未匹配副机保留回归。
 * Pos: 官方周剩与多账号配额一致性回归测试套件（tests/quotaRefresh.test.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { TelemetryProvider } from "../src/types/telemetry";
import { createTelemetryHttpServer } from "../server/app";
import { createManualQuotaRefresher, resolveAgyQuotaSyncTargets } from "../server/index";
import { executeAgyQuotaTarget, parseAgyUsageQuotaJson } from "../server/quotaWake";
import { createMultiSourceTelemetryService } from "../server/multiSource";
import {
  buildLifetimeSummaryPatch,
  hashAccountEmail,
  readPeerLifetimeExtraTokens,
  readPeerLiveQuotaSnapshots,
  sanitizeConversationForPeer,
  writePeerLedgersToDir,
} from "../server/peerLedger";
import { createResetStore } from "../server/resetStore";
import { detectAccountEmailFromLogs, discoverDisabledLocalDataDirs, discoverLocalDataSources } from "../server/sources";

const REMOTE_SERVER_SCRIPT = path.resolve(process.cwd(), "deploy", "remote-board", "server.mjs");
const spawnedProcs: ChildProcess[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (spawnedProcs.length > 0) {
    const proc = spawnedProcs.pop();
    if (proc && proc.exitCode === null) {
      proc.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 80));
      if (proc.exitCode === null) proc.kill("SIGKILL");
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createMinimalProvider(): TelemetryProvider {
  return {
    getSummary: () => ({} as ReturnType<TelemetryProvider["getSummary"]>),
    getConversationDetail: () => null,
    getHealth: () => ({} as ReturnType<TelemetryProvider["getHealth"]>),
  };
}

describe("manual live quota refresh", () => {
  it("deduplicates concurrent refreshes, applies post-success cooldown, and skips cooldown on failure", async () => {
    let nowMs = 1_000_000;
    let execCalls = 0;
    let shouldSucceed = false;
    let release!: () => void;

    const refresher = createManualQuotaRefresher({
      findAgyBin: () => "/usr/local/bin/agy",
      resolveTargets: (sourceId) => [{ env: { SOURCE: sourceId ?? "all" }, liveQuotaPath: "/tmp/lq.json" }],
      execTarget: async () => {
        execCalls += 1;
        await new Promise<void>((r) => { release = r; });
        return shouldSucceed;
      },
      cooldownMs: 15_000,
      now: () => nowMs,
    });

    // 1. 失败不进入冷却，允许立即重试
    const firstFail = refresher("t3:work");
    const dedupFail = refresher("t3:work");
    release();
    const [r1, r2] = await Promise.all([firstFail, dedupFail]);
    expect(execCalls).toBe(1);
    expect(r1.ok).toBe(false);
    expect(r2).toEqual(r1);

    // 2. 立即重试成功并进入 15 秒冷却
    shouldSucceed = true;
    const secondOk = refresher("t3:work");
    release();
    const r3 = await secondOk;
    expect(execCalls).toBe(2);
    expect(r3).toEqual({ ok: true, refreshed: 1, total: 1 });

    nowMs += 4_000;
    const throttled = await refresher("t3:work");
    expect(throttled.ok).toBe(false);
    expect(throttled.throttled).toBe(true);
    expect(throttled.retryAfterSec).toBe(11);
    expect(execCalls).toBe(2);

    // 3. 冷却过期后再次放行
    nowMs += 11_000;
    const thirdOk = refresher("t3:work");
    release();
    expect((await thirdOk).ok).toBe(true);
    expect(execCalls).toBe(3);

    // 4. 未安装 agy 或未接入 statusLine 给出清晰中文错误
    const noBin = createManualQuotaRefresher({ findAgyBin: () => null });
    expect((await noBin()).ok).toBe(false);
    const noTarget = createManualQuotaRefresher({ findAgyBin: () => "/bin/agy", resolveTargets: () => [] });
    expect((await noTarget("t3:none")).ok).toBe(false);
  });

  it("exposes POST /api/quota/refresh with 200 / 429 / 503 / 501 status codes and source forwarding", async () => {
    const seenSources: Array<string | undefined> = [];
    let mode: "ok" | "throttled" | "fail" = "ok";
    const srv = createTelemetryHttpServer(createMinimalProvider(), {
      refreshLiveQuota: async (source) => {
        seenSources.push(source);
        if (mode === "throttled") return { ok: false, throttled: true, retryAfterSec: 9, error: "too fast" };
        if (mode === "fail") return { ok: false, error: "cli failed" };
        return { ok: true, refreshed: 1, total: 1 };
      },
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as AddressInfo).port;
    try {
      const okRes = await fetch(`http://127.0.0.1:${port}/api/quota/refresh?source=t3%3Amain`, { method: "POST" });
      expect(okRes.status).toBe(200);
      expect(await okRes.json()).toEqual({ ok: true, refreshed: 1, total: 1 });
      expect(seenSources).toEqual(["t3:main"]);

      mode = "throttled";
      const rateRes = await fetch(`http://127.0.0.1:${port}/api/quota/refresh`, { method: "POST" });
      expect(rateRes.status).toBe(429);
      expect(rateRes.headers.get("retry-after")).toBe("9");

      mode = "fail";
      const failRes = await fetch(`http://127.0.0.1:${port}/api/quota/refresh`, { method: "POST" });
      expect(failRes.status).toBe(503);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }

    const noHookSrv = createTelemetryHttpServer(createMinimalProvider());
    await new Promise<void>((r) => noHookSrv.listen(0, "127.0.0.1", r));
    const noHookPort = (noHookSrv.address() as AddressInfo).port;
    try {
      const res = await fetch(`http://127.0.0.1:${noHookPort}/api/quota/refresh`, { method: "POST" });
      expect(res.status).toBe(501);
    } finally {
      await new Promise<void>((r) => noHookSrv.close(() => r()));
    }
  });

  it("queues remote quota refresh in deploy/remote-board/server.mjs, piggybacks header on peer-ledger, and completes on ack", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-remote-qref-"));
    tempDirs.push(dir);
    const distDir = path.join(dir, "dist");
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, "index.html"), "<html><title>MiTok</title></html>", "utf8");

    const port = await new Promise<number>((resolve, reject) => {
      const s = net.createServer();
      s.listen(0, "127.0.0.1", () => {
        const addr = s.address();
        s.close(() => (addr && typeof addr === "object" ? resolve(addr.port) : reject(new Error("no port"))));
      });
      s.on("error", reject);
    });
    const proc = spawn(process.execPath, [REMOTE_SERVER_SCRIPT], {
      env: {
        ...process.env,
        HOST: "127.0.0.1",
        PORT: String(port),
        VIEW_PASSWORD: "pw",
        PUSH_TOKEN: "tok",
        COOKIE_SECRET: "sec",
        DIST_DIR: distDir,
        SNAPSHOT_FILE: path.join(dir, "snap.json.gz"),
        GCS_BUCKET: "",
      },
      stdio: "ignore",
    });
    spawnedProcs.push(proc);
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 40; i += 1) {
      try {
        if ((await fetch(`${base}/api/healthz`)).ok) break;
      } catch { /* wait */ }
      await new Promise((r) => setTimeout(r, 80));
    }

    // 1. 未登录拒绝
    expect((await fetch(`${base}/api/quota/refresh`, { method: "POST" })).status).toBe(401);

    // 2. 登录后入队刷新指令，立即重复点击进入 429 冷却
    const login = await fetch(`${base}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "pw" }),
    });
    const cookie = (login.headers.get("set-cookie") || "").split(";")[0];
    const q1 = await fetch(`${base}/api/quota/refresh?source=t3%3Amain`, { method: "POST", headers: { Cookie: cookie } });
    expect(q1.status).toBe(200);
    const q1Body = (await q1.json()) as { ok: boolean; queued: boolean; requestId: string };
    expect(q1Body.ok).toBe(true);
    expect(q1Body.queued).toBe(true);
    expect(q1Body.requestId).toMatch(/^[0-9a-f]{12}$/);

    const dup = await fetch(`${base}/api/quota/refresh`, { method: "POST", headers: { Cookie: cookie } });
    expect(dup.status).toBe(429);
    expect(Number(dup.headers.get("retry-after"))).toBeGreaterThan(0);

    // 3. 无推送令牌绝不泄露刷新头；有效令牌在 GET /api/peer-ledger 上捎带指令头
    const unauthPeer = await fetch(`${base}/api/peer-ledger`);
    expect(unauthPeer.status).toBe(401);
    expect(unauthPeer.headers.get("x-quota-refresh-id")).toBeNull();

    const authPeer = await fetch(`${base}/api/peer-ledger`, { headers: { "X-Push-Token": "tok" } });
    expect(authPeer.headers.get("x-quota-refresh-id")).toBe(q1Body.requestId);
    expect(authPeer.headers.get("x-quota-refresh-source")).toBe("t3:main");

    const pendingPoll = await fetch(`${base}/api/quota/refresh?id=${q1Body.requestId}`, { headers: { Cookie: cookie } });
    expect(await pendingPoll.json()).toMatchObject({ ok: true, status: "pending" });

    // 4. 伪造回执拒绝；合法失败回执结束指令且不阻断立即重试
    expect((await fetch(`${base}/api/quota/refresh-ack`, { method: "POST", body: JSON.stringify({ id: q1Body.requestId, ok: true }) })).status).toBe(401);
    const failAck = await fetch(`${base}/api/quota/refresh-ack`, {
      method: "POST",
      headers: { "X-Push-Token": "tok", "Content-Type": "application/json" },
      body: JSON.stringify({ id: q1Body.requestId, ok: false, error: "agy offline" }),
    });
    expect(failAck.status).toBe(200);
    const failPoll = await fetch(`${base}/api/quota/refresh?id=${q1Body.requestId}`, { headers: { Cookie: cookie } });
    expect(await failPoll.json()).toMatchObject({ ok: true, status: "done", refreshOk: false, error: "agy offline" });

    // 5. 失败后可立即重试，且 peer: 来源自动归一为空（刷新全部本机账号），成功回执后响应头清除
    const q2 = await fetch(`${base}/api/quota/refresh?source=peer%3Aoffice`, { method: "POST", headers: { Cookie: cookie } });
    expect(q2.status).toBe(200);
    const q2Body = (await q2.json()) as { requestId: string };
    const peer2 = await fetch(`${base}/api/peer-ledger`, { headers: { "X-Push-Token": "tok" } });
    expect(peer2.headers.get("x-quota-refresh-id")).toBe(q2Body.requestId);
    expect(peer2.headers.get("x-quota-refresh-source")).toBeNull();

    await fetch(`${base}/api/quota/refresh-ack`, {
      method: "POST",
      headers: { "X-Push-Token": "tok", "Content-Type": "application/json" },
      body: JSON.stringify({ id: q2Body.requestId, ok: true }),
    });
    const okPoll = await fetch(`${base}/api/quota/refresh?id=${q2Body.requestId}`, { headers: { Cookie: cookie } });
    expect(await okPoll.json()).toMatchObject({ ok: true, status: "done", refreshOk: true });
    const peerAfter = await fetch(`${base}/api/peer-ledger`, { headers: { "X-Push-Token": "tok" } });
    expect(peerAfter.headers.get("x-quota-refresh-id")).toBeNull();
  }, 20_000);

  it("picks newest isolated login after account switch, skips 100% sliding resets, merges peer liveQuota locally, and keeps single-source remote switcher aligned", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-acct-fix-"));
    tempDirs.push(tmp);

    // 1. 换号后仅 2 份新隔离日志即可压过 15 份旧隔离日志，同时继续忽略更新的非隔离钥匙串回退日志
    const logDir = path.join(tmp, "acp", "log");
    fs.mkdirSync(logDir, { recursive: true });
    for (let i = 1; i <= 15; i++) {
      const idx = String(i).padStart(2, "0");
      fs.writeFileSync(
        path.join(logDir, `acp-server-20261201_1000${idx}-${i}.log`),
        "Using file-based token storage\napplyAuthResult: email=old@example.com, authMethod=consumer\n"
      );
    }
    fs.writeFileSync(
      path.join(logDir, "acp-server-20261203_195800-16.log"),
      "Using file-based token storage\napplyAuthResult: email=new@example.com, authMethod=consumer\n"
    );
    fs.writeFileSync(
      path.join(logDir, "acp-server-20261203_200500-17.log"),
      "applyAuthResult: email=keychain-leak@example.com, authMethod=consumer\n"
    );
    expect(detectAccountEmailFromLogs([path.join(tmp, "acp")])).toBe("new@example.com");

    // 2. syncFromLiveQuota 遇到 remainingPct === 100 的满血滑动窗口绝不写入假重置；<100 才落盘
    const resetsFile = path.join(tmp, "resets.json");
    const store = createResetStore(resetsFile);
    const nowMs = Date.parse("2026-12-03T14:00:00.000Z");
    const afterFull = store.syncFromLiveQuota(
      { "pool:gemini": { remainingPct: 100, resetTime: "2026-12-10T13:59:59Z", updatedAt: "2026-12-03T14:00:00Z" } },
      nowMs
    );
    expect(afterFull).toEqual([]);
    const afterUsed = store.syncFromLiveQuota(
      { "pool:gemini": { remainingPct: 83.1, resetTime: "2026-12-10T07:41:50Z", updatedAt: "2026-12-03T14:00:00Z" } },
      nowMs
    );
    expect(afterUsed.map((r) => r.timestamp)).toEqual(["2026-12-03T07:41:50.000Z"]);
    // 已有旧重置且超过 7 天自然到期后，不再写入冗余的「官方周周期重置」（避免 +3s 抖动切掉首调或截断「全部」池另一活跃池）
    store.add({ timestamp: "2026-11-24T23:55:17.000Z", pool: "claude", note: "old-claude" });
    const afterNaturalClaude = store.syncFromLiveQuota(
      { "pool:claude": { remainingPct: 99.8, resetTime: "2026-12-10T09:34:08Z", updatedAt: "2026-12-03T14:00:00Z" } },
      nowMs
    );
    expect(afterNaturalClaude.filter((r) => r.pool === "claude").map((r) => r.timestamp)).toEqual(["2026-11-24T23:55:17.000Z"]);

    // 3. 本机 multiSource 自动吸收同 accountKey 副机账本的 liveQuota 并同步重置与满额分母
    const homeDir = path.join(tmp, "home");
    const t3Root = path.join(homeDir, ".t3", "userdata");
    const stateRoot = path.join(homeDir, ".hamiji-sta");
    const hashSelf = crypto.createHash("sha256").update("self_acct").digest("hex");
    const hashOther = crypto.createHash("sha256").update("other_acct").digest("hex");
    const selfDir = path.join(t3Root, "providers", "antigravity", hashSelf, "antigravity-acp");
    const otherDir = path.join(t3Root, "providers", "antigravity", hashOther, "antigravity-acp");
    fs.mkdirSync(path.join(selfDir, "log"), { recursive: true });
    fs.mkdirSync(path.join(otherDir, "log"), { recursive: true });
    fs.writeFileSync(
      path.join(t3Root, "settings.json"),
      JSON.stringify({
        providerInstances: {
          self_acct: { driver: "antigravity", displayName: "自用" },
          other_acct: { driver: "antigravity", displayName: "备用" },
        },
      })
    );
    fs.writeFileSync(
      path.join(selfDir, "log", "acp-server-20261203_195800-1.log"),
      "Using file-based token storage\napplyAuthResult: email=new@example.com\n"
    );
    fs.writeFileSync(
      path.join(otherDir, "log", "acp-server-20261203_100000-1.log"),
      "Using file-based token storage\napplyAuthResult: email=other@example.com\n"
    );
    writePeerLedgersToDir(path.join(stateRoot, "peers"), {
      "office-mac": {
        schemaVersion: 1,
        peerId: "office-mac",
        label: "公司 Mac",
        revision: "rev1",
        syncedAt: "2026-12-03T13:55:00.000Z",
        accounts: [
          {
            sourceId: "native",
            label: "原生",
            accountKey: hashAccountEmail("new@example.com"),
            liveQuota: {
              "pool:gemini": { remainingPct: 83.1, resetTime: "2026-12-10T07:41:50Z", updatedAt: "2026-12-03T13:55:00.000Z" },
            },
            conversations: [
              {
                conversationId: "peer-conv-1", title: "Peer Conv", firstPromptPreview: "", workspaceUri: "", workspaceName: "公司 Mac", workspacePath: "",
                parentConversationId: "", nestingDepth: 0, agentName: "", archived: false, status: "done",
                createdAt: "2026-12-03T10:00:00.000Z", lastModifiedAt: "2026-12-03T10:00:00.000Z",
                models: ["Gemini 4 Neon (XHigh)"], primaryModel: "Gemini 4 Neon (XHigh)", callCount: 1, stepCount: 1,
                inputTokens: 1_000_000, cacheReadTokens: 0, outputTokens: 100_000, thinkingTokens: 0, responseTokens: 100_000, totalTokens: 1_100_000,
                cacheHitRate: 0, peakContextUsed: 1_000_000, latestContextUsed: 1_000_000, contextLimit: 0, totalLatencyMs: 0,
                estimatedCostUsd: 4.5, cacheSavedUsd: 0, subagentCount: 0, toolUsageCounts: {},
                steps: [{ callIndex: 0, stepIndex: 0, timestamp: "2026-12-03T10:00:00.000Z", modelId: "gemini-4-neon-xhigh", modelName: "Gemini 4 Neon (XHigh)", inputTokens: 1_000_000, cacheReadTokens: 0, outputTokens: 100_000, thinkingTokens: 0, responseTokens: 100_000, totalTokens: 1_100_000, contextUsed: 1_000_000, contextLimit: 0, latencyMs: 0, ttftMs: 0, toolNames: [], estimatedCostUsd: 4.5, cacheSavedUsd: 0, dataSource: "db" }],
              },
            ],
          },
        ],
      },
    });
    const svc = createMultiSourceTelemetryService("", undefined, { homeDir, t3UserdataDir: t3Root, stateRootDir: stateRoot });
    const selfSum = svc.getSummary({ source: "t3:self_acct", cycle: "7d", model: "pool:gemini", nowMs });
    expect(selfSum.quotaWindow?.windowStart).toBe("2026-12-03T07:41:50.000Z");
    expect(selfSum.liveQuota?.["pool:gemini"]).toMatchObject({ remainingPct: 83.1, poolCostUsdAtSample: 4.5, poolTokensAtSample: 1_100_000 });
    expect(selfSum.sources?.find((s) => s.id === "t3:self_acct")?.weeklyQuota?.gemini?.remainingPct).toBe(83.1);

    // 3.1. 全部账号 7d 按各账号独立周期求和，切到「全部账号」时顶栏各源金额零跳变且严格等于全局 KPI
    const allSum7d = svc.getSummary({ source: "all", cycle: "7d", model: "pool:gemini", nowMs });
    expect(allSum7d.totals.estimatedCostUsd).toBeCloseTo(selfSum.totals.estimatedCostUsd, 6);
    expect(allSum7d.sources?.find((s) => s.id === "t3:self_acct")?.estimatedCostUsd).toBeCloseTo(
      selfSum.sources?.find((s) => s.id === "t3:self_acct")?.estimatedCostUsd ?? -1,
      6
    );

    // 4. 远程看板 peerMerge 在单账号视图下仍保留未匹配副机源（不从顶栏消失）
    const pm = (await import(pathToFileURL(path.resolve(process.cwd(), "deploy", "remote-board", "peerMerge.mjs")).href)) as {
      mergePeerLedgersIntoSummary: (b: Record<string, unknown>, p: Record<string, unknown>, o?: Record<string, unknown>) => Record<string, unknown>;
    };
    const mergedSingle = pm.mergePeerLedgersIntoSummary(
      {
        quotaWindow: { mode: "7d", windowStart: "2026-12-01T08:00:00.000Z", windowEnd: "2026-12-08T08:00:00.000Z" },
        totals: { callCount: 0, totalTokens: 0, estimatedCostUsd: 0 },
        sources: [{ id: "t3:self", label: "自用", kind: "t3", accountKey: "k-self", estimatedCostUsd: 10, totalTokens: 1000 }],
        conversations: [], callTimeline: [], dailyTrend: [], byModel: [], byWorkspace: [],
      },
      {
        peers: {
          "office-mac": {
            peerId: "office-mac", label: "公司 Mac", syncedAt: "2026-12-03T13:55:00.000Z",
            accounts: [{
              sourceId: "native", label: "原生", accountKey: "k-other-peer",
              weeklyQuota: { gemini: { remainingPct: 83.1, source: "live", updatedAt: "2026-12-03T13:55:00.000Z" } },
              liveQuota: { "pool:gemini": { remainingPct: 83.1, resetTime: "2026-12-10T07:41:50Z", updatedAt: "2026-12-03T13:55:00.000Z" } },
              conversations: [{
                conversationId: "p-only", title: "P", workspaceName: "ws", lastModifiedAt: "2026-12-03T12:00:00.000Z",
                steps: [{ callIndex: 0, timestamp: "2026-12-03T12:00:00.000Z", modelName: "Gemini 4 Neon (XHigh)", modelId: "neon", inputTokens: 1000, cacheReadTokens: 0, outputTokens: 100, totalTokens: 1100, estimatedCostUsd: 2.5 }],
              }],
            }],
          },
        },
      },
      { sourceParam: "t3:self", model: "pool:gemini", nowMs }
    ) as { totals: { estimatedCostUsd: number }; sources: Array<{ id: string; estimatedCostUsd: number; weeklyQuota?: { gemini?: { remainingPct: number } } }> };
    expect(mergedSingle.totals.estimatedCostUsd).toBe(0);
    const peerCard = mergedSingle.sources.find((s) => s.id === "peer:office-mac:native");
    expect(peerCard?.estimatedCostUsd).toBe(2.5);
    expect(peerCard?.weeklyQuota?.gemini?.remainingPct).toBe(83.1);
  });

  it("hides T3 instances marked enabled=false and preserves single-source accountKey for peer deduplication", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-disabled-t3-"));
    tempDirs.push(tmpDir);
    const homeDir = path.join(tmpDir, "home");
    const t3Root = path.join(homeDir, ".t3", "userdata");
    const stateRoot = path.join(tmpDir, "state");
    const enabledHash = crypto.createHash("sha256").update("minyi_anti").digest("hex");
    const disabledHash = crypto.createHash("sha256").update("antigravity").digest("hex");
    const enabledDir = path.join(t3Root, "providers", "antigravity", enabledHash, "antigravity-acp");
    const disabledDir = path.join(t3Root, "providers", "antigravity", disabledHash, "antigravity-acp");
    fs.mkdirSync(path.join(enabledDir, "log"), { recursive: true });
    fs.mkdirSync(path.join(disabledDir, "log"), { recursive: true });
    fs.writeFileSync(
      path.join(t3Root, "settings.json"),
      JSON.stringify({
        providerInstances: {
          minyi_anti: { driver: "antigravity", displayName: "自用", enabled: true },
          antigravity: { driver: "antigravity", displayName: "Huang车", enabled: false },
        },
      })
    );
    fs.writeFileSync(
      path.join(enabledDir, "log", "cli-20261205_000001.log"),
      "Using file-based token storage\napplyAuthResult: email=active@example.com, authMethod=consumer\n"
    );
    fs.writeFileSync(
      path.join(disabledDir, "log", "cli-20261205_000001.log"),
      "Using file-based token storage\napplyAuthResult: email=retired@example.com, authMethod=consumer\n"
    );

    const discovered = discoverLocalDataSources({ customDataDir: "", homeDir, t3UserdataDir: t3Root, stateRootDir: stateRoot });
    expect(discovered.map((d) => d.id)).toEqual(["t3:minyi_anti"]);

    const bridge = (await import(pathToFileURL(path.resolve(process.cwd(), "scripts", "statusline-bridge.mjs")).href)) as {
      listT3AntigravityProfiles: (opts: Record<string, string>) => Array<{ id: string }>;
    };
    expect(bridge.listT3AntigravityProfiles({ t3Root, stateRoot }).map((p) => p.id)).toEqual(["t3:minyi_anti"]);

    const svc = createMultiSourceTelemetryService("", undefined, { homeDir, t3UserdataDir: t3Root, stateRootDir: stateRoot });
    const sources = svc.getSources?.() ?? [];
    expect(sources).toHaveLength(1);
    expect(sources[0].id).toBe("t3:minyi_anti");
    expect(sources[0].accountKey).toBe(hashAccountEmail("active@example.com"));
    const sum = svc.getSummary({ source: "t3:antigravity", cycle: "7d" });
    expect(sum.activeSource).toBe("t3:minyi_anti");
    expect(sum.sources).toHaveLength(1);
  });

  it("caches peer liveQuota reads by file signature, ignores resetsInMs-only delta churn, and rounds peer USD", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-perf-p0-"));
    tempDirs.push(tmpDir);
    const peersDir = path.join(tmpDir, "peers");
    const nowMs = Date.parse("2026-12-05T00:30:00.000Z");
    const key = hashAccountEmail("perf@example.com")!;
    writePeerLedgersToDir(peersDir, {
      "office-mac": {
        schemaVersion: 1, peerId: "office-mac", label: "公司 Mac", revision: "rev-1", syncedAt: "2026-12-05T00:25:00.000Z",
        accounts: [{
          sourceId: "native", label: "原生", accountKey: key,
          liveQuota: { "pool:gemini": { remainingPct: 64.5, resetTime: "2026-12-10T07:41:50Z", updatedAt: "2026-12-05T00:24:00.000Z" } },
          conversations: [],
        }],
      },
    });
    const first = readPeerLiveQuotaSnapshots(peersDir, { accountKey: key }, nowMs);
    expect(first["pool:gemini"]?.remainingPct).toBe(64.5);
    const second = readPeerLiveQuotaSnapshots(peersDir, { accountKey: key }, nowMs);
    expect(second["pool:gemini"]?.remainingPct).toBe(64.5);

    writePeerLedgersToDir(peersDir, {
      "office-mac": {
        schemaVersion: 1, peerId: "office-mac", label: "公司 Mac", revision: "rev-2", syncedAt: "2026-12-05T00:29:00.000Z",
        accounts: [{
          sourceId: "native", label: "原生", accountKey: key,
          liveQuota: { "pool:gemini": { remainingPct: 61.2, resetTime: "2026-12-10T07:41:50Z", updatedAt: "2026-12-05T00:28:00.000Z" } },
          conversations: [],
        }],
      },
    });
    const updated = readPeerLiveQuotaSnapshots(peersDir, { accountKey: key }, nowMs);
    expect(updated["pool:gemini"]?.remainingPct).toBe(61.2);

    const rp = (await import(pathToFileURL(path.resolve(process.cwd(), "scripts", "remote-push.mjs")).href)) as {
      buildViewDelta: (a: Record<string, unknown>, b: Record<string, unknown>) => Record<string, unknown> | null;
    };
    const baseView = {
      quotaWindow: { mode: "7d", windowStart: "2026-12-03T07:41:50Z", windowEnd: "2026-12-10T07:41:50Z", resetsInMs: 500_000 },
      callTimeline: [], conversations: [],
    };
    expect(rp.buildViewDelta(baseView, { ...baseView, quotaWindow: { ...baseView.quotaWindow, resetsInMs: 440_000 } })).toBeNull();
    expect(rp.buildViewDelta(baseView, { ...baseView, quotaWindow: { ...baseView.quotaWindow, windowEnd: "2026-12-11T07:41:50Z", resetsInMs: 900_000 } })).not.toBeNull();

    const slim = sanitizeConversationForPeer({
      conversationId: "c-round", title: "T", firstPromptPreview: "p", workspaceUri: "u", workspaceName: "w", workspacePath: "/p",
      parentConversationId: "", nestingDepth: 0, agentName: "", archived: false, status: "completed",
      createdAt: "2026-12-05T00:00:00Z", lastModifiedAt: "2026-12-05T00:00:00Z", models: ["Neon"], primaryModel: "Neon",
      callCount: 1, stepCount: 1, inputTokens: 100, cacheReadTokens: 0, outputTokens: 10, thinkingTokens: 0, responseTokens: 10,
      totalTokens: 110, cacheHitRate: 0, peakContextUsed: 100, latestContextUsed: 100, contextLimit: 1000, totalLatencyMs: 100,
      estimatedCostUsd: 0.123456789, cacheSavedUsd: 0.0000004, subagentCount: 0, toolUsageCounts: {},
      steps: [{
        callIndex: 0, stepIndex: 1, timestamp: "2026-12-05T00:00:00Z", modelId: "neon", modelName: "Neon",
        inputTokens: 100, cacheReadTokens: 0, outputTokens: 10, thinkingTokens: 0, responseTokens: 10, totalTokens: 110,
        contextUsed: 100, contextLimit: 1000, latencyMs: 100, ttftMs: 50, toolNames: [],
        estimatedCostUsd: 0.123456789, cacheSavedUsd: 0.0000004, dataSource: "hybrid",
      }],
    }, { peerLabel: "公司 Mac" });
    expect(slim.estimatedCostUsd).toBe(0.123457);
    expect(slim.steps[0].estimatedCostUsd).toBe(0.123457);
  });

  it("splits local vs synced peer tokens, preserves disabled T3 history, and updates Cloud Run lifetimeBreakdown", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-lifetime-split-"));
    tempDirs.push(tmp);
    const peersDir = path.join(tmp, "peers");
    const key = hashAccountEmail("split@example.com")!;
    writePeerLedgersToDir(peersDir, {
      "office-mac": {
        schemaVersion: 1, peerId: "office-mac", label: "公司 Mac", revision: "lt-1", syncedAt: "2026-12-05T10:00:00.000Z",
        accounts: [{
          sourceId: "native", label: "原生", accountKey: key,
          lifetimeTotalTokens: 15_000_000_000,
          conversations: [{
            conversationId: "p-win-1", title: "公司 Mac 会话 (p-win-)", firstPromptPreview: "", workspaceUri: "", workspaceName: "公司 Mac", workspacePath: "",
            parentConversationId: "", nestingDepth: 0, agentName: "", archived: false, status: "completed",
            createdAt: "2026-12-01T00:00:00Z", lastModifiedAt: "2026-12-05T08:00:00Z", models: ["Neon"], primaryModel: "Neon",
            callCount: 1, stepCount: 1, inputTokens: 9_000_000_000, cacheReadTokens: 0, outputTokens: 0, thinkingTokens: 0, responseTokens: 0,
            totalTokens: 9_000_000_000, cacheHitRate: 0, peakContextUsed: 0, contextLimit: 0, totalLatencyMs: 0, estimatedCostUsd: 0, cacheSavedUsd: 0,
            subagentCount: 0, toolUsageCounts: {}, steps: [],
          }],
        }],
      },
    });
    const extra = readPeerLifetimeExtraTokens(peersDir, { accountKey: key });
    expect(extra).toBe(6_000_000_000);

    const makeConv = (id: string, totalTokens: number, peerId?: string) => ({
      conversationId: id, title: id, firstPromptPreview: "", workspaceUri: "", workspaceName: "w", workspacePath: "",
      parentConversationId: "", nestingDepth: 0, agentName: "", archived: false, status: "completed",
      createdAt: "2026-12-05T00:00:00Z", lastModifiedAt: "2026-12-05T00:00:00Z", models: ["Neon"], primaryModel: "Neon",
      callCount: 1, stepCount: 1, inputTokens: totalTokens, cacheReadTokens: 0, outputTokens: 0, thinkingTokens: 0, responseTokens: 0,
      totalTokens, cacheHitRate: 0, peakContextUsed: 0, contextLimit: 0, totalLatencyMs: 0, estimatedCostUsd: 0, cacheSavedUsd: 0,
      subagentCount: 0, toolUsageCounts: {}, steps: [], ...(peerId ? { peerId } : {}),
    });
    const patch = buildLifetimeSummaryPatch(
      [makeConv("local-1", 3_000_000_000), makeConv("p-win-1", 9_000_000_000, "office-mac")],
      [makeConv("old-1", 2_000_000_000), makeConv("local-1", 3_000_000_000)],
      extra
    );
    expect(patch.lifetimeBreakdown).toEqual({
      localTokens: 3_000_000_000,
      peerTokens: 15_000_000_000,
      archivedTokens: 2_000_000_000,
    });
    expect(patch.lifetimeTotalTokens).toBe(20_000_000_000);

    // 校验已禁用 T3 目录仅进入 discoverDisabledLocalDataDirs 而保持对 discoverLocalDataSources 隐藏
    const t3Root = path.join(tmp, "t3");
    const disHash = crypto.createHash("sha256").update("retired").digest("hex");
    const disAcp = path.join(t3Root, "providers", "antigravity", disHash, "antigravity-acp");
    fs.mkdirSync(disAcp, { recursive: true });
    fs.writeFileSync(path.join(disAcp, "conversation_summaries.db"), "");
    fs.mkdirSync(t3Root, { recursive: true });
    fs.writeFileSync(path.join(t3Root, "settings.json"), JSON.stringify({
      providerInstances: { retired: { driver: "antigravity", displayName: "Retired", enabled: false } },
    }));
    const disabledDirs = discoverDisabledLocalDataDirs({ homeDir: tmp, t3UserdataDir: t3Root });
    expect(disabledDirs).toEqual([disAcp]);

    // 校验 Cloud Run peerMerge 同步更新 totals.localTotalTokens/peerTotalTokens 与 lifetimeBreakdown
    const pm = (await import(pathToFileURL(path.resolve(process.cwd(), "deploy", "remote-board", "peerMerge.mjs")).href)) as {
      mergePeerLedgersIntoSummary: (b: Record<string, unknown>, p: Record<string, unknown>, o?: Record<string, unknown>) => Record<string, unknown>;
    };
    const baseView = {
      sources: [{ id: "t3:self", label: "自用", accountKey: key, totalTokens: 12_000_000_000, estimatedCostUsd: 1 }],
      totals: {
        conversationCount: 2, subagentCount: 0, callCount: 2, inputTokens: 12_000_000_000, cacheReadTokens: 0, outputTokens: 0,
        thinkingTokens: 0, responseTokens: 0, totalTokens: 12_000_000_000, localTotalTokens: 3_000_000_000, peerTotalTokens: 9_000_000_000,
        cacheHitRate: 0, estimatedCostUsd: 1, cacheSavedUsd: 0, todayTotalTokens: 0, todayEstimatedCostUsd: 0,
      },
      lifetimeTotalTokens: 14_000_000_000,
      lifetimeBreakdown: { localTokens: 3_000_000_000, peerTokens: 9_000_000_000, archivedTokens: 2_000_000_000 },
      conversations: [], byModel: [], byWorkspace: [], dailyTrend: [], callTimeline: [], availableWorkspaces: [], availableModels: [],
    };
    const merged = pm.mergePeerLedgersIntoSummary(baseView, {
      peers: {
        "office-mac": {
          peerId: "office-mac", label: "公司 Mac", syncedAt: "2026-12-05T11:00:00Z",
          accounts: [{
            sourceId: "native", label: "原生", accountKey: key, lifetimeTotalTokens: 15_500_000_000,
            conversations: [{
              conversationId: "peer-new-1", title: "公司 Mac 会话 (peer-n)", workspaceName: "公司 Mac", primaryModel: "Neon",
              models: ["Neon"], lastModifiedAt: "2026-12-05T10:30:00Z", totalTokens: 500_000_000, callCount: 1,
              steps: [{ callIndex: 0, timestamp: "2026-12-05T10:30:00Z", modelName: "Neon", modelId: "neon", inputTokens: 500_000_000, cacheReadTokens: 0, outputTokens: 0, totalTokens: 500_000_000, estimatedCostUsd: 0.1 }],
            }],
          }],
        },
      },
    }, { sourceParam: "all", nowMs: Date.parse("2026-12-05T12:00:00Z") }) as {
      totals: { totalTokens: number; localTotalTokens: number; peerTotalTokens: number };
      lifetimeTotalTokens: number;
      lifetimeBreakdown: { localTokens: number; peerTokens: number; archivedTokens?: number };
    };
    expect(merged.totals.totalTokens).toBe(12_500_000_000);
    expect(merged.totals.localTotalTokens).toBe(3_000_000_000);
    expect(merged.totals.peerTotalTokens).toBe(9_500_000_000);
    expect(merged.lifetimeBreakdown).toEqual({ localTokens: 3_000_000_000, peerTokens: 15_500_000_000, archivedTokens: 2_000_000_000 });
    expect(merged.lifetimeTotalTokens).toBe(20_500_000_000);
  });

  it("refreshes quota directly via `agy usage --json` without statusLine, falls back to `agy models`, and guards T3 email mirroring", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-usage-direct-"));
    tempDirs.push(tmp);
    const usageJson = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.00069, reset_time: "2026-12-13T00:46:14Z" },
                { id: "gemini-5h", window: "5h", remaining_fraction: 0.99, reset_time: "2026-12-11T11:38:41Z" },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                { id: "3p-weekly", window: "weekly", remaining_fraction: 0.4123, reset_time: "2026-12-17T09:34:16Z" },
              ],
            },
          ],
        },
      },
    });
    const parsed = parseAgyUsageQuotaJson(`spinner\n${usageJson}`, Date.parse("2026-12-11T07:00:00Z"));
    expect(parsed?.["pool:gemini"]).toMatchObject({ remainingPct: 0.1, resetTime: "2026-12-13T00:46:14Z", bucketId: "gemini-weekly" });
    expect(parsed?.["pool:claude"]).toMatchObject({ remainingPct: 41.2, resetTime: "2026-12-17T09:34:16Z", bucketId: "3p-weekly" });

    // 1. 原生 ~/.gemini/antigravity-cli 无 statusLine（或有自定义 statusLine）时仍可直连 agy usage --json 落盘
    const homeDir = path.join(tmp, "home");
    const cliDir = path.join(homeDir, ".gemini", "antigravity-cli");
    const stateRoot = path.join(homeDir, ".hamiji-sta");
    fs.mkdirSync(cliDir, { recursive: true });
    fs.writeFileSync(path.join(cliDir, "settings.json"), JSON.stringify({ statusLine: { type: "command", command: "my-custom-statusline", enabled: true } }));
    fs.writeFileSync(path.join(cliDir, "cli.log"), "applyAuthResult: email=magic@example.com, authMethod=consumer\n");
    const nativeTargets = resolveAgyQuotaSyncTargets({ homeDir, customDataDir: "", stateRootDir: stateRoot });
    expect(nativeTargets).toHaveLength(1);
    expect(nativeTargets[0].bridgeEnabled).toBe(false);
    const directRes = await executeAgyQuotaTarget("/bin/agy", nativeTargets[0], async (_bin, args) => {
      expect(args).toEqual(["usage", "--json"]);
      return { ok: true, stdout: usageJson, stderr: "" };
    });
    expect(directRes.ok).toBe(true);
    const written = JSON.parse(fs.readFileSync(nativeTargets[0].liveQuotaPath, "utf8")) as {
      accountEmail?: string;
      pools?: Record<string, { remainingPct?: number }>;
    };
    expect(written.accountEmail).toBe("magic@example.com");
    expect(written.pools?.["pool:claude"]?.remainingPct).toBe(41.2);

    // 2. 旧版 agy 不支持 usage 子命令：
    // 2a. 已有自定义 statusLine 时绝不覆盖，返回清晰提示
    const oldCustomSl = await executeAgyQuotaTarget("/bin/agy", nativeTargets[0], async () => ({
      ok: false, stdout: "", stderr: 'Error: unexpected argument "usage".',
    }));
    expect(oldCustomSl.ok).toBe(false);
    expect(oldCustomSl.error).toContain("自定义 statusLine");
    expect(JSON.parse(fs.readFileSync(path.join(cliDir, "settings.json"), "utf8")).statusLine.command).toBe("my-custom-statusline");

    // 2b. 未配置 statusLine（如 npm start / 非 launchd / 首次使用）且旧版 agy 不支持 usage -> 自动无侵入挂载桥接并当场回退 agy models
    const cleanHome = path.join(tmp, "home-auto-heal");
    const cleanCliDir = path.join(cleanHome, ".gemini", "antigravity-cli");
    fs.mkdirSync(cleanCliDir, { recursive: true });
    const cleanTargets = resolveAgyQuotaSyncTargets({ homeDir: cleanHome, customDataDir: "", stateRootDir: path.join(cleanHome, ".hamiji-sta") });
    expect(cleanTargets).toHaveLength(1);
    expect(cleanTargets[0].bridgeEnabled).toBe(false);
    // 尊重 AGY_SKIP_STATUSLINE_INSTALL=1 不写 settings.json
    const skipRes = await executeAgyQuotaTarget(
      "/bin/agy",
      { ...cleanTargets[0], env: { ...cleanTargets[0].env, AGY_SKIP_STATUSLINE_INSTALL: "1" } },
      async () => ({ ok: false, stdout: "", stderr: "error: unrecognized subcommand 'usage'" })
    );
    expect(skipRes.ok).toBe(false);
    expect(fs.existsSync(path.join(cleanCliDir, "settings.json"))).toBe(false);
    // 正常自动自愈挂载并回退 agy models
    const autoCalls: string[][] = [];
    const autoHealRes = await executeAgyQuotaTarget("/bin/agy", cleanTargets[0], async (_bin, args) => {
      autoCalls.push(args);
      return args[0] === "models" ? { ok: true, stdout: "", stderr: "" } : { ok: false, stdout: "", stderr: "error: unrecognized subcommand 'usage'" };
    });
    expect(autoHealRes.ok).toBe(true);
    expect(autoCalls).toEqual([["usage", "--json"], ["models"]]);
    const installedSl = JSON.parse(fs.readFileSync(path.join(cleanCliDir, "settings.json"), "utf8")).statusLine;
    expect(installedSl.enabled).toBe(true);
    expect(installedSl.command).toContain("statusline-bridge.mjs");

    // 2c. 已有桥接时直接回退 agy models
    const calls: string[][] = [];
    const oldWithBridge = await executeAgyQuotaTarget(
      "/bin/agy",
      { ...nativeTargets[0], bridgeEnabled: true },
      async (_bin, args) => {
        calls.push(args);
        return args[0] === "models" ? { ok: true, stdout: "", stderr: "" } : { ok: false, stdout: "", stderr: 'Error: unexpected argument "usage".' };
      }
    );
    expect(oldWithBridge.ok).toBe(true);
    expect(calls).toEqual([["usage", "--json"], ["models"]]);

    // 3. T3 首次破局：同号邮箱严格匹配时镜像至 T3 stateDir；异号严禁镜像并返回清晰错误
    const t3Root = path.join(homeDir, ".t3", "userdata");
    const hashA = crypto.createHash("sha256").update("acct_a").digest("hex");
    const hashB = crypto.createHash("sha256").update("acct_b").digest("hex");
    const acpA = path.join(t3Root, "providers", "antigravity", hashA, "antigravity-acp");
    const acpB = path.join(t3Root, "providers", "antigravity", hashB, "antigravity-acp");
    fs.mkdirSync(path.join(acpA, "log"), { recursive: true });
    fs.mkdirSync(path.join(acpB, "log"), { recursive: true });
    fs.writeFileSync(path.join(t3Root, "settings.json"), JSON.stringify({
      providerInstances: {
        acct_a: { driver: "antigravity", displayName: "A", enabled: true },
        acct_b: { driver: "antigravity", displayName: "B", enabled: true },
      },
    }));
    fs.writeFileSync(path.join(acpA, "log", "acp-20261211.log"), "Using file-based token storage\napplyAuthResult: email=magic@example.com\n");
    fs.writeFileSync(path.join(acpB, "log", "acp-20261211.log"), "Using file-based token storage\napplyAuthResult: email=other@example.com\n");
    fs.rmSync(nativeTargets[0].liveQuotaPath, { force: true });
    fs.rmSync(path.join(cliDir, "cli.log"), { force: true });

    const t3TargetsA = resolveAgyQuotaSyncTargets({ homeDir, customDataDir: "", t3UserdataDir: t3Root, stateRootDir: stateRoot, sourceId: "t3:acct_a" });
    expect(t3TargetsA).toHaveLength(1);
    expect(t3TargetsA[0].mirrorOnEmailMatch?.accountEmail).toBe("magic@example.com");
    const t3MatchOk = await executeAgyQuotaTarget("/bin/agy", t3TargetsA[0], async () => {
      fs.writeFileSync(path.join(cliDir, "cli.log"), "applyAuthResult: email=magic@example.com\n");
      return { ok: true, stdout: usageJson, stderr: "" };
    });
    expect(t3MatchOk.ok).toBe(true);
    expect(fs.existsSync(t3TargetsA[0].mirrorOnEmailMatch!.liveQuotaPath)).toBe(true);

    // 已知原生为 magic@example.com 时，异号 t3:acct_b 直接被拦截，不误跑原生 agy
    expect(resolveAgyQuotaSyncTargets({ homeDir, customDataDir: "", t3UserdataDir: t3Root, stateRootDir: stateRoot, sourceId: "t3:acct_b" })).toEqual([]);
    const noTargetRefresher = createManualQuotaRefresher({ findAgyBin: () => "/bin/agy", resolveTargets: () => [] });
    expect((await noTargetRefresher("t3:acct_b")).error).toContain("statusline:login");
    expect((await noTargetRefresher("pi:google-ai-ultra")).error).toContain("第三方 Ultra 池");
  });
});
