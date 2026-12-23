/**
 * Input: node:crypto、node:fs、node:os、node:path、../src/types/telemetry 的 DataSourceKind 类型，./piScanner 的 Pi/omp 会话探测 API 与 ./opencodeScanner 的 OpenCode 只读探测 API。
 * Output: 导出 discoverLocalDataSources() 与 discoverDisabledLocalDataDirs()，自动发现本机原生 Antigravity（含 antigravity-cli）、T3 Code 多账号数据目录与第三方 Google AI Ultra 独立月度池目录（Pi ~/.pi/agent/sessions、omp ~/.omp/agent/sessions、OpenCode ~/.local/share/opencode/opencode.db），按同 Google 账号无侵入自动归并并绑定官方 live-quota.json（所有第三方 Ultra 源以 kind="pi" 严格隔离，绝不按邮箱归并、绝不绑定 live-quota.json），同时支持扫描已停用 T3 历史目录以保留成就累计。
 * Pos: 本地多数据源发现与同账号归并层（零硬编码个人路径、零凭证读取，自动兼容原生 ~/.gemini、T3 Code 多实例与 Pi/omp/OpenCode Google AI Ultra 月度池）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DataSourceKind } from "../src/types/telemetry";
import {
  OMP_GOOGLE_AI_ULTRA_LABEL,
  OMP_GOOGLE_AI_ULTRA_SOURCE_ID,
  PI_GOOGLE_AI_ULTRA_LABEL,
  PI_GOOGLE_AI_ULTRA_SOURCE_ID,
  hasPiGoogleAiUltraSessions,
  resolveDefaultOmpSessionsDir,
  resolveDefaultPiSessionsDir,
} from "./piScanner";
import {
  formatNativeSplitLabel,
  mirrorRootLiveQuotaToSplitAccountIfNewer,
  nativeAccountSourceId,
  nativeAccountStateDir,
  readAppStorageAccountInfo,
  resolveAntigravityAppStoragePath,
  syncNativeAccountTimeline,
  type NativeAccountSwitch,
} from "./nativeAccountTimeline";
import {
  OPENCODE_GOOGLE_AI_PLAN_LABEL,
  OPENCODE_GOOGLE_AI_PLAN_SOURCE_ID,
  hasOpenCodeGoogleAiPlanSessions,
  resolveDefaultOpenCodeDbPath,
} from "./opencodeScanner";

/** 发现到的单个本地 AntiGravity 数据源描述符 */
export interface DiscoveredDataSource {
  id: string; // 唯一源 ID（native / t3:<instance> / custom）
  label: string; // 界面可读名称
  kind: DataSourceKind; // 数据源分类
  dataDir: string; // AntiGravity 主数据目录绝对路径
  profileDir?: string; // T3 Code 实例隔离根目录（GEMINI_HOME，包含 antigravity-acp 与 antigravity-cli）
  extraDataDirs?: string[]; // 按同 Google 账号自动归并进来的额外本地数据目录（如原生 App / CLI）
  stateDir?: string; // 该数据源独立状态目录（用于隔离周校准与重置记录）
  legacyStateDir?: string; // 升级前旧 slug 唯一对应的遗留状态目录（仅无碰撞时提供，供非破坏继承）
  liveQuotaPath?: string; // 明确绑定的官方 live-quota.json 路径（仅绑给与 agy 钥匙串同账号的源，绝不串号）
  accountEmail?: string; // 本机归并与本地看板展示用的小写账号邮箱（推送远端镜像与跨机账本前自动剥离）
  mergedKinds?: DataSourceKind[]; // 归并包含的客户端类型列表（如 ["t3", "native"]）
  nativeSliceEmail?: string; // 原生多账号切号分账模式下该源对应的切片归属邮箱
  nativeExtraDirs?: string[]; // 唯一匹配 T3 账号时附带的原生目录（按 nativeSliceEmail 切片合并，不混入 T3 原目录）
  nativeTimelineSwitches?: NativeAccountSwitch[]; // 原生切号时间线快照（供共享扫描器按步切分）
}

/** 自动发现可选覆盖参数（主要供单元测试隔离宿主机路径） */
export interface DiscoverSourcesOptions {
  customDataDir?: string; // 显式指定单目录或 path.delimiter 分隔多目录
  homeDir?: string; // 覆盖 os.homedir()
  t3UserdataDir?: string; // 覆盖 ~/.t3/userdata
  stateRootDir?: string; // 覆盖 ~/.hamiji-sta
  piSessionsDir?: string; // 覆盖 ~/.pi/agent/sessions（Pi Google AI Ultra 会话账本根目录，供单测隔离宿主机路径）
  ompSessionsDir?: string; // 覆盖 ~/.omp/agent/sessions（omp Google AI Ultra 会话账本根目录，供单测隔离宿主机路径）
  opencodeDbPath?: string; // 覆盖 ~/.local/share/opencode/opencode.db（OpenCode SQLite 路径，供单测隔离宿主机路径）
  appStoragePath?: string; // 覆盖 Antigravity 桌面端 app_storage.json（供单测隔离宿主机路径）
}

const LOG_FAST_READ_BYTES = 16 * 1024; // 实测 applyAuthResult 位于前 10KB，优先读 16KB 减少一半 I/O，未命中再补读至 32KB
const LOG_HEAD_READ_BYTES = 32 * 1024;
const AUTH_EMAIL_RE = /applyAuthResult:\s*email=([^\s,]+@[^\s,]+)/i;
const SIMPLE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * 职责：将任意源 ID 清洗为安全的文件系统目录名，防止路径穿越或非法字符。
 * 参数：rawId — 原始数据源 ID。
 * 返回值：仅含字母、数字、下划线与连字符的安全目录名。
 */
export function sanitizeSourceSlug(rawId: string): string {
  const cleaned = rawId.replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
  return cleaned || "source";
}

/** 归一化合法邮箱字符串 */
function normalizeEmail(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.trim().toLowerCase();
  return SIMPLE_EMAIL_RE.test(cleaned) ? cleaned : undefined;
}

/** 仅读取单个普通 .log 文件头部（优先 16KB，未命中补读至 32KB）并提取启动认证邮箱与文件隔离标记（绝不碰凭证文件） */
function readLogAuthHint(filePath: string): { email: string; isolatedFileStorage: boolean } | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(LOG_HEAD_READ_BYTES);
    let totalRead = fs.readSync(fd, buf, 0, LOG_FAST_READ_BYTES, 0);
    if (totalRead <= 0) return undefined;
    let text = buf.subarray(0, totalRead).toString("utf8");
    let m = text.match(AUTH_EMAIL_RE);
    if (!m && totalRead === LOG_FAST_READ_BYTES) {
      const more = fs.readSync(fd, buf, totalRead, LOG_HEAD_READ_BYTES - totalRead, totalRead);
      if (more > 0) {
        totalRead += more;
        text = buf.subarray(0, totalRead).toString("utf8");
        m = text.match(AUTH_EMAIL_RE);
      }
    }
    const email = m ? normalizeEmail(m[1]) : undefined;
    if (!email) return undefined;
    return { email, isolatedFileStorage: text.includes("Using file-based token storage") };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* 忽略关闭异常 */
      }
    }
  }
}

/**
 * 职责：从候选数据目录的普通启动日志（cli.log / log/*.log）只读推断当前归属 Google 账号邮箱。
 * 思路：按时间倒序扫描最新最多 50 份日志，优先采纳最新一份启用文件隔离存储的登录邮箱（既免疫 agy 1.5.16~1.5.18 钥匙串回退串号，又在换号后立即生效）；无隔离标记时回退最新非隔离日志。
 * 参数：dirs — 按优先级排列的数据目录列表。
 * 返回值：规范化小写邮箱，无法推断时返回 undefined。
 */
export function detectAccountEmailFromLogs(dirs: string[]): string | undefined {
  for (const dir of dirs) {
    if (!dir || !fs.existsSync(dir)) continue;
    const directCliLog = path.join(dir, "cli.log");
    if (fs.existsSync(directCliLog)) {
      const hit = readLogAuthHint(directCliLog);
      if (hit) return hit.email;
    }
    const logDir = path.join(dir, "log");
    if (!fs.existsSync(logDir)) continue;
    try {
      const files = fs
        .readdirSync(logDir)
        .filter((name) => name.endsWith(".log"))
        .sort((a, b) => b.localeCompare(a))
        .slice(0, 50);
      let latestFallbackEmail: string | undefined;
      for (const file of files) {
        const hit = readLogAuthHint(path.join(logDir, file));
        if (!hit) continue;
        if (hit.isolatedFileStorage) return hit.email;
        if (!latestFallbackEmail) latestFallbackEmail = hit.email;
      }
      if (latestFallbackEmail) return latestFallbackEmail;
    } catch {
      /* 忽略无权限日志目录 */
    }
  }
  return undefined;
}

/** 从 live-quota.json 读取由 agy 官方 statusLine 写入的登录邮箱 */
function readLiveQuotaAccountEmail(liveQuotaPath: string): string | undefined {
  if (!liveQuotaPath || !fs.existsSync(liveQuotaPath)) return undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(liveQuotaPath, "utf8")) as { accountEmail?: unknown };
    return normalizeEmail(parsed?.accountEmail);
  } catch {
    return undefined;
  }
}

/** 将额外目录与端类型合并进目标主数据源，自动去重 */
function mergeIntoSource(
  target: DiscoveredDataSource,
  dirs: string[],
  kind: DataSourceKind
): void {
  const existingDirs = new Set([target.dataDir, ...(target.extraDataDirs ?? [])]);
  const extras = [...(target.extraDataDirs ?? [])];
  for (const d of dirs) {
    if (d && !existingDirs.has(d)) {
      existingDirs.add(d);
      extras.push(d);
    }
  }
  if (extras.length > 0) target.extraDataDirs = extras;
  const kinds = new Set<DataSourceKind>(target.mergedKinds ?? [target.kind]);
  kinds.add(kind);
  if (kinds.size > 1) target.mergedKinds = [...kinds];
}

/**
 * 职责：检测指定数据目录是否包含任意可读的 AntiGravity 会话产物。
 * 参数：dir — 候选数据根目录。
 * 返回值：存在至少一个 SQLite 会话库、摘要库或 transcript.jsonl 时返回 true。
 */
function hasTelemetryArtifacts(dir: string): boolean {
  if (!fs.existsSync(dir)) return false;
  if (fs.existsSync(path.join(dir, "conversation_summaries.db"))) return true;
  const convDir = path.join(dir, "conversations");
  if (fs.existsSync(convDir)) {
    try {
      if (fs.readdirSync(convDir).some((n) => n.endsWith(".db"))) return true;
    } catch {
      /* 忽略无权限目录 */
    }
  }
  const brainDir = path.join(dir, "brain");
  if (fs.existsSync(brainDir)) {
    try {
      for (const ent of fs.readdirSync(brainDir, { withFileTypes: true })) {
        if (
          ent.isDirectory() &&
          fs.existsSync(path.join(brainDir, ent.name, ".system_generated", "logs", "transcript.jsonl"))
        ) {
          return true;
        }
      }
    } catch {
      /* 忽略无权限目录 */
    }
  }
  return false;
}

/**
 * 职责：读取 T3 Code 的 settings.json，将 antigravity 实例名哈希映射到展示名称。
 * 思路：T3 Code 按 sha256(providerInstanceKey) 切分 providers/antigravity/<hash>/antigravity-acp，
 *      因此对所有 driver === "antigravity" 的键计算 SHA-256 即可精准回填用户在 T3 中配置的显示名。
 * 参数：t3Root — T3 Code userdata 根目录。
 * 返回值：hash -> { instanceKey, label } 映射表。
 */
function readT3ProviderLabels(
  t3Root: string
): Map<string, { instanceKey: string; label: string; enabled: boolean }> {
  const map = new Map<string, { instanceKey: string; label: string; enabled: boolean }>();
  const settingsPath = path.join(t3Root, "settings.json");
  if (!fs.existsSync(settingsPath)) return map;
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as {
      providerInstances?: Record<string, { driver?: string; displayName?: string; enabled?: boolean }>;
    };
    const instances = parsed?.providerInstances;
    if (!instances || typeof instances !== "object") return map;
    for (const [key, cfg] of Object.entries(instances)) {
      if (!cfg || cfg.driver !== "antigravity") continue;
      const hash = crypto.createHash("sha256").update(key).digest("hex");
      const label = typeof cfg.displayName === "string" && cfg.displayName.trim()
        ? cfg.displayName.trim()
        : key;
      map.set(hash, { instanceKey: key, label, enabled: cfg.enabled !== false });
    }
  } catch {
    /* settings.json 缺失或格式变动时静默回退为短哈希标签 */
  }
  return map;
}

/**
 * 职责：按优先级发现本机全部 AntiGravity 遥测数据目录，并自动将同一 Google 账号的 T3 与原生目录归并为统一账号视图。
 * 参数：options — 可选自定义目录与测试覆盖路径。
 * 返回值：至少包含 1 个元素的 DiscoveredDataSource 数组。
 */
export function discoverLocalDataSources(
  options: DiscoverSourcesOptions = {}
): DiscoveredDataSource[] {
  const homeDir = options.homeDir ?? os.homedir();
  const stateRoot =
    options.stateRootDir ||
    process.env.AGY_STATE_DIR?.trim() ||
    path.join(homeDir, ".hamiji-sta");
  const rootLiveQuotaPath = options.stateRootDir
    ? path.join(stateRoot, "live-quota.json")
    : process.env.AGY_LIVE_QUOTA_FILE?.trim() || path.join(stateRoot, "live-quota.json");

  // 0. 显式传入 customDataDir 或环境变量 AGY_DATA_DIR 时严格按指定路径运行（支持 path.delimiter 多路径）
  const explicitRaw = (options.customDataDir ?? process.env.AGY_DATA_DIR ?? "").trim();
  if (explicitRaw) {
    const parts = explicitRaw
      .split(path.delimiter)
      .map((p) => p.trim())
      .filter(Boolean);
    const uniqueParts = [...new Set(parts)];
    if (uniqueParts.length === 1) {
      const dir = uniqueParts[0];
      return [
        {
          id: "custom",
          label: path.basename(dir) || "自定义目录",
          kind: "custom",
          dataDir: dir,
        },
      ];
    }
    return uniqueParts.map((dir, idx) => {
      const id = `custom:${idx + 1}`;
      const base = path.basename(dir);
      const parent = path.basename(path.dirname(dir));
      const label = base === "antigravity-acp" && parent ? `源 ${idx + 1} (${parent.slice(0, 8)})` : base || `源 ${idx + 1}`;
      return {
        id,
        label,
        kind: "custom" as const,
        dataDir: dir,
        stateDir: path.join(stateRoot, "sources", sanitizeSourceSlug(id)),
      };
    });
  }

  // 解析 Pi / omp / OpenCode Google AI Ultra 独立月度池路径（仅探测非零 Ultra 用量，绝不读取凭证文件/表）
  const piSessionsDir =
    options.piSessionsDir?.trim() ||
    (options.homeDir
      ? path.join(options.homeDir, ".pi", "agent", "sessions")
      : process.env.PI_SESSIONS_DIR?.trim() || resolveDefaultPiSessionsDir(homeDir));
  const ompSessionsDir =
    options.ompSessionsDir?.trim() ||
    (options.homeDir
      ? path.join(options.homeDir, ".omp", "agent", "sessions")
      : process.env.OMP_SESSIONS_DIR?.trim() || resolveDefaultOmpSessionsDir(homeDir));
  const opencodeDbPath =
    options.opencodeDbPath?.trim() ||
    (options.homeDir
      ? resolveDefaultOpenCodeDbPath(options.homeDir)
      : process.env.OPENCODE_DB_PATH?.trim() || resolveDefaultOpenCodeDbPath());
  const hasPiSource = hasPiGoogleAiUltraSessions(piSessionsDir);
  const hasOmpSource = hasPiGoogleAiUltraSessions(ompSessionsDir);
  const hasOpenCodeSource = hasOpenCodeGoogleAiPlanSessions(opencodeDbPath);
  const hasThirdPartyUltraSource = hasPiSource || hasOmpSource || hasOpenCodeSource;

  // 1. 扫描 T3 Code 多账号隔离目录（用户显式配置的各 T3 实例互不合并，保留独立身份与历史记录）
  const t3Root =
    options.t3UserdataDir ||
    process.env.T3_USERDATA_DIR?.trim() ||
    path.join(homeDir, ".t3", "userdata");
  const t3ProvidersDir = path.join(t3Root, "providers", "antigravity");
  const labelMap = readT3ProviderLabels(t3Root);
  const results: DiscoveredDataSource[] = [];

  if (fs.existsSync(t3ProvidersDir)) {
    try {
      const entries = fs
        .readdirSync(t3ProvidersDir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .sort((a, b) => a.name.localeCompare(b.name));
      const candidates: Array<{
        entName: string;
        id: string;
        label: string;
        acpDir: string;
        profileDir: string;
        accountEmail?: string;
        rawSlug: string;
        lowerRawSlug: string;
      }> = [];
      const rawSlugCounts = new Map<string, number>();
      for (const ent of entries) {
        const acpDir = path.join(t3ProvidersDir, ent.name, "antigravity-acp");
        if (!fs.existsSync(acpDir) || !fs.statSync(acpDir).isDirectory()) continue;
        const meta = labelMap.get(ent.name);
        if (meta && !meta.enabled) continue;
        const instanceKey = meta?.instanceKey || ent.name.slice(0, 8);
        const id = `t3:${instanceKey}`;
        const label = meta?.label || `T3 (${ent.name.slice(0, 8)})`;
        const profileDir = path.join(t3ProvidersDir, ent.name);
        const rawSlug = sanitizeSourceSlug(id);
        const lowerRawSlug = rawSlug.toLowerCase();
        rawSlugCounts.set(lowerRawSlug, (rawSlugCounts.get(lowerRawSlug) ?? 0) + 1);
        candidates.push({
          entName: ent.name,
          id,
          label,
          acpDir,
          profileDir,
          rawSlug,
          lowerRawSlug,
        });
      }
      const warnedAmbiguousLegacy = new Set<string>();
      for (const c of candidates) {
        const count = rawSlugCounts.get(c.lowerRawSlug) ?? 0;
        const needsSuffix = count > 1 || c.rawSlug !== c.id.replace(":", "_");
        const finalSlug = needsSuffix ? `${c.rawSlug}_${c.entName.slice(0, 8)}` : c.rawSlug;
        const legacyDir = path.join(stateRoot, "sources", c.rawSlug);
        let legacyStateDir: string | undefined;
        if (needsSuffix && count === 1) {
          legacyStateDir = legacyDir;
        } else if (count > 1 && !warnedAmbiguousLegacy.has(c.lowerRawSlug)) {
          const hasLegacyFiles = ["resets.json", "calibrations.json", "live-quota.json"].some((f) =>
            fs.existsSync(path.join(legacyDir, f))
          );
          if (hasLegacyFiles) {
            warnedAmbiguousLegacy.add(c.lowerRawSlug);
            console.warn(
              `[sources] 多个 T3 实例共享旧状态目录 ${legacyDir}，为避免串号已保留原文件不自动迁移`
            );
          }
        }
        const stateDir = path.join(stateRoot, "sources", finalSlug);
        const accountEmail =
          detectAccountEmailFromLogs([c.acpDir, path.join(c.profileDir, "antigravity-cli")]) ??
          readLiveQuotaAccountEmail(path.join(stateDir, "live-quota.json")) ??
          (legacyStateDir ? readLiveQuotaAccountEmail(path.join(legacyStateDir, "live-quota.json")) : undefined);
        results.push({
          id: c.id,
          label: c.label,
          kind: "t3",
          dataDir: c.acpDir,
          profileDir: c.profileDir,
          stateDir,
          ...(legacyStateDir ? { legacyStateDir } : {}),
          ...(accountEmail ? { accountEmail } : {}),
        });
      }
    } catch {
      /* 无权限或目录不可读时静默跳过 */
    }
  }

  // 2. 扫描原生 ~/.gemini/antigravity 与 ~/.gemini/antigravity-cli，检测多账号切号并按邮箱拆源或唯一合并进 T3
  const nativeAppDir = path.join(homeDir, ".gemini", "antigravity");
  const nativeCliDir = path.join(homeDir, ".gemini", "antigravity-cli");
  const liveQuotaEmail =
    readLiveQuotaAccountEmail(rootLiveQuotaPath) ?? detectAccountEmailFromLogs([nativeCliDir]);
  const appStorageEmail = readAppStorageAccountInfo(
    resolveAntigravityAppStoragePath(options.homeDir, options.appStoragePath)
  )?.email;
  const nativeEmail =
    detectAccountEmailFromLogs([nativeCliDir, nativeAppDir]) ?? liveQuotaEmail ?? appStorageEmail;

  const nativeDirs: string[] = [];
  if ((results.length === 0 && !hasThirdPartyUltraSource) || hasTelemetryArtifacts(nativeAppDir)) {
    nativeDirs.push(nativeAppDir);
  }
  if (hasTelemetryArtifacts(nativeCliDir)) {
    nativeDirs.push(nativeCliDir);
  }

  if (nativeDirs.length > 0) {
    const nativeTimeline = syncNativeAccountTimeline({
      stateRoot,
      homeDir,
      cliLogDir: path.join(nativeCliDir, "log"),
      appStoragePath: options.appStoragePath,
      rootLiveQuotaPath,
    });
    if (nativeTimeline.distinctEmails.length >= 2) {
      for (const email of nativeTimeline.distinctEmails) {
        mirrorRootLiveQuotaToSplitAccountIfNewer(rootLiveQuotaPath, stateRoot, email);
        const matchedT3List = results.filter((r) => r.kind === "t3" && r.accountEmail === email);
        if (matchedT3List.length === 1) {
          const target = matchedT3List[0];
          target.nativeExtraDirs = nativeDirs;
          target.nativeSliceEmail = email;
          target.nativeTimelineSwitches = nativeTimeline.timeline.switches;
          const kinds = new Set<DataSourceKind>(target.mergedKinds ?? [target.kind]);
          kinds.add("native");
          if (kinds.size > 1) target.mergedKinds = [...kinds];
        } else {
          const stateDir = nativeAccountStateDir(stateRoot, email);
          const legacyStateDir =
            nativeTimeline.timeline.legacyStateOwnerEmail === email ? stateRoot : undefined;
          results.push({
            id: nativeAccountSourceId(email),
            label: formatNativeSplitLabel(email, nativeTimeline.distinctEmails),
            kind: "native",
            dataDir: nativeDirs[0],
            ...(nativeDirs.length > 1 ? { extraDataDirs: nativeDirs.slice(1) } : {}),
            stateDir,
            ...(legacyStateDir ? { legacyStateDir } : {}),
            liveQuotaPath: path.join(stateDir, "live-quota.json"),
            accountEmail: email,
            nativeSliceEmail: email,
            nativeTimelineSwitches: nativeTimeline.timeline.switches,
          });
        }
      }
    } else {
      const matchedT3List = nativeEmail
        ? results.filter((r) => r.kind === "t3" && r.accountEmail === nativeEmail)
        : [];
      if (matchedT3List.length === 1) {
        mergeIntoSource(matchedT3List[0], nativeDirs, "native");
      } else {
        results.push({
          id: "native",
          label: "原生 Antigravity",
          kind: "native",
          dataDir: nativeDirs[0],
          ...(nativeDirs.length > 1 ? { extraDataDirs: nativeDirs.slice(1) } : {}),
          ...(options.stateRootDir ? { stateDir: stateRoot } : {}),
          ...(nativeEmail ? { accountEmail: nativeEmail } : {}),
        });
      }
    }
  }

  // 3. 精准绑定官方 agy live-quota.json：仅在唯一匹配到归属账号且未绑定分账快照时绑定，多实例歧义或异号绝不串号
  if (liveQuotaEmail) {
    const owners = results.filter((r) => r.kind !== "pi" && r.accountEmail === liveQuotaEmail);
    if (owners.length === 1 && !owners[0].liveQuotaPath) {
      owners[0].liveQuotaPath = rootLiveQuotaPath;
    }
  } else {
    const nativeOnly = results.find((r) => r.kind === "native");
    if (nativeOnly && !nativeOnly.liveQuotaPath) {
      nativeOnly.liveQuotaPath = rootLiveQuotaPath;
    }
  }

  // 4. 第三方 Google AI Ultra 独立月度池源（Pi / omp / OpenCode）：严格拆源隔离，绝不按邮箱归并到 t3 / native，绝不绑定 live-quota.json / stateDir / profileDir
  if (hasPiSource) {
    results.push({
      id: PI_GOOGLE_AI_ULTRA_SOURCE_ID,
      label: PI_GOOGLE_AI_ULTRA_LABEL,
      kind: "pi",
      dataDir: piSessionsDir,
    });
  }
  if (hasOmpSource) {
    results.push({
      id: OMP_GOOGLE_AI_ULTRA_SOURCE_ID,
      label: OMP_GOOGLE_AI_ULTRA_LABEL,
      kind: "pi",
      dataDir: ompSessionsDir,
    });
  }
  if (hasOpenCodeSource) {
    results.push({
      id: OPENCODE_GOOGLE_AI_PLAN_SOURCE_ID,
      label: OPENCODE_GOOGLE_AI_PLAN_LABEL,
      kind: "pi",
      dataDir: opencodeDbPath,
    });
  }

  return results;
}

/**
 * 职责：发现本机 T3 Code 中已禁用（enabled: false）且含历史遥测产物的数据目录，仅用于全机成就头像累计，不进入活跃数据源列表。
 * 参数：options — 可选自定义目录与测试覆盖路径。
 * 返回值：已停用 T3 实例的 antigravity-acp 目录绝对路径列表。
 */
export function discoverDisabledLocalDataDirs(options: DiscoverSourcesOptions = {}): string[] {
  const explicitRaw = (options.customDataDir ?? process.env.AGY_DATA_DIR ?? "").trim();
  if (explicitRaw) return [];
  const homeDir = options.homeDir ?? os.homedir();
  const t3Root =
    options.t3UserdataDir ||
    process.env.T3_USERDATA_DIR?.trim() ||
    path.join(homeDir, ".t3", "userdata");
  const t3ProvidersDir = path.join(t3Root, "providers", "antigravity");
  if (!fs.existsSync(t3ProvidersDir)) return [];
  const labelMap = readT3ProviderLabels(t3Root);
  const dirs: string[] = [];
  try {
    const entries = fs
      .readdirSync(t3ProvidersDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const meta = labelMap.get(ent.name);
      if (!meta || meta.enabled) continue;
      const acpDir = path.join(t3ProvidersDir, ent.name, "antigravity-acp");
      if (fs.existsSync(acpDir) && fs.statSync(acpDir).isDirectory() && hasTelemetryArtifacts(acpDir)) {
        dirs.push(acpDir);
      }
    }
  } catch {
    /* 无权限或目录不可读时静默跳过 */
  }
  return dirs;
}
