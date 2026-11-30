/**
 * Input: vitest 断言原语、../src/lib/theme、../src/lib/themeCss 与 ../src/lib/chartPath 模块。
 * Output: 校验主题模式规范化、localStorage 持久化回显、系统暗色解析、主题预设完整性、旧预设迁移映射、虚拟样式表 CSS 变量覆盖度以及平滑曲线路径生成。
 * Pos: 前端多主题系统与图表曲线工具的回归单元测试套件（tests/theme.test.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { describe, expect, it, vi } from "vitest";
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
  resolveActiveAvatarMilestone,
  resolveHighestUnlockedAvatar,
  resolveMilestoneCycleTokens,
  sumAllAccountsTokens,
  type MilestoneCyclePeakCache,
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

  it("generates virtual Tailwind v4 CSS covering all 6 light & dark theme presets", () => {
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

    for (const preset of THEME_PRESETS) {
      expect(css).toContain(`:root[data-theme="${preset.id}"]`);
      expect(css).toContain(`.dark[data-theme="${preset.id}"]`);
    }
    // 移动端 / 触屏顶栏改为不透明实体色且移除 backdrop-filter，确保 iOS Safari 26 顶部状态栏采样与主题一致
    expect(css).toContain("@media (max-width: 639px), (hover: none)");
    expect(css).toContain("backdrop-filter: none");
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

describe("cycle token avatar milestones", () => {
  it("unlocks 500M / 1B / 1.5B / 2B / 3B tiers progressively with day & night assets", () => {
    expect(AVATAR_MILESTONES.map((m) => m.id)).toEqual(["base", "500m", "1b", "1_5b", "2b", "3b"]);
    expect(resolveHighestUnlockedAvatar(0).id).toBe("base");
    expect(resolveHighestUnlockedAvatar(499_999_999).id).toBe("base");
    expect(resolveHighestUnlockedAvatar(500_000_000).id).toBe("500m");
    expect(resolveHighestUnlockedAvatar(1_000_000_000).id).toBe("1b");
    expect(resolveHighestUnlockedAvatar(1_500_000_000).id).toBe("1_5b");
    expect(resolveHighestUnlockedAvatar(2_360_000_000).id).toBe("2b");
    expect(resolveHighestUnlockedAvatar(3_000_000_000).id).toBe("3b");

    // 已解锁档位可手动指定；未解锁档位安全回落至当前最高已解锁档位
    expect(isAvatarMilestoneUnlocked("2b", 2_360_000_000)).toBe(true);
    expect(isAvatarMilestoneUnlocked("3b", 2_360_000_000)).toBe(false);
    expect(resolveActiveAvatarMilestone(2_360_000_000, "auto").id).toBe("2b");
    expect(resolveActiveAvatarMilestone(2_360_000_000, "1b").id).toBe("1b");
    expect(resolveActiveAvatarMilestone(2_360_000_000, "3b").id).toBe("2b");
    expect(resolveActiveAvatarMilestone(120_000_000, "2b").id).toBe("base");
  });

  it("aggregates cycle tokens across all accounts regardless of single-account selection", () => {
    const peak: MilestoneCyclePeakCache = { key: "", tokens: 0, current7dTokens: 0 };
    const makeSummary = (activeSource: string, totals: number, sources: Array<{ id: string; totalTokens: number }>) =>
      ({
        activeSource,
        totals: { totalTokens: totals },
        sources,
        quotaWindow: { mode: "7d", windowStart: "2026-11-26T07:04:48.000Z" },
      }) as unknown as DashboardSummaryPayload;

    // 账号 1 用量 1B + 账号 2 用量 500M：即使当前仅查看账号 2，仍按全部账号合并 1.5B 解锁花冠档位
    const viewAccount2 = makeSummary("acc-2", 500_000_000, [
      { id: "acc-1", totalTokens: 1_000_000_000 },
      { id: "acc-2", totalTokens: 500_000_000 },
    ]);
    expect(sumAllAccountsTokens(viewAccount2)).toBe(1_500_000_000);
    const combinedTokens = resolveMilestoneCycleTokens(viewAccount2, "7d", peak, { isFiltered: false });
    expect(combinedTokens).toBe(1_500_000_000);
    expect(resolveHighestUnlockedAvatar(combinedTokens).id).toBe("1_5b");

    // 同一周期内下钻单个模型池，保留全账号合并峰值 1.5B 不降级
    const viewSinglePool = makeSummary("acc-2", 300_000_000, [
      { id: "acc-1", totalTokens: 400_000_000 },
      { id: "acc-2", totalTokens: 300_000_000 },
    ]);
    expect(resolveMilestoneCycleTokens(viewSinglePool, "7d", peak, { isFiltered: true })).toBe(1_500_000_000);

    // 新周期重置后全池视图归落为 100M，头像同步回落至基础版
    const freshCycle = makeSummary("all", 100_000_000, [
      { id: "acc-1", totalTokens: 60_000_000 },
      { id: "acc-2", totalTokens: 40_000_000 },
    ]);
    const resetTokens = resolveMilestoneCycleTokens(freshCycle, "7d", peak, { isFiltered: false });
    expect(resetTokens).toBe(100_000_000);
    expect(resolveHighestUnlockedAvatar(resetTokens).id).toBe("base");
  });
});
