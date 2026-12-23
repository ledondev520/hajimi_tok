/**
 * Input: 本地 ~/.config/mitok/family-budget.json（由 peer-push 或本地单人预算控制器原子写入）与 ~/.hamiji-sta/family-hook-state.json 提醒冷却记录。
 * Output: 导出 writeFamilyBudgetSnapshot、readFamilyBudgetSnapshot 与 evaluateFamilyBudgetReminder，供 PreInvocation Hook 按周期每级别最多提醒一次（免疫 resetTime 抖动）。
 * Pos: 本地 Antigravity 家庭拼车与个人预算分级软提醒护栏模块（scripts/family-budget-hook.mjs）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_FAMILY_BUDGET_PATH = path.join(os.homedir(), ".config", "mitok", "family-budget.json");
export const DEFAULT_FAMILY_HOOK_STATE_PATH = path.join(os.homedir(), ".hamiji-sta", "family-hook-state.json");
export const FAMILY_BUDGET_MARKER = "[MITOK_FAMILY_BUDGET]";

const BUDGET_STALE_MS = 12 * 3600_000; // 超过 12 小时未同步视为陈旧，静默放行避免误报
const SEVEN_DAYS_MS = 7 * 86_400_000; // 无 resetTime 或跨周期判定的 7 天周期窗
const RESET_JITTER_MS = 12 * 3600_000; // 容忍 resetTime 秒级/时区格式微抖动，避免同周期重复触发

function writeJsonAtomic(filePath, data, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode });
  fs.renameSync(tmp, filePath);
}

/** 原子落盘成员/个人最新预算状态，供 PreInvocation Hook 与本地看板只读消费 */
export function writeFamilyBudgetSnapshot(snapshot, budgetPath = DEFAULT_FAMILY_BUDGET_PATH) {
  if (!snapshot || typeof snapshot !== "object") return false;
  writeJsonAtomic(budgetPath, snapshot, 0o600);
  return true;
}

/** 只读加载最新且未过期的家庭车预算快照（文件缺失、损坏或超 12h 均返回 null） */
export function readFamilyBudgetSnapshot(budgetPath = DEFAULT_FAMILY_BUDGET_PATH, nowMs = Date.now()) {
  try {
    if (!budgetPath || !fs.existsSync(budgetPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(budgetPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || !parsed.updatedAt) return null;
    const updMs = Date.parse(parsed.updatedAt);
    if (!Number.isFinite(updMs) || nowMs - updMs > BUDGET_STALE_MS || updMs - nowMs > 3600_000) return null;
    return parsed;
  } catch {
    return null;
  }
}

function readHookState(statePath) {
  try {
    if (!statePath || !fs.existsSync(statePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function formatResetHint(resetInHours) {
  if (!Number.isFinite(Number(resetInHours)) || Number(resetInHours) <= 0) return "";
  const h = Number(resetInHours);
  if (h >= 24) return `，距重置约 ${(h / 24).toFixed(1).replace(/\.0$/, "")} 天`;
  return `，距重置约 ${Math.max(1, Math.round(h))} 小时`;
}

/**
 * 职责：根据本地缓存的家庭车预算状态决定是否返回一条非阻断软提醒 systemMessage。
 * 规则：1) 重置前余量宽限期或正常态静默放行；2) warn / over / paused 每周期每级别各最多提醒 1 次，并容忍 resetTime 秒级/时区微抖动。
 */
export function evaluateFamilyBudgetReminder(options = {}) {
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const budgetPath = options.budgetPath || process.env.MITOK_FAMILY_BUDGET_FILE || DEFAULT_FAMILY_BUDGET_PATH;
  const statePath = options.statePath || process.env.MITOK_FAMILY_HOOK_STATE_FILE || DEFAULT_FAMILY_HOOK_STATE_PATH;

  const snap = readFamilyBudgetSnapshot(budgetPath, nowMs);
  if (!snap || snap.graceActive || snap.status === "ok" || snap.status === "grace") return null;

  const level = snap.ownerAction === "pause" || snap.status === "paused"
    ? "paused"
    : snap.status === "over"
      ? "over"
      : snap.status === "warn"
        ? "warn"
        : "";
  if (!level) return null;

  const resetMs = Date.parse(snap.resetTime || "");
  const validResetMs = Number.isFinite(resetMs) && resetMs > 0 ? resetMs : 0;
  const stateKey = `${snap.memberId || "self"}|${level}`;
  const legacyKey = `${snap.memberId || "self"}|${String(snap.resetTime || snap.updatedAt.slice(0, 10))}|${level}`;
  const state = readHookState(statePath);
  const rawPrev = state[stateKey] ?? state[legacyKey];
  const prevAt = typeof rawPrev === "number" ? rawPrev : Number(rawPrev?.at || 0);
  const prevResetMs = typeof rawPrev === "object" && rawPrev ? Number(rawPrev.resetMs || 0) : 0;

  if (prevAt > 0) {
    const sameCycle =
      validResetMs > 0
        ? (prevResetMs > 0 && Math.abs(validResetMs - prevResetMs) < RESET_JITTER_MS) ||
          prevAt >= validResetMs - SEVEN_DAYS_MS
        : nowMs - prevAt < SEVEN_DAYS_MS;
    if (sameCycle) return null;
  }

  const nextState = { ...state, [stateKey]: { at: nowMs, ...(validResetMs > 0 ? { resetMs: validResetMs } : {}) } };
  // 清理超过 14 天的陈旧去重键，保持文件极小
  for (const [k, v] of Object.entries(nextState)) {
    const ts = typeof v === "number" ? v : Number(v?.at || 0);
    if (nowMs - ts > 14 * 86_400_000) delete nextState[k];
  }
  try {
    writeJsonAtomic(statePath, nextState, 0o600);
  } catch {
    /* 写去重状态失败不阻断对话 */
  }

  const poolName = String(snap.poolName || "家庭拼车").trim();
  const memberLabel = String(snap.memberLabel || "当前成员").trim();
  const usedPool = Number.isFinite(Number(snap.usedPoolPct)) ? `${snap.usedPoolPct}%` : `占已报 ${snap.shareOfReportedPct ?? 0}%`;
  const sharePart = Number.isFinite(Number(snap.fairSharePct)) ? ` / 个人份额 ${snap.fairSharePct}%` : "";
  const pctPart = Number.isFinite(Number(snap.usedPctOfShare)) ? `（已用 ${snap.usedPctOfShare}%）` : "";
  const poolPart = Number.isFinite(Number(snap.poolRemainingPct)) ? `，总池剩 ${snap.poolRemainingPct}%` : "";
  const resetPart = formatResetHint(snap.resetInHours);

  if (level === "paused") {
    return (
      `${FAMILY_BUDGET_MARKER} 车主已对「${memberLabel}」标记暂停使用（${poolName}：总池已用 ${usedPool}${sharePart}${pctPart}${poolPart}${resetPart}）。` +
      `请正常简短回复当前消息，并在回复末尾原样附上一行醒目提示：\n\n` +
      `> ⛔ **${poolName} · 暂停提醒**：车主已临时标记暂停使用（已用 ${usedPool}${sharePart}${pctPart}${poolPart}${resetPart}），请先与车主确认或等待放行。`
    );
  }
  if (level === "over") {
    return (
      `${FAMILY_BUDGET_MARKER} 「${memberLabel}」已达本周共享份额红线（${poolName}：已用 ${usedPool}${sharePart}${pctPart}${poolPart}${resetPart}，非阻断提醒，勿停工）。` +
      `请正常完成本轮回复，并在最终回复末尾附上一行精简提示：\n\n` +
      `> 🔴 **${poolName} · 已达个人份额**：本周已用 ${usedPool}${sharePart}${pctPart}${poolPart}${resetPart}，建议切轻模型或联系车主临时放宽。`
    );
  }
  return (
    `${FAMILY_BUDGET_MARKER} 「${memberLabel}」本周共享份额已达预警线（${poolName}：已用 ${usedPool}${sharePart}${pctPart}${poolPart}${resetPart}，非阻断提醒，勿停工）。` +
    `请正常完成本轮回复，并在最终回复末尾附上一行精简提示：\n\n` +
    `> 🟡 **${poolName} · 份额预警**：本周已用 ${usedPool}${sharePart}${pctPart}${poolPart}${resetPart}，注意合理分配节奏或使用 \`/compact\` 省额度。`
  );
}
