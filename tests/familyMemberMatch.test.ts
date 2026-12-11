/**
 * Input: vitest 断言工具与 deploy/remote-board/familyCore.mjs 的 resolvePeerMemberId。
 * Output: 验证家庭拼车 peer 归属在短成员 id 是另一成员 id 前缀时，用量归到最长匹配成员，精确 id 与互不嵌套的前缀保持原行为。
 * Pos: 家庭拼车成员 id 前缀归属回归单测（tests/familyMemberMatch.test.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const FAMILY_CORE_URL = pathToFileURL(path.resolve(process.cwd(), "deploy", "remote-board", "familyCore.mjs")).href;

describe("resolvePeerMemberId longest prefix", () => {
  it("attributes a nested member peer to the longest id instead of the shorter prefix", async () => {
    const { resolvePeerMemberId } = await import(FAMILY_CORE_URL);
    const members = [{ id: "m-1" }, { id: "m-1__phone" }, { id: "owner" }];
    expect(resolvePeerMemberId("m-1__phone__laptop", members)).toBe("m-1__phone");
    expect(resolvePeerMemberId("m-1__phone", members)).toBe("m-1__phone");
    expect(resolvePeerMemberId("m-1__desktop", members)).toBe("m-1");
    expect(resolvePeerMemberId("owner__mac", members)).toBe("owner");
    expect(resolvePeerMemberId("stranger__mac", members)).toBeNull();
  });
});
