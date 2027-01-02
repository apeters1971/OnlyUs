const CACHE = "onlyus-static-v39";
const ASSETS = [
  "/",
  "/favicon.ico",
  "/apple-touch-icon.png",
  "/static/app.css",
  "/static/fonts/plus-jakarta-sans-latin-wght-normal.woff2",
  "/static/fonts/plus-jakarta-sans-latin-ext-wght-normal.woff2",
  "/static/i18n.js",
  "/static/db.js",
  "/static/crypto.js",
  "/static/p2p.js",
  "/static/groupcall.js",
  "/static/streams.js",
  "/static/email.js",
  "/static/backup.js",
  "/static/map.js",
  "/static/qr.js",
  "/static/ai.js",
  "/static/emojis.js",
  "/static/app.js",
  "/static/icon-192.png",
  "/static/icon-512.png",
  "/static/logo.png",
  "/manifest.webmanifest",
];

self.addEventListener("install", (e) => {
  e.waitUntil(
    caches.open(CACHE).then((c) => c.addAll(ASSETS)).catch(() => {}).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        // Only prune older OnlyUs static caches — NEVER delete WebLLM's cached AI model weights (`webllm/*`)!
        keys.filter((k) => k.startsWith("onlyus-static-") && k !== CACHE).map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET") return;
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/ws/") || url.pathname.startsWith("/controller")) return;
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(e.request).then((hit) => hit || Response.error()))
  );
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const convId = e.notification.tag || "";
  e.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      if (clients.length) {
        clients[0].focus();
        clients[0].postMessage({ type: "notify-click", conversationId: convId });
        return;
      }
      return self.clients.openWindow("/");
    })
  );
});
