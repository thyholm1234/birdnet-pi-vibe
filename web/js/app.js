// App shell: routing with view transitions, live events, status and service worker.
import { api } from "./api.js";
import { $, $$, esc } from "./util.js";
import { state } from "./state.js";
import { toast, logout, role } from "./ui.js";
import { mountLogin } from "./login.js";

const theme = localStorage.getItem("bn-theme");
if (theme && theme !== "auto") document.documentElement.dataset.theme = theme;

const routes = [
  { re: /^\/$/, nav: "now", load: () => import("./views/now.js") },
  { re: /^\/optagelser\/?$/, nav: "files", load: () => import("./views/recordings.js") },
  { re: /^\/arter\/?$/, nav: "species", load: () => import("./views/species.js") },
  { re: /^\/arter\/(?<sci>[^/]+)\/?$/, nav: "species", load: () => import("./views/species.js") },
  { re: /^\/statistik\/?$/, nav: "stats", load: () => import("./views/stats.js") },
  { re: /^\/indstillinger(?:\/(?<tab>[a-z-]+))?\/?$/, nav: "settings", load: () => import("./views/settings.js") },
];

const viewRef = { el: $("#view") };
let lastUrl = location.href;
// Set when a new version of the app took over this page: the next in-app navigation
// becomes a full page load, so old and new modules are never mixed.
let outdated = false;

/** Leaving a settings page with unsaved changes asks first. */
function canLeave() {
  return !state.dirty?.() || confirm("Du har ændringer, der ikke er gemt. Forlad siden alligevel?");
}
let cleanup = null;
let navToken = 0;

async function route({ focus = false } = {}) {
  const token = ++navToken;
  lastUrl = location.href;
  const url = new URL(location.href);
  const r = routes.find((x) => x.re.test(url.pathname)) || routes[0];
  const params = url.pathname.match(r.re)?.groups || {};
  const mod = await r.load();
  if (token !== navToken) return;
  const swap = async () => {
    try { cleanup?.(); } catch { /* ignore */ }
    cleanup = null;
    // A fresh element per view drops every listener the previous view added.
    const fresh = viewRef.el.cloneNode(false);
    viewRef.el.replaceWith(fresh);
    viewRef.el = fresh;
    $$("[data-nav]").forEach((a) => (a.dataset.nav === r.nav ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current")));
    document.title = `${mod.title} · ${state.config?.site_name || "BirdNET Stream"}`;
    const ret = mod.mount(fresh, { params, query: url.searchParams });
    // Show the view as soon as its frame is rendered; data keeps streaming in.
    ret?.then?.((c) => { if (token === navToken) cleanup = typeof c === "function" ? c : null; })
      .catch((e) => {
        if (e?.status !== 503) console.error(e);
        fresh.insertAdjacentHTML("beforeend", e?.status === 503
          ? `<p class="notice warn">Serveren svarer ikke lige nu – viser det, der er gemt. Prøver igen af sig selv.</p>`
          : `<p class="notice bad">Noget gik galt: ${esc(e?.message)}</p>`);
      });
    if (focus) fresh.focus({ preventScroll: true });
  };
  if (document.startViewTransition && focus && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
    const vt = document.startViewTransition(swap);
    // A newer navigation skips the running transition; that is fine, not an error.
    for (const k of ["ready", "finished", "updateCallbackDone"]) vt[k].catch(() => {});
  } else {
    swap();
  }
}

export function navigate(href, { replace = false } = {}) {
  const url = new URL(href, location.href);
  if (url.origin !== location.origin) { location.href = href; return; }
  if (url.pathname + url.search === location.pathname + location.search) return;
  if (!canLeave()) return;
  if (outdated) { location[replace ? "replace" : "assign"](url); return; }
  history[replace ? "replaceState" : "pushState"](null, "", url);
  scrollTo({ top: 0 });
  route({ focus: true });
}

document.addEventListener("click", (e) => {
  const a = e.target.closest("a[data-link]");
  if (!a || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const href = a.getAttribute("href");
  if (!href || href.startsWith("http")) return;
  e.preventDefault();
  a.closest("dialog")?.close();
  navigate(href);
});
addEventListener("popstate", () => {
  if (!canLeave()) { history.pushState(null, "", lastUrl); return; } // stay where we were
  if (outdated) { location.reload(); return; }
  route({ focus: false });
});

/* --------------------------------------------------------- live events -- */

function connectEvents() {
  const es = new EventSource("/api/events");
  es.addEventListener("detection", (e) => {
    const d = JSON.parse(e.data);
    document.dispatchEvent(new CustomEvent("detection", { detail: d }));
    if (d.new_species) toast(`Ny art: ${d.com}!`, { action: "Se", href: `/arter/${encodeURIComponent(d.sci)}` });
    notify(d);
  });
  es.addEventListener("privacy", (e) => document.dispatchEvent(new CustomEvent("privacy", { detail: JSON.parse(e.data) })));
  es.onopen = () => setStatus();
  es.onerror = () => setStatus("off", "Ingen forbindelse");
}

function notify(d) {
  if (!document.hidden || window.Notification?.permission !== "granted") return;
  navigator.serviceWorker?.ready.then((reg) => reg.showNotification(d.new_species ? `Ny art: ${d.com}` : d.com, {
    body: `${Math.round(d.confidence * 100)}% sikker · ${d.time.slice(0, 5)}`,
    icon: "/icons/icon-192.png", badge: "/icons/icon-192.png", tag: d.new_species ? `new-${d.sci}` : "detection",
    data: { url: `/?detection=${d.id}` },
  }));
}

async function setStatus(kind, label) {
  const box = $("#live-status");
  if (kind) {
    box.querySelector(".dot").className = `dot ${kind}`;
    box.querySelector(".label").textContent = label;
    return;
  }
  try {
    const s = await api.get("system");
    const seen = s.analyzer_seen ? Date.now() / 1000 - s.analyzer_seen : Infinity;
    const streams = s.analyzer?.streams || [];
    const on = streams.some((x) => x.connected);
    const k = seen < 90 && on ? "on" : seen < 90 ? "warn" : "off";
    box.querySelector(".dot").className = `dot ${k}`;
    box.querySelector(".label").textContent = k === "on" ? `Lytter (${streams.filter((x) => x.connected).length})` : k === "warn" ? "Venter på lyd" : "Genkender stoppet";
    state.live = k === "on";
  } catch {
    box.querySelector(".dot").className = "dot off";
    box.querySelector(".label").textContent = "Offline";
  }
}

/* ------------------------------------------------------- full login screen -- */

let lockedOut = false;

/** The whole app is behind a login (access = viewer/private): show only the login screen. */
function showLoginScreen() {
  if (lockedOut) return;
  lockedOut = true;
  document.body.classList.add("locked-out");
  const root = $("#view");
  root.innerHTML = `<div class="login-screen card stack">
    <h1>${esc(state.config?.site_name || "BirdNET")}</h1>
    <p class="muted">Log ind for at se fuglene.</p><div id="screen-login"></div></div>`;
  mountLogin($("#screen-login"), { onDone: () => location.reload() });
}
document.addEventListener("auth-required", (e) => { if (e.detail?.view && state.config?.view_required) showLoginScreen(); });

/** Tells the service worker whether the app is private (then it caches no data) and shows who is logged in. */
function paintUser() {
  const box = $("#nav-user");
  if (!box) return;
  const r = role();
  if (!state.config?.auth_required || !r) { box.hidden = true; return; }
  box.hidden = false;
  const label = { admin: "Administrator", user: "Bruger", viewer: "Gæst" }[r] || r;
  $(".who", box).textContent = state.config.username ? `${state.config.username} · ${label}` : label;
}

/* ---------------------------------------------------------------- boot -- */

async function boot() {
  let online = true;
  try {
    state.config = await api.get("config");
  } catch {
    online = false;
    state.config = { site_name: "", show_images: false, setup_done: true, offline: true };
  }
  const applyConfig = () => { $("#site-name").textContent = state.config.site_name || "BirdNET"; };
  applyConfig();
  navigator.serviceWorker?.controller?.postMessage({ type: "private", on: !!state.config.view_required });
  navigator.serviceWorker?.ready.then((reg) => reg.active?.postMessage({ type: "private", on: !!state.config.view_required }));
  paintUser();
  document.addEventListener("auth-changed", paintUser);
  $("#nav-logout")?.addEventListener("click", () => logout());
  if (state.config.view_required && !state.config.logged_in) {
    showLoginScreen();
    if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
    return;
  }
  document.addEventListener("config-changed", applyConfig);
  await route();
  if (online) {
    connectEvents();
    setStatus();
    setInterval(() => !document.hidden && setStatus(), 30000);
  } else {
    setStatus("off", "Serveren svarer ikke");
  }

  const det = new URL(location.href).searchParams.get("detection");
  if (det) import("./detail.js").then((m) => m.openDetection(Number(det)));
  if (!state.config.setup_done) import("./setup.js").then((m) => m.openSetup());

  if ("serviceWorker" in navigator) {
    const hadController = !!navigator.serviceWorker.controller;
    const reg = navigator.serviceWorker.register("/sw.js", { updateViaCache: "none" }).catch(() => null);
    // A new version took over: offer a reload, and reload by itself on the next navigation,
    // instead of mixing old and new files.
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (!hadController || outdated) return;
      outdated = true;
      toast("Ny version klar", { action: "Genindlæs", href: "#reload", timeout: 15000 });
    });
    // An app left open for days still picks up new versions.
    document.addEventListener("visibilitychange", async () => {
      if (!document.hidden) (await reg)?.update().catch(() => {});
    });
    // Load every view's code now, while it is the same version as the page.
    (window.requestIdleCallback || setTimeout)(() => {
      for (const r of routes) r.load().catch(() => {});
      import("./detail.js").catch(() => {});
    });
    navigator.serviceWorker.addEventListener("message", (e) => {
      if (e.data?.type === "navigate") navigate(e.data.url);
    });
  }
  // Ask once for notifications, after the person has used the app a little.
  document.addEventListener("detection", function ask() {
    document.removeEventListener("detection", ask);
    if (window.Notification && Notification.permission === "default" && matchMedia("(display-mode: standalone)").matches) {
      toast("Vil du have besked om nye arter?", { action: "Ja tak", href: "#notify" });
    }
  });
  document.addEventListener("click", (e) => {
    if (e.target.closest('a[href="#notify"]')) { e.preventDefault(); Notification.requestPermission(); }
    if (e.target.closest('a[href="#reload"]')) { e.preventDefault(); location.reload(); }
  }, true);
}

boot();
