// Service worker: instant start from cache, last-known data offline, recordings
// and spectrograms cached as they are played. Live streams and events always go
// to the network. VERSION and PRECACHE are filled in by the build.
const VERSION = "__VERSION__";
const PRECACHE = __PRECACHE__;
const SHELL = `shell-${VERSION}`;
const DATA = "data-v1";
const MEDIA = "media-v2";     // our recordings and spectrograms
const PHOTOS = "photos-v1";   // bird photos from Wikipedia / Flickr
const MEDIA_MAX = 400;
const PHOTOS_MAX = 300;
const KEEP = new Set([SHELL, DATA, MEDIA, PHOTOS, "flags"]);

// Every file of one version is fetched fresh (never from the HTTP cache), so the shell is
// never a mix of two builds.
self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(SHELL)
    .then((c) => c.addAll(PRECACHE.map((p) => new Request(p, { cache: "reload" }))))
    .then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    // Old shells, and caches of earlier layouts (media-v1 held opaque photo responses,
    // which browsers count as megabytes each).
    for (const key of await caches.keys()) if (!KEEP.has(key)) await caches.delete(key);
    // Pages come from the versioned shell (see below), so a preload would only be wasted.
    if (self.registration.navigationPreload) await self.registration.navigationPreload.disable();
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
  }
});
const clear = () => Promise.all([caches.delete(DATA), caches.delete(MEDIA)]);

let trimming = false;
async function trim(cacheName, max) {
  if (trimming) return;
  trimming = true;
  try {
    const c = await caches.open(cacheName);
    const keys = await c.keys();
    for (let i = 0; i < keys.length - max; i++) await c.delete(keys[i]);
  } finally {
    trimming = false;
  }
}

/** Cache-first for files that never change. A failed network answer is passed on, never cached. */
async function cacheFirst(cacheName, max, req, fetchReq = req) {
  const c = await caches.open(cacheName);
  const hit = await c.match(req);
  if (hit) return hit;
  const res = await fetch(fetchReq);
  if (res.status === 200) {
    c.put(req, res.clone()).then(() => trim(cacheName, max)).catch(() => {});
  }
  return res;
}

self.addEventListener("fetch", (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== "GET") return;

  // Bird photos: cache-first. Fetched with CORS so the cache holds real (not opaque) answers;
  // if that is refused the browser loads the picture itself.
  if (url.hostname === "upload.wikimedia.org" || url.hostname === "live.staticflickr.com") {
    e.respondWith(
      cacheFirst(PHOTOS, PHOTOS_MAX, req, new Request(req.url, { mode: "cors", credentials: "omit" }))
        .catch(() => fetch(req)),
    );
    return;
  }
  if (url.origin !== location.origin) return;
  if (url.pathname.startsWith("/live/") || url.pathname === "/api/events" || url.pathname.endsWith(".csv")) return;

  // Recordings and spectrograms never change: cache-first (only whole responses, not range requests).
  if (url.pathname.startsWith("/media/")) {
    if (req.headers.has("range")) return;
    e.respondWith((async () => {
      if (await isPrivate()) return fetch(req); // network only
      try {
        return await cacheFirst(MEDIA, MEDIA_MAX, req);
      } catch {
        return fetch(req); // cache storage trouble: still show the picture
      }
    })());
    return;
  }

  // Auth state and settings must never come from a cache (a stale "logged_in: true").
  if (/^\/api\/(auth|login|logout|config|settings)$/.test(url.pathname)) return;

  // API: network first, last answer when offline.
  if (url.pathname.startsWith("/api/")) {
    e.respondWith((async () => {
      try {
        const res = await fetch(req);
        if (res.ok && !(await isPrivate())) (await caches.open(DATA)).put(req, res.clone()).catch(() => {});
        return res;
      } catch {
        const hit = (await isPrivate()) ? null : await caches.match(req);
        return hit || new Response(JSON.stringify({ error: "offline" }), { status: 503, headers: { "Content-Type": "application/json" } });
      }
    })());
    return;
  }

  // App pages and static files come from this version's shell, all of them together: the page
  // never mixes HTML, scripts and styles of two builds. A new build installs a new worker,
  // and the page offers (and on the next navigation does) a reload.
  const shell = caches.open(SHELL);
  if (req.mode === "navigate" && !/\.[a-z0-9]+$/i.test(url.pathname.replace(/\.html$/, ""))) {
    e.respondWith((async () => {
      const hit = await (await shell).match("/index.html");
      if (hit) return hit;
      try { return await fetch(req); } catch { return Response.error(); }
    })());
    return;
  }
  e.respondWith((async () => {
    const hit = await (await shell).match(req, { ignoreSearch: true });
    return hit || fetch(req);
  })());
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
