const CACHE_VERSION = "medbutrack-pwa-1.9.4.14.r69.75ee536";
const PRECACHE_URLS = [
  "./",
  "./index.html",
  "./app.css",
  "./app.js",
  "./config.js",
  "./phone-blueprint.js",
  "./qr-code.js",
  "./local-registry.js",
  "./manifest.json",
  "./offline.html",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/icon-maskable-512.png",
  "./icons/apple-touch-icon.png"
];

const NETWORK_FIRST_PATHS = [
  "/",
  "/index.html",
  "/app.css",
  "/app.js",
  "/config.js",
  "/phone-blueprint.js",
  "/qr-code.js",
  "/local-registry.js",
  "/manifest.json"
];

function isVersionFeedRequest(url) {
  return url.pathname.endsWith("/version.json");
}

function isAppShellAsset(url) {
  const path = url.pathname;
  return NETWORK_FIRST_PATHS.some((suffix) => path === suffix || path.endsWith(suffix));
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_VERSION).then(async (cache) => {
      await Promise.all(
        PRECACHE_URLS.map(async (item) => {
          try {
            const req = new Request(item, { cache: "reload" });
            const res = await fetch(req);
            if (res && res.ok) {
              await cache.put(item, res);
            }
          } catch (_) {
            // Ignore transient fetch hiccups during background precache
          }
        })
      );
    })
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_VERSION)
          .map((key) => caches.delete(key))
      )
    ).then(async () => {
      await self.clients.claim();
      const allClients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      allClients.forEach((client) => {
        try {
          if (client.url && /^https?:/i.test(client.url)) {
            client.postMessage({ type: "MEDBUTRACK_SW_ACTIVATED", cacheVersion: CACHE_VERSION });
          }
        } catch (_) {}
      });
    })
  );
});

self.addEventListener("message", (event) => {
  if (!event.data) return;
  if (event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  } else if (event.data.type === "PURGE_OLD_CACHES") {
    event.waitUntil(
      caches.keys().then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE_VERSION).map((k) => caches.delete(k)))
      )
    );
  }
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Always fetch live version.json straight from network (never cache stale build metadata)
  if (isVersionFeedRequest(url)) {
    event.respondWith(
      fetch(new Request(request, { cache: "no-store" })).catch(() =>
        new Response(JSON.stringify({ offline: true }), {
          status: 503,
          headers: { "Content-Type": "application/json" }
        })
      )
    );
    return;
  }

  // Network-First for HTML navigation and core JS/CSS/config so updates reflect immediately on all devices
  if (request.mode === "navigate" || isAppShellAsset(url)) {
    event.respondWith(
      fetch(new Request(request, { cache: "no-store" }))
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE_VERSION)
              .then((cache) => cache.put(request, copy))
              .catch(() => {});
          }
          return response;
        })
        .catch(async () => {
          const cached = await caches.match(request, { ignoreSearch: true });
          if (cached) return cached;
          if (request.mode === "navigate") {
            return (await caches.match("./index.html", { ignoreSearch: true })) || (await caches.match("./offline.html"));
          }
          return Response.error();
        })
    );
    return;
  }

  // Cache-First with background refresh for static icons & offline fallback
  event.respondWith(
    caches.match(request).then((cached) => {
      const networkFetch = fetch(request)
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE_VERSION)
              .then((cache) => cache.put(request, copy))
              .catch(() => {});
          }
          return response;
        })
        .catch(() => cached);
      return cached || networkFetch;
    })
  );
});
