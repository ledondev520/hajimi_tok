/**
 * Input: vitest、node:fs、node:path 与 src/arena/arenaApi.ts 的 computeArenaBoard/ArenaRawEntry。
 * Output: 验证竞技台本周 7d 与今日榜的新鲜度过期归零、缓存率/TPS 排序防抢榜、历史累计保留、7d 精确边界及 schema.sql 多机周汇总 7 天窗口护栏。
 * Pos: 竞技台 7d 榜单过期过滤回归测试（tests/arenaFreshness.test.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { computeArenaBoard, type ArenaRawEntry } from "../src/arena/arenaApi";
import { formatCompactModelName } from "../src/lib/models";
import { resolveModelStyle } from "../src/lib/modelStyle";

const TODAY = "2026-06-21";

function mkEntry(overrides: Partial<ArenaRawEntry> & Pick<ArenaRawEntry, "user_uid" | "synced_at">): ArenaRawEntry {
  return {
    display_name: overrides.user_uid,
    is_anonymous: false,
    opted_in: true,
    today_date: TODAY,
    today_tokens: 100_000,
    today_cost_usd: 2,
    week_tokens: 1_000_000,
    week_cost_usd: 20,
    week_call_count: 30,
    week_cache_hit_rate: 0.9,
    week_avg_tps: 60,
    lifetime_tokens: 5_000_000,
    lifetime_cache_hit_rate: 0.85,
    lifetime_avg_tps: 55,
    today_models: [{ m: "Gemini 4 Neon", t: 100_000, c: 2, n: 5, h: 0.9, tps: 60 }],
    week_models: [{ m: "Gemini 4 Neon", t: 1_000_000, c: 20, n: 30, h: 0.9, tps: 60 }],
    lifetime_models: [{ m: "Gemini 4 Neon", t: 5_000_000, c: 90, n: 120, h: 0.85, tps: 55 }],
    ...overrides,
  };
}

describe("computeArenaBoard 7d/today freshness", () => {
  it("zeroes entries synced 11 days ago in 7d view and excludes them from model filter and benchmarks", () => {
    const active = mkEntry({
      user_uid: "active",
      synced_at: "2026-06-21T02:00:00Z",
      week_tokens: 200_000,
      week_cost_usd: 5,
      week_call_count: 10,
      week_cache_hit_rate: 0.8,
      week_avg_tps: 50,
      week_models: [{ m: "Gemini 4 Helium", t: 200_000, c: 5, n: 10, h: 0.8, tps: 50 }],
    });
    const stale = mkEntry({
      user_uid: "TTT",
      synced_at: "2026-06-10T02:00:00Z", // 11 天前
      today_date: "2026-06-10",
      week_tokens: 639_430_000,
      week_cost_usd: 201.35,
      week_call_count: 500,
      week_cache_hit_rate: 0.958,
      week_avg_tps: 57.9,
      week_models: [{ m: "Gemini 4 Neon", t: 600_000_000, c: 190, n: 450, h: 0.958, tps: 57.9 }],
      lifetime_tokens: 900_000_000,
      lifetime_cache_hit_rate: 0.94,
      lifetime_avg_tps: 56.5,
      lifetime_models: [{ m: "Gemini 4 Neon", t: 850_000_000, c: 260, n: 600, h: 0.94, tps: 56.5 }],
    });

    const weekBoard = computeArenaBoard([stale, active], "7d", "tokens", "active", TODAY);
    expect(weekBoard.rows[0].userUid).toBe("active");
    const staleRow = weekBoard.rows.find((r) => r.userUid === "TTT")!;
    expect([staleRow.tokens, staleRow.costUsd, staleRow.callCount, staleRow.cacheHitRate, staleRow.avgTps]).toEqual([0, 0, 0, 0, 0]);
    expect(weekBoard.benchmarks.activeParticipants).toBe(1);
    expect(weekBoard.benchmarks.totalTokens).toBe(200_000);
    expect(weekBoard.benchmarks.totalCostUsd).toBe(5);
    expect(weekBoard.benchmarks.avgCacheHitRate).toBeCloseTo(0.8, 4);
    expect(weekBoard.benchmarks.avgTps).toBe(50);
    expect(weekBoard.availableModels.map((m) => m.modelName)).toEqual(["Gemini Helium"]);

    const neonBoard = computeArenaBoard([stale, active], "7d", "tokens", "active", TODAY, "Gemini 4 Neon");
    expect(neonBoard.rows).toHaveLength(0);

    // 历史累计保留完整数据
    const allBoard = computeArenaBoard([stale, active], "all", "tokens", "active", TODAY);
    const staleAll = allBoard.rows[0];
    expect(staleAll.userUid).toBe("TTT");
    expect([staleAll.tokens, staleAll.cacheHitRate, staleAll.avgTps]).toEqual([900_000_000, 0.94, 56.5]);
    expect(staleAll.primaryModel).toBe("Gemini Neon");
  });

  it("prevents stale 7d and today entries from topping cache or tps sorts", () => {
    const active = mkEntry({
      user_uid: "active",
      synced_at: "2026-06-21T02:00:00Z",
      week_tokens: 100_000,
      week_cache_hit_rate: 0.5,
      week_avg_tps: 30,
    });
    const staleWeek = mkEntry({
      user_uid: "stale-week",
      synced_at: "2026-06-10T02:00:00Z",
      week_tokens: 9_000_000,
      week_cache_hit_rate: 0.99,
      week_avg_tps: 200,
    });
    const staleToday = mkEntry({
      user_uid: "stale-today",
      today_date: "2026-06-20",
      synced_at: "2026-06-20T23:00:00Z",
      week_tokens: 5_000_000,
      week_cache_hit_rate: 0.98,
      week_avg_tps: 180,
    });

    expect(computeArenaBoard([staleWeek, active], "7d", "cache", "active", TODAY).rows[0].userUid).toBe("active");
    expect(computeArenaBoard([staleWeek, active], "7d", "tps", "active", TODAY).rows[0].userUid).toBe("active");
    expect(computeArenaBoard([staleToday, active], "today", "cache", "active", TODAY).rows[0].userUid).toBe("active");
    expect(computeArenaBoard([staleToday, active], "today", "tps", "active", TODAY).rows[0].userUid).toBe("active");
    const staleTodayRow = computeArenaBoard([staleToday, active], "today", "cache", "active", TODAY).rows[1];
    expect([staleTodayRow.tokens, staleTodayRow.costUsd, staleTodayRow.callCount, staleTodayRow.cacheHitRate, staleTodayRow.avgTps]).toEqual([0, 0, 0, 0, 0]);
  });

  it("enforces exact 7-day boundary and treats empty synced_at as expired", () => {
    const refEnd = Date.parse(`${TODAY}T23:59:59.999Z`);
    const fresh6d23h = mkEntry({ user_uid: "fresh", synced_at: new Date(refEnd - (7 * 86_400_000 - 3_600_000)).toISOString() });
    const expired7d1h = mkEntry({ user_uid: "expired", synced_at: new Date(refEnd - (7 * 86_400_000 + 3_600_000)).toISOString() });
    const emptySync = mkEntry({ user_uid: "empty", synced_at: "" });

    const board = computeArenaBoard([fresh6d23h, expired7d1h, emptySync], "7d", "tokens", "fresh", TODAY);
    expect(board.benchmarks.activeParticipants).toBe(1);
    expect(board.rows.find((r) => r.userUid === "fresh")?.tokens).toBe(1_000_000);
    expect(board.rows.find((r) => r.userUid === "expired")?.tokens).toBe(0);
    expect(board.rows.find((r) => r.userUid === "empty")?.tokens).toBe(0);
  });

  it("uses 7-day window instead of 14-day window in mitok_sync_arena_device RPC", () => {
    const sql = fs.readFileSync(path.resolve("deploy/supabase-family/schema.sql"), "utf8");
    const fnStart = sql.indexOf("CREATE OR REPLACE FUNCTION public.mitok_sync_arena_device");
    const fnEnd = sql.indexOf("$$;", fnStart);
    expect(fnStart).toBeGreaterThan(-1);
    expect(fnEnd).toBeGreaterThan(fnStart);
    const fnBody = sql.slice(fnStart, fnEnd);
    expect(fnBody).not.toContain("interval '14 days'");
    expect(fnBody.match(/interval '7 days'/g)?.length).toBe(8);
  });

  it("merges Gemini 4 / unversioned / group-auto variants into a single canonical model across Arena and charts", () => {
    const u1 = mkEntry({
      user_uid: "u1",
      synced_at: "2026-06-21T02:00:00Z",
      week_tokens: 1_000,
      week_models: [
        { m: "Gemini 4 Neon", t: 600, c: 2, n: 6, h: 0.9, tps: 50 },
        { m: "Gemini Neon", t: 400, c: 1, n: 4, h: 0.65, tps: 100 },
        { m: "group/auto-gemini-4-carbon", t: 200, c: 0.5, n: 2, h: 0.8, tps: 40 },
      ],
    });
    const u2 = mkEntry({
      user_uid: "u2",
      synced_at: "2026-06-21T02:00:00Z",
      week_tokens: 500,
      week_models: [{ m: "Gemini Carbon", t: 500, c: 1.5, n: 5, h: 0.9, tps: 60 }],
    });

    const board = computeArenaBoard([u1, u2], "7d", "tokens", "u1", TODAY);
    expect(board.availableModels.map((m) => m.modelName)).toEqual(["Gemini Neon", "Gemini Carbon"]);
    expect(board.availableModels[1].totalTokens).toBe(700);
    expect(board.availableModels[1].userCount).toBe(2);

    const byLegacyFilter = computeArenaBoard([u1, u2], "7d", "tokens", "u1", TODAY, "Gemini 4 Neon");
    expect(byLegacyFilter.rows).toHaveLength(1);
    expect(byLegacyFilter.rows[0].tokens).toBe(1000);
    expect(byLegacyFilter.rows[0].costUsd).toBe(3);
    expect(byLegacyFilter.rows[0].callCount).toBe(10);
    expect(byLegacyFilter.rows[0].cacheHitRate).toBeCloseTo(0.8, 4);
    expect(byLegacyFilter.rows[0].avgTps).toBeCloseTo(70, 2);

    expect(formatCompactModelName("Gemini Neon")).toBe("Neon");
    expect(formatCompactModelName("Gemini 4 Neon")).toBe("Neon");
    const s1 = resolveModelStyle("Gemini Neon (High)", 0);
    const s2 = resolveModelStyle("Gemini 4 Neon (XHigh)", 0);
    expect(s1.familyKey).toBe("neon");
    expect(s1.shortLabel).toBe("Neon");
    expect(s1.familyKey).toBe(s2.familyKey);
    expect(s1.color).toBe(s2.color);
  });

  it("uses period-accurate today cache/TPS and lifetime cost from model breakdowns instead of leaking weekly columns", () => {
    const u = mkEntry({
      user_uid: "u-period",
      synced_at: "2026-06-21T02:00:00Z",
      today_tokens: 100_000,
      today_cost_usd: 3,
      week_tokens: 1_000_000,
      week_cost_usd: 20,
      week_call_count: 50,
      week_cache_hit_rate: 0.95,
      week_avg_tps: 90,
      lifetime_tokens: 9_000_000,
      lifetime_cache_hit_rate: 0.82,
      lifetime_avg_tps: 48,
      today_models: [
        { m: "Gemini 4 Neon", t: 60_000, c: 2, n: 4, h: 0.5, tps: 30 },
        { m: "Gemini 4 Helium", t: 40_000, c: 1, n: 2, h: 0.75, tps: 55 },
      ],
      lifetime_models: [
        { m: "Gemini 4 Neon", t: 6_000_000, c: 180, n: 300, h: 0.8, tps: 45 },
        { m: "Gemini 4 Helium", t: 3_000_000, c: 70, n: 150, h: 0.86, tps: 54 },
      ],
    });

    const todayBoard = computeArenaBoard([u], "today", "tokens", "u-period", TODAY);
    expect(todayBoard.rows[0].cacheHitRate).toBeCloseTo(0.6, 4); // (60k*0.5 + 40k*0.75) / 100k, NOT 0.95 week
    expect(todayBoard.rows[0].avgTps).toBeCloseTo(40, 2); // (60k*30 + 40k*55) / 100k, NOT 90 week
    expect(todayBoard.rows[0].callCount).toBe(6);

    const allBoard = computeArenaBoard([u], "all", "tokens", "u-period", TODAY);
    expect(allBoard.rows[0].costUsd).toBe(250); // 180 + 70 from lifetime_models, NOT 20 week
    expect(allBoard.rows[0].callCount).toBe(450);
  });
});
