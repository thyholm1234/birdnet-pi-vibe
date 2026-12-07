// Small helpers shared by every view.

const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ESC[c]);

class Raw { constructor(s) { this.s = s; } toString() { return this.s; } }
export const raw = (s) => new Raw(s);

/** Tagged template that escapes every interpolation unless wrapped in raw() or an array of html``. */
export function html(strings, ...values) {
  let out = strings[0];
  values.forEach((v, i) => {
    if (v instanceof Raw) out += v.s;
    else if (Array.isArray(v)) out += v.map((x) => (x instanceof Raw ? x.s : esc(x))).join("");
    else if (v === false || v === null || v === undefined) out += "";
    else out += esc(v);
    out += strings[i + 1];
  });
  return raw(out);
}

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export function render(target, content) {
  target.innerHTML = content instanceof Raw ? content.s : esc(content);
}

const nf = new Intl.NumberFormat("da-DK");
export const num = (n) => nf.format(n ?? 0);
export const pct = (c) => `${Math.round((c ?? 0) * 100)}%`;

export function localDate(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function addDays(dateStr, n) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return localDate(new Date(y, m - 1, d + n));
}

const dayFmt = new Intl.DateTimeFormat("da-DK", { weekday: "long", day: "numeric", month: "long" });
const dayFmtYear = new Intl.DateTimeFormat("da-DK", { weekday: "short", day: "numeric", month: "long", year: "numeric" });
const shortFmt = new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "short" });

export function prettyDate(dateStr) {
  if (!dateStr) return "";
  const today = localDate();
  if (dateStr === today) return "I dag";
  if (dateStr === addDays(today, -1)) return "I går";
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(y, m - 1, d);
  const s = (y === new Date().getFullYear() ? dayFmt : dayFmtYear).format(dt);
  return s.charAt(0).toUpperCase() + s.slice(1);
}
export function shortDate(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return shortFmt.format(new Date(y, m - 1, d));
}

const rtf = new Intl.RelativeTimeFormat("da-DK", { numeric: "auto" });
export function ago(ts) {
  const s = Math.round(ts - Date.now() / 1000);
  const abs = Math.abs(s);
  if (abs < 45) return "lige nu";
  if (abs < 3600) return rtf.format(Math.round(s / 60), "minute");
  if (abs < 86400) return rtf.format(Math.round(s / 3600), "hour");
  return rtf.format(Math.round(s / 86400), "day");
}

export const hhmm = (t) => (t || "").slice(0, 5);

export function bytes(n) {
  if (!n) return "0 B";
  const u = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(i ? 1 : 0)} ${u[i]}`;
}

export function hue(text) {
  let h = 0;
  for (const c of text) h = (h * 31 + c.charCodeAt(0)) % 360;
  return h;
}

export function initials(name) {
  return name.split(/[\s-]+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join("");
}

export const speciesHref = (sci) => `/arter/${encodeURIComponent(sci)}`;

export function debounce(fn, ms = 250) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

/** Yield to the browser between chunks of work to keep interactions snappy (INP). */
export function yieldToMain() {
  if (globalThis.scheduler?.yield) return scheduler.yield();
  return new Promise((r) => setTimeout(r, 0));
}

/**
 * Sunrise and sunset (NOAA approximation) as fractional local hours for a date.
 * Returns null when the sun does not rise or set (polar day/night) or no location.
 */
export function sunTimes(dateStr, lat, lon) {
  if (lat == null || lon == null) return null;
  const [y, m, d] = dateStr.split("-").map(Number);
  const date = new Date(y, m - 1, d, 12);
  const start = new Date(y, 0, 0);
  const doy = Math.floor((date - start) / 86400000);
  const g = (2 * Math.PI / 365) * (doy - 1);
  const decl = 0.006918 - 0.399912 * Math.cos(g) + 0.070257 * Math.sin(g) - 0.006758 * Math.cos(2 * g)
    + 0.000907 * Math.sin(2 * g) - 0.002697 * Math.cos(3 * g) + 0.00148 * Math.sin(3 * g);
  const eqt = 229.18 * (0.000075 + 0.001868 * Math.cos(g) - 0.032077 * Math.sin(g)
    - 0.014615 * Math.cos(2 * g) - 0.040849 * Math.sin(2 * g));
  const rad = Math.PI / 180;
  const cosH = (Math.cos(90.833 * rad) / (Math.cos(lat * rad) * Math.cos(decl))) - Math.tan(lat * rad) * Math.tan(decl);
  if (cosH > 1 || cosH < -1) return null;
  const ha = Math.acos(cosH) / rad;
  const tzOffset = -date.getTimezoneOffset(); // minutes east of UTC
  const noon = 720 - 4 * lon - eqt + tzOffset;
  return { sunrise: (noon - 4 * ha) / 60, sunset: (noon + 4 * ha) / 60 };
}

export const hourLabel = (h) => {
  const hh = Math.floor(h), mm = Math.round((h - hh) * 60);
  return `${String(hh).padStart(2, "0")}:${String(mm % 60).padStart(2, "0")}`;
};

export function copyText(text) {
  return navigator.clipboard?.writeText(text);
}

/** CSP forbids inline style attributes, so data-* values become CSS custom properties. */
export function hydrateVars(root = document) {
  for (const el of root.querySelectorAll("[data-c]")) el.style.setProperty("--c", el.dataset.c);
  for (const el of root.querySelectorAll("[data-p]")) el.style.setProperty("--p", el.dataset.p);
  for (const el of root.querySelectorAll("[data-v]")) el.style.setProperty("--v", el.dataset.v);
}
