/**
 * Input: vitest、node:fs/os/path 与 server/resetStore、server/sharedResetSync 导出函数。
 * Output: 覆盖两层精准重置日历逻辑——1) 本机 agy 官方锚点优先覆盖 18h 内公共表偏移时间；2) 仅经证实的老周期提前打断（3h~6d18h）记录 prevTimestamp，隔离新增用户与自然 7 天到期；3) 远端公共表与共建共识表按 12h 择早归并；4) Supabase 匿名拉取与已登录脱敏上报/退订隔离。
 * Pos: 重置日历本机优先校准与 Supabase 共建同步单元测试（tests/resetCrowdSync.test.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createResetStore, fetchAndCacheRemoteSharedResets } from "../server/resetStore";
import { createTelemetryService } from "../server/aggregator";
import type { ConversationDetail } from "../src/types/telemetry";
import {
  extractVerifiedEarlyResetReports,
  fetchCrowdSharedResets,
  reportOfficialResetsToSupabase,
} from "../server/sharedResetSync";
import { buildResetCalendarItems, classifyResetOrigin, filterCalendarGridItems, resolveResetCalendarItemMeta } from "../src/lib/format";
import { filterContradictedSharedResets } from "../server/aggregatorHelpers";

const tmpDirs: string[] = [];
function mkTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-crowd-reset-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Layer 1: local official anchor overrides nearby shared reset", () => {
  it("replaces earlier or later shared consensus within 18h with exact local agy anchor without duplicates, while falling back to shared when local has no anchor", () => {
    const dir = mkTmp();
    const localPath = path.join(dir, "resets.json");
    const sharedPath = path.join(dir, "shared.json");
    fs.writeFileSync(sharedPath, JSON.stringify([
      { id: "shared-1", timestamp: "2026-12-06T00:46:14.000Z", pool: "gemini", note: "周日提前重置" },
    ]));

    const store = createResetStore(localPath, sharedPath);
    const nowMs = Date.parse("2026-12-06T08:00:00.000Z");

    // 0. 无本机锚点时直接兜底展示公共/全网共识时间
    expect(store.list()).toHaveLength(1);
    expect(store.list()[0].source).toBe("shared");

    // 1. 本机自动检测比公共表更早（00:10 < 00:46）-> 优先本机官方时间
    const resetTimeIso = new Date(Date.parse("2026-12-06T00:10:00.000Z") + 7 * 86_400_000).toISOString();
    const list1 = store.syncFromLiveQuota(
      { "pool:gemini": { remainingPct: 88, resetTime: resetTimeIso, updatedAt: new Date(nowMs).toISOString() } },
      nowMs
    );

    expect(list1).toHaveLength(1);
    expect(list1[0].timestamp).toBe("2026-12-06T00:10:00.000Z");
    expect(list1[0].source).toBe("local");

    // 采样微抖动 5 分钟不应重复写入
    const jitterResetIso = new Date(Date.parse("2026-12-06T00:15:00.000Z") + 7 * 86_400_000).toISOString();
    const list2 = store.syncFromLiveQuota(
      { "pool:gemini": { remainingPct: 85, resetTime: jitterResetIso, updatedAt: new Date(nowMs + 60_000).toISOString() } },
      nowMs + 60_000
    );
    expect(list2).toHaveLength(1);
    expect(list2[0].timestamp).toBe("2026-12-06T00:10:00.000Z");

    // 2. 全网共识比本机官方更早（前一日 21:51 < 本机 00:10，差 2h19m <= 18h）-> 仍以本机官方为准，不被别人时间顶掉
    fs.writeFileSync(sharedPath, JSON.stringify([
      { id: "crowd:gemini:2026-12-05T21:51:21Z", timestamp: "2026-12-05T21:51:21.000Z", pool: "gemini", note: "全网共识重置（3 人同步）" },
    ]));
    const list3 = store.list();
    expect(list3).toHaveLength(1);
    expect(list3[0].timestamp).toBe("2026-12-06T00:10:00.000Z");
    expect(list3[0].source).toBe("local");

    // 3. 用户手动登记的锚点同样压掉 18h 内公共表
    const manualList = store.add({ timestamp: "2026-12-06T01:00:00.000Z", pool: "gemini", note: "手动覆盖" });
    expect(manualList.filter((r) => r.pool === "gemini")).toHaveLength(2);
    expect(manualList.some((r) => r.note === "手动覆盖")).toBe(true);
    expect(manualList.some((r) => r.source === "shared")).toBe(false);
  });

  it("keeps liveQuota and auto-updates calibration when crowd consensus is ~3h earlier than local official resetTime", () => {
    const dir = mkTmp();
    const nowMs = Date.parse("2026-12-09T10:02:47.316Z");
    const localResetStart = "2026-12-06T00:46:14.000Z";
    const localResetEnd = "2026-12-13T00:46:14.000Z";
    const sharedPath = path.join(dir, "shared.json");
    const resetsPath = path.join(dir, "resets.json");
    const calPath = path.join(dir, "calibrations.json");
    const livePath = path.join(dir, "live-quota.json");

    fs.writeFileSync(sharedPath, JSON.stringify([
      { id: "crowd:gemini:2026-12-05T21:51:21Z", timestamp: "2026-12-05T21:51:21.000Z", pool: "gemini", note: "全网共识重置（3 人同步）" },
    ]));
    fs.writeFileSync(calPath, JSON.stringify({
      [`pool:gemini:${localResetStart}`]: {
        remainingPct: 21.8,
        calibratedCostUsd: 827.53,
        calibratedTokens: 2460221011,
        calibratedAt: "2026-12-09T06:04:52.554Z",
      },
    }));
    fs.writeFileSync(livePath, JSON.stringify({
      updatedAt: new Date(nowMs).toISOString(),
      pools: {
        "pool:gemini": {
          remainingPct: 16.9,
          resetTime: localResetEnd,
          updatedAt: new Date(nowMs).toISOString(),
        },
      },
    }));
    const callTs = "2026-12-06T03:32:20.000Z";
    const conv: ConversationDetail = {
      conversationId: "c-1", title: "t", firstPromptPreview: "hi", workspaceUri: "file:///tmp/w",
      workspaceName: "w", workspacePath: "/tmp/w", parentConversationId: "", nestingDepth: 0,
      agentName: "", archived: false, status: "completed", createdAt: callTs, lastModifiedAt: callTs,
      models: ["Gemini 4 Neon (XHigh)"], primaryModel: "Gemini 4 Neon (XHigh)", callCount: 1, stepCount: 1,
      inputTokens: 1000, cacheReadTokens: 0, outputTokens: 500, thinkingTokens: 0, responseTokens: 500,
      totalTokens: 1500, cacheHitRate: 0, peakContextUsed: 1000, contextLimit: 1000000, totalLatencyMs: 100,
      estimatedCostUsd: 888.67, cacheSavedUsd: 0, subagentCount: 0, toolUsageCounts: {},
      steps: [{
        callIndex: 0, stepIndex: 0, timestamp: callTs, modelName: "Gemini 4 Neon (XHigh)", modelId: "gemini-4-neon",
        inputTokens: 1000, cacheReadTokens: 0, outputTokens: 500, thinkingTokens: 0, responseTokens: 500,
        totalTokens: 1500, contextUsed: 1000, contextLimit: 1000000, latencyMs: 100, ttftMs: 10,
        toolNames: [], estimatedCostUsd: 888.67, cacheSavedUsd: 0, dataSource: "db",
      }],
    };
    const health = {
      dataDir: dir, exists: true, summaryDbAvailable: true, conversationDbCount: 1, transcriptCount: 0,
      sqliteReadMode: "wal-readonly" as const, scanDurationMs: 1, scannedAt: new Date(nowMs).toISOString(), warnings: [],
    };
    const svc = createTelemetryService(undefined, undefined, {
      isolated: true, resetsPath, sharedResetsPath: sharedPath, calibrationsPath: calPath, liveQuotaPath: livePath,
      scanner: { scan: () => ({ conversations: [conv], health, version: 1 }) },
    });
    const summary = svc.getSummary({ cycle: "7d", model: "pool:gemini", nowMs });
    expect(summary.quotaWindow?.windowStart).toBe(localResetStart);
    expect(summary.quotaWindow?.windowEnd).toBe(localResetEnd);
    expect(summary.liveQuota?.["pool:gemini"]?.remainingPct).toBe(16.9);
    expect(svc.getCalibrations?.()[`pool:gemini:${localResetStart}`]?.remainingPct).toBe(16.9);
  });

  it("tags prevTimestamp only for verified mid-cycle early resets, excluding brand-new users and natural 7d resets", () => {
    const dir = mkTmp();
    const nowMs = Date.parse("2026-12-08T10:00:00.000Z");

    // 1. 新增用户（无 activePoolWindowStarts）：本机落盘后不带 prevTimestamp，不会被上报污染全网
    const newUserLocal = path.join(dir, "new-user-resets.json");
    const newUserStore = createResetStore(newUserLocal);
    const resetNew = new Date(Date.parse("2026-12-08T08:00:00.000Z") + 7 * 86_400_000).toISOString();
    newUserStore.syncFromLiveQuota(
      { "pool:gemini": { remainingPct: 90, resetTime: resetNew, updatedAt: new Date(nowMs).toISOString() } },
      nowMs
    );
    const newUserRaw = JSON.parse(fs.readFileSync(newUserLocal, "utf8"));
    expect(extractVerifiedEarlyResetReports(newUserRaw, nowMs)).toEqual([]);

    // 2. 老用户中途被官方提前重置（旧活跃周期 12-06 00:00，才过 2 天 8 小时就被提前清零）：带 prevTimestamp，允许参与全网共建
    const veteranLocal = path.join(dir, "veteran-resets.json");
    const veteranStore = createResetStore(veteranLocal);
    const prevStartMs = Date.parse("2026-12-06T00:00:00.000Z");
    veteranStore.syncFromLiveQuota(
      { "pool:gemini": { remainingPct: 90, resetTime: resetNew, updatedAt: new Date(nowMs).toISOString() } },
      nowMs,
      { gemini: prevStartMs }
    );
    const veteranRaw = JSON.parse(fs.readFileSync(veteranLocal, "utf8"));
    expect(extractVerifiedEarlyResetReports(veteranRaw, nowMs)).toEqual([
      {
        pool: "gemini",
        cycleStartIso: "2026-12-08T08:00:00.000Z",
        prevCycleStartIso: "2026-12-06T00:00:00.000Z",
      },
    ]);
  });

  it("merges crowd consensus entries into remote cache keeping the earlier timestamp within 12h", async () => {
    const dir = mkTmp();
    const cachePath = path.join(dir, "remote-shared-resets.json");
    fs.writeFileSync(cachePath, JSON.stringify([
      { id: "shared-1", timestamp: "2026-12-06T02:00:00.000Z", pool: "gemini", note: "手动记录" },
    ]));

    const res = await fetchAndCacheRemoteSharedResets({
      url: "",
      cachePath,
      extraEntries: [
        { id: "crowd:gemini:2026-12-06T00:15:00Z", timestamp: "2026-12-06T00:15:00.000Z", pool: "gemini", note: "全网共识重置（4 人同步）" },
      ],
    });
    expect(res.updated).toBe(true);
    expect(res.count).toBe(1);
    const saved = JSON.parse(fs.readFileSync(cachePath, "utf8")) as Array<{ timestamp: string; note: string }>;
    expect(saved[0].timestamp).toBe("2026-12-06T00:15:00.000Z");
    expect(saved[0].note).toContain("全网共识");

    // 静态 shared-resets.json 偏晚而远端共建缓存更早时，readShared() 也应按 12h 择早折叠且不重复
    const staticShared = path.join(dir, "static-shared.json");
    fs.writeFileSync(staticShared, JSON.stringify([
      { id: "shared-late", timestamp: "2026-12-06T00:46:14.000Z", pool: "gemini", note: "偏晚静态表" },
    ]));
    const store = createResetStore(path.join(dir, "empty-local.json"), staticShared, cachePath);
    const listed = store.list();
    expect(listed).toHaveLength(1);
    expect(listed[0].timestamp).toBe("2026-12-06T00:15:00.000Z");
  });

  it("backfills prevTimestamp for legacy auto-live entries and exact shared matches, and excludes new users with no prior pool calls", () => {
    const dir = mkTmp();
    const nowMs = Date.parse("2026-12-08T10:00:00.000Z");
    const sharedPath = path.join(dir, "shared.json");
    fs.writeFileSync(sharedPath, JSON.stringify([
      { id: "shared-old", timestamp: "2026-12-03T07:41:50.000Z", pool: "gemini", note: "上波重置" },
      { id: "shared-cur", timestamp: "2026-12-06T00:46:14.000Z", pool: "gemini", note: "偏晚公共表" },
    ]));

    // 1. 老版本已落盘的 auto-live 条目（缺 prevTimestamp）与重合公共表条目都能补齐 prevTimestamp
    const legacyLocal = path.join(dir, "legacy-resets.json");
    fs.writeFileSync(legacyLocal, JSON.stringify([
      { id: "auto-live:claude:2026-12-03T09:34:08.000Z", timestamp: "2026-12-03T09:34:08.000Z", pool: "claude", note: "旧版记录" },
    ]));
    const store = createResetStore(legacyLocal, sharedPath);
    store.syncFromLiveQuota(
      {
        "pool:claude": { remainingPct: 50, resetTime: "2026-12-10T09:34:08.000Z", updatedAt: new Date(nowMs).toISOString() },
        "pool:gemini": { remainingPct: 40, resetTime: "2026-12-13T00:46:14.000Z", updatedAt: new Date(nowMs).toISOString() },
      },
      nowMs,
      { claude: Date.parse("2026-12-02T01:29:46.000Z"), gemini: Date.parse("2026-12-03T07:41:50.000Z") }
    );
    const reports = extractVerifiedEarlyResetReports(JSON.parse(fs.readFileSync(legacyLocal, "utf8")), nowMs);
    expect(reports).toHaveLength(2);
    expect(store.list().filter((r) => r.pool === "gemini" && r.timestamp.startsWith("2026-12-06"))).toHaveLength(1);

    // 2. 通过 aggregator 端到端验证：老用户即使已被本波公共表覆盖也能回溯旧周期补报；新用户（此前无调用）绝不补报
    const curMs = Date.now();
    const prevWaveIso = new Date(curMs - 5 * 86_400_000).toISOString();
    const sharedLateIso = new Date(curMs - 2 * 86_400_000 + 3_600_000).toISOString();
    const localEarlierIso = new Date(curMs - 2 * 86_400_000).toISOString();
    const sharedWavePath = path.join(dir, "shared-wave.json");
    fs.writeFileSync(sharedWavePath, JSON.stringify([
      { id: "shared-prev", timestamp: prevWaveIso, pool: "gemini", note: "上波重置" },
      { id: "shared-cur", timestamp: sharedLateIso, pool: "gemini", note: "偏晚公共表" },
    ]));
    const liveQuotaPath = path.join(dir, "live-quota.json");
    fs.writeFileSync(liveQuotaPath, JSON.stringify({
      updatedAt: new Date(curMs).toISOString(),
      pools: {
        "pool:gemini": {
          remainingPct: 80,
          resetTime: new Date(Date.parse(localEarlierIso) + 7 * 86_400_000).toISOString(),
          updatedAt: new Date(curMs).toISOString(),
        },
      },
    }));
    const mkConv = (tsIso: string): ConversationDetail => ({
      conversationId: `c-${tsIso}`,
      title: "t",
      firstPromptPreview: "hi",
      workspaceUri: "file:///tmp/w",
      workspaceName: "w",
      workspacePath: "/tmp/w",
      parentConversationId: "",
      nestingDepth: 0,
      agentName: "",
      archived: false,
      status: "completed",
      createdAt: tsIso,
      lastModifiedAt: tsIso,
      models: ["Gemini 2.5 Pro"],
      primaryModel: "Gemini 2.5 Pro",
      callCount: 1,
      stepCount: 1,
      inputTokens: 100,
      cacheReadTokens: 0,
      outputTokens: 50,
      thinkingTokens: 0,
      responseTokens: 50,
      totalTokens: 150,
      cacheHitRate: 0,
      peakContextUsed: 100,
      contextLimit: 1000000,
      totalLatencyMs: 100,
      estimatedCostUsd: 0.01,
      cacheSavedUsd: 0,
      subagentCount: 0,
      toolUsageCounts: {},
      steps: [{
        callIndex: 0, stepIndex: 0, timestamp: tsIso, modelName: "Gemini 2.5 Pro", modelId: "gemini-2.5-pro",
        inputTokens: 100, cacheReadTokens: 0, outputTokens: 50, thinkingTokens: 0, responseTokens: 50,
        totalTokens: 150, contextUsed: 100, contextLimit: 1000000, latencyMs: 100, ttftMs: 10,
        toolNames: [], estimatedCostUsd: 0.01, cacheSavedUsd: 0, dataSource: "db",
      }],
    });
    const health = {
      dataDir: dir, exists: true, summaryDbAvailable: true, conversationDbCount: 1, transcriptCount: 0,
      sqliteReadMode: "wal-readonly" as const, scanDurationMs: 1, scannedAt: new Date(curMs).toISOString(), warnings: [],
    };
    const priorCallIso = new Date(curMs - 4 * 86_400_000).toISOString();
    const curCallIso = new Date(curMs - 86_400_000).toISOString();

    const vetLocal = path.join(dir, "vet-resets.json");
    const vetSvc = createTelemetryService(undefined, undefined, {
      isolated: true, resetsPath: vetLocal, sharedResetsPath: sharedWavePath, liveQuotaPath,
      scanner: { scan: () => ({ conversations: [mkConv(priorCallIso), mkConv(curCallIso)], health, version: 1 }) },
    });
    vetSvc.getSummary();
    expect(extractVerifiedEarlyResetReports(JSON.parse(fs.readFileSync(vetLocal, "utf8")), curMs)).toEqual([
      { pool: "gemini", cycleStartIso: localEarlierIso, prevCycleStartIso: prevWaveIso },
    ]);

    const newbieLocal = path.join(dir, "newbie-resets.json");
    const newbieSvc = createTelemetryService(undefined, undefined, {
      isolated: true, resetsPath: newbieLocal, sharedResetsPath: sharedWavePath, liveQuotaPath,
      scanner: { scan: () => ({ conversations: [mkConv(curCallIso)], health, version: 1 }) },
    });
    newbieSvc.getSummary();
    expect(extractVerifiedEarlyResetReports(JSON.parse(fs.readFileSync(newbieLocal, "utf8")), curMs)).toEqual([]);
  });
});

describe("Layer 2: Supabase crowd-sourced reset sync", () => {
  it("filters out natural 7d resets, jitter (<3h), manual entries, and dismissed entries", () => {
    const nowMs = Date.parse("2026-12-08T10:00:00.000Z");
    const reports = extractVerifiedEarlyResetReports([
      // 合法提前重置（间隔 2.3 天）
      { id: "auto-live:gemini:a", pool: "gemini", timestamp: "2026-12-08T08:00:00.000Z", prevTimestamp: "2026-12-06T00:00:00.000Z" },
      // 自然 7 天到期（间隔 7 天）-> 拦截
      { id: "auto-live:claude:b", pool: "claude", timestamp: "2026-12-08T08:00:00.000Z", prevTimestamp: "2026-12-01T08:00:00.000Z" },
      // 采样抖动（间隔 1 小时）-> 拦截
      { id: "auto-live:claude:c", pool: "claude", timestamp: "2026-12-08T08:00:00.000Z", prevTimestamp: "2026-12-08T07:00:00.000Z" },
      // 手工条目 -> 不上报
      { id: "manual-1", pool: "gemini", timestamp: "2026-12-08T08:00:00.000Z", prevTimestamp: "2026-12-06T00:00:00.000Z" },
      // 墓碑 -> 不上报
      { id: "auto-live:gemini:d", pool: "gemini", timestamp: "2026-12-08T08:00:00.000Z", prevTimestamp: "2026-12-06T00:00:00.000Z", dismissed: true },
    ], nowMs);
    expect(reports).toEqual([
      { pool: "gemini", cycleStartIso: "2026-12-08T08:00:00.000Z", prevCycleStartIso: "2026-12-06T00:00:00.000Z" },
    ]);
  });

  it("fetches public consensus anonymously (min 3) and reports verified early resets only when logged in", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      calls.push({ url, body: JSON.parse(String(init?.body || "{}")) as Record<string, unknown> });
      if (url.includes("mitok_public_shared_resets")) {
        return new Response(JSON.stringify([
          { id: "crowd:gemini:2026-12-06T00:12:00Z", timestamp: "2026-12-06T00:12:00.000Z", pool: "gemini", note: "全网共识重置（3 人同步）" },
        ]), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const anonCfg = { url: "https://example.supabase.co", anonKey: "anon-key-12345678901234567890", shareResetSignals: true };
    const rows = await fetchCrowdSharedResets({ config: anonCfg, fetchImpl: mockFetch });
    expect(rows).toHaveLength(1);
    expect(calls[0].body).toEqual({ p_min_reporters: 3 });

    const nowMs = Date.parse("2026-12-08T10:00:00.000Z");
    const rawEntries = [
      { id: "auto-live:gemini:1", pool: "gemini", timestamp: "2026-12-08T08:00:00.000Z", prevTimestamp: "2026-12-06T00:00:00.000Z" },
    ];

    // 未登录或关闭贡献 -> 零上报
    expect(await reportOfficialResetsToSupabase({ rawEntries, config: anonCfg, fetchImpl: mockFetch, nowMs, dedupeSet: new Set() })).toBe(0);
    expect(await reportOfficialResetsToSupabase({
      rawEntries,
      config: { ...anonCfg, accessToken: "tok", userUid: "u1", shareResetSignals: false },
      fetchImpl: mockFetch, nowMs, dedupeSet: new Set(),
    })).toBe(0);

    // 已登录且允许 -> 上报 1 次（携带 prev_cycle_start_at），重复调用命中去重不再发请求
    const dedupe = new Set<string>();
    const loggedCfg = { ...anonCfg, accessToken: "user-jwt", userUid: "u1", shareResetSignals: true };
    expect(await reportOfficialResetsToSupabase({ rawEntries, config: loggedCfg, fetchImpl: mockFetch, nowMs, dedupeSet: dedupe })).toBe(1);
    expect(await reportOfficialResetsToSupabase({ rawEntries, config: loggedCfg, fetchImpl: mockFetch, nowMs, dedupeSet: dedupe })).toBe(0);
    const reportCalls = calls.filter((c) => c.url.includes("mitok_report_quota_reset"));
    expect(reportCalls).toHaveLength(1);
    expect(reportCalls[0].body).toEqual({
      p_pool: "gemini",
      p_cycle_start_at: "2026-12-08T08:00:00.000Z",
      p_prev_cycle_start_at: "2026-12-06T00:00:00.000Z",
    });

    // 多账号 resetsPaths 扫描：T3 隔离账号存在合法信号时也能被扫描上报，且按更早时间优先上报
    const multiDir = mkTmp();
    const t3Resets = path.join(multiDir, "t3-resets.json");
    fs.writeFileSync(t3Resets, JSON.stringify([
      { id: "auto-live:claude:t3", pool: "claude", timestamp: "2026-12-08T06:00:00.000Z", prevTimestamp: "2026-12-06T00:00:00.000Z" },
    ]));
    const prevCount = calls.length;
    expect(await reportOfficialResetsToSupabase({
      resetsPaths: [t3Resets],
      config: loggedCfg,
      fetchImpl: mockFetch,
      nowMs,
      dedupeSet: new Set(),
    })).toBe(1);
    expect(calls[prevCount].body).toEqual({
      p_pool: "claude",
      p_cycle_start_at: "2026-12-08T06:00:00.000Z",
      p_prev_cycle_start_at: "2026-12-06T00:00:00.000Z",
    });
  });

  it("resolves reset calendar four-state metadata and pool-tagged +7d labels", () => {
    const items = buildResetCalendarItems(
      [
        { id: "r-old-cla", timestamp: "2026-11-25T00:00:00.000Z", pool: "claude", note: "", source: "local" },
        { id: "r-gem-1", timestamp: "2026-12-03T07:41:00.000Z", pool: "gemini", note: "", source: "local" },
        { id: "r-gem-2", timestamp: "2026-12-05T21:51:00.000Z", pool: "gemini", note: "", source: "local" },
      ],
      Date.parse("2026-12-09T10:00:00.000Z")
    );
    const nowMs = Date.parse("2026-12-09T10:00:00.000Z");
    const byKey = new Map(items.map((it) => [it.key, resolveResetCalendarItemMeta(it, nowMs)]));

    expect(byKey.get("actual-r-gem-1")?.state).toBe("actual");
    expect(byKey.get("actual-r-gem-1")?.pillLabel).toMatch(/Gem$/);

    // 11-25 Cla 到 12-02 满 7 天未被打断 -> completed
    expect(byKey.get("natural-r-old-cla")?.state).toBe("completed");
    expect(byKey.get("natural-r-old-cla")?.pillLabel).toMatch(/Cla\+7d$/);

    // 12-03 Gem 被 12-05 Gem 提前打断 -> superseded
    expect(byKey.get("natural-r-gem-1")?.state).toBe("superseded");
    expect(byKey.get("natural-r-gem-1")?.pillLabel).toMatch(/Gem\+7d$/);
    expect(byKey.get("natural-r-gem-1")?.originTimeText).not.toBeNull();
    expect(byKey.get("natural-r-gem-1")?.supersededTimeText).not.toBeNull();

    // 12-05 Gem 的 12-12 +7d 尚未到来 -> upcoming
    expect(byKey.get("natural-r-gem-2")?.state).toBe("upcoming");
    expect(byKey.get("natural-r-gem-2")?.pillLabel).toMatch(/Gem\+7d$/);
    expect(byKey.get("natural-r-gem-2")?.supersededTimeText).toBeNull();
  });

  it("classifies reset origin into natural vs early (including shared waves and 30m jitter tolerance)", () => {
    const t0 = Date.parse("2026-11-07T00:00:00.000Z");
    const t7dMinus15m = t0 + 7 * 86_400_000 - 15 * 60_000;
    const tEarly = t0 + 3 * 86_400_000;
    expect(classifyResetOrigin({ source: "local", note: "周六自然重置" }, null, t0)).toBe("natural");
    expect(classifyResetOrigin({ source: "local", note: "官方周周期重置（自动检测）" }, t0, t7dMinus15m)).toBe("natural");
    expect(classifyResetOrigin({ source: "local", note: "" }, t0, tEarly)).toBe("early");
    expect(classifyResetOrigin({ source: "local", note: "官方提前重置" }, null, t0)).toBe("early");
    expect(classifyResetOrigin({ source: "local", note: "官方重置（本机校准）" }, null, t0)).toBe("early");
    expect(classifyResetOrigin({ source: "shared", note: "全网共识重置" }, null, t0)).toBe("early");

    const nowMs = Date.parse("2026-12-09T10:00:00.000Z");
    const items = buildResetCalendarItems(
      [
        { id: "r-nat", timestamp: "2026-11-18T00:00:00.000Z", pool: "gemini", note: "自然重置", source: "local" },
        { id: "auto-live:gemini:2026-11-21", timestamp: "2026-11-21T09:00:00.000Z", pool: "gemini", note: "官方提前重置（自动检测）", source: "local" },
        { id: "shared-wave", timestamp: "2026-12-06T00:46:00.000Z", pool: "claude", note: "周日提前重置", source: "shared" },
      ],
      nowMs
    );
    const byKey = new Map(items.map((it) => [it.key, { item: it, meta: resolveResetCalendarItemMeta(it, nowMs) }]));
    expect(byKey.get("actual-r-nat")?.meta.resetOrigin).toBe("natural");
    expect(byKey.get("actual-r-nat")?.meta.statusLabel).toBe("自然重置");

    expect(byKey.get("actual-auto-live:gemini:2026-11-21")?.item.isAutoDetected).toBe(true);
    expect(byKey.get("actual-auto-live:gemini:2026-11-21")?.meta.resetOrigin).toBe("early");
    expect(byKey.get("actual-auto-live:gemini:2026-11-21")?.meta.statusLabel).toBe("提前重置");

    expect(byKey.get("actual-shared-wave")?.item.isShared).toBe(true);
    expect(byKey.get("actual-shared-wave")?.meta.resetOrigin).toBe("early");
    expect(byKey.get("actual-shared-wave")?.meta.statusLabel).toBe("提前重置");
  });

  it("filters out superseded +7d ghosts and merges same-day natural rollovers into the measured actual reset", () => {
    const items = buildResetCalendarItems(
      [
        { id: "cla-1125", timestamp: "2026-11-24T23:55:00.000Z", pool: "claude", note: "官方提前重置", source: "local" },
        { id: "cla-1202", timestamp: "2026-12-02T01:29:00.000Z", pool: "claude", note: "官方周周期重置（自动检测）", source: "local" },
        { id: "cla-1203", timestamp: "2026-12-03T09:34:00.000Z", pool: "claude", note: "官方提前重置", source: "local" },
      ],
      Date.parse("2026-12-14T00:00:00.000Z")
    );
    const grid = filterCalendarGridItems(items);
    const keys = grid.map((it) => it.key);
    // 11-25 的 +7d（12-02 07:55）与同日实测 12-02 09:29 合并 -> 不重复显示
    expect(keys).not.toContain("natural-cla-1125");
    expect(keys).toContain("actual-cla-1202");
    // 12-02 的 +7d（12-09）已被 12-03 提前打断 -> 作废幽灵不进日历网格
    expect(keys).not.toContain("natural-cla-1202");
    // 12-03 的 +7d（12-10）完整到期且无同日重复 -> 保留为自然重置
    expect(keys).toContain("natural-cla-1203");
  });

  it("ignores foreign crowd resets >18h after official cycle start when contradicted by active live-quota", () => {
    const dir = mkTmp();
    const nowMs = Date.parse("2026-12-22T03:08:00.000Z");
    const officialStart = "2026-12-20T00:46:14.000Z";
    const officialEnd = "2026-12-27T00:46:14.000Z";
    const crowdIso = "2026-12-20T23:00:06.000Z"; // 晚于官方起点 22.2h，超出 18h 容差窗口
    const sharedPath = path.join(dir, "shared.json");
    const resetsPath = path.join(dir, "resets.json");
    const calPath = path.join(dir, "calibrations.json");
    const livePath = path.join(dir, "live-quota.json");

    fs.writeFileSync(sharedPath, JSON.stringify([
      { id: "crowd:gemini:2026-12-20T23:00:06Z", timestamp: crowdIso, pool: "gemini", note: "全网共识重置（4 人同步）" },
    ]));
    fs.writeFileSync(calPath, JSON.stringify({
      [`pool:gemini:${officialStart}`]: {
        remainingPct: 78.1,
        calibratedCostUsd: 59.98,
        calibratedTokens: 128_275_633,
        calibratedAt: "2026-12-21T06:39:13.713Z",
        externalCostUsd: 495,
      },
    }));
    fs.writeFileSync(livePath, JSON.stringify({
      updatedAt: "2026-12-22T03:07:52.000Z",
      pools: {
        "pool:gemini": { remainingPct: 56, resetTime: officialEnd, updatedAt: "2026-12-22T03:07:52.000Z" },
      },
    }));
    const callTs = "2026-12-21T02:00:00.000Z";
    const conv: ConversationDetail = {
      conversationId: "c-repro", title: "t", firstPromptPreview: "hi", workspaceUri: "file:///tmp/w",
      workspaceName: "w", workspacePath: "/tmp/w", parentConversationId: "", nestingDepth: 0,
      agentName: "", archived: false, status: "completed", createdAt: callTs, lastModifiedAt: callTs,
      models: ["Gemini 4 Neon (XHigh)"], primaryModel: "Gemini 4 Neon (XHigh)", callCount: 1, stepCount: 1,
      inputTokens: 1000, cacheReadTokens: 0, outputTokens: 500, thinkingTokens: 0, responseTokens: 500,
      totalTokens: 1500, cacheHitRate: 0, peakContextUsed: 1000, contextLimit: 1000000, totalLatencyMs: 100,
      estimatedCostUsd: 158.5, cacheSavedUsd: 0, subagentCount: 0, toolUsageCounts: {},
      steps: [{
        callIndex: 0, stepIndex: 0, timestamp: callTs, modelName: "Gemini 4 Neon (XHigh)", modelId: "gemini-4-neon",
        inputTokens: 1000, cacheReadTokens: 0, outputTokens: 500, thinkingTokens: 0, responseTokens: 500,
        totalTokens: 1500, contextUsed: 1000, contextLimit: 1000000, latencyMs: 100, ttftMs: 10,
        toolNames: [], estimatedCostUsd: 158.5, cacheSavedUsd: 0, dataSource: "db",
      }],
    };
    const health = {
      dataDir: dir, exists: true, summaryDbAvailable: true, conversationDbCount: 1, transcriptCount: 0,
      sqliteReadMode: "wal-readonly" as const, scanDurationMs: 1, scannedAt: new Date(nowMs).toISOString(), warnings: [],
    };
    const svc = createTelemetryService(undefined, undefined, {
      isolated: true, resetsPath, sharedResetsPath: sharedPath, calibrationsPath: calPath, liveQuotaPath: livePath,
      scanner: { scan: () => ({ conversations: [conv], health, version: 1 }) },
    });
    vi.useFakeTimers();
    vi.setSystemTime(nowMs);
    try {
      const summary = svc.getSummary({ cycle: "7d", model: "pool:gemini", nowMs });
      expect(summary.quotaWindow?.windowStart).toBe(officialStart);
      expect(summary.liveQuota?.["pool:gemini"]?.remainingPct).toBe(56);
      const updatedCal = svc.getCalibrations?.()[`pool:gemini:${officialStart}`];
      expect(updatedCal?.remainingPct).toBe(56);
      expect(updatedCal?.externalCostUsd).toBe(495);
      const savedResets = JSON.parse(fs.readFileSync(resetsPath, "utf8")) as Array<{ id: string }>;
      expect(savedResets.some((r) => r.id === `auto-live:gemini:${officialStart}`)).toBe(true);
      expect(svc.getResets?.().some((r) => r.id === "crowd:gemini:2026-12-20T23:00:06Z")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("filterContradictedSharedResets keeps fresh post-sample shared resets, local resets, and idle 100% pools", () => {
    const nowMs = Date.parse("2026-12-22T03:08:00.000Z");
    const sampledAt = "2026-12-22T03:00:00.000Z";
    const resets = [
      { id: "shared-old", timestamp: "2026-12-20T23:00:06.000Z", pool: "gemini" as const, note: "", source: "shared" as const },
      { id: "shared-fresh", timestamp: "2026-12-22T03:05:00.000Z", pool: "gemini" as const, note: "", source: "shared" as const },
      { id: "local-manual", timestamp: "2026-12-20T23:00:06.000Z", pool: "gemini" as const, note: "", source: "local" as const },
    ];
    const filtered = filterContradictedSharedResets(
      resets,
      { "pool:gemini": { remainingPct: 56, resetTime: "2026-12-27T00:46:14.000Z", updatedAt: sampledAt } },
      nowMs
    );
    expect(filtered.map((r) => r.id)).toEqual(["shared-fresh", "local-manual"]);

    const idleKept = filterContradictedSharedResets(
      resets,
      { "pool:gemini": { remainingPct: 100, resetTime: "2026-12-27T00:46:14.000Z", updatedAt: sampledAt } },
      nowMs
    );
    expect(idleKept.map((r) => r.id)).toEqual(["shared-old", "shared-fresh", "local-manual"]);
  });

  it("persists natural rollover anchor on cross-device >1h drift without reporting early reset, while skipping 3s local jitter", () => {
    const nowMs = Date.parse("2026-12-23T02:18:18.000Z");
    const priorReset = "2026-12-03T09:34:08.000Z";
    const officialStart = "2026-12-17T11:15:09.000Z";
    const officialEnd = "2026-12-24T11:15:09.000Z";
    const makeConv = (callTs: string, cost: number, tokens: number): ConversationDetail => ({
      conversationId: `c-${callTs}`, title: "t", firstPromptPreview: "hi", workspaceUri: "file:///tmp/w",
      workspaceName: "w", workspacePath: "/tmp/w", parentConversationId: "", nestingDepth: 0,
      agentName: "", archived: false, status: "completed", createdAt: callTs, lastModifiedAt: callTs,
      models: ["Claude Opus 5.5"], primaryModel: "Claude Opus 5.5", callCount: 1, stepCount: 1,
      inputTokens: tokens, cacheReadTokens: 0, outputTokens: 0, thinkingTokens: 0, responseTokens: 0,
      totalTokens: tokens, cacheHitRate: 0, peakContextUsed: tokens, contextLimit: 200000, totalLatencyMs: 100,
      estimatedCostUsd: cost, cacheSavedUsd: 0, subagentCount: 0, toolUsageCounts: {},
      steps: [{
        callIndex: 0, stepIndex: 0, timestamp: callTs, modelName: "Claude Opus 5.5", modelId: "claude-opus-5-5",
        inputTokens: tokens, cacheReadTokens: 0, outputTokens: 0, thinkingTokens: 0, responseTokens: 0,
        totalTokens: tokens, contextUsed: tokens, contextLimit: 200000, latencyMs: 100, ttftMs: 10,
        toolNames: [], estimatedCostUsd: cost, cacheSavedUsd: 0, dataSource: "db",
      }],
    });
    const health = (dir: string) => ({
      dataDir: dir, exists: true, summaryDbAvailable: true, conversationDbCount: 1, transcriptCount: 0,
      sqliteReadMode: "wal-readonly" as const, scanDurationMs: 1, scannedAt: new Date(nowMs).toISOString(), warnings: [],
    });

    // 1. 跨机先用场景：官方 12-17 11:15 开启，本机 12-22 10:05 才有首调（晚 ~5 天 > 1h）
    const d1 = mkTmp();
    const resets1 = path.join(d1, "resets.json");
    const cals1 = path.join(d1, "calibrations.json");
    const live1 = path.join(d1, "live-quota.json");
    fs.writeFileSync(resets1, JSON.stringify([{ id: "old-claude", timestamp: priorReset, pool: "claude", note: "old" }]));
    fs.writeFileSync(cals1, JSON.stringify({}));
    fs.writeFileSync(live1, JSON.stringify({
      updatedAt: new Date(nowMs).toISOString(),
      pools: { "pool:claude": { remainingPct: 53.9, resetTime: officialEnd, updatedAt: new Date(nowMs).toISOString() } },
    }));
    const svc1 = createTelemetryService(undefined, undefined, {
      isolated: true, resetsPath: resets1, calibrationsPath: cals1, liveQuotaPath: live1,
      scanner: { scan: () => ({ conversations: [makeConv("2026-12-22T10:05:23.000Z", 23.54, 35_244_063)], health: health(d1), version: 1 }) },
    });
    const sum1 = svc1.getSummary({ cycle: "7d", model: "pool:claude", nowMs });
    expect(sum1.quotaWindow?.windowStart).toBe(officialStart);
    expect(sum1.quotaWindow?.windowEnd).toBe(officialEnd);
    expect(sum1.liveQuota?.["pool:claude"]?.remainingPct).toBe(53.9);
    expect(svc1.getCalibrations?.()[`pool:claude:${officialStart}`]?.remainingPct).toBe(53.9);
    const saved1 = JSON.parse(fs.readFileSync(resets1, "utf8")) as Array<{ id: string; prevTimestamp?: string }>;
    const added1 = saved1.find((r) => r.id === `auto-live:claude:${officialStart}`);
    expect(added1).toBeTruthy();
    expect(added1?.prevTimestamp).toBeUndefined();
    expect(extractVerifiedEarlyResetReports(saved1, nowMs)).toEqual([]);

    // 2. 单机自然到期微抖动（本地首调早于官方起点仅 3s <= 1h）-> 保持不落盘冗余锚点
    const d2 = mkTmp();
    const resets2 = path.join(d2, "resets.json");
    const live2 = path.join(d2, "live-quota.json");
    fs.writeFileSync(resets2, JSON.stringify([{ id: "old-claude", timestamp: priorReset, pool: "claude", note: "old" }]));
    fs.writeFileSync(live2, JSON.stringify({
      updatedAt: new Date(nowMs).toISOString(),
      pools: { "pool:claude": { remainingPct: 53.9, resetTime: officialEnd, updatedAt: new Date(nowMs).toISOString() } },
    }));
    const svc2 = createTelemetryService(undefined, undefined, {
      isolated: true, resetsPath: resets2, liveQuotaPath: live2,
      scanner: { scan: () => ({ conversations: [makeConv("2026-12-17T11:15:06.000Z", 23.54, 35_244_063)], health: health(d2), version: 1 }) },
    });
    svc2.getSummary({ cycle: "7d", model: "pool:claude", nowMs });
    const saved2 = JSON.parse(fs.readFileSync(resets2, "utf8")) as Array<{ id: string }>;
    expect(saved2.some((r) => r.id === `auto-live:claude:${officialStart}`)).toBe(false);
  });
});
