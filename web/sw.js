// Service worker: instant start from cache, last-known data offline, recordings
// and spectrograms cached as they are played. Live streams and events always go
// to the network. VERSION and PRECACHE are filled in by the build.
const VERSION = "__VERSION__";
const PRECACHE = __PRECACHE__;
const SHELL = `shell-${VERSION}`;
const DATA = "data-v1";
const MEDIA = "media-v1";
const MEDIA_MAX = 400;

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(PRECACHE)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    for (const key of await caches.keys()) if (key.startsWith("shell-") && key !== SHELL) await caches.delete(key);
    if (self.registration.navigationPreload) await self.registration.navigationPreload.enable();
    await self.clients.claim();
  })());
});

// When the app is behind a login, data and recordings must not be kept in the browser.
let privateMode = null;
async function isPrivate() {
  if (privateMode === null) privateMode = !!(await caches.match("/__private"));
  return privateMode;
}

self.addEventListener("message", (e) => {
  if (e.data?.type === "private") {
    privateMode = !!e.data.on;
    e.waitUntil?.((async () => {
      const c = await caches.open("flags");
      if (privateMode) await c.put("/__private", new Response("1")); else await c.delete("/__private");
    })());
    if (privateMode) clear();
  } else if (e.data?.type === "clear-caches") {
    e.waitUntil?.(clear());
    clear();
  }
});
const clear = () => Promise.all([caches.delete(DATA), caches.delete(MEDIA)]);

async function trim(cacheName, max) {
  const c = await caches.open(cacheName);
  const keys = await c.keys();
  for (let i = 0; i < keys.length - max; i++) await c.delete(keys[i]);
}

self.addEventListener("fetch", (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== "GET") return;

  // Wikipedia photos: cache-first.
  if (url.hostname === "upload.wikimedia.org") {
    e.respondWith(caches.open(MEDIA).then(async (c) => {
      const hit = await c.match(req);
      if (hit) return hit;
      const res = await fetch(req, { mode: "no-cors" });
      c.put(req, res.clone());
      return res;
    }));
    return;
  }
  if (url.origin !== location.origin) return;
  if (url.pathname.startsWith("/live/") || url.pathname === "/api/events" || url.pathname.endsWith(".csv")) return;

  // Recordings never change: cache-first (only whole responses, not range requests).
  if (url.pathname.startsWith("/media/")) {
    if (req.headers.has("range")) return;
    if (privateMode === true) return; // network only
    e.respondWith(caches.open(MEDIA).then(async (c) => {
      const hit = await c.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok && res.status === 200) { c.put(req, res.clone()); trim(MEDIA, MEDIA_MAX); }
      return res;
    }));
    return;
  }

  // Auth state and settings must never come from a cache (a stale "logged_in: true").
  if (/^\/api\/(auth|login|logout|config|settings)$/.test(url.pathname)) return;

  // API: network first, last answer when offline.
  if (url.pathname.startsWith("/api/")) {
    e.respondWith((async () => {
      try {
        const res = await fetch(req);
        if (res.ok && !(await isPrivate())) (await caches.open(DATA)).put(req, res.clone());
        return res;
      } catch {
        const hit = (await isPrivate()) ? null : await caches.match(req);
        return hit || new Response(JSON.stringify({ error: "offline" }), { status: 503, headers: { "Content-Type": "application/json" } });
      }
    })());
    return;
  }

  // App pages: the cached shell (all routes are client-side).
  if (req.mode === "navigate") {
    e.respondWith((async () => {
      try {
        const preload = await e.preloadResponse;
        if (preload) return preload;
        return await fetch(req);
      } catch {
        return (await caches.match("/index.html")) || Response.error();
      }
    })());
    return;
  }

  // Static files: cache, refreshed in the background.
  e.respondWith(caches.open(SHELL).then(async (c) => {
    const hit = await c.match(req, { ignoreSearch: true });
    const net = fetch(req).then((res) => { if (res.ok) c.put(req, res.clone()); return res; }).catch(() => hit);
    return hit || net;
  }));
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const url = e.notification.data?.url || "/";
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const win = wins.find((w) => new URL(w.url).origin === location.origin);
    if (win) { await win.focus(); win.postMessage({ type: "navigate", url }); }
    else await self.clients.openWindow(url);
  })());
});
