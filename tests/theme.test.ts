/**
 * Input: vitest 断言原语、node:fs/node:path、../src/lib/theme、../src/lib/themeCss、../src/lib/chartPath、重置日历/家庭车组件与 index.html。
 * Output: 校验主题模式规范化、localStorage 持久化回显、系统暗色解析、8 套主题预设完整性（含 Tremor）、index.html bgMap 冷启动同步、旧预设迁移映射、虚拟样式表 CSS 变量覆盖度、平滑曲线路径生成、按日柱图反筛，以及重置日历来源标注与家庭车摘要/心跳 SSR 冒烟。
 * Pos: 前端多主题系统、图表曲线工具与核心交互组件的回归单元测试套件（tests/theme.test.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { createTelemetryService } from "../server/aggregator";
import { ArenaFamilyTab } from "../src/arena/ArenaFamilyTab";
import { ConversationExplorer } from "../src/components/ConversationExplorer";
import { DailyUsageCard } from "../src/components/DailyUsageCard";
import { FamilyPoolCard } from "../src/components/FamilyPoolCard";
import { cleanDisplayResetNote, ResetCalendarLegend, ResetCalendarList, ResetDayDetailPanel } from "../src/components/ResetCalendarList";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { buildResetCalendarItems, toLocalDayKey } from "../src/lib/format";
import {
  DEFAULT_THEME_MODE,
  DEFAULT_THEME_PRESET,
  THEME_MODE_STORAGE_KEY,
  THEME_PRESET_STORAGE_KEY,
  THEME_PRESETS,
  applyThemeToDocument,
  getThemePresetMeta,
  normalizeThemeMode,
  normalizeThemePreset,
  persistThemeMode,
  persistThemePreset,
  resolveEffectiveMode,
  resolveInitialThemeMode,
  resolveInitialThemePreset,
} from "../src/lib/theme";
import {
  AVATAR_MILESTONES,
  isAvatarMilestoneUnlocked,
  normalizeAvatarPreference,
  resolveActiveAvatarMilestone,
  resolveHighestUnlockedAvatar,
  resolveMilestoneLifetimeTokens,
  sumAllAccountsTokens,
} from "../src/lib/avatarMilestones";
import type { DashboardSummaryPayload } from "../src/types/telemetry";
import { buildVirtualThemeCss } from "../src/lib/themeCss";
import { buildSmoothAreaPath, buildSmoothLinePath } from "../src/lib/chartPath";
import { ensureDistinctColors, resolveModelStyle } from "../src/lib/modelStyle";

describe("theme system & virtual CSS tokens", () => {
  it("normalizes theme mode and architectural presets with legacy migration", () => {
    expect(DEFAULT_THEME_MODE).toBe("light");
    expect(DEFAULT_THEME_PRESET).toBe("classic");

    expect(normalizeThemeMode("light")).toBe("light");
    expect(normalizeThemeMode("dark")).toBe("dark");
    expect(normalizeThemeMode("system")).toBe("system");
    expect(normalizeThemeMode("invalid")).toBe(DEFAULT_THEME_MODE);
    expect(normalizeThemeMode(null)).toBe(DEFAULT_THEME_MODE);

    expect(THEME_PRESETS.map((p) => p.id)).toEqual([
      "classic",
      "tremor",
      "mono",
      "tokyo",
      "claude",
      "linear",
      "stripe",
      "terminal",
    ]);

    for (const preset of THEME_PRESETS) {
      expect(normalizeThemePreset(preset.id)).toBe(preset.id);
      const meta = getThemePresetMeta(preset.id);
      expect(meta.name.length).toBeGreaterThan(0);
      expect(meta.badge.length).toBeGreaterThan(0);
      expect(meta.swatches.paletteLight.length).toBe(4);
      expect(meta.swatches.paletteDark.length).toBe(4);
    }

    const tremorMeta = getThemePresetMeta("tremor");
    expect(tremorMeta.badge).toBe("Tremor");
    expect(tremorMeta.radius).toBe(8);
    expect(tremorMeta.swatches.lightBg).toBe("#f9fafb");
    expect(tremorMeta.swatches.darkBg).toBe("#090e1a");

    // 旧版预设值平滑迁移至新预设
    expect(normalizeThemePreset("indigo")).toBe("linear");
    expect(normalizeThemePreset("ocean")).toBe("tokyo");
    expect(normalizeThemePreset("emerald")).toBe("terminal");
    expect(normalizeThemePreset("violet")).toBe("stripe");
    expect(normalizeThemePreset("amber")).toBe("claude");
    expect(normalizeThemePreset("rose")).toBe("claude");

    expect(normalizeThemePreset("nonexistent")).toBe(DEFAULT_THEME_PRESET);
    expect(normalizeThemePreset(undefined)).toBe(DEFAULT_THEME_PRESET);
  });

  it("resolves effective light/dark mode including system preference", () => {
    expect(resolveEffectiveMode("light", true)).toBe("light");
    expect(resolveEffectiveMode("dark", false)).toBe("dark");
    expect(resolveEffectiveMode("system", true)).toBe("dark");
    expect(resolveEffectiveMode("system", false)).toBe("light");
  });

  it("persists theme mode and preset in localStorage and restores on reload", () => {
    const store = new Map<string, string>();
    const classes = new Set<string>();
    const root = {
      dataset: {} as Record<string, string>,
      style: { colorScheme: "", backgroundColor: "" },
      classList: {
        toggle(name: string, force?: boolean) {
          if (force) classes.add(name);
          else classes.delete(name);
        },
      },
    };
    const body = { style: { backgroundColor: "" } };
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => { store.set(k, v); },
      },
    });
    const elAttrs = new Map<string, Map<string, string>>();
    const makeEl = (id: string) => ({
      setAttribute: (k: string, v: string) => {
        if (!elAttrs.has(id)) elAttrs.set(id, new Map());
        elAttrs.get(id)!.set(k, v);
      },
    });
    vi.stubGlobal("document", {
      documentElement: root,
      body,
      getElementById: (id: string) =>
        id === "mitok-favicon" ||
        id === "mitok-theme-color" ||
        id === "mitok-color-scheme" ||
        id === "mitok-status-bar"
          ? makeEl(id)
          : null,
    });

    try {
      expect(resolveInitialThemeMode()).toBe(DEFAULT_THEME_MODE);
      expect(resolveInitialThemePreset()).toBe(DEFAULT_THEME_PRESET);

      persistThemeMode("dark");
      persistThemePreset("linear");
      expect(store.get(THEME_MODE_STORAGE_KEY)).toBe("dark");
      expect(store.get(THEME_PRESET_STORAGE_KEY)).toBe("linear");
      expect(resolveInitialThemeMode()).toBe("dark");
      expect(resolveInitialThemePreset()).toBe("linear");

      expect(applyThemeToDocument("dark", "linear")).toBe("dark");
      expect(classes.has("dark")).toBe(true);
      expect(root.dataset.theme).toBe("linear");
      expect(root.style.colorScheme).toBe("dark");
      expect(root.style.backgroundColor).toBe("#131020");
      expect(body.style.backgroundColor).toBe("#131020");
      expect(elAttrs.get("mitok-color-scheme")?.get("content")).toBe("dark");
      expect(elAttrs.get("mitok-theme-color")?.get("content")).toBe("#131020");
      expect(elAttrs.get("mitok-status-bar")?.get("content")).toBe("black-translucent");
      expect(elAttrs.get("mitok-favicon")?.get("href")).toBe("/favicon-dark.png");

      persistThemePreset("tremor");
      expect(resolveInitialThemePreset()).toBe("tremor");
      expect(applyThemeToDocument("light", "tremor")).toBe("light");
      expect(classes.has("dark")).toBe(false);
      expect(root.dataset.theme).toBe("tremor");
      expect(root.style.backgroundColor).toBe("#f9fafb");
      expect(body.style.backgroundColor).toBe("#f9fafb");
      expect(elAttrs.get("mitok-theme-color")?.get("content")).toBe("#f9fafb");
      expect(elAttrs.get("mitok-favicon")?.get("href")).toBe("/favicon.png");

      expect(applyThemeToDocument("dark", "tremor")).toBe("dark");
      expect(classes.has("dark")).toBe(true);
      expect(root.dataset.theme).toBe("tremor");
      expect(root.style.backgroundColor).toBe("#090e1a");
      expect(body.style.backgroundColor).toBe("#090e1a");
      expect(elAttrs.get("mitok-theme-color")?.get("content")).toBe("#090e1a");
      expect(elAttrs.get("mitok-favicon")?.get("href")).toBe("/favicon-dark.png");

      expect(applyThemeToDocument("light", "classic")).toBe("light");
      expect(root.style.backgroundColor).toBe("#f8fafc");
      expect(elAttrs.get("mitok-color-scheme")?.get("content")).toBe("light");
      expect(elAttrs.get("mitok-theme-color")?.get("content")).toBe("#f8fafc");
      expect(elAttrs.get("mitok-status-bar")?.get("content")).toBe("default");
      expect(elAttrs.get("mitok-favicon")?.get("href")).toBe("/favicon.png");

      // 旧预设与异常值安全回退
      store.set(THEME_PRESET_STORAGE_KEY, "indigo");
      store.set(THEME_MODE_STORAGE_KEY, "broken");
      expect(resolveInitialThemePreset()).toBe("linear");
      expect(resolveInitialThemeMode()).toBe("light");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("generates virtual Tailwind v4 CSS covering all 8 light & dark theme presets", () => {
    const css = buildVirtualThemeCss();
    expect(css).toContain('@import "tailwindcss";');
    expect(css).toContain("@custom-variant dark");
    expect(css).toContain(".theme-canvas");
    expect(css).toContain(".theme-header");
    expect(css).toContain(".theme-account-rail");
    expect(css).toContain(".theme-kpi-strip");
    expect(css).toContain(".theme-kpi-card");
    expect(css).toContain(".theme-popover-surface");
    expect(css).toContain("--theme-grid-line");
    expect(css).toContain("--theme-chart-axis");
    expect(css).toContain("--theme-chart-1");
    expect(css).toContain("--theme-chart-8");
    expect(css).toContain("--theme-radius-card");
    expect(css).toContain("--theme-canvas-overlay");

    const extractBlockTokens = (selector: string): string[] => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
      expect(match, `Missing CSS block for ${selector}`).not.toBeNull();
      return Array.from(match![1].matchAll(/(--theme-[a-z0-9-]+)\s*:/g), (m) => m[1]).sort();
    };

    const classicLightTokens = extractBlockTokens(':root[data-theme="classic"]');
    const classicDarkTokens = extractBlockTokens('.dark[data-theme="classic"]');
    expect(classicLightTokens.length).toBe(38);
    expect(classicDarkTokens).toEqual(classicLightTokens);

    // Tremor 预设必须 1:1 完整覆盖 Classic 的全部 38 项 CSS 变量令牌
    expect(extractBlockTokens(':root[data-theme="tremor"]')).toEqual(classicLightTokens);
    expect(extractBlockTokens('.dark[data-theme="tremor"]')).toEqual(classicDarkTokens);

    for (const preset of THEME_PRESETS) {
      const lightTokens = extractBlockTokens(`:root[data-theme="${preset.id}"]`);
      const darkTokens = extractBlockTokens(`.dark[data-theme="${preset.id}"]`);
      expect(lightTokens.length).toBeGreaterThanOrEqual(36);
      expect(darkTokens).toEqual(lightTokens);
    }

    // Tremor 专属激活标签微调必须位于 @layer components 之外（非分层），确保高于 Tailwind v4 @layer utilities
    const componentsIdx = css.indexOf("@layer components");
    const keyframesIdx = css.indexOf("@keyframes mitok-hit-1");
    const tremorLightTabIdx = css.indexOf(
      ':root[data-theme="tremor"] [data-slot="tabs-trigger"][data-state="active"]'
    );
    const tremorDarkTabIdx = css.indexOf(
      ':root.dark[data-theme="tremor"] [data-slot="tabs-trigger"][data-state="active"]'
    );
    expect(componentsIdx).toBeGreaterThan(-1);
    expect(tremorLightTabIdx).toBeGreaterThan(componentsIdx);
    expect(tremorDarkTabIdx).toBeGreaterThan(tremorLightTabIdx);
    expect(keyframesIdx).toBeGreaterThan(tremorDarkTabIdx);
    // 确认 @layer components 在 Tremor 非分层规则之前已经闭合
    const betweenComponentsAndTremor = css.slice(componentsIdx, tremorLightTabIdx);
    const openBraces = (betweenComponentsAndTremor.match(/\{/g) || []).length;
    const closeBraces = (betweenComponentsAndTremor.match(/\}/g) || []).length;
    expect(openBraces).toBe(closeBraces);

    // 顶栏全端移除 backdrop-filter 防滚动重绘卡顿，移动端 / 触屏改用不透明画布色与 iOS Safari 顶部状态栏采样一致
    expect(css).toContain("@media (max-width: 639px), (hover: none)");
    expect(css).toContain(".theme-header { background-color: var(--theme-canvas); }");
    expect(css).not.toMatch(/\.theme-header\s*\{[^}]*backdrop-filter/);
  });

  it("keeps index.html FOUC bgMap in exact sync with all THEME_PRESETS swatches", () => {
    const html = readFileSync(path.resolve(process.cwd(), "index.html"), "utf8");
    for (const preset of THEME_PRESETS) {
      const pattern = new RegExp(
        `${preset.id}:\\s*\\["${preset.swatches.lightBg}",\\s*"${preset.swatches.darkBg}"\\]`
      );
      expect(html, `index.html bgMap missing or out of sync for preset "${preset.id}"`).toMatch(
        pattern
      );
    }
  });

  it("replaces theme-color meta node in head only when chrome color changes", () => {
    const root = {
      dataset: {} as Record<string, string>,
      style: { colorScheme: "", backgroundColor: "" },
      classList: { toggle() {} },
    };
    const body = { style: { backgroundColor: "" } };
    const head = {
      replaced: [] as Array<{ fresh: { id: string; name: string; content: string }; old: unknown }>,
      replaceChild(fresh: { id: string; name: string; content: string }, old: unknown) {
        this.replaced.push({ fresh, old });
        activeMeta = makeMeta(fresh.content);
        return old;
      },
    };
    const makeMeta = (initial: string) => {
      let content = initial;
      return {
        parentNode: head,
        getAttribute: (k: string) => (k === "content" ? content : null),
        setAttribute: (k: string, v: string) => { if (k === "content") content = v; },
      };
    };
    let activeMeta = makeMeta("#f8fafc");
    vi.stubGlobal("document", {
      documentElement: root,
      body,
      head,
      createElement: () => ({ id: "", name: "", content: "" }),
      getElementById: (id: string) => (id === "mitok-theme-color" ? activeMeta : null),
    });
    try {
      applyThemeToDocument("light", "classic");
      expect(head.replaced).toHaveLength(0);
      applyThemeToDocument("dark", "classic");
      expect(head.replaced).toHaveLength(1);
      expect(head.replaced[0].fresh).toEqual({ id: "mitok-theme-color", name: "theme-color", content: "#020617" });
      applyThemeToDocument("dark", "classic");
      expect(head.replaced).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("preserves unlocked milestone avatar favicon when applying theme while updating default favicons", () => {
    const root = {
      dataset: {} as Record<string, string>,
      style: { colorScheme: "", backgroundColor: "" },
      classList: { toggle() {} },
    };
    const body = { style: { backgroundColor: "" } };
    let favHref = "/mitok-logo-1b.png";
    const fav = {
      getAttribute: (k: string) => (k === "href" ? favHref : null),
      setAttribute: (k: string, v: string) => {
        if (k === "href") favHref = v;
      },
    };
    vi.stubGlobal("document", {
      documentElement: root,
      body,
      getElementById: (id: string) => (id === "mitok-favicon" ? fav : null),
    });
    try {
      applyThemeToDocument("dark", "classic");
      expect(favHref).toBe("/mitok-logo-1b.png");
      applyThemeToDocument("light", "classic");
      expect(favHref).toBe("/mitok-logo-1b.png");

      favHref = "/favicon.png";
      applyThemeToDocument("dark", "classic");
      expect(favHref).toBe("/favicon-dark.png");
      applyThemeToDocument("light", "classic");
      expect(favHref).toBe("/favicon.png");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("smooth monotone cubic Bezier chart paths", () => {
  it("handles empty, single, two-point, and multi-point series safely", () => {
    expect(buildSmoothLinePath([])).toBe("");
    expect(buildSmoothLinePath([{ x: 10, y: 20 }])).toBe("");
    expect(buildSmoothAreaPath([{ x: 10, y: 20 }], 100)).toBe("");

    const two = buildSmoothLinePath([
      { x: 0, y: 80 },
      { x: 50, y: 20 },
    ]);
    expect(two).toBe("M0.0,80.0 L50.0,20.0");

    const pts = [
      { x: 0, y: 100 },
      { x: 40, y: 20 },
      { x: 80, y: 20 },
      { x: 120, y: 90 },
    ];
    const line = buildSmoothLinePath(pts, 10, 110);
    expect(line.startsWith("M0.0,100.0 C")).toBe(true);
    expect(line).toContain("120.0,90.0");

    const area = buildSmoothAreaPath(pts, 110, 10, 110);
    expect(area.startsWith("M0.0,100.0 C")).toBe(true);
    expect(area.endsWith("L120.0,110.0 L0.0,110.0 Z")).toBe(true);
  });
});

describe("model style & distinct chart palette resolution", () => {
  it("strips hyphenated gemini-4 prefixes and assigns distinct colors per tier", () => {
    const high = resolveModelStyle("gemini-4-neon-high", 0);
    const medium = resolveModelStyle("gemini-4-neon-medium", 1);
    const base = resolveModelStyle("gemini-4-neon", 2);

    expect(high.shortLabel).toBe("Neon High");
    expect(medium.shortLabel).toBe("Neon Medium");
    expect(base.shortLabel).toBe("Neon");
    expect(new Set([high.color, medium.color, base.color]).size).toBe(3);
    // 基础 Neon（含去除 (XHigh) 后缀）不得映射到告警红槽位 --theme-chart-6
    const xhigh = resolveModelStyle("Gemini 4 Neon (XHigh)", 0);
    expect(xhigh.shortLabel).toBe("Neon");
    expect(xhigh.color).toBe("var(--theme-chart-7)");
  });

  it("deduplicates colliding series colors with ensureDistinctColors", () => {
    const items = ensureDistinctColors([
      { id: "a", color: "#10b981" },
      { id: "b", color: "#10b981" },
      { id: "c", color: "#10b981" },
    ]);
    expect(new Set(items.map((x) => x.color.toLowerCase())).size).toBe(3);
  });
});

describe("global lifetime token avatar milestones", () => {
  it("unlocks 18 global lifetime tiers (0 / 500M / 1B..25B / 28B..45B) with day & night assets", () => {
    expect(AVATAR_MILESTONES.map((m) => m.id)).toEqual([
      "base", "500m", "1b", "3b", "5b", "7b",
      "10b", "12b", "15b", "17b", "20b", "25b",
      "28b", "30b", "33b", "36b", "40b", "45b",
    ]);
    expect(resolveHighestUnlockedAvatar(0).id).toBe("base");
    expect(resolveHighestUnlockedAvatar(499_999_999).id).toBe("base");
    expect(resolveHighestUnlockedAvatar(500_000_000).id).toBe("500m");
    expect(resolveHighestUnlockedAvatar(1_000_000_000).id).toBe("1b");
    expect(resolveHighestUnlockedAvatar(3_000_000_000).id).toBe("3b");
    expect(resolveHighestUnlockedAvatar(5_000_000_000).id).toBe("5b");
    expect(resolveHighestUnlockedAvatar(7_540_000_000).id).toBe("7b");
    expect(resolveHighestUnlockedAvatar(10_000_000_000).id).toBe("10b");
    expect(resolveHighestUnlockedAvatar(12_000_000_000).id).toBe("12b");
    expect(resolveHighestUnlockedAvatar(15_000_000_000).id).toBe("15b");
    expect(resolveHighestUnlockedAvatar(17_000_000_000).id).toBe("17b");
    expect(resolveHighestUnlockedAvatar(20_000_000_000).id).toBe("20b");
    expect(resolveHighestUnlockedAvatar(25_000_000_000).id).toBe("25b");
    expect(resolveHighestUnlockedAvatar(28_000_000_000).id).toBe("28b");
    expect(resolveHighestUnlockedAvatar(30_000_000_000).id).toBe("30b");
    expect(resolveHighestUnlockedAvatar(33_000_000_000).id).toBe("33b");
    expect(resolveHighestUnlockedAvatar(36_000_000_000).id).toBe("36b");
    expect(resolveHighestUnlockedAvatar(40_000_000_000).id).toBe("40b");
    expect(resolveHighestUnlockedAvatar(45_000_000_000).id).toBe("45b");

    // 验证所有 18 档日夜双态头像文件均已落盘存在
    for (const m of AVATAR_MILESTONES) {
      expect(readFileSync(path.resolve(process.cwd(), "public", m.lightSrc.slice(1))).length).toBeGreaterThan(1000);
      expect(readFileSync(path.resolve(process.cwd(), "public", m.darkSrc.slice(1))).length).toBeGreaterThan(1000);
    }

    // 已解锁档位可手动指定；未解锁档位安全回落至当前最高已解锁档位；旧 ID 自动迁移
    expect(normalizeAvatarPreference("1_5b")).toBe("3b");
    expect(normalizeAvatarPreference("2b")).toBe("5b");
    expect(isAvatarMilestoneUnlocked("7b", 7_540_000_000)).toBe(true);
    expect(isAvatarMilestoneUnlocked("10b", 7_540_000_000)).toBe(false);
    expect(resolveActiveAvatarMilestone(7_540_000_000, "auto").id).toBe("7b");
    expect(resolveActiveAvatarMilestone(7_540_000_000, "1b").id).toBe("1b");
    expect(resolveActiveAvatarMilestone(7_540_000_000, "10b").id).toBe("7b");
  });

  it("uses server authoritative lifetimeTotalTokens consistently across cycles, pools, and accounts", () => {
    const makeSummary = (
      lifetimeTotalTokens: number | undefined,
      totals: number,
      sources: Array<{ id: string; totalTokens: number }>
    ) =>
      ({
        lifetimeTotalTokens,
        totals: { totalTokens: totals },
        sources,
        quotaWindow: { mode: "5h", windowStart: "2026-12-02T00:00:00.000Z" },
      }) as unknown as DashboardSummaryPayload;

    // 即使当前处于 5h/单账号窄筛选（仅 120M），仍严格按全机权威 lifetimeTotalTokens（7.54B）解锁 7B 档
    const narrowed = makeSummary(7_540_000_000, 120_000_000, [{ id: "acc-1", totalTokens: 120_000_000 }]);
    expect(resolveMilestoneLifetimeTokens(narrowed)).toBe(7_540_000_000);
    expect(resolveHighestUnlockedAvatar(resolveMilestoneLifetimeTokens(narrowed)).id).toBe("7b");

    // 兼容无 lifetimeTotalTokens 的旧快照：退回全账号合并口径
    const legacy = makeSummary(undefined, 500_000_000, [
      { id: "acc-1", totalTokens: 1_000_000_000 },
      { id: "acc-2", totalTokens: 500_000_000 },
    ]);
    expect(sumAllAccountsTokens(legacy)).toBe(1_500_000_000);
    expect(resolveMilestoneLifetimeTokens(legacy)).toBe(1_500_000_000);
  });
});

describe("daily drill-down & activeDays filter", () => {
  it("emits activeDays only for cross-day conversations and filters them in ConversationExplorer", () => {
    const t1 = "2026-12-08T04:00:00.000Z";
    const t2 = "2026-12-10T04:00:00.000Z";
    const day1 = toLocalDayKey(new Date(t1));
    const day2 = toLocalDayKey(new Date(t2));
    const mkStep = (idx: number, ts: string, tok: number) => ({
      callIndex: idx, stepIndex: idx, timestamp: ts, modelId: "gemini-4-neon", modelName: "Gemini 4 Neon (XHigh)",
      inputTokens: tok, cacheReadTokens: 0, outputTokens: 100, thinkingTokens: 0, responseTokens: 100, totalTokens: tok + 100,
      contextUsed: tok, contextLimit: 1_000_000, latencyMs: 1000, ttftMs: 200, toolNames: [], estimatedCostUsd: 0.1, cacheSavedUsd: 0, dataSource: "hybrid" as const,
    });
    const mkConv = (id: string, title: string, steps: ReturnType<typeof mkStep>[]) => ({
      conversationId: id, title, firstPromptPreview: title, workspaceUri: "", workspaceName: "token", workspacePath: "",
      parentConversationId: "", nestingDepth: 0, agentName: "", archived: false, status: "done",
      createdAt: steps[0].timestamp, lastModifiedAt: steps[steps.length - 1].timestamp,
      models: ["Gemini 4 Neon (XHigh)"], primaryModel: "Gemini 4 Neon (XHigh)", callCount: steps.length, stepCount: steps.length,
      inputTokens: steps.reduce((a, s) => a + s.inputTokens, 0), cacheReadTokens: 0, outputTokens: steps.length * 100,
      thinkingTokens: 0, responseTokens: steps.length * 100, totalTokens: steps.reduce((a, s) => a + s.totalTokens, 0),
      cacheHitRate: 0, peakContextUsed: 1000, latestContextUsed: 1000, contextLimit: 1_000_000, totalLatencyMs: 1000,
      estimatedCostUsd: steps.length * 0.1, cacheSavedUsd: 0, subagentCount: 0, steps, toolUsageCounts: {},
    });
    const spanConv = mkConv("conv-span", "跨天长会话", [mkStep(0, t1, 5000), mkStep(1, t2, 6000)]);
    const singleConv = mkConv("conv-day2", "仅第二天会话", [mkStep(0, t2, 4000)]);
    const svc = createTelemetryService(undefined, undefined, {
      isolated: true, resetsPath: null,
      scanner: {
        scan: () => ({
          conversations: [spanConv, singleConv],
          health: { dataDir: "", exists: true, summaryDbAvailable: false, conversationDbCount: 2, transcriptCount: 0, sqliteReadMode: "none", scanDurationMs: 0, scannedAt: t2, warnings: [] },
          version: 1,
        }),
      },
    });
    const sum = svc.getSummary({ cycle: "all", nowMs: Date.parse(t2) + 3600_000 });
    const outSpan = sum.conversations.find((c) => c.conversationId === "conv-span")!;
    const outSingle = sum.conversations.find((c) => c.conversationId === "conv-day2")!;
    expect(outSpan.activeDays).toEqual([day1, day2]);
    expect(outSingle.activeDays).toBeUndefined();

    // 按 day1 反筛：命中跨天长会话，过滤掉仅第二天会话，同时渲染日期药丸与柱图选中态
    const html = renderToStaticMarkup(
      createElement(TooltipProvider, null,
        createElement(DailyUsageCard, {
          dailyTrend: sum.dailyTrend, callTimeline: [], byModel: sum.byModel, windowKey: "60",
          onWindowKeyChange: () => {}, selectedDay: day1, onSelectDay: () => {},
          hoveredSeq: null, onHoverSeq: () => {}, onSelectConversationId: () => {},
        }),
        createElement(ConversationExplorer, {
          conversations: sum.conversations, selectedWorkspace: "", onWorkspaceChange: () => {},
          selectedModel: "", onModelChange: () => {}, selectedDay: day1, onDayChange: () => {},
          onInspectConversation: () => {},
        })
      )
    );
    expect(html).toContain("跨天长会话");
    expect(html).not.toContain("仅第二天会话");
    expect(html).toContain(day1.slice(5));
  });
});

describe("reset calendar origin annotations & family UX smoke", () => {
  it("renders natural/early/shared origin labels in ResetCalendarList, ResetDayDetailPanel and legend", () => {
    const nowMs = Date.parse("2026-12-09T10:00:00.000Z");
    const resets = [
      { id: "r-nat", timestamp: "2026-11-18T00:00:00.000Z", pool: "gemini" as const, note: "自然重置", source: "local" as const },
      { id: "auto-live:gemini:early", timestamp: "2026-11-21T09:00:00.000Z", pool: "gemini" as const, note: "官方提前重置（自动检测）", source: "local" as const },
      { id: "shared-1", timestamp: "2026-12-06T00:46:00.000Z", pool: "claude" as const, note: "公共波次", source: "shared" as const },
    ];
    const items = buildResetCalendarItems(resets, nowMs);
    const actMap = new Map(items.filter((i) => i.kind === "actual").map((i) => [i.resetId, i]));
    const natMap = new Map(items.filter((i) => i.kind === "natural").map((i) => [i.resetId, i]));
    const rows = resets.map((reset) => ({ reset, actual: actMap.get(reset.id), natural: natMap.get(reset.id) }));
    const html = renderToStaticMarkup(
      createElement(
        "div",
        null,
        createElement(ResetCalendarLegend),
        createElement(ResetDayDetailPanel, {
          dayKey: actMap.get("auto-live:gemini:early")!.dayKey,
          items: [actMap.get("auto-live:gemini:early")!],
          nowMs,
          onClose: () => {},
        }),
        createElement(ResetCalendarList, {
          rows,
          loading: false,
          nowMs,
          selectedDayKey: null,
          onJumpToDay: () => {},
          onDeleteReset: () => {},
        })
      )
    );
    expect(html).toContain("自然重置");
    expect(html).toContain("提前重置");
    expect(html).not.toContain("自动检测");
    expect(html).not.toContain("本机校准");
    expect(cleanDisplayResetNote("官方重置（本机校准）")).toBe("");
    expect(cleanDisplayResetNote("官方提前重置（自动检测）")).toBe("");
    expect(cleanDisplayResetNote("周三首调起算")).toBe("周三首调起算");
  });

  it("shows collapsed total-pool remaining summary in FamilyPoolCard and member heartbeat in ArenaFamilyTab", () => {
    const familyHtml = renderToStaticMarkup(
      createElement(FamilyPoolCard, {
        data: {
          mode: "local",
          configured: true,
          canManage: true,
          config: {
            enabled: true,
            rules: { poolName: "测试家庭车", warnPct: 80, limitPct: 100, graceHoursBeforeReset: 24, graceMinPoolRemainingPct: 40 },
            members: [],
          },
          pool: {
            cycle: "7d",
            model: "pool:gemini",
            reportedTotalCostUsd: 24,
            reportedTotalTokens: 2200,
            reportedCallCount: 12,
            officialRemainingPct: 68,
            officialResetTime: "2026-12-13T00:00:00.000Z",
            officialResetInHours: 36,
            estimatedPoolCapUsd: 100,
            capSource: "official",
            impliedPoolUsedUsd: 32,
            unattributedCostUsd: 8,
            unattributedPct: 8,
            graceActive: false,
            memberCount: 2,
            activeMemberCount: 2,
            syncedAt: "2026-12-09T10:00:00.000Z",
          },
          members: [],
        },
        onOpenConfig: () => {},
        onQuickAction: async () => {},
      })
    );
    expect(familyHtml).toContain("总池剩 68%");
    expect(familyHtml).toContain("后重置");

    const grp = { id: "g1", name: "我的车", invite_code: "ABCD1234", seat_count: 5, owner_uid: "u1", owner_label: "车主" };
    const arenaHtml = renderToStaticMarkup(
      createElement(ArenaFamilyTab, {
        groups: [grp],
        detail: {
          group: grp,
          isOwner: true,
          officialRemainingPct: 72,
          officialResetInHours: 40,
          reportedTotalCostUsd: 24,
          estimatedPoolCapUsd: 100,
          graceActive: false,
          members: [
            {
              id: "u1", label: "车主", isOwner: true, isSelf: true, action: "normal",
              costUsd: 10, totalTokens: 1000, cacheHitRate: 0.9, effectiveSharePct: 20,
              usedPoolPct: 12, usedPctOfFairShare: 60, shareOfReportedPct: 42, status: "ok", offlineHours: 0.05,
            },
            {
              id: "u2", label: "离线队友", isOwner: false, isSelf: false, action: "normal",
              costUsd: 14, totalTokens: 1200, cacheHitRate: 0.88, effectiveSharePct: 20,
              usedPoolPct: 16, usedPctOfFairShare: 80, shareOfReportedPct: 58, status: "ok", offlineHours: 12.4,
            },
          ],
        },
        busy: false,
        onSelectGroup: () => {},
        onCreateGroup: async () => {},
        onJoinGroup: async () => {},
        onRotateInvite: async () => {},
        onUpdateSeats: async () => {},
        onMemberAction: async () => {},
        onCalibrateRemaining: async () => {},
        onLeaveGroup: async () => {},
      })
    );
    expect(arenaHtml).toContain("刚刚同步");
    expect(arenaHtml).toContain("12.4 小时前同步");
  });
});
