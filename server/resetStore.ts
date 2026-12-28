/**
 * Input: node:fs、node:os、node:path、node:crypto、node:url 与 ../src/types/telemetry 中的 QuotaResetEvent / WeeklyQuotaCalibration 类型。
 * Output: 导出 createResetStore()（合并仓库与远端缓存 shared-resets.json、本机 resets.json，并支持从 live-quota 自动落盘新周期重置）、fetchAndCacheRemoteSharedResets()、createCalibrationStore()、readLiveQuotaSnapshots() 与 mergeLiveQuotaSnapshots()。
 * Pos: 服务端配额重置记录与周剩余%校准快照的轻量本地存储层（server/resetStore.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  LivePoolQuotaSnapshot,
  QuotaResetEvent,
  WeeklyQuotaCalibration,
} from "../src/types/telemetry";

const VALID_POOLS = new Set<QuotaResetEvent["pool"]>(["all", "gemini", "claude"]); // 合法配额池枚举
const SEVEN_DAYS_MS = 7 * 86_400_000;
const AUTO_RESET_JITTER_MS = 30 * 60_000; // 官方 resetTime 跨采样抖动去重阈值（30 分钟）
const LOCAL_OVERRIDE_SHARED_WINDOW_MS = 18 * 3_600_000; // 本机官方锚点覆盖同周期公共重置的时间窗（18 小时）
const EARLY_RESET_MIN_GAP_MS = 3 * 3_600_000; // 判定官方中途提前重置的最短间隔（3 小时）
const EARLY_RESET_MAX_GAP_MS = SEVEN_DAYS_MS - 6 * 3_600_000; // 判定官方提前重置的最长间隔（6 天 18 小时，排除自然 7 天到期）
const AUTO_LIVE_ID_PREFIX = "auto-live:"; // 由 live-quota.json 自动检测落盘的重置 ID 前缀
export const DEFAULT_REMOTE_SHARED_RESETS_URL =
  "https://raw.githubusercontent.com/ledondev520/hajimi_tok/main/shared-resets.json";
const DEFAULT_SHARED_RESETS_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "shared-resets.json"
); // 仓库内置全员强制重置公共种子文件路径

/** 本机 resets.json 落盘条目（兼容旧格式，含可选 dismissed 墓碑、经证实提前重置的 prevTimestamp 与沿用原到期的 keepCycleEnd） */
interface StoredLocalResetEvent extends QuotaResetEvent {
  dismissed?: boolean;
  prevTimestamp?: string;
}

/** 严格读取并解析 JSON 文件（文件损坏时抛带路径的清晰错误以阻断误覆盖） */
function readJsonFileStrict(filePath: string, label: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (err) {
    throw new Error(
      `${label}已损坏或不可读，已阻止覆盖以保留原件 (${filePath}): ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

/** 原子落盘 JSON 文件（先写同目录随机临时文件再 rename 替换，杜绝半写损坏） */
function writeJsonFileAtomic(filePath: string, payload: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), "utf8");
  fs.renameSync(tmp, filePath);
}

/**
 * 职责：解析用户重置记录 JSON 文件的落盘路径（优先环境变量 AGY_RESETS_FILE，默认 ~/.hamiji-sta/resets.json）。
 * 参数：customPath — 可选显式路径（供单测隔离）。
 * 返回值：绝对文件路径。
 */
export function resolveResetStorePath(customPath?: string): string {
  if (customPath) return customPath;
  const fromEnv = process.env.AGY_RESETS_FILE?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  return path.join(os.homedir(), ".hamiji-sta", "resets.json");
}

/**
 * 职责：解析仓库公共强制重置种子文件路径（单测传 customPath 但未传 customSharedPath 时返回 null 保持隔离）。
 * 参数：customPath — 本机自定义路径；customSharedPath — 可选公共文件路径。
 * 返回值：公共文件绝对路径或 null。
 */
export function resolveSharedResetsPath(customPath?: string, customSharedPath?: string): string | null {
  if (customSharedPath) return customSharedPath;
  if (customPath) return null;
  const fromEnv = process.env.AGY_SHARED_RESETS_FILE?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  return DEFAULT_SHARED_RESETS_PATH;
}

/** 解析远端静默拉取的 shared-resets.json 本地缓存路径（默认 ~/.hamiji-sta/remote-shared-resets.json） */
export function resolveRemoteSharedResetsPath(customPath?: string): string {
  if (customPath) return path.resolve(customPath);
  const fromEnv = process.env.AGY_REMOTE_SHARED_RESETS_FILE?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  const stateRoot = process.env.AGY_STATE_DIR?.trim() || path.join(os.homedir(), ".hamiji-sta");
  return path.join(stateRoot, "remote-shared-resets.json");
}

/**
 * 职责：将原始未知数组过滤归一化为按时间升序排列的合法存储记录列表。
 * 参数：raw — JSON 反序列化结果；keepDismissed — 是否保留个人隐藏墓碑标记。
 * 返回值：排序去重后的 StoredLocalResetEvent 数组。
 */
function normalizeResetList(raw: unknown, keepDismissed = false): StoredLocalResetEvent[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: StoredLocalResetEvent[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const rawTs = typeof obj.timestamp === "string" ? obj.timestamp.trim() : "";
    const tsMs = Date.parse(rawTs);
    if (!Number.isFinite(tsMs) || tsMs <= 0) continue;
    const iso = new Date(tsMs).toISOString();
    const pool = VALID_POOLS.has(obj.pool as QuotaResetEvent["pool"])
      ? (obj.pool as QuotaResetEvent["pool"])
      : "all";
    const dismissed = obj.dismissed === true;
    if (dismissed && !keepDismissed) continue;
    const dedupeKey = `${iso}|${pool}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const id = typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : crypto.randomUUID();
    const note = typeof obj.note === "string" ? obj.note.trim().slice(0, 120) : "";
    const keepCycleEnd = obj.keepCycleEnd === true || obj.keep_cycle_end === true;
    const prevMs = typeof obj.prevTimestamp === "string" ? Date.parse(obj.prevTimestamp.trim()) : Number.NaN;
    const prevTimestamp = keepDismissed && Number.isFinite(prevMs) && prevMs > 0 ? new Date(prevMs).toISOString() : undefined;
    out.push({ id, timestamp: iso, pool, note: dismissed ? "" : note, ...(dismissed ? { dismissed: true } : {}), ...(prevTimestamp ? { prevTimestamp } : {}), ...(keepCycleEnd ? { keepCycleEnd: true } : {}) });
  }
  return out.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
}

/** 同池 12 小时内的公共/共建条目归并保留更早时间戳（更接近官方真实放水时刻） */
function collapseSharedWaveEntries(entries: StoredLocalResetEvent[]): StoredLocalResetEvent[] {
  const deduped: StoredLocalResetEvent[] = [];
  for (const item of entries) {
    const itemMs = Date.parse(item.timestamp);
    const dupIdx = deduped.findIndex((d) => d.pool === item.pool && Boolean(d.keepCycleEnd) === Boolean(item.keepCycleEnd) && Math.abs(Date.parse(d.timestamp) - itemMs) <= 12 * 3_600_000);
    if (dupIdx === -1) deduped.push(item);
    else if (itemMs < Date.parse(deduped[dupIdx].timestamp)) deduped[dupIdx] = item;
  }
  return deduped;
}

/**
 * 职责：创建本地配额重置事件存储实例，自动合并仓库公共强制重置与本机个人登记。
 * 思路：1) 公共文件只读；2) 合并时以 `timestamp|pool` 去重，本机覆盖公共，支持墓碑隐藏指定公共条目；3) 写入仍原子落盘至本机文件。
 * 参数：customPath — 可选本机文件路径；customSharedPath — 可选仓库公共种子路径。
 * 返回值：包含 list / add / remove 的存储对象。
 */
export function createResetStore(
  customPath?: string | null,
  customSharedPath?: string,
  customRemoteSharedPath?: string
) {
  const filePath = customPath === null ? null : resolveResetStorePath(customPath);
  const sharedPath = resolveSharedResetsPath(customPath ?? undefined, customSharedPath);
  const remoteSharedPath = customRemoteSharedPath
    ? path.resolve(customRemoteSharedPath)
    : sharedPath === DEFAULT_SHARED_RESETS_PATH
      ? resolveRemoteSharedResetsPath()
      : null;

  const readShared = (): QuotaResetEvent[] => {
    const combined: unknown[] = [];
    for (const p of [sharedPath, remoteSharedPath]) {
      if (!p || !fs.existsSync(p)) continue;
      try {
        const parsed: unknown = JSON.parse(fs.readFileSync(p, "utf8"));
        if (Array.isArray(parsed)) combined.push(...parsed);
      } catch {
        /* 单个公共文件损坏或不可读时静默跳过 */
      }
    }
    return collapseSharedWaveEntries(normalizeResetList(combined, false)).map((r) => ({ ...r, source: "shared" as const }));
  };

  const readLocalStrict = (): StoredLocalResetEvent[] => {
    if (!filePath || !fs.existsSync(filePath)) return [];
    const parsed = readJsonFileStrict(filePath, "本地重置记录文件");
    if (!Array.isArray(parsed)) {
      throw new Error(`本地重置记录文件格式损坏（非数组），已阻止覆盖以保留原件 (${filePath})`);
    }
    for (let i = 0; i < parsed.length; i++) {
      const item = parsed[i];
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new Error(`本地重置记录第 ${i + 1} 条已损坏，已阻止覆盖以保留原件 (${filePath})`);
      }
      const obj = item as Record<string, unknown>;
      const tsMs = typeof obj.timestamp === "string" ? Date.parse(obj.timestamp.trim()) : Number.NaN;
      if (!Number.isFinite(tsMs) || tsMs <= 0) {
        throw new Error(`本地重置记录第 ${i + 1} 条时间字段无效，已阻止覆盖以保留原件 (${filePath})`);
      }
      if (!VALID_POOLS.has(obj.pool as QuotaResetEvent["pool"])) {
        throw new Error(`本地重置记录第 ${i + 1} 条配额池字段无效，已阻止覆盖以保留原件 (${filePath})`);
      }
    }
    return normalizeResetList(parsed, true);
  };

  const readLocalSafe = (): StoredLocalResetEvent[] => {
    try {
      return readLocalStrict();
    } catch {
      return [];
    }
  };

  const mergeAll = (localRaw: StoredLocalResetEvent[]): QuotaResetEvent[] => {
    const shared = readShared();
    const dismissedKeys = new Set<string>();
    const localActiveByKey = new Map<string, QuotaResetEvent>();

    for (const item of localRaw) {
      const key = `${item.timestamp}|${item.pool}`;
      if (item.dismissed) dismissedKeys.add(key);
      else localActiveByKey.set(key, { id: item.id, timestamp: item.timestamp, pool: item.pool, note: item.note, source: "local", ...(item.keepCycleEnd ? { keepCycleEnd: true } : {}) });
    }

    const localActiveList = [...localActiveByKey.values()];
    const merged: QuotaResetEvent[] = [];
    for (const s of shared) {
      const key = `${s.timestamp}|${s.pool}`;
      if (dismissedKeys.has(key) || localActiveByKey.has(key)) continue;
      // 同池存在 18 小时内的本机官方/手动锚点时，优先使用本机精确时间替代公共/共识偏移时间（避免击穿 aggregator 1h liveQuota 校验）
      const sMs = Date.parse(s.timestamp);
      const overriddenByLocal = localActiveList.some(
        (l) => l.pool === s.pool && Boolean(l.keepCycleEnd) === Boolean(s.keepCycleEnd) && Math.abs(Date.parse(l.timestamp) - sMs) <= LOCAL_OVERRIDE_SHARED_WINDOW_MS
      );
      if (overriddenByLocal) continue;
      merged.push(s);
    }
    for (const l of localActiveList) {
      merged.push(l);
    }
    return merged.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  };

  const fileStatSig = (p: string | null): string => {
    if (!p) return "";
    try { const st = fs.statSync(p); return `${st.mtimeMs}:${st.size}`; } catch { return ""; }
  };
  let cachedListSig = "";
  let cachedListValue: QuotaResetEvent[] | null = null;
  const invalidateListCache = () => { cachedListSig = ""; cachedListValue = null; };

  const writeLocalRaw = (list: StoredLocalResetEvent[]): QuotaResetEvent[] => {
    if (!filePath) throw new Error("只读公共重置存储不支持本地写入");
    const normalized = normalizeResetList(list, true);
    writeJsonFileAtomic(filePath, normalized);
    invalidateListCache();
    return mergeAll(normalized);
  };

  return {
    list(): QuotaResetEvent[] {
      const sig = `${fileStatSig(filePath)}|${fileStatSig(sharedPath)}|${fileStatSig(remoteSharedPath)}`;
      if (cachedListValue && sig === cachedListSig) return cachedListValue;
      cachedListValue = mergeAll(readLocalSafe());
      cachedListSig = sig;
      return cachedListValue;
    },
    add(input: { timestamp: string; pool: "all" | "gemini" | "claude"; note?: string; keepCycleEnd?: boolean }): QuotaResetEvent[] {
      const tsMs = Date.parse(input.timestamp);
      if (!Number.isFinite(tsMs) || tsMs <= 0) throw new Error("无效的重置时间格式");
      if (!VALID_POOLS.has(input.pool)) throw new Error("无效的配额池类型（仅支持 all / gemini / claude）");
      const iso = new Date(tsMs).toISOString(), note = (input.note ?? "").trim().slice(0, 120);
      const current = readLocalStrict().filter((r) => !(r.timestamp === iso && r.pool === input.pool));
      current.push({ id: crypto.randomUUID(), timestamp: iso, pool: input.pool, note, ...(input.keepCycleEnd ? { keepCycleEnd: true } : {}) });
      return writeLocalRaw(current);
    },
    remove(id: string): QuotaResetEvent[] {
      const target = id.trim();
      const localRaw = readLocalStrict();
      if (!target) return mergeAll(localRaw);
      const shared = readShared();
      const sharedKeys = new Set(shared.map((s) => `${s.timestamp}|${s.pool}`));

      const localHit = localRaw.find((r) => !r.dismissed && r.id === target);
      if (localHit) {
        const next = localRaw.filter((r) => r.id !== target);
        const key = `${localHit.timestamp}|${localHit.pool}`;
        if (sharedKeys.has(key) || localHit.id.startsWith(AUTO_LIVE_ID_PREFIX)) {
          next.push({ id: `dismiss:${localHit.id}`, timestamp: localHit.timestamp, pool: localHit.pool, note: "", dismissed: true, ...(localHit.keepCycleEnd ? { keepCycleEnd: true } : {}) });
        }
        return writeLocalRaw(next);
      }

      const sharedHit = shared.find((s) => s.id === target);
      if (sharedHit) {
        const next = localRaw.filter((r) => !(r.timestamp === sharedHit.timestamp && r.pool === sharedHit.pool));
        next.push({ id: `dismiss:${sharedHit.id}`, timestamp: sharedHit.timestamp, pool: sharedHit.pool, note: "", dismissed: true, ...(sharedHit.keepCycleEnd ? { keepCycleEnd: true } : {}) });
        return writeLocalRaw(next);
      }

      return mergeAll(localRaw);
    },
    /** 从官方 live-quota.json 自动识别新周期起点（resetTime - 7d），结合当前活跃窗口去抖并尊重墓碑后落盘本机 resets.json。 */
    syncFromLiveQuota(
      liveSnapshots: Record<string, LivePoolQuotaSnapshot>,
      nowMs = Date.now(),
      activePoolWindowStarts?: Partial<Record<"gemini" | "claude", number>>,
      naturalDriftPools?: ReadonlySet<"gemini" | "claude">,
      midCycleRefills?: Partial<Record<"gemini" | "claude", { refillAtMs: number; prevWindowStartMs: number }>>
    ): QuotaResetEvent[] {
      if (!filePath || !liveSnapshots || Object.keys(liveSnapshots).length === 0) {
        return mergeAll(readLocalSafe());
      }
      let localRaw: StoredLocalResetEvent[];
      try {
        localRaw = readLocalStrict();
      } catch {
        return mergeAll(readLocalSafe());
      }
      const shared = readShared();
      const merged = mergeAll(localRaw);
      let changed = false;
      for (const [poolKey, snap] of Object.entries(liveSnapshots)) {
        const pool: "gemini" | "claude" | null =
          poolKey === "pool:gemini" ? "gemini" : poolKey === "pool:claude" ? "claude" : null;
        // 满血未消耗（100%）时官方 resetTime 随查询时刻向后滑动为 now+7d，非真实锚点，跳过防止反复写入假重置
        if (!pool || !snap?.resetTime || snap.remainingPct >= 100) continue;
        const resetMs = Date.parse(snap.resetTime);
        if (!Number.isFinite(resetMs) || resetMs <= nowMs || resetMs - nowMs > SEVEN_DAYS_MS + 600_000) continue;
        const cycleStartMs = resetMs - SEVEN_DAYS_MS;
        if (cycleStartMs <= 0 || cycleStartMs > nowMs + 60_000) continue;
        const matchesNaturalLocalCycle = localRaw.some(
          (r) => !r.dismissed && !r.keepCycleEnd && (r.pool === pool || r.pool === "all") &&
            Math.abs(Date.parse(r.timestamp) + SEVEN_DAYS_MS - cycleStartMs) <= AUTO_RESET_JITTER_MS
        );

        const computedActiveStartMs = activePoolWindowStarts?.[pool] ?? 0;
        const verifiedPrevMs =
          Number.isFinite(computedActiveStartMs) && computedActiveStartMs > 0 && computedActiveStartMs <= nowMs + 60_000
            ? computedActiveStartMs
            : 0;
        const verifiedGapMs = verifiedPrevMs > 0 ? cycleStartMs - verifiedPrevMs : 0;
        // 仅当本机旧活跃周期有真实消耗（非新增用户）且在 3h~6d18h 被提前打断（非自然 7d 到期）时，标记 prevTimestamp 供共建上报
        const verifiedPrevIso =
          !matchesNaturalLocalCycle && verifiedGapMs >= EARLY_RESET_MIN_GAP_MS && verifiedGapMs <= EARLY_RESET_MAX_GAP_MS
            ? new Date(verifiedPrevMs).toISOString()
            : undefined;

        // 仅对本机已有条目与墓碑做 ±30 分钟去重；若旧版本落盘的 auto-live 条目误标提前重置则自愈，缺 prevTimestamp 则补齐
        const nearLocalIdx = localRaw.findIndex(
          (r) => (r.pool === pool || r.pool === "all") && Math.abs(Date.parse(r.timestamp) - cycleStartMs) <= AUTO_RESET_JITTER_MS
        );
        if (nearLocalIdx !== -1) {
          const hit = localRaw[nearLocalIdx];
          if (!hit.dismissed && hit.id.startsWith(AUTO_LIVE_ID_PREFIX)) {
            if (matchesNaturalLocalCycle && (hit.prevTimestamp || hit.note === "官方提前重置（自动检测）")) {
              const { prevTimestamp: _drop, ...clean } = hit;
              localRaw[nearLocalIdx] = { ...clean, note: "官方周周期重置（自动检测）" };
              changed = true;
            } else if (!matchesNaturalLocalCycle && !hit.prevTimestamp && verifiedPrevIso) {
              localRaw[nearLocalIdx] = { ...hit, prevTimestamp: verifiedPrevIso };
              changed = true;
            }
          }
          continue;
        }

        const matchingShared = shared.find(
          (s) => s.pool === pool && Math.abs(Date.parse(s.timestamp) - cycleStartMs) <= LOCAL_OVERRIDE_SHARED_WINDOW_MS
        );
        const exactSharedMatch = Boolean(matchingShared && Math.abs(Date.parse(matchingShared.timestamp) - cycleStartMs) <= 60_000);
        if (exactSharedMatch && !verifiedPrevIso) continue;

        const iso = new Date(cycleStartMs).toISOString();
        let note = "官方周周期重置（自动检测）";
        if (matchingShared) {
          note = "官方重置（本机校准）";
        } else {
          const sampledMs = Date.parse(snap.updatedAt);
          let latestActiveMs = 0;
          for (const r of merged) {
            if (r.keepCycleEnd || (r.pool !== pool && r.pool !== "all")) continue;
            const t = Date.parse(r.timestamp);
            if (r.source === "shared" && Number.isFinite(sampledMs) && t > cycleStartMs + AUTO_RESET_JITTER_MS && t <= sampledMs) continue;
            if (t <= nowMs + 60_000 && t > latestActiveMs) latestActiveMs = t;
          }
          const effectiveAnchorMs = verifiedPrevMs > latestActiveMs ? verifiedPrevMs : latestActiveMs;
          if (effectiveAnchorMs > 0 && cycleStartMs <= effectiveAnchorMs + AUTO_RESET_JITTER_MS) continue;
          const isEarly = !matchesNaturalLocalCycle && effectiveAnchorMs > 0 && cycleStartMs < effectiveAnchorMs + SEVEN_DAYS_MS - AUTO_RESET_JITTER_MS;
          const hasForeignSharedInPrior7d = matchesNaturalLocalCycle && shared.some(
            (s) => s.pool === pool && !s.keepCycleEnd && Date.parse(s.timestamp) > cycleStartMs - SEVEN_DAYS_MS + AUTO_RESET_JITTER_MS && Date.parse(s.timestamp) < cycleStartMs - AUTO_RESET_JITTER_MS
          );
          if (effectiveAnchorMs > 0 && !isEarly && !naturalDriftPools?.has(pool) && !hasForeignSharedInPrior7d) continue;
          note = isEarly ? "官方提前重置（自动检测）" : "官方周周期重置（自动检测）";
        }
        const entry: StoredLocalResetEvent = {
          id: `${AUTO_LIVE_ID_PREFIX}${pool}:${iso}`,
          timestamp: iso,
          pool,
          note,
          ...(verifiedPrevIso ? { prevTimestamp: verifiedPrevIso } : {}),
        };
        localRaw.push(entry);
        changed = true;
      }
      if (midCycleRefills) {
        for (const [pool, refill] of Object.entries(midCycleRefills) as Array<["gemini" | "claude", { refillAtMs: number; prevWindowStartMs: number } | undefined]>) {
          if (!refill || !Number.isFinite(refill.refillAtMs) || refill.refillAtMs <= 0) continue;
          if (localRaw.some((r) => r.pool === pool && r.keepCycleEnd && Math.abs(Date.parse(r.timestamp) - refill.refillAtMs) <= LOCAL_OVERRIDE_SHARED_WINDOW_MS)) continue;
          if (shared.some((s) => s.pool === pool && s.keepCycleEnd && Math.abs(Date.parse(s.timestamp) - refill.refillAtMs) <= LOCAL_OVERRIDE_SHARED_WINDOW_MS)) continue;
          const iso = new Date(refill.refillAtMs).toISOString();
          const gapMs = refill.prevWindowStartMs > 0 ? refill.refillAtMs - refill.prevWindowStartMs : 0;
          const prevTimestamp = gapMs >= EARLY_RESET_MIN_GAP_MS && gapMs <= EARLY_RESET_MAX_GAP_MS ? new Date(refill.prevWindowStartMs).toISOString() : undefined;
          localRaw.push({ id: `${AUTO_LIVE_ID_PREFIX}refill:${pool}:${iso}`, timestamp: iso, pool, note: "官方中途重置（到期不变）", keepCycleEnd: true, ...(prevTimestamp ? { prevTimestamp } : {}) });
          changed = true;
        }
      }
      if (!changed) return merged;
      try {
        return writeLocalRaw(localRaw);
      } catch {
        return mergeAll(localRaw);
      }
    },
  };
}

/**
 * 职责：解析周配额剩余%校准记录 JSON 文件的落盘路径（优先环境变量 AGY_CALIBRATIONS_FILE，默认 ~/.hamiji-sta/calibrations.json）。
 * 参数：customPath — 可选显式路径（供单测隔离）。
 * 返回值：绝对文件路径。
 */
export function resolveCalibrationStorePath(customPath?: string): string {
  if (customPath) return customPath;
  const fromEnv = process.env.AGY_CALIBRATIONS_FILE?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  return path.join(os.homedir(), ".hamiji-sta", "calibrations.json");
}

/**
 * 职责：归一化原始校准记录字典，过滤非法键值与超界百分比。
 * 参数：raw — JSON 反序列化结果。
 * 返回值：合法的 key -> WeeklyQuotaCalibration 映射表。
 */
function normalizeCalibrationMap(raw: unknown): Record<string, WeeklyQuotaCalibration> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, WeeklyQuotaCalibration> = {};
  for (const [rawKey, item] of Object.entries(raw as Record<string, unknown>)) {
    const key = rawKey.trim().slice(0, 160);
    if (!key || !item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const remainingPct = Number(obj.remainingPct);
    const calibratedCostUsd = Number(obj.calibratedCostUsd);
    const calibratedTokens = Number(obj.calibratedTokens);
    if (!Number.isFinite(remainingPct) || remainingPct < 0 || remainingPct >= 100) continue;
    if (!Number.isFinite(calibratedCostUsd) || calibratedCostUsd < 0) continue;
    if (!Number.isFinite(calibratedTokens) || calibratedTokens < 0) continue;
    const rawAt = typeof obj.calibratedAt === "string" ? obj.calibratedAt.trim() : "";
    const atMs = Date.parse(rawAt);
    const calibratedAt = Number.isFinite(atMs) && atMs > 0 ? new Date(atMs).toISOString() : new Date().toISOString();
    const rawExt = obj.externalCostUsd;
    const externalCostUsd =
      typeof rawExt === "number" && Number.isFinite(rawExt) && rawExt > 0 ? rawExt : undefined;
    out[key] = {
      remainingPct,
      calibratedCostUsd,
      calibratedTokens,
      calibratedAt,
      ...(externalCostUsd !== undefined ? { externalCostUsd } : {}),
    };
  }
  return out;
}

/**
 * 职责：严格校验单条周剩余%校准记录（禁止 null/非数字转 0%，禁止非法时间静默替换为当前时刻）。
 */
function validateCalibrationEntry(rawKey: string, item: unknown, contextLabel: string): {
  key: string;
  entry: WeeklyQuotaCalibration;
} {
  const key = rawKey.trim().slice(0, 160);
  if (!key) throw new Error(`${contextLabel}：校准键不能为空`);
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    throw new Error(`${contextLabel}：校准条目格式非法 (${key})`);
  }
  const obj = item as Record<string, unknown>;
  if (typeof obj.remainingPct !== "number" || !Number.isFinite(obj.remainingPct) || obj.remainingPct < 0 || obj.remainingPct >= 100) {
    throw new Error(`${contextLabel}：周剩余百分比必须为 0 到 99.9 之间的数值 (${key})`);
  }
  if (typeof obj.calibratedCostUsd !== "number" || !Number.isFinite(obj.calibratedCostUsd) || obj.calibratedCostUsd < 0) {
    throw new Error(`${contextLabel}：校准基准成本必须为非负数值 (${key})`);
  }
  if (typeof obj.calibratedTokens !== "number" || !Number.isFinite(obj.calibratedTokens) || obj.calibratedTokens < 0) {
    throw new Error(`${contextLabel}：校准基准 Token 必须为非负数值 (${key})`);
  }
  let externalCostUsd: number | undefined;
  if (obj.externalCostUsd !== undefined) {
    if (typeof obj.externalCostUsd !== "number" || !Number.isFinite(obj.externalCostUsd) || obj.externalCostUsd < 0) {
      throw new Error(`${contextLabel}：另端消耗美元必须为非负数值 (${key})`);
    }
    if (obj.externalCostUsd > 0) externalCostUsd = obj.externalCostUsd;
  }
  const rawAt = typeof obj.calibratedAt === "string" ? obj.calibratedAt.trim() : "";
  const atMs = rawAt ? Date.parse(rawAt) : Number.NaN;
  if (!Number.isFinite(atMs) || atMs <= 0) throw new Error(`${contextLabel}：校准时间无效 (${key})`);
  return {
    key,
    entry: {
      remainingPct: obj.remainingPct,
      calibratedCostUsd: obj.calibratedCostUsd,
      calibratedTokens: obj.calibratedTokens,
      calibratedAt: new Date(atMs).toISOString(),
      ...(externalCostUsd !== undefined ? { externalCostUsd } : {}),
    },
  };
}

const CALIBRATION_TOMBSTONE_KEY = "__deletedAt"; // calibrations.json 内保留的删除墓碑时间戳字典键

/**
 * 职责：创建本地周剩余%校准快照存储实例，跨浏览器、跨端口持久保存每周满额反算基准。
 * 思路：1) 读写均严格校验数值类型与时间（阻断 null->0% 与伪造当前时间）；2) 单条写入按时间戳与删除墓碑保护较新校准及删除状态；3) 首次批量迁移整批预验且遇已初始化文件返回 conflict。
 * 参数：customPath — 可选文件路径。
 * 返回值：包含 readState / list / isInitialized / set / migrateBatch / remove 的存储对象。
 */
export function createCalibrationStore(customPath?: string) {
  const filePath = resolveCalibrationStorePath(customPath);

  const readDocStrict = (): {
    entries: Record<string, WeeklyQuotaCalibration>;
    deletedAt: Record<string, string>;
  } => {
    if (!fs.existsSync(filePath)) return { entries: {}, deletedAt: {} };
    const parsed = readJsonFileStrict(filePath, "本地周校准文件");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`本地周校准文件格式损坏（非 JSON 对象），已阻止覆盖以保留原件 (${filePath})`);
    }
    const entries: Record<string, WeeklyQuotaCalibration> = {};
    const deletedAt: Record<string, string> = {};
    for (const [rawKey, item] of Object.entries(parsed as Record<string, unknown>)) {
      if (rawKey === CALIBRATION_TOMBSTONE_KEY) {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          throw new Error(`本地周校准文件删除标记格式损坏，已阻止覆盖以保留原件 (${filePath})`);
        }
        for (const [dk, dv] of Object.entries(item as Record<string, unknown>)) {
          const cleanDk = dk.trim().slice(0, 160);
          const ms = typeof dv === "string" ? Date.parse(dv.trim()) : Number.NaN;
          if (!cleanDk || !Number.isFinite(ms) || ms <= 0) {
            throw new Error(`本地周校准文件删除时间戳无效 (${dk})，已阻止覆盖以保留原件 (${filePath})`);
          }
          deletedAt[cleanDk] = new Date(ms).toISOString();
        }
        continue;
      }
      const { key, entry } = validateCalibrationEntry(rawKey, item, `本地周校准文件含损坏条目 (${filePath})`);
      entries[key] = entry;
    }
    return { entries, deletedAt };
  };

  const readEntriesSafe = (): Record<string, WeeklyQuotaCalibration> => {
    try {
      return readDocStrict().entries;
    } catch {
      return {};
    }
  };

  const writeDoc = (
    entries: Record<string, WeeklyQuotaCalibration>,
    deletedAt: Record<string, string>
  ): Record<string, WeeklyQuotaCalibration> => {
    const normalized = normalizeCalibrationMap(entries);
    const payload: Record<string, unknown> = { ...normalized };
    if (Object.keys(deletedAt).length > 0) {
      payload[CALIBRATION_TOMBSTONE_KEY] = deletedAt;
    }
    writeJsonFileAtomic(filePath, payload);
    return normalized;
  };

  return {
    isInitialized(): boolean {
      return fs.existsSync(filePath);
    },
    readState():
      | { ok: true; calibrations: Record<string, WeeklyQuotaCalibration>; initialized: boolean }
      | { ok: false; error: string } {
      const exists = fs.existsSync(filePath);
      if (!exists) return { ok: true, calibrations: {}, initialized: false };
      try {
        return { ok: true, calibrations: readDocStrict().entries, initialized: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    list(): Record<string, WeeklyQuotaCalibration> {
      return readEntriesSafe();
    },
    set(
      key: string,
      value: WeeklyQuotaCalibration,
      options?: { source?: "manual" | "auto" }
    ): Record<string, WeeklyQuotaCalibration> {
      if (key.trim() === CALIBRATION_TOMBSTONE_KEY) {
        throw new Error("周校准键名不可使用保留字");
      }
      const { key: cleanKey, entry } = validateCalibrationEntry(key, value, "周校准参数非法");
      const { entries, deletedAt } = readDocStrict();
      const nextMs = Date.parse(entry.calibratedAt);
      const existing = entries[cleanKey];
      if (existing) {
        const existingMs = Date.parse(existing.calibratedAt);
        // 服务端按时间戳保护较新校准：旧采样/迟到请求绝不覆盖较新的手工或已保存校准
        if (options?.source === "auto" ? existingMs >= nextMs : existingMs > nextMs) {
          return entries;
        }
        // 同周期键内自动采样的剩余%大幅跳升（>=15pp）视为官方中途补满，拒绝覆盖该周期已有校准
        if (options?.source === "auto" && entry.remainingPct - existing.remainingPct >= 15) {
          return entries;
        }
      }
      const tombIso = deletedAt[cleanKey];
      if (tombIso) {
        const tombMs = Date.parse(tombIso);
        // 服务端按删除墓碑时间戳保护已删除状态：删除前的旧采样/迟到写入绝不重建已删键
        if (options?.source === "auto" ? tombMs >= nextMs : tombMs > nextMs) {
          return entries;
        }
        delete deletedAt[cleanKey];
      }
      // 自动采样写回时保留用户手工补录的另端美元偏移；手工保存/清空则以传入值为准
      const nextEntry =
        options?.source === "auto" && entry.externalCostUsd === undefined && existing?.externalCostUsd !== undefined
          ? { ...entry, externalCostUsd: existing.externalCostUsd }
          : entry;
      return writeDoc({ ...entries, [cleanKey]: nextEntry }, deletedAt);
    },
    migrateBatch(entriesInput: Record<string, WeeklyQuotaCalibration>): {
      conflict: boolean;
      calibrations: Record<string, WeeklyQuotaCalibration>;
    } {
      // 1. 服务端已初始化时绝不重新写入旧批次，返回冲突态与权威服务端快照以保留其他窗口的删除操作
      if (fs.existsSync(filePath)) {
        return { conflict: true, calibrations: readDocStrict().entries };
      }
      const pairs = Object.entries(entriesInput);
      if (pairs.length > 1000) {
        throw new Error("单次迁移周校准条目数超出上限（最多 1000 条）");
      }
      // 2. 整批原子预校验：任一条目不合法即整体拒绝，不落盘、不标记初始化
      const validated: Record<string, WeeklyQuotaCalibration> = {};
      for (const [rawKey, value] of pairs) {
        if (rawKey.trim() === CALIBRATION_TOMBSTONE_KEY) {
          throw new Error("批量迁移条目键名不可使用保留字");
        }
        const { key, entry } = validateCalibrationEntry(rawKey, value, "批量迁移条目非法");
        validated[key] = entry;
      }
      return { conflict: false, calibrations: writeDoc(validated, {}) };
    },
    remove(key: string, deletedAtIso?: string): Record<string, WeeklyQuotaCalibration> {
      const cleanKey = key.trim().slice(0, 160);
      const { entries, deletedAt } = readDocStrict();
      if (!cleanKey || cleanKey === CALIBRATION_TOMBSTONE_KEY) return entries;
      let delMs = Date.now();
      if (deletedAtIso !== undefined) {
        const parsedDel = Date.parse(deletedAtIso.trim());
        if (!Number.isFinite(parsedDel) || parsedDel <= 0) {
          throw new Error("无效的删除时间戳");
        }
        delMs = parsedDel;
      }
      const existing = entries[cleanKey];
      if (existing && Date.parse(existing.calibratedAt) > delMs) {
        // 迟到的旧删除请求晚于新写入版本，保留较新校准
        return entries;
      }
      delete entries[cleanKey];
      const prevTombMs = deletedAt[cleanKey] ? Date.parse(deletedAt[cleanKey]) : 0;
      if (delMs >= prevTombMs) {
        deletedAt[cleanKey] = new Date(delMs).toISOString();
      }
      return writeDoc(entries, deletedAt);
    },
  };
}

/**
 * 职责：只读解析由 scripts/statusline-bridge.mjs 写入的 live-quota.json。
 * 思路：文件不存在、解析失败、超过 7 天过期，或文件记录的 accountEmail 与预期账号不符时静默返回空对象，彻底杜绝串号。
 * 参数：customPath — 可选显式路径；nowMs — 当前时间；expectedAccountEmail — 可选预期小写邮箱校验。
 * 返回值：poolKey -> LivePoolQuotaSnapshot 映射。
 */
export function readLiveQuotaSnapshots(
  customPath?: string,
  nowMs = Date.now(),
  expectedAccountEmail?: string
): Record<string, LivePoolQuotaSnapshot> {
  const filePath =
    customPath ||
    process.env.AGY_LIVE_QUOTA_FILE?.trim() ||
    path.join(os.homedir(), ".hamiji-sta", "live-quota.json");
  if (!fs.existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as {
      accountEmail?: unknown;
      pools?: Record<string, Record<string, unknown>>;
    };
    if (!parsed || typeof parsed.pools !== "object" || !parsed.pools) return {};
    const expected = expectedAccountEmail?.trim().toLowerCase();
    const actual = typeof parsed.accountEmail === "string" ? parsed.accountEmail.trim().toLowerCase() : "";
    if (expected && actual && actual !== expected) return {};
    const out: Record<string, LivePoolQuotaSnapshot> = {};
    const cutoffMs = nowMs - 7 * 86_400_000;
    for (const [poolKey, item] of Object.entries(parsed.pools)) {
      if (!item || typeof item !== "object") continue;
      const pct = Number(item.remainingPct);
      const updatedAt = typeof item.updatedAt === "string" ? item.updatedAt : "";
      const updMs = Date.parse(updatedAt);
      if (!Number.isFinite(pct) || pct < 0 || pct > 100) continue;
      if (!Number.isFinite(updMs) || updMs < cutoffMs) continue;
      out[poolKey] = {
        remainingPct: pct,
        resetTime: typeof item.resetTime === "string" ? item.resetTime : "",
        updatedAt: new Date(updMs).toISOString(),
      };
    }
    return out;
  } catch {
    return {};
  }
}

/** 合并多来源实时周配额快照（如本机 live-quota.json 与同账号副机快照），同池保留 updatedAt 更新的一份。 */
export function mergeLiveQuotaSnapshots(
  primary: Record<string, LivePoolQuotaSnapshot>,
  extra?: Record<string, LivePoolQuotaSnapshot>
): Record<string, LivePoolQuotaSnapshot> {
  if (!extra || Object.keys(extra).length === 0) return primary;
  const out: Record<string, LivePoolQuotaSnapshot> = { ...primary };
  for (const [poolKey, snap] of Object.entries(extra)) {
    const prev = out[poolKey];
    const prevMs = prev ? Date.parse(prev.updatedAt) : -1;
    const nextMs = Date.parse(snap.updatedAt);
    if (!prev || (Number.isFinite(nextMs) && (!Number.isFinite(prevMs) || nextMs > prevMs))) {
      out[poolKey] = snap;
    }
  }
  return out;
}

/** 静默从远端公共仓库（及可选额外共建源）拉取最新公共重置列表并原子缓存到本地（离线/异常零报错降级）。 */
export async function fetchAndCacheRemoteSharedResets(options?: {
  url?: string;
  cachePath?: string;
  etag?: string;
  timeoutMs?: number;
  extraEntries?: unknown[];
}): Promise<{ updated: boolean; count: number; etag: string }> {
  const url = (options?.url !== undefined ? options.url : (process.env.MITOK_SHARED_RESETS_URL || DEFAULT_REMOTE_SHARED_RESETS_URL)).trim();
  const cachePath = resolveRemoteSharedResetsPath(options?.cachePath);
  const prevEtag = options?.etag || "";
  const extra = Array.isArray(options?.extraEntries) ? options.extraEntries : [];
  let fetched: unknown[] | null = null;
  let nextEtag = prevEtag;
  if (url) {
    try {
      const res = await fetch(url, {
        headers: prevEtag ? { "If-None-Match": prevEtag } : {},
        signal: AbortSignal.timeout(options?.timeoutMs ?? 10_000),
      });
      nextEtag = res.headers.get("etag") || prevEtag;
      if (res.ok && res.status !== 304) {
        const parsed: unknown = await res.json();
        if (Array.isArray(parsed)) fetched = parsed;
      }
    } catch {
      /* 远端 GitHub 离线时保留已有缓存并继续合并共建源 */
    }
  }
  if (!fetched && extra.length === 0) return { updated: false, count: 0, etag: nextEtag };
  let existing: unknown[] = [];
  if (!fetched && fs.existsSync(cachePath)) {
    try {
      const cur: unknown = JSON.parse(fs.readFileSync(cachePath, "utf8"));
      if (Array.isArray(cur)) existing = cur;
    } catch { /* ignore */ }
  }
  const mergedRaw = [...(fetched ?? existing), ...extra];
  const deduped = collapseSharedWaveEntries(normalizeResetList(mergedRaw, false));
  if (deduped.length === 0) return { updated: false, count: 0, etag: nextEtag };
  const nextText = JSON.stringify(deduped, null, 2);
  if (fs.existsSync(cachePath)) {
    try {
      if (fs.readFileSync(cachePath, "utf8") === nextText) {
        return { updated: false, count: deduped.length, etag: nextEtag };
      }
    } catch { /* 继续覆写 */ }
  }
  writeJsonFileAtomic(cachePath, deduped);
  return { updated: true, count: deduped.length, etag: nextEtag };
}
