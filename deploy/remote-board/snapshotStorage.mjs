/**
 * Input: GCS 快照的原始压缩字节、既有对象版本、写入期限和汇总响应。
 * Output: 条件写入、连续超时后逐次核对与有容量上限的汇总缓存。
 * Pos: 远程看板快照持久化和内存管理（deploy/remote-board/snapshotStorage.mjs）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { gzipAsync, writeGcsObject } from "./peerStore.mjs";

const failed = { ok: false, persisted: false, preconditionFailed: false, generation: null };

// A timed-out upload may already have committed. Ask for the bytes only if
// the object changed. The reply generation belongs to that same media read.
async function probe({ bucket, object, expectedGeneration, gzBuf, getGcpToken }, deadline) {
  const token = await getGcpToken();
  const left = Math.floor(deadline - performance.now());
  if (left <= 0) return failed;
  const url = new URL("https://storage.googleapis.com/storage/v1/b/" + encodeURIComponent(bucket) + "/o/" + encodeURIComponent(object));
  url.searchParams.set("alt", "media");
  if (expectedGeneration !== "0") url.searchParams.set("ifGenerationNotMatch", expectedGeneration);
  const res = await fetch(url, {
    headers: { Authorization: "Bearer " + token, "Accept-Encoding": "identity", Connection: "close" },
    signal: AbortSignal.timeout(Math.min(left, 3500)),
  });
  if (expectedGeneration === "0" ? res.status === 404 : res.status === 304) {
    await res.body?.cancel();
    return null; // The only evidence that permits another conditional upload.
  }
  const generation = res.headers.get("x-goog-generation");
  if (res.status !== 200 || !generation || generation === expectedGeneration || !res.body) {
    await res.body?.cancel();
    return failed;
  }
  let pos = 0;
  for await (const chunk of res.body) {
    if (!gzBuf.subarray(pos, pos + chunk.length).equals(chunk)) return failed;
    pos += chunk.length;
  }
  if (pos !== gzBuf.length) return failed;
  return { ok: true, persisted: true, preconditionFailed: false, generation };
}

export async function persistSnapshot(options, deadline) {
  const generation = String(options.expectedGeneration ?? "");
  if (!generation) return failed;
  const params = { ...options, expectedGeneration: generation, reportUncertain: true };
  // Leave time for readback even on the last attempt within the shared request budget.
  const windows = [6000, 6000, 7000];
  for (const [attempt, windowMs] of windows.entries()) {
    if (attempt) {
      const delay = 100 * attempt + Math.floor(Math.random() * 100);
      if (deadline - performance.now() <= delay + 1000) break;
      await new Promise(resolve => setTimeout(resolve, delay));
    }
    const left = Math.floor(deadline - performance.now());
    if (left <= 1000) break;
    const result = await writeGcsObject({ ...params, timeoutMs: Math.min(left - 1000, windowMs) });
    if (result.ok && result.generation) {
      if (attempt) console.info("[mitok-storage] snapshot recovered by conditional retry");
      return result;
    }
    // A normal 412 belongs to the caller's merge loop. After a timeout,
    // never rebase an old full snapshot over another writer's newer data.
    if (!result.uncertain && !result.ok && !(attempt && result.preconditionFailed)) return result;
    const confirmed = await probe(params, deadline).catch(() => failed);
    if (confirmed?.ok) {
      console.info("[mitok-storage] snapshot confirmed by readback");
      return confirmed;
    }
    if (confirmed !== null || !result.uncertain) break;
  }
  console.error("[mitok-storage] snapshot write unconfirmed");
  return failed;
}

// A count limit alone retains many large JSON strings from obsolete revisions.
// Charge both wire forms against one budget shared by foreground and prewarm.
export function createSummaryCache(maxBytes = 12 * 1024 * 1024) {
  const entries = new Map();
  let used = 0;
  function remove(key) {
    const entry = entries.get(key);
    if (!entry) return;
    used -= entry.body.length + (entry.gz?.length ?? 0);
    entries.delete(key);
  }
  return {
    has: (key) => entries.has(key),
    get(key) {
      const entry = entries.get(key);
      if (entry) {
        entries.delete(key);
        entries.set(key, entry);
      }
      return entry;
    },
    async put(key, value) {
      const body = Buffer.from(JSON.stringify(value));
      const gz = body.length >= 4096 ? await gzipAsync(body, { level: 3 }) : null;
      const entry = { body, gz };
      const size = body.length + (gz?.length ?? 0);
      remove(key);
      if (size > maxBytes) return entry;
      while (entries.size >= 128 || used + size > maxBytes) remove(entries.keys().next().value);
      entries.set(key, entry);
      used += size;
      return entry;
    },
    clear() {
      entries.clear();
      used = 0;
    },
  };
}
