/**
 * Input: 无外部运行时依赖，纯数据与状态计算工具，关联 public/mitok-logo*.png 18 档日夜双态里程碑头像资源。
 * Output: 导出 18 档全机累计用量头像里程碑清单（默认 / 500M / 1B / 3B / 5B / 7B / 10B / 12B / 15B / 17B / 20B / 25B / 28B / 30B / 33B / 36B / 40B / 45B）、解锁判定、全机累计 Token 解析与本地偏好读写原语。
 * Pos: 前端全机全局成就头像系统核心引擎，为 BrandLogo、ThemeSwitcher 与标签页 Favicon 提供不受周期/模型池/项目筛选影响的统一解锁口径（src/lib/avatarMilestones.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ResolvedThemeMode } from "@/lib/theme";
import type { DashboardSummaryPayload, LifetimeTokenBreakdown } from "@/types/telemetry";

/** 头像里程碑档位 ID（18 档全机累计 Token 成就） */
export type AvatarMilestoneId =
  | "base"
  | "500m"
  | "1b"
  | "3b"
  | "5b"
  | "7b"
  | "10b"
  | "12b"
  | "15b"
  | "17b"
  | "20b"
  | "25b"
  | "28b"
  | "30b"
  | "33b"
  | "36b"
  | "40b"
  | "45b";

/** 用户头像偏好：自动跟随全机最高解锁档位，或手动指定某一已解锁档位 */
export type AvatarPreference = "auto" | AvatarMilestoneId;

/** 单个里程碑头像元数据 */
export interface AvatarMilestoneMeta {
  id: AvatarMilestoneId; // 档位唯一键
  threshold: number; // 全机累计 Token 解锁阈值
  badge: string; // 极简短标（如 500M / 1B / 3B ... / 25B）
  name: string; // 中文主题短名
  lightSrc: string; // 白天亮色版透明像素头像路径
  darkSrc: string; // 黑夜暗色版透明像素头像路径
  lightFavicon: string; // 白天标签页图标路径
  darkFavicon: string; // 黑夜标签页图标路径
}

export const AVATAR_PREF_STORAGE_KEY = "mitok_avatar_pref_v1";
export const AVATAR_LAST_TOKENS_STORAGE_KEY = "mitok_lifetime_tokens_v2";
export const AVATAR_LAST_BREAKDOWN_STORAGE_KEY = "mitok_lifetime_breakdown_v1";

/** 18 档全机累计 Token 里程碑头像配置（按阈值升序排列） */
export const AVATAR_MILESTONES: readonly AvatarMilestoneMeta[] = [
  {
    id: "base",
    threshold: 0,
    badge: "默认",
    name: "初心",
    lightSrc: "/mitok-logo.png",
    darkSrc: "/mitok-logo-dark.png",
    lightFavicon: "/favicon.png",
    darkFavicon: "/favicon-dark.png",
  },
  {
    id: "500m",
    threshold: 500_000_000,
    badge: "500M",
    name: "新芽",
    lightSrc: "/mitok-logo-500m.png",
    darkSrc: "/mitok-logo-500m-dark.png",
    lightFavicon: "/mitok-logo-500m.png",
    darkFavicon: "/mitok-logo-500m-dark.png",
  },
  {
    id: "1b",
    threshold: 1_000_000_000,
    badge: "1B",
    name: "墨镜",
    lightSrc: "/mitok-logo-1b.png",
    darkSrc: "/mitok-logo-1b-dark.png",
    lightFavicon: "/mitok-logo-1b.png",
    darkFavicon: "/mitok-logo-1b-dark.png",
  },
  {
    id: "3b",
    threshold: 3_000_000_000,
    badge: "3B",
    name: "花冠",
    lightSrc: "/mitok-logo-1_5b.png",
    darkSrc: "/mitok-logo-1_5b-dark.png",
    lightFavicon: "/mitok-logo-1_5b.png",
    darkFavicon: "/mitok-logo-1_5b-dark.png",
  },
  {
    id: "5b",
    threshold: 5_000_000_000,
    badge: "5B",
    name: "羽翼",
    lightSrc: "/mitok-logo-2b.png",
    darkSrc: "/mitok-logo-2b-dark.png",
    lightFavicon: "/mitok-logo-2b.png",
    darkFavicon: "/mitok-logo-2b-dark.png",
  },
  {
    id: "7b",
    threshold: 7_000_000_000,
    badge: "7B",
    name: "星冠",
    lightSrc: "/mitok-logo-3b.png",
    darkSrc: "/mitok-logo-3b-dark.png",
    lightFavicon: "/mitok-logo-3b.png",
    darkFavicon: "/mitok-logo-3b-dark.png",
  },
  {
    id: "10b",
    threshold: 10_000_000_000,
    badge: "10B",
    name: "学士",
    lightSrc: "/mitok-logo-10b.png",
    darkSrc: "/mitok-logo-10b-dark.png",
    lightFavicon: "/mitok-logo-10b.png",
    darkFavicon: "/mitok-logo-10b-dark.png",
  },
  {
    id: "12b",
    threshold: 12_000_000_000,
    badge: "12B",
    name: "巫师",
    lightSrc: "/mitok-logo-12b.png",
    darkSrc: "/mitok-logo-12b-dark.png",
    lightFavicon: "/mitok-logo-12b.png",
    darkFavicon: "/mitok-logo-12b-dark.png",
  },
  {
    id: "15b",
    threshold: 15_000_000_000,
    badge: "15B",
    name: "机甲",
    lightSrc: "/mitok-logo-15b.png",
    darkSrc: "/mitok-logo-15b-dark.png",
    lightFavicon: "/mitok-logo-15b.png",
    darkFavicon: "/mitok-logo-15b-dark.png",
  },
  {
    id: "17b",
    threshold: 17_000_000_000,
    badge: "17B",
    name: "狐面",
    lightSrc: "/mitok-logo-17b.png",
    darkSrc: "/mitok-logo-17b-dark.png",
    lightFavicon: "/mitok-logo-17b.png",
    darkFavicon: "/mitok-logo-17b-dark.png",
  },
  {
    id: "20b",
    threshold: 20_000_000_000,
    badge: "20B",
    name: "龙骑",
    lightSrc: "/mitok-logo-20b.png",
    darkSrc: "/mitok-logo-20b-dark.png",
    lightFavicon: "/mitok-logo-20b.png",
    darkFavicon: "/mitok-logo-20b-dark.png",
  },
  {
    id: "25b",
    threshold: 25_000_000_000,
    badge: "25B",
    name: "星神",
    lightSrc: "/mitok-logo-25b.png",
    darkSrc: "/mitok-logo-25b-dark.png",
    lightFavicon: "/mitok-logo-25b.png",
    darkFavicon: "/mitok-logo-25b-dark.png",
  },
  {
    id: "28b",
    threshold: 28_000_000_000,
    badge: "28B",
    name: "时计",
    lightSrc: "/mitok-logo-28b.png",
    darkSrc: "/mitok-logo-28b-dark.png",
    lightFavicon: "/mitok-logo-28b.png",
    darkFavicon: "/mitok-logo-28b-dark.png",
  },
  {
    id: "30b",
    threshold: 30_000_000_000,
    badge: "30B",
    name: "沧溟",
    lightSrc: "/mitok-logo-30b.png",
    darkSrc: "/mitok-logo-30b-dark.png",
    lightFavicon: "/mitok-logo-30b.png",
    darkFavicon: "/mitok-logo-30b-dark.png",
  },
  {
    id: "33b",
    threshold: 33_000_000_000,
    badge: "33B",
    name: "炽凰",
    lightSrc: "/mitok-logo-33b.png",
    darkSrc: "/mitok-logo-33b-dark.png",
    lightFavicon: "/mitok-logo-33b.png",
    darkFavicon: "/mitok-logo-33b-dark.png",
  },
  {
    id: "36b",
    threshold: 36_000_000_000,
    badge: "36B",
    name: "星航",
    lightSrc: "/mitok-logo-36b.png",
    darkSrc: "/mitok-logo-36b-dark.png",
    lightFavicon: "/mitok-logo-36b.png",
    darkFavicon: "/mitok-logo-36b-dark.png",
  },
  {
    id: "40b",
    threshold: 40_000_000_000,
    badge: "40B",
    name: "绯月",
    lightSrc: "/mitok-logo-40b.png",
    darkSrc: "/mitok-logo-40b-dark.png",
    lightFavicon: "/mitok-logo-40b.png",
    darkFavicon: "/mitok-logo-40b-dark.png",
  },
  {
    id: "45b",
    threshold: 45_000_000_000,
    badge: "45B",
    name: "奇点",
    lightSrc: "/mitok-logo-45b.png",
    darkSrc: "/mitok-logo-45b-dark.png",
    lightFavicon: "/mitok-logo-45b.png",
    darkFavicon: "/mitok-logo-45b-dark.png",
  },
];

const VALID_IDS = new Set<string>(AVATAR_MILESTONES.map((m) => m.id));

/** 规范化头像偏好值，非法或已迁移旧值回退至 auto */
export function normalizeAvatarPreference(raw: string | null | undefined): AvatarPreference {
  if (!raw || raw === "auto") return "auto";
  if (raw === "1_5b") return "3b";
  if (raw === "2b") return "5b";
  return VALID_IDS.has(raw) ? (raw as AvatarMilestoneId) : "auto";
}

/** 按档位 ID 查找头像元数据，缺失时回退至默认初心版 */
export function getAvatarMilestoneMeta(id: AvatarMilestoneId): AvatarMilestoneMeta {
  return AVATAR_MILESTONES.find((m) => m.id === id) ?? AVATAR_MILESTONES[0];
}

/** 判断指定档位在全机累计用量下是否已解锁 */
export function isAvatarMilestoneUnlocked(id: AvatarMilestoneId, lifetimeTokens: number): boolean {
  const safeTokens = Number.isFinite(lifetimeTokens) && lifetimeTokens > 0 ? lifetimeTokens : 0;
  return safeTokens >= getAvatarMilestoneMeta(id).threshold;
}

/** 计算全机累计用量对应的最高已解锁里程碑档位 */
export function resolveHighestUnlockedAvatar(lifetimeTokens: number): AvatarMilestoneMeta {
  const safeTokens = Number.isFinite(lifetimeTokens) && lifetimeTokens > 0 ? lifetimeTokens : 0;
  let best = AVATAR_MILESTONES[0];
  for (const item of AVATAR_MILESTONES) {
    if (safeTokens >= item.threshold) best = item;
  }
  return best;
}

/** 结合全机累计用量与用户手动偏好解析最终生效的头像档位（未解锁时自动回落至当前最高已解锁） */
export function resolveActiveAvatarMilestone(
  lifetimeTokens: number,
  preference: AvatarPreference
): AvatarMilestoneMeta {
  const highest = resolveHighestUnlockedAvatar(lifetimeTokens);
  if (preference === "auto") return highest;
  if (isAvatarMilestoneUnlocked(preference, lifetimeTokens)) {
    return getAvatarMilestoneMeta(preference);
  }
  return highest;
}

/** 获取指定档位在目标明暗模式下的 Favicon 路径 */
export function getAvatarFaviconHref(
  meta: AvatarMilestoneMeta,
  resolvedMode: ResolvedThemeMode
): string {
  return resolvedMode === "dark" ? meta.darkFavicon : meta.lightFavicon;
}

/** 从 localStorage 读取用户头像偏好 */
export function readStoredAvatarPreference(): AvatarPreference {
  try {
    return normalizeAvatarPreference(window.localStorage.getItem(AVATAR_PREF_STORAGE_KEY));
  } catch {
    return "auto";
  }
}

/** 将用户头像偏好写入 localStorage */
export function writeStoredAvatarPreference(pref: AvatarPreference): void {
  try {
    window.localStorage.setItem(AVATAR_PREF_STORAGE_KEY, pref);
  } catch {
    /* 忽略受限存储异常 */
  }
}

/** 读取最近一次已知全机累计 Token 总额（用于首屏与日历页无缝衔接） */
export function readStoredLifetimeTokens(): number {
  try {
    const n = Number(window.localStorage.getItem(AVATAR_LAST_TOKENS_STORAGE_KEY));
    return Number.isFinite(n) && n >= 0 ? n : 0;
  } catch {
    return 0;
  }
}

/** 记录最近一次已知全机累计 Token 总额 */
export function writeStoredLifetimeTokens(tokens: number): void {
  if (!Number.isFinite(tokens) || tokens < 0) return;
  try {
    window.localStorage.setItem(AVATAR_LAST_TOKENS_STORAGE_KEY, String(Math.round(tokens)));
  } catch {
    /* 忽略受限存储异常 */
  }
}

/** 读取最近一次已知全机累计来源拆解（本机 / 同步 / 停用历史） */
export function readStoredLifetimeBreakdown(): LifetimeTokenBreakdown | undefined {
  try {
    const raw = window.localStorage.getItem(AVATAR_LAST_BREAKDOWN_STORAGE_KEY);
    if (!raw) return undefined;
    const p = JSON.parse(raw) as Partial<LifetimeTokenBreakdown>;
    const localTokens = Number(p?.localTokens);
    const peerTokens = Number(p?.peerTokens);
    if (!Number.isFinite(localTokens) || !Number.isFinite(peerTokens)) return undefined;
    const archivedTokens = Number(p?.archivedTokens);
    return {
      localTokens: Math.max(0, localTokens),
      peerTokens: Math.max(0, peerTokens),
      ...(Number.isFinite(archivedTokens) && archivedTokens > 0 ? { archivedTokens } : {}),
    };
  } catch {
    return undefined;
  }
}

/** 记录最近一次已知全机累计来源拆解 */
export function writeStoredLifetimeBreakdown(b?: LifetimeTokenBreakdown): void {
  if (!b) return;
  try {
    window.localStorage.setItem(AVATAR_LAST_BREAKDOWN_STORAGE_KEY, JSON.stringify(b));
  } catch {
    /* 忽略受限存储异常 */
  }
}

/** 将当前激活头像对应的 Favicon 同步写入文档头 */
export function syncDocumentFavicon(
  meta: AvatarMilestoneMeta,
  resolvedMode: ResolvedThemeMode
): void {
  if (typeof document === "undefined" || typeof document.getElementById !== "function") return;
  const fav = document.getElementById("mitok-favicon");
  if (fav) {
    fav.setAttribute("href", getAvatarFaviconHref(meta, resolvedMode));
  }
}

/** 头像里程碑控制器（供 BrandLogo 与 ThemeSwitcher 共享） */
export interface AvatarMilestoneController {
  lifetimeTokens: number; // 当前用于判定解锁的全机全历史累计总 Token 数
  lifetimeBreakdown?: LifetimeTokenBreakdown; // 可选：本机在用 / 远端同步 / 停用历史拆解
  active: AvatarMilestoneMeta; // 当前生效的头像档位
  highestUnlocked: AvatarMilestoneMeta; // 全机最高已解锁档位
  preference: AvatarPreference; // auto 或用户手动选择的已解锁档位
  selectTier: (id: AvatarMilestoneId) => void; // 选中某一已解锁档位（选中最高档时切回 auto 跟随）
  resetAuto: () => void; // 恢复自动跟随最高已解锁档位
}

/** 汇总所有账号实例在当前快照中的合并 Token（作为无 lifetimeTotalTokens 旧快照的兼容回退） */
export function sumAllAccountsTokens(summary: DashboardSummaryPayload | null): number {
  if (!summary) return 0;
  const fallback = Number(summary.totals?.totalTokens);
  const safeFallback = Number.isFinite(fallback) && fallback > 0 ? fallback : 0;
  const list = Array.isArray(summary.sources)
    ? summary.sources.filter((s) => s && s.id !== "all")
    : [];
  if (list.length === 0) return safeFallback;
  const summed = list.reduce((acc, s) => {
    const val = Number(s.totalTokens);
    return acc + (Number.isFinite(val) && val > 0 ? val : 0);
  }, 0);
  return Math.max(summed, safeFallback);
}

/**
 * 职责：解析本机全账号全历史的全局累计 Token（完全独立于当前所选周期、模型池、账号与项目筛选，杜绝不同浏览器/Tab 解锁状态漂移）。
 * 参数：summary — 服务端返回的汇总载荷（优先采纳权威字段 summary.lifetimeTotalTokens）。
 * 返回值：用于判定全局成就头像解锁的累计总 Token。
 */
export function resolveMilestoneLifetimeTokens(summary: DashboardSummaryPayload | null): number {
  if (!summary) return readStoredLifetimeTokens();
  const serverLifetime = Number(summary.lifetimeTotalTokens);
  if (Number.isFinite(serverLifetime) && serverLifetime >= 0) {
    return serverLifetime;
  }
  return sumAllAccountsTokens(summary);
}

/**
 * 职责：管理全机全局头像里程碑的本地偏好持久化、跨标签页同步与标签页 Favicon 联动。
 * 参数：lifetimeTokens — 全机累计总 Token；resolvedMode — 当前生效明暗模式；useStoredFallback — 是否在无快照时回退缓存值。
 */
export function useAvatarMilestoneState(
  lifetimeTokens: number,
  resolvedMode: ResolvedThemeMode,
  useStoredFallback = false,
  lifetimeBreakdown?: LifetimeTokenBreakdown
): AvatarMilestoneController {
  const [preference, setPreference] = useState<AvatarPreference>(readStoredAvatarPreference);
  const fallbackRef = useRef<number>(readStoredLifetimeTokens());
  const breakdownFallbackRef = useRef<LifetimeTokenBreakdown | undefined>(readStoredLifetimeBreakdown());
  const effectiveTokens =
    lifetimeTokens > 0 ? lifetimeTokens : useStoredFallback ? fallbackRef.current : 0;
  const effectiveBreakdown =
    lifetimeBreakdown ?? (useStoredFallback ? breakdownFallbackRef.current : undefined);

  useEffect(() => {
    if (lifetimeTokens > 0) {
      fallbackRef.current = lifetimeTokens;
      writeStoredLifetimeTokens(lifetimeTokens);
    }
    if (lifetimeBreakdown) {
      breakdownFallbackRef.current = lifetimeBreakdown;
      writeStoredLifetimeBreakdown(lifetimeBreakdown);
    }
  }, [lifetimeTokens, lifetimeBreakdown]);

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === AVATAR_PREF_STORAGE_KEY) {
        setPreference(normalizeAvatarPreference(event.newValue));
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const highestUnlocked = useMemo(
    () => resolveHighestUnlockedAvatar(effectiveTokens),
    [effectiveTokens]
  );
  const active = useMemo(
    () => resolveActiveAvatarMilestone(effectiveTokens, preference),
    [effectiveTokens, preference]
  );

  useEffect(() => {
    syncDocumentFavicon(active, resolvedMode);
  }, [active, resolvedMode]);

  const selectTier = useCallback(
    (id: AvatarMilestoneId) => {
      if (!isAvatarMilestoneUnlocked(id, effectiveTokens)) return;
      const next: AvatarPreference = id === highestUnlocked.id ? "auto" : id;
      setPreference(next);
      writeStoredAvatarPreference(next);
    },
    [effectiveTokens, highestUnlocked.id]
  );

  const resetAuto = useCallback(() => {
    setPreference("auto");
    writeStoredAvatarPreference("auto");
  }, []);

  return {
    lifetimeTokens: effectiveTokens,
    ...(effectiveBreakdown ? { lifetimeBreakdown: effectiveBreakdown } : {}),
    active,
    highestUnlocked,
    preference,
    selectTier,
    resetAuto,
  };
}

/** 主看板专用全局头像里程碑控制器（始终以本机全历史全账号总 Token 为唯一解锁真源） */
export function useDashboardAvatarMilestone(
  summary: DashboardSummaryPayload | null,
  resolvedMode: ResolvedThemeMode
): AvatarMilestoneController {
  const tokens = resolveMilestoneLifetimeTokens(summary);
  return useAvatarMilestoneState(tokens, resolvedMode, summary === null, summary?.lifetimeBreakdown);
}
