/**
 * Input: 与同目录 modelPools.mjs 运行时实现严格对齐的 TypeScript 类型签名。
 * Output: 导出 ModelPoolKind、CLAUDE_TOKENS、GEMINI_TOKENS、resolveModelPool、isClaudeModel、isGeminiModel、matchesModelQuery、isClaudeOnlyUsage 与 pickPrimaryPoolQuota 类型声明。
 * Pos: 供 src/lib/models.ts 与 server/ 在 strict TS 下零复制直接引用 modelPools.mjs 的类型桥接文件（deploy/remote-board/modelPools.d.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */

export type ModelPoolKind = "claude" | "gemini" | "other";

export declare const CLAUDE_TOKENS: readonly string[];
export declare const GEMINI_TOKENS: readonly string[];

export declare function resolveModelPool(text: string): ModelPoolKind;
export declare function isClaudeModel(name: string, id?: string): boolean;
export declare function isGeminiModel(name: string, id?: string): boolean;
export declare function matchesModelQuery(modelName: string, modelId: string, query: string): boolean;
export declare function isClaudeOnlyUsage(byModel?: ReadonlyArray<{ modelName?: string; modelId?: string; estimatedCostUsd?: number }>): boolean;
export declare function pickPrimaryPoolQuota<T extends { remainingPct?: number }>(
  byPool: Record<string, T | undefined> | null | undefined,
  claudeOnly?: boolean
): { poolKey: string; item: T } | null;
