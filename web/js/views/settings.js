// "Indstillinger": a fixed side menu with one sub-page per topic (/indstillinger/<side>).
// Every sub-page is one form that is saved on its own with If-Match, so two open tabs never
// overwrite each other. Nothing is saved until "Gem" is pressed (only the theme applies at once).
import { api } from "../api.js";
import { html, raw, render, $, $$, copyText } from "../util.js";
import { toast, withAuth, refreshAuth, requireLogin, logout, isLoggedIn, role } from "../ui.js";
import { installButton } from "../install.js";
import { state } from "../state.js";
import { PAGES, ORDER, ACCOUNT_PAGES } from "./settings-pages.js";
import { mountAccount } from "./account.js";

export const title = "Indstillinger";

let etag = null;
let settings = null;

/** A viewer (guest) only gets the personal settings of this device. */
function mountViewer(root) {
  document.title = "Indstillinger";
  render(root, html`<header class="page-head"><h1>Indstillinger</h1></header>
    <section class="card stack"><h2>Denne enhed</h2>
      <p class="muted">Du er logget ind som gæst. Resten af indstillingerne er kun for administratoren.</p>
      <div class="row" id="install-row"></div>
      <div class="row between"><span><strong>Tema</strong></span>
        <div class="seg" role="radiogroup" aria-label="Tema">
          ${[["auto", "Automatisk"], ["light", "Lyst"], ["dark", "Mørkt"]].map(([v, l]) => html`<label><input type="radio" name="theme" value="${v}" ${(localStorage.getItem("bn-theme") || "auto") === v ? "checked" : ""}>${l}</label>`)}
        </div></div>
      <div><button class="btn" type="button" id="viewer-logout">Log ud</button> <button class="btn primary" type="button" id="admin-login">Log ind som administrator</button></div>
    </section>`);
  const btn = installButton();
  if (btn) $("#install-row", root).append(btn);
  root.addEventListener("change", (e) => {
    if (e.target.name === "theme") {
      localStorage.setItem("bn-theme", e.target.value);
      document.documentElement.dataset.theme = e.target.value === "auto" ? "" : e.target.value;
    }
  });
  $("#viewer-logout", root).addEventListener("click", () => logout());
  $("#admin-login", root).addEventListener("click", async () => { if (await requireLogin()) location.reload(); });
}

/** A user (not administrator) has no settings, only their own account and this device. */
function mountUser(root) {
  document.title = "Min konto";
  render(root, html`<header class="page-head"><h1>Min konto</h1></header>
    <div class="stack">
      <div id="account-box" class="stack"></div>
      <section class="card stack"><h2>Denne enhed</h2>
        <div class="row" id="install-row"></div>
        <div class="row between"><span><strong>Tema</strong></span>
          <div class="seg" role="radiogroup" aria-label="Tema">
            ${[["auto", "Automatisk"], ["light", "Lyst"], ["dark", "Mørkt"]].map(([v, l]) => html`<label><input type="radio" name="theme" value="${v}" ${(localStorage.getItem("bn-theme") || "auto") === v ? "checked" : ""}>${l}</label>`)}
          </div></div></section>
    </div>`);
  mountAccount($("#account-box", root), { logoutButton: true });
  const btn = installButton();
  if (btn) $("#install-row", root).append(btn);
  root.addEventListener("change", (e) => {
    if (e.target.name === "theme") {
      localStorage.setItem("bn-theme", e.target.value);
      document.documentElement.dataset.theme = e.target.value === "auto" ? "" : e.target.value;
    }
  });
}

export async function mount(root, { params }) {
  if (role() === "viewer") return mountViewer(root);
  if (role() === "user") return mountUser(root);
  const authOn0 = !!state.config?.auth_required;
  const pages = ORDER.filter((k) => authOn0 || !ACCOUNT_PAGES.includes(k));
  const key = pages.includes(params.tab) ? params.tab : "sted";
  const page = PAGES[key];
  const [res] = await Promise.all([api.getWithEtag("settings"), refreshAuth()]);
  settings = res.data;
  etag = res.etag;
  document.title = `${page.title} · Indstillinger`;

  const authOn = !!state.config?.auth_required;
  render(root, html`
    <header class="page-head">
      <h1>${page.title}</h1>
      ${page.form ? html`<div class="row"><span class="unsaved" id="unsaved" hidden>Ikke gemt</span>
        <button class="btn" type="button" id="revert" hidden>Fortryd</button>
        <button class="btn primary" type="submit" form="settings-form" id="save" disabled>Gem</button></div>` : ""}
    </header>
    ${authOn ? html`<div class="authbar" id="authbar" role="status"></div>` : ""}
    <div class="settings">
      <nav class="settings-nav" aria-label="Indstillinger">
        ${pages.map((k) => html`<a href="${k === "sted" ? "/indstillinger" : `/indstillinger/${k}`}" data-link ${k === key ? 'aria-current="page"' : ""}>${PAGES[k].nav || PAGES[k].title}${k === key && page.form ? html`<i class="dirty-dot" id="dirty-dot" hidden title="Ikke gemt"></i>` : ""}</a>`)}
      </nav>
      <div class="settings-body" id="settings-body"></div>
    </div>`);

  const body = $("#settings-body", root);
  const ctx = { get s() { return settings; }, root: body, host: location.hostname, rerender: draw, save, markDirty: () => {} };
  let snapshot = "";
  let formEl = null;
  let cleanups = [];

  function locked() { return authOn && !isLoggedIn(); }

  function paintAuth() {
    const bar = $("#authbar", root);
    if (bar) {
      render(bar, isLoggedIn()
        ? html`<span>Logget ind</span><button class="btn small" type="button" id="do-logout">Log ud</button>`
        : html`<span>Skrivebeskyttet – log ind for at ændre</span><button class="btn small primary" type="button" id="do-login">Log ind</button>`);
      bar.classList.toggle("locked", !isLoggedIn());
    }
    $$("fieldset.lockable", root).forEach((f) => { f.disabled = locked(); });
  }

  function patchOf() { return formPatch(formEl, ctx); }

  function checkDirty() {
    if (!formEl) return;
    const dirty = JSON.stringify(patchOf()) !== snapshot;
    $("#save", root).disabled = !dirty || locked();
    $("#revert", root).hidden = !dirty;
    $("#unsaved", root).hidden = !dirty;
    $("#dirty-dot", root)?.toggleAttribute("hidden", !dirty);
    state.dirty = dirty ? () => true : null;
  }
  ctx.markDirty = checkDirty;

  function draw() {
    cleanups.forEach((c) => c());
    cleanups = [];
    const lock = locked() ? "disabled" : "";
    if (page.form) {
      render(body, html`<form id="settings-form" class="settings-form" autocomplete="off"><fieldset class="lockable plain" ${lock}>${raw(String(page.render(ctx)))}</fieldset></form>`);
      formEl = $("#settings-form", body);
    } else {
      render(body, html`<fieldset class="lockable plain" ${lock}>${raw(String(page.render(ctx)))}</fieldset>`);
      formEl = null;
    }
    const c = page.wire?.(body, ctx);
    if (typeof c === "function") cleanups.push(c);
    if (formEl) {
      applyRules(formEl);
      snapshot = JSON.stringify(patchOf());
      state.dirty = null;
      checkDirty();
    }
  }

  async function save() {
    if (!formEl) return;
    if (!formEl.reportValidity()) return;
    const patch = patchOf();
    const btn = $("#save", root);
    btn.disabled = true;
    try {
      const r = await withAuth(() => api.put("settings", patch, etag));
      if (r === undefined) { checkDirty(); return; }
      settings = r.data;
      etag = r.etag;
      Object.assign(state.config, {
        site_name: settings.site_name, latitude: settings.latitude, longitude: settings.longitude, show_images: settings.show_images,
        image_source: settings.image_source, language: settings.language, freqshift: settings.freqshift,
        minimal_spectrograms: settings.minimal_spectrograms, public_url: settings.public_url,
      });
      document.dispatchEvent(new CustomEvent("config-changed"));
      state.dirty = null;
      draw();
      toast("Gemt ✓");
    } catch (e) {
      toast(e.status === 412 ? e.message : `Kunne ikke gemme: ${e.message}`);
      if (e.status === 412) {
        const fresh = await api.getWithEtag("settings");
        settings = fresh.data; etag = fresh.etag;
      }
      checkDirty();
    }
  }

  draw();
  paintAuth();

  root.addEventListener("input", (e) => { onField(e, ctx); checkDirty(); });
  root.addEventListener("change", (e) => { onField(e, ctx); checkDirty(); });
  root.addEventListener("submit", (e) => { e.preventDefault(); save(); });
  root.addEventListener("click", async (e) => {
    if (e.target.closest("#do-login")) { requireLogin(); return; }
    if (e.target.closest("#do-logout")) { await logout(); toast("Logget ud"); return; }
    if (e.target.closest("#revert")) { draw(); return; }
    const c = e.target.closest("[data-copy]");
    if (c) { copyText(c.dataset.copy)?.then(() => toast("Kopieret")); return; }
    const reset = e.target.closest("[data-reset]");
    if (reset) {
      const input = root.querySelector(`[name="${reset.dataset.reset}"]`);
      if (input) { input.value = reset.dataset.def; input.dispatchEvent(new Event("input", { bubbles: true })); }
    }
  });

  const onAuth = () => { paintAuth(); checkDirty(); };
  document.addEventListener("auth-changed", onAuth);

  // Warn before a reload or close with unsaved changes (in-app navigation is guarded in app.js).
  const beforeUnload = (e) => { if (state.dirty) { e.preventDefault(); e.returnValue = ""; } };
  addEventListener("beforeunload", beforeUnload);

  const poll = setInterval(() => page.poll?.(body, ctx), 15000);
  page.poll?.(body, ctx);

  return () => {
    document.removeEventListener("auth-changed", onAuth);
    removeEventListener("beforeunload", beforeUnload);
    clearInterval(poll);
    cleanups.forEach((c) => c());
    state.dirty = null;
  };
}

/* ------------------------------------------------------------ fields -- */

const FMT = {
  pct: (v) => `${Math.round(v * 100)}%`,
  n2: (v) => Number(v).toLocaleString("da-DK", { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
  s: (v) => `${Number(v).toLocaleString("da-DK")} s`,
  kbps: (v) => `${v} kbit/s`,
  sens: (v) => `${v <= 0.25 ? "Høj" : v <= 0.5 ? "Middel" : "Lav"} (${Math.round(v * 100)}%)`,
  st: (v) => `${v} halvtoner`,
};
export { FMT };

// Live updates of slider read-outs, the log slider for the species filter, and small show/hide rules.
function onField(e, ctx) {
  const el = e.target;
  if (el.type === "range" && el.dataset.fmt) {
    el.closest(".range-field").querySelector("output").textContent = FMT[el.dataset.fmt](el.value);
  }
  if (el.dataset.logFor) {
    const num = el.form.elements[el.dataset.logFor];
    const min = Number(num.min), max = Number(num.max);
    num.value = Number((min * Math.pow(max / min, el.value / 1000)).toPrecision(3));
    num.dispatchEvent(new Event("input", { bubbles: true }));
  } else if (el.name === "sf_thresh") {
    const slider = el.form.querySelector("[data-log-for=sf_thresh]");
    const min = Number(el.min), max = Number(el.max);
    const v = Math.min(max, Math.max(min, Number(el.value) || min));
    if (slider) slider.value = Math.round((1000 * Math.log(v / min)) / Math.log(max / min));
  }
  if (el.form) applyRules(el.form);
  void ctx;
}

/** data-show-if="name=value" shows an element only for that value; data-disable-if="name=a,b" disables it. */
function applyRules(form) {
  for (const t of form.querySelectorAll("[data-show-if]")) {
    const [name, val] = t.dataset.showIf.split("=");
    const src = form.elements[name];
    if (!src) continue;
    t.hidden = (src.type === "checkbox" ? String(src.checked) : src.value) !== val;
  }
  for (const t of form.querySelectorAll("[data-disable-if]")) {
    const [name, vals] = t.dataset.disableIf.split("=");
    const src = form.elements[name];
    if (src) t.disabled = vals.split(",").includes(src.value);
  }
}

function setPath(o, path, v) {
  const ks = path.split(".");
  let t = o;
  for (const k of ks.slice(0, -1)) t = t[k] ??= {};
  t[ks.at(-1)] = v;
}

export function formPatch(form) {
  const patch = {};
  for (const el of form.elements) {
    if (!el.name || el.dataset.local !== undefined) continue;
    if (el.type === "checkbox") setPath(patch, el.name, el.checked);
    else if (el.type === "radio") { if (el.checked) setPath(patch, el.name, el.value); }
    else if (el.type === "number" || el.type === "range") setPath(patch, el.name, el.value === "" ? null : Number(el.value));
    else if (el.dataset.lines !== undefined) setPath(patch, el.name, el.value.split("\n").map((l) => l.trim()).filter(Boolean));
    else setPath(patch, el.name, el.value);
  }
  for (const list of form.querySelectorAll("[data-list]")) {
    setPath(patch, list.dataset.list, [...list.querySelectorAll("[data-sci]")].map((c) => c.dataset.sci));
  }
  const extra = form.querySelector("#extra-streams");
  if (extra) {
    patch.streams = [...extra.querySelectorAll(".stream-row")].map((r) => ({
      name: r.querySelector("[data-k=name]").value.trim(), url: r.querySelector("[data-k=url]").value.trim(), enabled: true,
    })).filter((x) => x.url);
  }
  return patch;
}
