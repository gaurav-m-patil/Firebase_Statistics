const CACHE_NAME = "fb-stats-shell-v5";
const SHELL_ASSETS = [
  "./",
  "./index.html",
  "./css/app.css",
  "./data/ecosystem-seed.json",
  "./js/config.js",
  "./js/quota-math.js",
  "./js/telemetry-store.js",
  "./js/gcp-monitoring.js",
  "./js/discovery.js",
  "./js/firestore-audit.js",
  "./js/charts.js",
  "./js/app.js",
  "./sdk/gp-firebase-meter.js"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

// Network-First for static shell assets so updates deploy immediately, with offline cache fallback
self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (
    event.request.method !== "GET" ||
    url.pathname.includes("/api/") ||
    url.hostname.includes("googleapis.com") ||
    url.hostname.includes("github") ||
    url.hostname.includes("firebase")
  ) {
    return;
  }

  event.respondWith(
    fetch(event.request)
      .then((netResp) => {
        if (netResp && netResp.ok && url.origin === self.location.origin) {
          const clone = netResp.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone)).catch(() => {});
        }
        return netResp;
      })
      .catch(() => caches.match(event.request))
  );
});
