// Service Worker — Bibbia Multilingue PRO (23.7.78 — App Shell 100% Atomica pre-commit, Navigazione Redirect-Safe, AbortSignal propagato, Anti-Captive-Portal JSON & Pruning Serializzato)
const BM_SW_VERSION = "bm-pro-shell-v23-7-78-r50";
const BM_SW_DISPLAY_VERSION = "23.7.78";
const BM_API_CACHE = "bm-pro-api-v1";
const BM_API_CACHE_MAX = 150;
const BM_API_NET_TIMEOUT_MS = 3200;
const BM_CRITICAL_SHELL = [
  "./index.html",
  "./jszip.min.js",
  "./manifest.json"
];
const BM_OPTIONAL_SHELL = [
  "./icon-192.png",
  "./icon-512.png",
  "./icon-192-maskable.png",
  "./icon-512-maskable.png",
  "./manuale.html"
];

function getCanonicalUrl(relPath) {
  return new URL(relPath, self.registration.scope).href;
}

function getCanonicalIndexUrl() {
  return getCanonicalUrl("./index.html");
}

function getCanonicalManualUrl() {
  return getCanonicalUrl("./manuale.html");
}

let _cachedAllowedShellSet = null;
function getAllowedShellUrlSet() {
  if (_cachedAllowedShellSet) return _cachedAllowedShellSet;
  const allowed = new Set();
  for (const path of BM_CRITICAL_SHELL) allowed.add(getCanonicalUrl(path));
  for (const path of BM_OPTIONAL_SHELL) allowed.add(getCanonicalUrl(path));
  _cachedAllowedShellSet = allowed;
  return allowed;
}

function isExactOrSubHost(hostname, domain) {
  const h = String(hostname || "").toLowerCase().replace(/\.+$/, "");
  const d = String(domain || "").toLowerCase().replace(/\.+$/, "");
  return h === d || h.endsWith("." + d);
}

function isProtectedCatalogApiUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    if (isExactOrSubHost(u.hostname, "api.getbible.net") && /^\/v2\/translations\.json$/i.test(u.pathname)) {
      return true;
    }
    if (isExactOrSubHost(u.hostname, "bible.helloao.org") && /^\/api\/available_translations\.json$/i.test(u.pathname)) {
      return true;
    }
  } catch (_e) {}
  return false;
}

// Esclude i download integrali GetBible (~5 MB: /v2/{code}.json) da BM_API_CACHE
// perché vengono già salvati in IndexedDB dall'app (mantiene in cache solo translations.json e i singoli capitoli).
function isBulkGetBibleJson(url) {
  return isExactOrSubHost(url.hostname, "api.getbible.net")
    && /^\/v2\/[^/]+\.json$/i.test(url.pathname)
    && !/^\/v2\/translations\.json$/i.test(url.pathname);
}

function isBadJsonContentType(res) {
  if (!res || !res.headers) return true;
  const ct = (res.headers.get("content-type") || "").toLowerCase().trim();
  if (!ct) return true;
  if (ct.includes("html") || ct.includes("xml") || ct.includes("text/plain")) return true;
  return !ct.includes("json");
}

function isValidShellAssetResponse(urlOrPath, res) {
  if (!res || !res.headers) return false;
  const ct = (res.headers.get("content-type") || "").toLowerCase().trim();
  if (!ct) return true;
  let pathname = String(urlOrPath || "");
  try { pathname = new URL(pathname, self.registration.scope).pathname; } catch (_e) {}
  const low = pathname.toLowerCase();
  if (low.endsWith(".html") || low.endsWith("/")) {
    return ct.includes("text/html") || ct.includes("application/xhtml");
  }
  if (ct.includes("text/html")) return false;
  if (low.endsWith(".js")) return ct.includes("javascript") || ct.includes("ecmascript") || ct.includes("text/plain");
  if (low.endsWith(".json")) return ct.includes("json");
  if (low.endsWith(".png")) return ct.includes("image/png") || ct.includes("image/");
  return true;
}

function isCacheableResponse(res, expectJson = false, shellAssetUrl = "") {
  if (!res || res.status !== 200 || res.redirected) return false;
  if (res.type && res.type !== "basic" && res.type !== "cors") return false;
  if (expectJson && isBadJsonContentType(res)) return false;
  if (shellAssetUrl && !isValidShellAssetResponse(shellAssetUrl, res)) return false;
  return true;
}

function cancelResponseBody(res) {
  try {
    if (res && res.body && typeof res.body.cancel === "function") {
      res.body.cancel().catch(() => {});
    }
  } catch (_e) {}
}

function makeOfflineResponse() {
  return new Response("Offline", {
    status: 503,
    statusText: "Service Unavailable",
    headers: { "Content-Type": "text/plain; charset=utf-8" }
  });
}

function fetchWithSwTimeout(req, ms = BM_API_NET_TIMEOUT_MS) {
  if (typeof AbortController === "undefined") return fetch(req);
  const ctrl = new AbortController();
  const tid = setTimeout(() => ctrl.abort(), ms);
  const reqSig = req && req.signal ? req.signal : null;
  let signal = ctrl.signal;
  let onClientAbort = null;
  if (reqSig) {
    if (typeof AbortSignal !== "undefined" && typeof AbortSignal.any === "function") {
      signal = AbortSignal.any([reqSig, ctrl.signal]);
    } else if (reqSig.aborted) {
      ctrl.abort();
    } else {
      onClientAbort = () => ctrl.abort();
      reqSig.addEventListener("abort", onClientAbort, { once: true });
    }
  }
  return fetch(req, { signal }).finally(() => {
    clearTimeout(tid);
    if (reqSig && onClientAbort) {
      try { reqSig.removeEventListener("abort", onClientAbort); } catch (_e) {}
    }
  });
}

function safeCachePut(cache, key, res, expectJson = false, shellAssetUrl = "") {
  if (!isCacheableResponse(res, expectJson, shellAssetUrl)) {
    cancelResponseBody(res);
    return Promise.resolve();
  }
  return cache.put(key, res).catch(() => cancelResponseBody(res));
}

async function fetchValidShellAsset(relPath) {
  const canonicalUrl = getCanonicalUrl(relPath);
  const res = await fetch(new Request(canonicalUrl, { cache: "reload" }));
  if (!isCacheableResponse(res, false, canonicalUrl)) {
    cancelResponseBody(res);
    throw new Error(`Precache non valida per ${relPath}`);
  }
  return { canonicalUrl, res };
}

let _pruneApiInFlight = null;
let _pruneApiDirty = false;
function pruneApiCache(cache) {
  if (_pruneApiInFlight) {
    _pruneApiDirty = true;
    return _pruneApiInFlight;
  }
  _pruneApiInFlight = (async () => {
    try {
      do {
        _pruneApiDirty = false;
        const keys = await cache.keys();
        const evictable = keys.filter((k) => !isProtectedCatalogApiUrl(k.url));
        if (evictable.length > BM_API_CACHE_MAX) {
          const excess = evictable.length - BM_API_CACHE_MAX;
          await Promise.all(evictable.slice(0, excess).map((k) => cache.delete(k)));
        }
      } while (_pruneApiDirty);
    } catch (_e) {}
  })().finally(() => {
    _pruneApiInFlight = null;
  });
  return _pruneApiInFlight;
}

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    // Scarica e valida TUTTA la shell critica prima di aprire/scrivere la cache (atomicità reale zero-residui e zero stream leak)
    const criticalSettled = await Promise.allSettled(
      BM_CRITICAL_SHELL.map((relPath) => fetchValidShellAsset(relPath))
    );
    const firstCriticalFail = criticalSettled.find((r) => r.status === "rejected");
    if (firstCriticalFail) {
      criticalSettled.forEach((r) => {
        if (r.status === "fulfilled" && r.value) cancelResponseBody(r.value.res);
      });
      throw firstCriticalFail.reason;
    }
    const criticalEntries = criticalSettled.map((r) => r.value);
    const optionalResults = await Promise.allSettled(
      BM_OPTIONAL_SHELL.map((relPath) => fetchValidShellAsset(relPath))
    );
    const cache = await caches.open(BM_SW_VERSION);
    try {
      await Promise.all(criticalEntries.map(({ canonicalUrl, res }) => cache.put(canonicalUrl, res)));
    } catch (putErr) {
      criticalEntries.forEach(({ res }) => cancelResponseBody(res));
      optionalResults.forEach((r) => {
        if (r.status === "fulfilled" && r.value) cancelResponseBody(r.value.res);
      });
      await caches.delete(BM_SW_VERSION).catch(() => {});
      throw putErr;
    }
    await Promise.allSettled(
      optionalResults
        .filter((r) => r.status === "fulfilled")
        .map((r) => cache.put(r.value.canonicalUrl, r.value.res).catch(() => cancelResponseBody(r.value.res)))
    );
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter((k) => k.startsWith("bm-pro-") && k !== BM_SW_VERSION && k !== BM_API_CACHE)
        .map((k) => caches.delete(k))
    );
    if (await caches.has(BM_API_CACHE)) {
      const apiCache = await caches.open(BM_API_CACHE);
      await pruneApiCache(apiCache);
    }
    await self.clients.claim();
  })());
});

self.addEventListener("message", (event) => {
  const data = event.data && typeof event.data === "object" ? event.data : null;
  if (!data) return;
  if (data.type === "SKIP_WAITING") {
    const p = self.skipWaiting();
    if (typeof event.waitUntil === "function") event.waitUntil(p);
    return;
  }
  if (data.type === "GET_CACHE_STATUS" && event.ports && event.ports[0]) {
    const port = event.ports[0];
    const task = (async () => {
      try {
        const [hasShell, hasApi] = await Promise.all([
          caches.has(BM_SW_VERSION),
          caches.has(BM_API_CACHE)
        ]);
        const shellCache = hasShell ? await caches.open(BM_SW_VERSION) : null;
        const apiCache = hasApi ? await caches.open(BM_API_CACHE) : null;
        const [shellReqs, apiReqs, criticalChecks, manualMatch] = await Promise.all([
          shellCache ? shellCache.keys() : Promise.resolve([]),
          apiCache ? apiCache.keys() : Promise.resolve([]),
          shellCache
            ? Promise.all(BM_CRITICAL_SHELL.map((u) => shellCache.match(getCanonicalUrl(u))))
            : Promise.resolve([]),
          shellCache ? shellCache.match(getCanonicalManualUrl()) : Promise.resolve(null)
        ]);
        const hasCoreShell = criticalChecks.length === BM_CRITICAL_SHELL.length && criticalChecks.every(Boolean);
        const hasJszip = Boolean(criticalChecks[BM_CRITICAL_SHELL.indexOf("./jszip.min.js")]);
        const hasManual = Boolean(manualMatch);
        port.postMessage({
          version: BM_SW_DISPLAY_VERSION,
          cachedCount: shellReqs.length,
          apiCachedCount: apiReqs.length,
          hasCoreShell,
          hasJszip,
          hasManual
        });
      } catch (_e) {
        port.postMessage({
          version: BM_SW_DISPLAY_VERSION,
          cachedCount: 0,
          apiCachedCount: 0,
          hasCoreShell: false,
          hasJszip: false,
          hasManual: false
        });
      }
    })();
    if (typeof event.waitUntil === "function") event.waitUntil(task);
  }
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  if (req.cache === "only-if-cached" && req.mode !== "same-origin") return;
  let url;
  try {
    url = new URL(req.url);
  } catch (_e) {
    return;
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") return;
  if (isExactOrSubHost(url.hostname, "jw.org") || isExactOrSubHost(url.hostname, "translate.googleapis.com")) return;
  if (isBulkGetBibleJson(url)) return;

  // 1. API Bibbie online (GetBible capitoli/catalogo & HelloAO): Network-First con cache API separata e cataloghi protetti
  if (isExactOrSubHost(url.hostname, "api.getbible.net") || isExactOrSubHost(url.hostname, "bible.helloao.org")) {
    let bgWork = Promise.resolve();
    const resPromise = (async () => {
      const cache = await caches.open(BM_API_CACHE);
      const cached = await cache.match(req);
      try {
        const net = cached
          ? await fetchWithSwTimeout(req, BM_API_NET_TIMEOUT_MS)
          : await fetch(req);
        if (isCacheableResponse(net, true)) {
          bgWork = safeCachePut(cache, req, net.clone(), true).then(() => pruneApiCache(cache));
          return net;
        }
        const isBadOrCaptive = !net
          || net.redirected
          || net.type === "opaque"
          || net.status >= 500
          || net.status === 408
          || net.status === 429
          || isBadJsonContentType(net);
        if (cached && isBadOrCaptive) {
          cancelResponseBody(net);
          return cached;
        }
        return net;
      } catch (_e) {
        if (cached) return cached;
        throw _e;
      }
    })();
    event.respondWith(resPromise);
    event.waitUntil(resPromise.then(() => bgWork).catch(() => {}));
    return;
  }

  // 2. Navigazione App Shell (HTML principale & Manuale Ufficiale): Cache-First dalla precache immutabile della release attiva.
  if (url.origin === self.location.origin && req.mode === "navigate") {
    const rawNavKey = url.origin + url.pathname;
    const indexKey = getCanonicalIndexUrl();
    const manualKey = getCanonicalManualUrl();
    const isAppShellNav = rawNavKey === self.registration.scope
      || (rawNavKey + "/") === self.registration.scope
      || rawNavKey === indexKey;
    const isManualNav = rawNavKey === manualKey;
    if (!isAppShellNav && !isManualNav) return;
    const targetKey = isManualNav ? manualKey : indexKey;
    let bgWork = Promise.resolve();
    const resPromise = (async () => {
      const cache = await caches.open(BM_SW_VERSION);
      const cached = await cache.match(targetKey);
      if (cached) return cached;
      try {
        const net = await fetch(targetKey, { cache: "no-cache" });
        if (isCacheableResponse(net, false, targetKey)) {
          bgWork = safeCachePut(cache, targetKey, net.clone(), false, targetKey);
          return net;
        }
        // Evita ERR_FAILED su navigazione redirect:manual ricostruendo una Response pulita solo se same-origin 200 HTML valido
        if (net && net.redirected && net.status === 200 && net.url && new URL(net.url).origin === self.location.origin && isValidShellAssetResponse(targetKey, net)) {
          const cleanHeaders = new Headers(net.headers);
          return new Response(net.body, {
            status: net.status,
            statusText: net.statusText,
            headers: cleanHeaders
          });
        }
        if (net && net.redirected) {
          cancelResponseBody(net);
          return makeOfflineResponse();
        }
        return net;
      } catch (_e) {
        return makeOfflineResponse();
      }
    })();
    event.respondWith(resPromise);
    event.waitUntil(resPromise.then(() => bgWork).catch(() => {}));
    return;
  }

  // 3. Risorse statiche same-origin (whitelist App Shell immutabile della release attiva)
  if (url.origin === self.location.origin) {
    const rawShellKey = url.origin + url.pathname;
    const isScopeRoot = rawShellKey === self.registration.scope || (rawShellKey + "/") === self.registration.scope;
    const canonicalShellKey = isScopeRoot ? getCanonicalIndexUrl() : rawShellKey;
    const allowedShell = getAllowedShellUrlSet();
    if (!allowedShell.has(canonicalShellKey)) return;
    let bgWork = Promise.resolve();
    const resPromise = (async () => {
      const cache = await caches.open(BM_SW_VERSION);
      const cached = await cache.match(canonicalShellKey);
      if (cached) return cached;
      try {
        const net = await fetch(canonicalShellKey, { cache: "no-cache" });
        if (isCacheableResponse(net, false, canonicalShellKey)) {
          bgWork = safeCachePut(cache, canonicalShellKey, net.clone(), false, canonicalShellKey);
        }
        return net;
      } catch (_e) {
        return makeOfflineResponse();
      }
    })();
    event.respondWith(resPromise);
    event.waitUntil(resPromise.then(() => bgWork).catch(() => {}));
  }
});
