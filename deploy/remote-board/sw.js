/**
 * Input: 浏览器 Service Worker 生命周期事件、CacheStorage API 与服务端注入的 __MITOK_BUILD_ID__ / __MITOK_PRECACHE_ASSETS__。
 * Output: 为 MiTok 远程看板提供原子后台预热（install 预拉新版入口 JS/CSS 与主页壳，彻底消除发版后首次打开白屏）、App Shell 秒开（SWR）与跨版本持久静态指纹资产缓存（mitok-assets-v2，ignoreVary 命中），绝不缓存 /api/* 隐私接口。
 * Pos: 远程只读看板前端离线壳 Service Worker（deploy/remote-board/sw.js），消除手机端重复打开与发版后首次冷开白屏。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
const CACHE_PREFIX = "mitok-shell-";
const HISTORY_CACHE_PREFIX = "mitok-history-";
const ASSET_CACHE_NAME = "mitok-assets-v2";
const MAX_ASSET_ENTRIES = 64;
const CACHE_NAME = `${CACHE_PREFIX}__MITOK_BUILD_ID__`;
const PRECACHE_ASSETS = __MITOK_PRECACHE_ASSETS__;
const PUBLIC_PNG_RE = /^\/(?:mitok-logo(?:-[a-z0-9_]+)*|favicon(?:-dark)?|apple-touch-icon)\.png$/;

async function clearShellCaches() {
  const keys = await caches.keys();
  await Promise.all(
    keys
      .filter((k) => k.startsWith(CACHE_PREFIX) || k.startsWith(HISTORY_CACHE_PREFIX))
      .map((k) => caches.delete(k))
  );
}

async function trimAssetCache(cache) {
  try {
    const keys = await cache.keys();
    if (keys.length > MAX_ASSET_ENTRIES) {
      await Promise.all(keys.slice(0, keys.length - MAX_ASSET_ENTRIES).map((k) => cache.delete(k)));
    }
  } catch {}
}

function fetchWithTimeout(input, init, timeoutMs) {
  const ctrl = typeof AbortController === "function" ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => { try { ctrl.abort(); } catch {} }, timeoutMs) : null;
  return fetch(input, ctrl ? { ...init, signal: ctrl.signal } : init).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      try {
        const assetCache = await caches.open(ASSET_CACHE_NAME);
        if (Array.isArray(PRECACHE_ASSETS)) {
          await Promise.all(
            PRECACHE_ASSETS.map(async (assetUrl) => {
              if (typeof assetUrl !== "string" || !assetUrl.startsWith("/assets/")) return;
              try {
                if (await assetCache.match(assetUrl, { ignoreVary: true })) return;
                const res = await fetchWithTimeout(assetUrl, { credentials: "same-origin" }, 8000);
                if (res && res.ok && res.type === "basic") await assetCache.put(assetUrl, res);
              } catch {}
            })
          );
          await trimAssetCache(assetCache);
        }
        // 新版 SW 激活清理旧壳前，先把新版已登录主页壳写入新桶，确保发版后首次打开依然 0ms 秒开
        const pageRes = await fetchWithTimeout("/", { credentials: "same-origin" }, 8000).catch(() => null);
        if (pageRes && pageRes.ok && pageRes.headers.get("X-Mitok-App") === "1") {
          const shellCache = await caches.open(CACHE_NAME);
          await shellCache.put("/", pageRes);
        }
      } catch {}
      await self.skipWaiting();
    })()
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "CLEAR_SHELL_CACHE") {
    event.waitUntil(clearShellCaches());
  }
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/") || url.pathname === "/sw.js") return;

  // 1. 静态指纹产物与公开图标：按路径 + ignoreVary 跨版本持久 Cache-First（彻底避免 Safari Vary/模式失配重下）
  if (url.pathname.startsWith("/assets/") || PUBLIC_PNG_RE.test(url.pathname) || url.pathname === "/manifest.json") {
    const assetKey = url.pathname;
    event.respondWith(
      caches.open(ASSET_CACHE_NAME).then(async (cache) => {
        const hit = await cache.match(assetKey, { ignoreVary: true });
        if (hit) return hit;
        const res = await fetch(req);
        if (res && res.ok && res.type === "basic") {
          cache.put(assetKey, res.clone()).then(() => trimAssetCache(cache)).catch(() => {});
        }
        return res;
      })
    );
    return;
  }

  // 2. 已登录主页面外壳（/ 与 /calendar，排除 ?k= 口令登录跳转）：Stale-While-Revalidate 秒开
  if ((url.pathname === "/" || url.pathname === "/calendar") && !url.searchParams.has("k")) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const cacheKey = url.pathname;
        const cached = await cache.match(cacheKey, { ignoreVary: true });
        const networkPromise = fetch(req)
          .then(async (res) => {
            if (res && res.ok) {
              if (res.headers.get("X-Mitok-App") === "1") {
                await cache.put(cacheKey, res.clone());
              } else {
                // 登录态失效回落登录页：立即清空外壳缓存，防止下次仍吐旧壳
                await clearShellCaches();
              }
            }
            return res;
          })
          .catch(() => null);

        if (cached) {
          event.waitUntil(networkPromise);
          return cached;
        }
        const fresh = await networkPromise;
        return fresh || fetch(req);
      })
    );
  }
});
