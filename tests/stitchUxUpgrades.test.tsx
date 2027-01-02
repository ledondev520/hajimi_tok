/**
 * Input: node:fs、node:os、node:path、node:url、vitest、react-dom/server、@/lib/calibrationDraft、@/lib/quotaForecast、@/components/{ResetCountdownBadge,KpiWeeklyQuotaBar,ResetCalendarList,DailyUsageCard,CacheHitRateCard}、@/components/ui/tooltip、deploy/remote-board/snapshotOps.mjs 与 server/supabaseFamily.ts。
 * Output: 验证周校准防互踩、极简单行配额底栏、60s 顶栏倒计时、远程只读重置日历隐藏删除按钮、远程筛选指标重算与跨账号校准隔离、云端家庭车瞬断保预算与 502 规范返回，以及多活跃日图表自适应柱宽与刻度抽稀。
 * Pos: 边界修复与克制减法专项回归测试套件（tests/stitchUxUpgrades.test.tsx）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { QuotaCycleInfo, QuotaResetEvent, UsageTimeBucket } from "@/types/telemetry";
import { mergeCalibrationDraftPatch } from "@/lib/calibrationDraft";
import { computeQuotaBurnForecast } from "@/lib/quotaForecast";
import { TooltipProvider } from "@/components/ui/tooltip";
import { CacheHitRateCard } from "@/components/CacheHitRateCard";
import { DailyUsageCard } from "@/components/DailyUsageCard";
import { KpiWeeklyQuotaBar } from "@/components/KpiWeeklyQuotaBar";
import { ResetCalendarList } from "@/components/ResetCalendarList";
import { ResetCountdownBadge } from "@/components/ResetCountdownBadge";
import { createSupabaseFamilyBridge } from "../server/supabaseFamily";

describe("Calibration draft atomic merge, restrained UI, and remote accuracy regressions", () => {
  it("merges remainingPct and externalCostUsd atomically without clobbering prior pending edits", () => {
    const step1 = mergeCalibrationDraftPatch(
      null,
      {
        kind: "remainingPct",
        remainingPct: 68.4,
        calibratedCostUsd: 46.4,
        calibratedTokens: 102_600_000,
      },
      "2026-12-26T10:00:00.000Z"
    );
    expect(step1).toEqual({
      remainingPct: 68.4,
      calibratedCostUsd: 46.4,
      calibratedTokens: 102_600_000,
      calibratedAt: "2026-12-26T10:00:00.000Z",
    });

    const step2 = mergeCalibrationDraftPatch(
      step1,
      { kind: "externalCost", externalCostUsd: 12.5 },
      "2026-12-26T10:00:00.150Z"
    );
    expect(step2?.remainingPct).toBe(68.4);
    expect(step2?.externalCostUsd).toBe(12.5);

    const step3 = mergeCalibrationDraftPatch(
      step2,
      {
        kind: "remainingPct",
        remainingPct: 64.0,
        calibratedCostUsd: 50.0,
        calibratedTokens: 110_000_000,
      },
      "2026-12-26T10:00:00.280Z"
    );
    expect(step3?.remainingPct).toBe(64.0);
    expect(step3?.externalCostUsd).toBe(12.5);

    const step4 = mergeCalibrationDraftPatch(step3, { kind: "externalCost", externalCostUsd: 0 });
    expect(step4?.externalCostUsd).toBeUndefined();
    expect(mergeCalibrationDraftPatch(null, { kind: "externalCost", externalCostUsd: 20 })).toBeNull();
  });

  it("keeps KpiWeeklyQuotaBar minimal without read-only/age pills while preserving refresh ok notice", () => {
    const nowMs = Date.parse("2026-12-26T14:00:00.000Z");
    const forecast = computeQuotaBurnForecast({
      remainingPct: 68.4,
      fullTokens: 412_000_000,
      fullCostUsd: 186.4,
      windowStart: new Date(nowMs - 4 * 86_400_000).toISOString(),
      windowEnd: new Date(nowMs + 3 * 86_400_000).toISOString(),
      nowMs,
    });
    expect(forecast).not.toBeNull();

    const html = renderToStaticMarkup(
      <TooltipProvider>
        <KpiWeeklyQuotaBar
          canWriteWeeklyCalibration={false}
          isCalibrationReadOnly
          calibrationSyncError=""
          activeCalibration={{
            remainingPct: 68.4,
            calibratedCostUsd: 46.4,
            calibratedTokens: 102_600_000,
            calibratedAt: "2026-12-26T13:55:00.000Z",
          }}
          draftPct="68.4"
          weeklyProjection={{ fullCostUsd: 186.4, fullTokens: 412_000_000 }}
          burnForecast={forecast}
          canRefreshQuota
          refreshingQuota={false}
          quotaRefreshNotice="已同步官方周剩"
          quotaRefreshNoticeTone="ok"
          onRemainingPctChange={() => {}}
          onDraftBlur={() => {}}
          onRefreshQuota={() => {}}
        />
      </TooltipProvider>
    );
    expect(html).not.toContain(">只读镜像");
    expect(html).not.toContain("日均");
    expect(html).toContain("满额 ≈ $186.40");
    expect(html).toContain("已同步官方周剩");
    expect(html).toContain("text-emerald-600");
  });

  it("renders ResetCountdownBadge and hides delete buttons in ResetCalendarList when readOnly", () => {
    const quotaWindow: QuotaCycleInfo = {
      mode: "7d",
      label: "当前 7d",
      windowStart: "2027-01-03T00:00:00.000Z",
      windowEnd: "2027-01-10T00:00:00.000Z",
      resetsInMs: 2 * 86_400_000,
      isIdleReset: false,
      active5hTokens: 0,
      active5hResetsAt: "",
      active7dTokens: 100_000_000,
      active7dResetsAt: "2027-01-10T00:00:00.000Z",
    };
    const sampleReset: QuotaResetEvent = {
      id: "auto-live:gemini:2026-12-20T00:46:14.000Z",
      timestamp: "2026-12-20T00:46:14.000Z",
      pool: "gemini",
      note: "",
    };

    const readOnlyHtml = renderToStaticMarkup(
      <TooltipProvider>
        <ResetCountdownBadge quotaWindow={quotaWindow} cycle="7d" hidden={false} />
        <ResetCalendarList
          rows={[{ reset: sampleReset }]}
          loading={false}
          nowMs={Date.parse("2026-12-26T12:00:00.000Z")}
          readOnly
          selectedDayKey={null}
          onJumpToDay={() => {}}
          onDeleteReset={() => {}}
        />
      </TooltipProvider>
    );
    expect(readOnlyHtml).toContain("后重置");
    expect(readOnlyHtml).not.toContain("删除记录");
    expect(readOnlyHtml).not.toContain("lucide-trash-2");

    const localHtml = renderToStaticMarkup(
      <TooltipProvider>
        <ResetCalendarList
          rows={[{ reset: sampleReset }]}
          loading={false}
          nowMs={Date.parse("2026-12-26T12:00:00.000Z")}
          readOnly={false}
          selectedDayKey={null}
          onJumpToDay={() => {}}
          onDeleteReset={() => {}}
        />
      </TooltipProvider>
    );
    expect(localHtml).toContain("删除记录");
  });

  it("recomputes byModel/byWorkspace/dailyTrend/today/peer ratios in filterSummaryInMemory and isolates overlayLiveCalibrations per account while preserving externalCostUsd", async () => {
    const snapOpsUrl = pathToFileURL(path.resolve("deploy/remote-board/snapshotOps.mjs")).href;
    const { filterSummaryInMemory, overlayLiveCalibrations } = (await import(snapOpsUrl)) as {
      filterSummaryInMemory: (base: Record<string, unknown>, ws: string, q: string, arch: boolean, limit: number) => Record<string, unknown>;
      overlayLiveCalibrations: (
        base: Record<string, Record<string, unknown>>,
        snap: Record<string, unknown>,
        peerState: Record<string, unknown>,
        sourceParam?: string
      ) => Record<string, Record<string, unknown>>;
    };

    const todayIso = new Date().toISOString();
    const baseSummary = {
      conversations: [
        {
          conversationId: "c1", title: "Alpha task", workspaceName: "alpha", primaryModel: "Gemini Neon",
          callCount: 1, inputTokens: 1000, cacheReadTokens: 9000, outputTokens: 500, thinkingTokens: 100, responseTokens: 400,
          totalTokens: 10500, estimatedCostUsd: 1.5, cacheSavedUsd: 2.0, lastModifiedAt: todayIso, archived: false,
        },
        {
          conversationId: "c2", title: "Beta peer task", workspaceName: "beta", primaryModel: "Claude Opus",
          callCount: 1, inputTokens: 2000, cacheReadTokens: 18000, outputTokens: 1000, thinkingTokens: 200, responseTokens: 800,
          totalTokens: 21000, estimatedCostUsd: 9.0, cacheSavedUsd: 4.0, lastModifiedAt: todayIso, archived: false, peerId: "laptop",
        },
      ],
      callTimeline: [
        {
          conversationId: "c1", timestamp: todayIso, modelName: "Gemini Neon", modelId: "gemini-4-neon",
          inputTokens: 1000, cacheReadTokens: 9000, outputTokens: 500, thinkingTokens: 100, totalTokens: 10500, estimatedCostUsd: 1.5, cacheSavedUsd: 2.0,
        },
        {
          conversationId: "c2", timestamp: todayIso, modelName: "Claude Opus", modelId: "claude-opus",
          inputTokens: 2000, cacheReadTokens: 18000, outputTokens: 1000, thinkingTokens: 200, totalTokens: 21000, estimatedCostUsd: 9.0, cacheSavedUsd: 4.0,
        },
      ],
      totals: {
        totalTokens: 31500, localTotalTokens: 10500, peerTotalTokens: 21000,
        todayTotalTokens: 31500, todayEstimatedCostUsd: 10.5,
      },
      byModel: [{ modelName: "Gemini Neon", totalTokens: 10500 }, { modelName: "Claude Opus", totalTokens: 21000 }],
      byWorkspace: [{ workspaceName: "alpha", totalTokens: 10500 }, { workspaceName: "beta", totalTokens: 21000 }],
      dailyTrend: [{ bucketKey: "2026-12-26", totalTokens: 31500 }],
    };

    const filtered = filterSummaryInMemory(baseSummary, "alpha", "", true, 60) as {
      totals: Record<string, number>;
      byModel: Array<{ modelName: string; totalTokens: number }>;
      byWorkspace: Array<{ workspaceName: string; totalTokens: number }>;
      dailyTrend: Array<{ totalTokens: number }>;
    };
    expect(filtered.totals.totalTokens).toBe(10500);
    expect(filtered.totals.localTotalTokens).toBe(10500);
    expect(filtered.totals.peerTotalTokens).toBe(0);
    expect(filtered.totals.todayTotalTokens).toBe(10500);
    expect(filtered.totals.todayEstimatedCostUsd).toBeCloseTo(1.5, 4);
    expect(filtered.byModel.map((m) => m.modelName)).toEqual(["Gemini Neon"]);
    expect(filtered.byWorkspace.map((w) => w.workspaceName)).toEqual(["alpha"]);
    expect(filtered.dailyTrend.reduce((s, d) => s + d.totalTokens, 0)).toBe(10500);

    // overlayLiveCalibrations: 不得被其他账号副机采样污染，且更新同账号时必须保留 externalCostUsd
    const calKey = "pool:gemini:2026-12-20T00:00:00.000Z";
    const snap = {
      sources: [
        { id: "acctA", accountKey: "key-a" },
        { id: "acctB", accountKey: "key-b" },
      ],
      summaries: {
        "acctA|7d|pool:gemini": {
          quotaWindow: { mode: "7d", isIdleReset: false, windowStart: "2026-12-20T00:00:00.000Z", windowEnd: "2026-12-27T00:00:00.000Z" },
          totals: { estimatedCostUsd: 100, totalTokens: 1_000_000 },
          liveQuota: {
            "pool:gemini": {
              remainingPct: 60, updatedAt: "2026-12-26T10:00:00.000Z",
              windowStart: "2026-12-20T00:00:00.000Z", poolCostUsdAtSample: 100, poolTokensAtSample: 1_000_000,
            },
          },
        },
      },
    };
    const peerState = {
      peers: {
        office: {
          peerId: "office",
          accounts: [
            {
              sourceId: "acctB", accountKey: "key-b",
              liveQuota: {
                "pool:gemini": {
                  remainingPct: 12, updatedAt: "2026-12-26T12:00:00.000Z",
                  windowStart: "2026-12-20T00:00:00.000Z", poolCostUsdAtSample: 900, poolTokensAtSample: 9_000_000,
                },
              },
            },
            {
              sourceId: "acctA", accountKey: "key-a",
              liveQuota: {
                "pool:gemini": {
                  remainingPct: 55, updatedAt: "2026-12-26T11:00:00.000Z",
                  windowStart: "2026-12-20T00:00:00.000Z", poolCostUsdAtSample: 120, poolTokensAtSample: 1_200_000,
                },
              },
            },
          ],
        },
      },
    };
    const overlaid = overlayLiveCalibrations(
      {
        [calKey]: {
          remainingPct: 70, calibratedCostUsd: 80, calibratedTokens: 800_000,
          calibratedAt: "2026-12-25T10:00:00.000Z", externalCostUsd: 42.5,
        },
      },
      snap,
      peerState,
      "acctA"
    );
    expect(overlaid[calKey]?.remainingPct).toBe(55);
    expect(overlaid[calKey]?.calibratedCostUsd).toBe(120);
    expect(overlaid[calKey]?.externalCostUsd).toBe(42.5);

    // 多账号下对 Pi 源或缺失独立视图的未知源绝不回退主账号 all|7d 校准
    expect(overlayLiveCalibrations({}, snap, peerState, "pi:google-ai-ultra")).toEqual({});
    expect(overlayLiveCalibrations({}, snap, peerState, "peer:laptop:unknown")).toEqual({});
  });

  it("preserves prior family budget on transient Supabase errors and returns 502 instead of status 0 on network failures", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-supa-err-"));
    try {
      const cfgPath = path.join(tmpDir, "supabase-family.json");
      const budgetPath = path.join(tmpDir, "family-budget.json");
      fs.writeFileSync(cfgPath, JSON.stringify({
        url: "https://demo.supabase.co",
        anonKey: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.demo-anon-key",
        accessToken: "valid-token",
        expiresAtMs: Date.now() + 3600_000,
        userUid: "u1",
        userLabel: "Alice",
        activeGroupId: "g1",
      }));
      fs.writeFileSync(budgetPath, JSON.stringify({ usedCostUsd: 88.5, status: "warn" }));

      let failUsage = false;
      const sync = createSupabaseFamilyBridge(
        {
          getSources: () => [],
          getSummary: () => ({
            totals: { estimatedCostUsd: 10, todayEstimatedCostUsd: 2, totalTokens: 1000, callCount: 1, cacheHitRate: 0.9 },
            conversations: [],
            byModel: [],
          }) as never,
          getConversationDetail: () => null,
        } as never,
        {
          configDir: tmpDir,
          fetchImpl: async (input: string | URL | Request) => {
            const url = String(input);
            if (url.includes("mitok_family_groups")) {
              return new Response(JSON.stringify([{ id: "g1", name: "车队", invite_code: "ABCD1234", seat_count: 2, owner_uid: "u1", owner_label: "Alice" }]), { status: 200 });
            }
            if (url.includes("rpc/mitok_create_family_group")) {
              throw new Error("network down");
            }
            if (url.includes("mitok_family_usage")) {
              if (failUsage) throw new Error("timeout");
              return new Response(JSON.stringify([{ user_uid: "u1", device_id: "d1", cost_usd: 50, today_cost_usd: 5, total_tokens: 10000, call_count: 5, cache_hit_rate: 0.9, high_context_calls: 0, official_remaining_pct: 60, official_reset_time: null, synced_at: new Date().toISOString() }]), { status: 200 });
            }
            if (url.includes("mitok_family_members")) {
              return new Response(JSON.stringify([{ user_uid: "u1", display_name: "Alice", role: "owner", weight: 1, action: "normal", joined_at: new Date().toISOString() }]), { status: 200 });
            }
            return new Response("{}", { status: 200 });
          },
        }
      );

      const okDash = await sync.getDashboard({ forceSync: true });
      expect(okDash.active).toBe(true);
      expect(okDash.payload?.members[0]?.costUsd).toBe(50);

      // 瞬断时不得清零成员用量或覆盖本地预算文件
      failUsage = true;
      const errDash = await sync.getDashboard({ forceSync: true });
      expect(errDash.payload?.members[0]?.costUsd).toBe(50);
      expect(errDash.cloud.error).toContain("timeout");
      const savedBudget = JSON.parse(fs.readFileSync(budgetPath, "utf8")) as { usedCostUsd: number };
      expect(savedBudget.usedCostUsd).toBe(50);

      // 网络失败（status=0）必须规范返回 502，不得传 0 导致 HTTP 崩溃
      let repliedStatus = -1;
      await sync.handleCloudHttpRoute(
        { method: "POST" } as never,
        new URL("http://127.0.0.1:4318/api/family/cloud/groups"),
        async () => ({ name: "新组", seatCount: 3 }),
        (code: number) => { repliedStatus = code; }
      );
      expect(repliedStatus).toBe(502);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("thins crowded X-axis date ticks and shrinks bars below 18px on 20-day charts without altering 7-day charts", () => {
    const makeDays = (count: number): UsageTimeBucket[] =>
      Array.from({ length: count }, (_, i) => {
        const day = String(i + 1).padStart(2, "0");
        return {
          bucketKey: `2026-12-${day}`,
          label: `12-${day}`,
          callCount: 10,
          inputTokens: 1_000_000,
          cacheReadTokens: 9_000_000,
          outputTokens: 200_000,
          thinkingTokens: 50_000,
          totalTokens: 10_200_000,
          estimatedCostUsd: 5,
          models: [{
            modelName: "Gemini Neon", modelId: "gemini-4-neon", callCount: 10,
            inputTokens: 1_000_000, cacheReadTokens: 9_000_000, outputTokens: 200_000, totalTokens: 10_200_000, estimatedCostUsd: 5,
          }],
        };
      });

    const html7 = renderToStaticMarkup(
      <TooltipProvider>
        <DailyUsageCard dailyTrend={makeDays(7)} callTimeline={[]} byModel={[]} windowKey="60" onWindowKeyChange={() => {}} granularity="7d" manualGranularity hoveredSeq={null} onHoverSeq={() => {}} onSelectConversationId={() => {}} />
      </TooltipProvider>
    );
    expect((html7.match(/>12-0[1-7]</g) || []).length).toBe(7);

    const html24 = renderToStaticMarkup(
      <TooltipProvider>
        <DailyUsageCard dailyTrend={makeDays(24)} callTimeline={[]} byModel={[]} windowKey="60" onWindowKeyChange={() => {}} granularity="7d" manualGranularity hoveredSeq={null} onHoverSeq={() => {}} onSelectConversationId={() => {}} />
        <CacheHitRateCard dailyTrend={makeDays(24)} callTimeline={[]} byModel={[]} windowKey="60" onWindowKeyChange={() => {}} granularity="7d" manualGranularity hoveredSeq={null} onHoverSeq={() => {}} onSelectConversationId={() => {}} />
      </TooltipProvider>
    );
    const dailyTicks24 = (html24.match(/>12-\d{2}</g) || []).length;
    expect(dailyTicks24).toBeGreaterThan(0);
    expect(dailyTicks24).toBeLessThan(30); // 两张图合计远少于 48 个拥挤日期刻度
  });

  it("retains final streaming output tokens and zero-prefixed turns in claude-peer-push while invalidating v1 cache", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-claude-stream-"));
    try {
      const projDir = path.join(tmpDir, "proj");
      fs.mkdirSync(projDir, { recursive: true });
      const jsonlPath = path.join(projDir, "sess-1.jsonl");
      const nowIso = "2026-12-27T01:00:00.000Z";
      const lines = [
        // 首帧为 0 token，不得占坑吞掉后续最终帧
        JSON.stringify({ sessionId: "sess-1", requestId: "req-zero", timestamp: nowIso, message: { id: "msg-zero", model: "claude-opus-4-6", usage: { input_tokens: 0, output_tokens: 0 } } }),
        JSON.stringify({ sessionId: "sess-1", requestId: "req-zero", timestamp: "2026-12-27T01:00:02.000Z", message: { id: "msg-zero", model: "claude-opus-4-6", usage: { input_tokens: 500, cache_read_input_tokens: 1000, output_tokens: 2400 } } }),
        // 流式多帧：首帧 output=1，末帧 output=4200，必须保留最终 4200
        JSON.stringify({ sessionId: "sess-1", requestId: "req-stream", timestamp: "2026-12-27T01:01:00.000Z", message: { id: "msg-stream", model: "claude-sonnet-4-6", usage: { input_tokens: 300, cache_read_input_tokens: 5000, output_tokens: 1 } } }),
        JSON.stringify({ sessionId: "sess-1", requestId: "req-stream", timestamp: "2026-12-27T01:01:05.000Z", message: { id: "msg-stream", model: "claude-sonnet-4-6", usage: { input_tokens: 300, cache_read_input_tokens: 5000, output_tokens: 4200 } } }),
      ];
      fs.writeFileSync(jsonlPath, `${lines.join("\n")}\n`);

      // 预置旧版 version 1 坏缓存，确认升版至最新缓存版本后自动重扫恢复完整用量
      const cachePath = path.join(tmpDir, "scan-cache.json");
      const st = fs.statSync(jsonlPath);
      fs.writeFileSync(cachePath, JSON.stringify({ version: 1, files: { [jsonlPath]: { sig: `${Math.trunc(st.mtimeMs)}:${st.size}`, records: [] } } }));

      const pushMod = (await import(pathToFileURL(path.resolve("scripts/claude-peer-push.mjs")).href)) as {
        buildClaudePeerPayload: (opts: Record<string, unknown>) => { payload: { accounts: Array<{ conversations: Array<{ outputTokens: number; steps: Array<{ outputTokens: number }> }> }> } };
      };
      const built = pushMod.buildClaudePeerPayload({
        host: "A",
        projectDirs: [projDir],
        cachePath,
        nowMs: Date.parse("2026-12-27T02:00:00.000Z"),
      });
      const conv = built.payload.accounts[0]?.conversations[0];
      expect(conv?.steps).toHaveLength(2);
      expect(conv?.steps.map((s) => s.outputTokens)).toEqual([2400, 4200]);
      expect(conv?.outputTokens).toBe(6600);
      const nextCache = JSON.parse(fs.readFileSync(cachePath, "utf8")) as { version: number };
      expect(nextCache.version).toBe(3);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
