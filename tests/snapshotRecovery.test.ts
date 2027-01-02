/**
 * Input: vitest、Node HTTP 子进程和内存模拟的 GCS 对象版本。
 * Output: 验证快照上传连续超时的有限条件补写、迟到回执、并发冲突和缓存上限。
 * Pos: tests/snapshotRecovery.test.ts，覆盖远程看板快照写入与内存回归。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

const remote = path.resolve("deploy/remote-board");
const payload = { mode: "delta", baseRevision: "old", nextRevision: "new", viewPatches: {} };
const children: ReturnType<typeof spawn>[] = [];
const folders: string[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const child of children.splice(0)) {
    if (child.exitCode === null && !child.signalCode) {
      const done = once(child, "exit");
      child.kill();
      await done;
    }
  }
  for (const folder of folders.splice(0)) fs.rmSync(folder, { recursive: true, force: true });
});

async function start(scenario: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "snapshot-timeout-"));
  folders.push(dir);
  fs.writeFileSync(path.join(dir, "index.html"), "<html><head></head><body></body></html>");
  const file = path.join(dir, "events");
  const preload = path.join(dir, "mock.mjs");
  fs.writeFileSync(preload, `
import fs from "node:fs";
import zlib from "node:zlib";
import net from "node:net";
const mode = process.env.TEST_MODE;
const events = p => fs.appendFileSync(process.env.TEST_LOG, p + "\\n");
let gen = "9", stored = zlib.gzipSync(JSON.stringify({ revision: "old", summaries: {} }));
let writes = 0, first;
const timeout = () => { throw new DOMException("timed out", "TimeoutError"); };
globalThis.fetch = async (url, init) => {
  if (String(url).includes("metadata.google.internal")) return Response.json({access_token:"fake", expires_in:3600});
  const u = new URL(url);
  if (u.host !== "storage.googleapis.com") throw Error("not mocked");
  if (init.method === "POST") {
    events("write-" + u.searchParams.get("ifGenerationMatch"));
    writes++;
    if (writes === 1) first = Buffer.from(init.body);
    else if (!first.equals(init.body)) throw Error("changed bytes");
    if (mode === "late" || mode === "other" || (mode === "race" && writes === 2)) {
      gen = "10";
      stored = mode === "other" ? zlib.gzipSync(JSON.stringify({revision:"other", summaries:{}})) : first;
    }
    if (mode === "race" && writes === 2) return new Response(null,{status:412});
    if (writes === 1 || (mode === "twice" && writes === 2) || mode === "persistent") timeout();
    gen = "10"; stored = init.body;
    return Response.json({generation:gen});
  }
  if (!u.pathname.endsWith("snapshot-full.json.gz")) return new Response(null,{status:404});
  if (writes) {
    events("read-" + u.searchParams.get("ifGenerationNotMatch"));
    if (mode === "blind") timeout();
    if (u.searchParams.get("ifGenerationNotMatch") === gen) return new Response(null,{status:304});
  }
  return new Response(stored,{headers:{"x-goog-generation":gen}});
};
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function(...args) {
  this.once("listening", () => process.send(this.address().port));
  return listen.apply(this, args);
};
`);
  const child = spawn(process.execPath, ["--import", pathToFileURL(preload).href, path.join(remote,"server.mjs")], {
    env: { ...process.env, HOST: "127.0.0.1", PORT: "0", TEST_LOG: file, TEST_MODE: scenario,
      GCS_BUCKET: "test", GCS_OBJECT: "snapshot-full.json.gz", K_SERVICE: "test",
      PUSH_TOKEN: "test", VIEW_PASSWORD: "test", DIST_DIR: dir },
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  children.push(child);
  const [port] = await Promise.race([once(child, "message"), once(child, "exit").then(() => { throw Error("server exited before listening"); })]);
  const base = "http://127.0.0.1:" + port;
  const revision = async () => (await (await fetch(base + "/api/healthz")).json() as {revision:string}).revision;
  expect(await revision()).toBe("old");
  const res = await fetch(base + "/api/push", {
    method: "POST", headers: { "X-Push-Token":"test", "Content-Type":"application/json" }, body: JSON.stringify(payload),
  });
  return { status:res.status, revision:await revision(), events:fs.readFileSync(file,"utf8").trim().split("\n") };
}

describe("Cloud snapshot timeout", () => {
  it.each([
    ["late", 200, "new", ["write-9", "read-9"]],
    ["retry", 200, "new", ["write-9", "read-9", "write-9"]],
    ["race", 200, "new", ["write-9", "read-9", "write-9", "read-9"]],
    ["blind", 503, "old", ["write-9", "read-9"]],
    ["other", 503, "old", ["write-9", "read-9"]],
    ["twice", 200, "new", ["write-9", "read-9", "write-9", "read-9", "write-9"]],
    ["persistent", 503, "old", ["write-9", "read-9", "write-9", "read-9", "write-9", "read-9"]],
  ] as const)("handles %s without replaying a different generation", async (mode, status, revision, events) => {
    expect(await start(mode)).toEqual({ status, revision, events });
  });
});

type Store = {
  createSummaryCache(limit?: number): {
    get: (key: string) => { body: Buffer } | undefined;
    put: (key: string, data: unknown) => Promise<{ body: Buffer; gz: Buffer | null }>;
    has: (key: string) => boolean;
  };
  persistSnapshot(options: Record<string, unknown>, deadline: number): Promise<{ok:boolean; generation:string|null}>;
};
async function loadStore() {
  return await import(pathToFileURL(path.join(remote, "snapshotStorage.mjs")).href) as Store;
}

describe("Summary memory and generation bounds", () => {
  it("charges both response encodings, updates LRU and serves oversized views without caching", async () => {
    const { createSummaryCache } = await loadStore();
    const cache = createSummaryCache(12);
    await cache.put("a", "abcd");
    await cache.put("b", "二");
    expect(cache.get("a")?.body.toString()).toBe('"abcd"');
    await cache.put("c", "efgh");
    expect(cache.has("b")).toBe(false);
    expect(cache.has("a")).toBe(true);
    expect((await cache.put("c", "oversize entry")).body.length).toBeGreaterThan(12);
    expect(cache.has("c")).toBe(false);
    const large = createSummaryCache(4100);
    const reply = await large.put("compressed", "x".repeat(4096));
    expect(reply.gz).toBeTruthy();
    expect(large.has("compressed")).toBe(false);
    const many = createSummaryCache();
    for (let i = 0; i < 129; i++) await many.put(String(i), i);
    expect(many.has("0")).toBe(false);
    expect(many.has("1")).toBe(true);
  });

  it("cannot start a write without a known generation or remaining request budget", async () => {
    const { persistSnapshot } = await loadStore();
    const getGcpToken = vi.fn();
    const request = { bucket:"mock", object:"snap", getGcpToken, gzBuf:Buffer.from("example") };
    expect((await persistSnapshot(request, performance.now()+1000)).ok).toBe(false);
    expect((await persistSnapshot({...request, expectedGeneration:"7"}, 0)).ok).toBe(false);
    expect(getGcpToken).not.toHaveBeenCalled();
  });

  it("confirms a missing initial object before retrying create with ifGenerationMatch=0", async () => {
    const { persistSnapshot } = await loadStore();
    const calls:string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      const u = new URL(url);
      if (init.method !== "POST") {
        calls.push("probe");
        expect(u.searchParams.has("ifGenerationNotMatch")).toBe(false);
        return new Response(null, {status:404});
      }
      calls.push(String(u.searchParams.get("ifGenerationMatch")));
      if (calls.length === 1) throw new TypeError("fetch failed");
      return Response.json({generation:"98765432101234567"});
    }));
    const r = await persistSnapshot({bucket:"mock", object:"snap", gzBuf:Buffer.from("bytes"),
      expectedGeneration:"0", getGcpToken: async () => "test"},performance.now()+3000);
    expect(r).toMatchObject({ok:true, generation:"98765432101234567"});
    expect(calls).toEqual(["0","probe","0"]);
  });
});
