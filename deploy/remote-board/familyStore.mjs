/**
 * Input: Node 22 内置 crypto/fs 模块、./peerStore.mjs 持久化原语与 ./familyCore.mjs 纯百分比分摊算法层。
 * Output: 导出 createFamilyStore 与 handleFamilyRoute，并透传导出 familyCore.mjs 的公共配置与分摊函数。
 * Pos: 远程看板家庭拼车 / 共享配额池持久化存储与成员令牌路由鉴权层（deploy/remote-board/familyStore.mjs）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import {
  createWriteQueue,
  decodeJsonBody,
  encodeStorageJson,
  fetchGcsGeneration,
  gunzipSafe,
  parseCookies,
  readGcsObject,
  safeDecodeSegment,
  writeDiskAtomic,
  writeGcsObject,
} from "./peerStore.mjs";
import {
  buildMemberBudgetStatus,
  clampNum,
  computeFamilyDashboard,
  defaultFamilyConfig,
  generateMemberToken,
  normalizeFamilyConfig,
  redactFamilyConfig,
  resolvePeerMemberId,
  safeEqual,
  sanitizeMemberId,
  sanitizeMemberPeerPayload,
} from "./familyCore.mjs";

export {
  buildMemberBudgetStatus,
  computeFamilyDashboard,
  defaultFamilyConfig,
  generateMemberToken,
  normalizeFamilyConfig,
  redactFamilyConfig,
  resolvePeerMemberId,
  sanitizeMemberId,
  sanitizeMemberPeerPayload,
};

const FAMILY_TTL_MS = 120_000;
const EMPTY_FAMILY_TTL_MS = 30 * 60_000;

/** 家庭车配置持久化存储层（GCS 条件 304 与空态长缓存 + 乐观锁 / VPS 磁盘原子写） */
export function createFamilyStore({ gcsBucket, gcsObject = "family-config.json.gz", diskFile, getGcpToken }) {
  let cache = defaultFamilyConfig();
  let loadedAt = 0;
  let generation = null;
  let ready = !gcsBucket;
  let isEmpty = true;
  let loadPromise = null;
  const withWriteLock = createWriteQueue();

  async function readFromStorage(useIfNotMatch = false) {
    if (gcsBucket) {
      return readGcsObject({
        bucket: gcsBucket,
        object: gcsObject,
        getGcpToken,
        ifGenerationNotMatch: useIfNotMatch && ready && !isEmpty ? generation : null,
      });
    }
    try {
      const buf = await fs.promises.readFile(diskFile);
      const raw = await gunzipSafe(buf);
      return { ok: true, empty: false, data: JSON.parse(raw.toString("utf8")), generation: null };
    } catch (err) {
      if (err?.code === "ENOENT") return { ok: true, empty: true, data: null, generation: null };
      console.error("[mitok-family] Disk read error:", err.message);
      return { ok: false, empty: false, data: null, generation: null };
    }
  }

  async function writeToStorage(gzBuf, expectedGen) {
    if (gcsBucket) return writeGcsObject({ bucket: gcsBucket, object: gcsObject, gzBuf, getGcpToken, expectedGeneration: expectedGen });
    return writeDiskAtomic(diskFile, gzBuf);
  }

  async function refresh(bypass = false, useIfNotMatch = false) {
    if (!bypass && loadPromise) return loadPromise;
    const p = readFromStorage(useIfNotMatch)
      .then((res) => {
        if (!res.ok) { ready = false; return cache; }
        ready = true;
        loadedAt = Date.now();
        if (res.notModified) return cache;
        generation = res.generation;
        if (res.empty || !res.data) { isEmpty = true; cache = defaultFamilyConfig(); return cache; }
        isEmpty = false;
        cache = res.data;
        return cache;
      })
      .finally(() => { if (loadPromise === p) loadPromise = null; });
    if (!bypass) loadPromise = p;
    return p;
  }

  async function get(force = false) {
    const ttl = isEmpty ? EMPTY_FAMILY_TTL_MS : FAMILY_TTL_MS;
    if (force || loadedAt === 0 || (gcsBucket && Date.now() - loadedAt > ttl)) {
      return refresh(force, !force && ready);
    }
    return cache;
  }

  async function mutate(fn) {
    return withWriteLock(async () => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const cur = await refresh(true);
        if (!ready) return { ok: false, status: 503, error: "Family config storage unavailable" };
        let next;
        try {
          next = fn(cur);
        } catch (err) {
          return { ok: false, status: 400, error: err instanceof Error ? err.message : String(err) };
        }
        const encoded = await encodeStorageJson(next);
        if (!encoded.ok) return { ok: false, status: 413, error: encoded.error };
        let attemptGen = generation;
        if (gcsBucket && (attemptGen === null || attempt > 0)) {
          const meta = await fetchGcsGeneration({ bucket: gcsBucket, object: gcsObject, getGcpToken });
          if (!meta.ok) return { ok: false, status: 503, error: "Storage meta unavailable" };
          attemptGen = meta.generation;
        }
        const w = await writeToStorage(encoded.gzBuf, attemptGen);
        if (w.preconditionFailed && attempt < 2) continue;
        if (!w.ok) return { ok: false, status: 503, error: "Storage write failed" };
        cache = next;
        isEmpty = false;
        generation = w.generation ?? attemptGen;
        loadedAt = Date.now();
        return { ok: true, config: next };
      }
      return { ok: false, status: 503, error: "Storage conflict" };
    });
  }

  return {
    get,
    isReady: () => ready,
    async resolveMemberByToken(token) {
      if (!token) return null;
      const cfg = await get(false);
      if (!cfg?.enabled) return null;
      for (const m of cfg.members || []) {
        if (m.token && safeEqual(token, m.token)) return m;
      }
      return null;
    },
    saveConfig(input) {
      return mutate((cur) => normalizeFamilyConfig(input, cur));
    },
    rotateMemberToken(memberId) {
      return mutate((cur) => {
        const idx = (cur.members || []).findIndex((m) => m.id === memberId);
        if (idx < 0) throw new Error("未找到指定成员");
        const members = [...cur.members];
        members[idx] = { ...members[idx], token: generateMemberToken() };
        return { ...cur, updatedAt: new Date().toISOString(), members };
      });
    },
    updateMemberAction(memberId, patch) {
      return mutate((cur) => {
        const idx = (cur.members || []).findIndex((m) => m.id === memberId);
        if (idx < 0) throw new Error("未找到指定成员");
        const members = [...cur.members];
        const prev = members[idx];
        const nextAction = patch.action === "pause" || patch.action === "warn" || patch.action === "normal" ? patch.action : prev.action || "normal";
        const nextBonus = patch.bonusPct !== undefined ? Math.round(clampNum(patch.bonusPct, -50, 200, prev.bonusPct || 0)) : prev.bonusPct || 0;
        members[idx] = { ...prev, action: nextAction, bonusPct: nextBonus };
        return { ...cur, updatedAt: new Date().toISOString(), members };
      });
    },
  };
}

/** 统一处理远程看板的成员上报令牌拦截、本人预算心跳与车主管理路由 */
export async function handleFamilyRoute(req, res, pathname, url, deps) {
  const {
    familyStore, peerStore, getSnapshot,
    extractPushToken, pushToken, adminPassword, cookieSecret, cookieName, authLimiter,
    isAuthed, readBody, sendJson, maxBodyBytes,
  } = deps;

  const adminSecret = String(adminPassword || pushToken || "");
  const adminCookieName = `${cookieName}_admin`;
  const expectedAdminVal = crypto
    .createHmac("sha256", cookieSecret)
    .update("admin-v1:" + crypto.createHash("sha256").update(adminSecret).digest("hex"))
    .digest("hex");
  const isAdmin = () => {
    const c = parseCookies(req)[adminCookieName];
    return Boolean(c && safeEqual(c, expectedAdminVal));
  };
  const buildAdminCookie = (clear = false) => {
    const isHttps = req.headers["x-forwarded-proto"] === "https" || Boolean(process.env.K_SERVICE);
    const attrs = [`${adminCookieName}=${clear ? "" : expectedAdminVal}`, "Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${clear ? 0 : 90 * 24 * 3600}`];
    if (isHttps) attrs.push("Secure");
    return attrs.join("; ");
  };

  if (pathname === "/api/family/my-budget" && req.method === "GET") {
    const tok = extractPushToken(req);
    const member = await familyStore.resolveMemberByToken(tok);
    if (!member) { sendJson(res, 401, { error: "Unauthorized" }, req); return true; }
    const [cfg, snap, peerState] = await Promise.all([familyStore.get(false), getSnapshot(false), peerStore.get(false)]);
    const dash = computeFamilyDashboard({ config: cfg, snap, peerState, cycle: "7d", model: "", canManage: false });
    sendJson(res, 200, { ok: true, memberId: member.id, familyBudget: buildMemberBudgetStatus(dash, member.id) }, req);
    return true;
  }

  if (pathname === "/api/peer-ledger" || pathname.startsWith("/api/peer-ledger/")) {
    const tok = extractPushToken(req);
    if (tok && !safeEqual(tok, pushToken)) {
      const member = await familyStore.resolveMemberByToken(tok);
      if (!member) return false;
      if (pathname !== "/api/peer-ledger" || req.method !== "POST") {
        sendJson(res, 403, { error: "成员上报令牌仅允许提交本人脱敏账本" }, req);
        return true;
      }
      const rawBuf = await readBody(req, maxBodyBytes);
      let payload;
      try {
        payload = await decodeJsonBody(rawBuf, String(req.headers["content-encoding"] || "").toLowerCase());
      } catch {
        sendJson(res, 400, { error: "Invalid peer ledger JSON" }, req);
        return true;
      }
      if (!payload || typeof payload !== "object" || !Array.isArray(payload.accounts)) {
        sendJson(res, 400, { error: "Invalid peer ledger shape" }, req);
        return true;
      }
      const locked = sanitizeMemberPeerPayload(payload, member);
      const result = locked.mode === "delta" ? await peerStore.applyDelta(locked) : await peerStore.upsert(locked);
      if (!result.ok) { sendJson(res, result.status || 409, result, req); return true; }
      const [cfg, snap, peerState] = await Promise.all([familyStore.get(false), getSnapshot(false), peerStore.get(false)]);
      const dash = computeFamilyDashboard({ config: cfg, snap, peerState, cycle: "7d", model: "", canManage: false });
      const familyBudget = buildMemberBudgetStatus(dash, member.id);
      sendJson(res, 200, { ...result, memberId: member.id, familyBudget }, req);
      return true;
    }
    return false;
  }

  if (!pathname.startsWith("/api/family")) return false;
  if (!isAuthed(req)) { sendJson(res, 401, { error: "Unauthorized" }, req); return true; }

  if (pathname === "/api/family" && req.method === "GET") {
    const cycle = (url.searchParams.get("cycle") || "7d").trim() || "7d";
    const model = (url.searchParams.get("model") || "").trim();
    const force = url.searchParams.get("refresh") === "1";
    const admin = isAdmin();
    const cfg = await familyStore.get(force);
    const hasFamily = Boolean(cfg?.enabled || (Array.isArray(cfg?.members) && cfg.members.length > 0));
    if (!hasFamily) {
      const etag = `W/"fam-empty-${admin ? 1 : 0}"`;
      if (!force && req.headers["if-none-match"] === etag) {
        res.writeHead(304, { ETag: etag, "Cache-Control": "no-store" });
        res.end();
        return true;
      }
      sendJson(res, 200, computeFamilyDashboard({
        config: cfg, snap: null, peerState: null, cycle, model, canManage: admin, mode: "remote", requiresAdminUnlock: !admin,
      }), req, { ETag: etag });
      return true;
    }
    const [snap, peerState] = await Promise.all([getSnapshot(force), peerStore.get(force)]);
    const etagRaw = `${cfg.updatedAt || ""}|${snap?.revision || ""}|${peerState?.revision || ""}|${cycle}|${model}|${admin ? 1 : 0}`;
    const etag = `W/"fam-${crypto.createHash("sha1").update(etagRaw).digest("hex").slice(0, 14)}"`;
    if (!force && req.headers["if-none-match"] === etag) {
      res.writeHead(304, { ETag: etag, "Cache-Control": "no-store" });
      res.end();
      return true;
    }
    sendJson(res, 200, computeFamilyDashboard({
      config: cfg, snap, peerState, cycle, model, canManage: admin, mode: "remote", requiresAdminUnlock: !admin,
    }), req, { ETag: etag });
    return true;
  }

  if (pathname === "/api/family/unlock" && req.method === "POST") {
    const ip = authLimiter.getIp(req);
    if (authLimiter.isLimited(ip)) { sendJson(res, 429, { error: "尝试过于频繁，请 30 秒后再试" }, req); return true; }
    let body = {};
    try { body = JSON.parse((await readBody(req, 4096)).toString("utf8")); } catch { sendJson(res, 400, { error: "Invalid JSON" }, req); return true; }
    if (!safeEqual(String(body.password || "").trim(), adminSecret)) {
      authLimiter.fail(ip);
      sendJson(res, 401, { error: "车主管理口令不正确（未单设 ADMIN_PASSWORD 时请输入 PUSH_TOKEN）" }, req);
      return true;
    }
    authLimiter.clear(ip);
    sendJson(res, 200, { ok: true, canManage: true }, req, { "Set-Cookie": buildAdminCookie(false) });
    return true;
  }

  if (pathname === "/api/family/lock" && req.method === "POST") {
    sendJson(res, 200, { ok: true, canManage: false }, req, { "Set-Cookie": buildAdminCookie(true) });
    return true;
  }

  if (!isAdmin()) { sendJson(res, 403, { error: "需要车主管理权限，请先输入管理口令解锁" }, req); return true; }

  if (pathname === "/api/family/config" && (req.method === "PUT" || req.method === "POST")) {
    let body = {};
    try { body = JSON.parse((await readBody(req, 256 * 1024)).toString("utf8")); } catch { sendJson(res, 400, { error: "Invalid JSON" }, req); return true; }
    const saved = await familyStore.saveConfig(body);
    if (!saved.ok) { sendJson(res, saved.status || 400, { error: saved.error }, req); return true; }
    const [snap, peerState] = await Promise.all([getSnapshot(false), peerStore.get(false)]);
    sendJson(res, 200, computeFamilyDashboard({ config: saved.config, snap, peerState, cycle: "7d", model: "", canManage: true, mode: "remote", requiresAdminUnlock: false }), req);
    return true;
  }

  const mRotate = pathname.match(/^\/api\/family\/members\/([^/]+)\/rotate-token$/);
  if (mRotate && req.method === "POST") {
    const memberId = safeDecodeSegment(mRotate[1]);
    const saved = memberId ? await familyStore.rotateMemberToken(memberId) : { ok: false, status: 400, error: "Invalid member id" };
    if (!saved.ok) { sendJson(res, saved.status || 400, { error: saved.error }, req); return true; }
    const [snap, peerState] = await Promise.all([getSnapshot(false), peerStore.get(false)]);
    sendJson(res, 200, computeFamilyDashboard({ config: saved.config, snap, peerState, cycle: "7d", model: "", canManage: true, mode: "remote", requiresAdminUnlock: false }), req);
    return true;
  }

  const mAction = pathname.match(/^\/api\/family\/members\/([^/]+)\/action$/);
  if (mAction && req.method === "POST") {
    const memberId = safeDecodeSegment(mAction[1]);
    let body = {};
    try { body = JSON.parse((await readBody(req, 4096)).toString("utf8")); } catch { sendJson(res, 400, { error: "Invalid JSON" }, req); return true; }
    const saved = memberId ? await familyStore.updateMemberAction(memberId, body) : { ok: false, status: 400, error: "Invalid member id" };
    if (!saved.ok) { sendJson(res, saved.status || 400, { error: saved.error }, req); return true; }
    const [snap, peerState] = await Promise.all([getSnapshot(false), peerStore.get(false)]);
    sendJson(res, 200, computeFamilyDashboard({ config: saved.config, snap, peerState, cycle: "7d", model: "", canManage: true, mode: "remote", requiresAdminUnlock: false }), req);
    return true;
  }

  sendJson(res, 404, { error: "Family API not found" }, req);
  return true;
}
