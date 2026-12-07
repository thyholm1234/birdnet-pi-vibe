// Optional bird photos from Wikipedia (turned on in Settings). Looked up once per
// species by scientific name and remembered locally; the service worker caches the image.
import { html, initials, hue, esc } from "./util.js";
import { state } from "./state.js";

const KEY = "bn-photos-v1";
const memo = new Map(Object.entries(JSON.parse(localStorage.getItem(KEY) || "{}")));
const inflight = new Map();
let saveTimer;

function remember(sci, value) {
  memo.set(sci, value);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(memo))), 500);
}

export async function photo(sci) {
  if (!state.config?.show_images || !navigator.onLine) return null;
  if (memo.has(sci)) return memo.get(sci);
  if (inflight.has(sci)) return inflight.get(sci);
  const p = (async () => {
    try {
      const res = await fetch(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(sci.replace(/ /g, "_"))}`, {
        headers: { Accept: "application/json" },
      });
      if (!res.ok) { remember(sci, null); return null; }
      const j = await res.json();
      const src = j.thumbnail?.source;
      const value = src && /^https:\/\/upload\.wikimedia\.org\//.test(src)
        ? { src, page: j.content_urls?.desktop?.page || `https://en.wikipedia.org/wiki/${encodeURIComponent(sci)}` }
        : null;
      remember(sci, value);
      return value;
    } catch {
      return null; // offline or blocked: try again another time
    } finally {
      inflight.delete(sci);
    }
  })();
  inflight.set(sci, p);
  return p;
}

/** Avatar markup; call hydratePhotos(root) afterwards to swap in photos. */
export function avatar(sci, com, size = "") {
  return html`<span class="avatar" data-photo="${sci}" data-hue="${hue(sci)}" data-size="${size}" aria-hidden="true">${initials(com || sci)}</span>`;
}

const io = new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    io.unobserve(e.target);
    const el = e.target;
    photo(el.dataset.photo).then((p) => {
      if (!p) return;
      const img = new Image();
      img.alt = "";
      img.decoding = "async";
      img.referrerPolicy = "no-referrer";
      img.onload = () => el.replaceChildren(img);
      img.src = p.src;
      el.dataset.credit = p.page;
    });
  }
}, { rootMargin: "200px" });

export function hydratePhotos(root = document) {
  for (const el of root.querySelectorAll(".avatar[data-hue]:not([data-ready])")) {
    el.dataset.ready = "1";
    el.style.setProperty("--hue", el.dataset.hue);
    if (el.dataset.size) el.style.setProperty("--size", `${el.dataset.size}px`);
    if (state.config?.show_images) io.observe(el);
  }
}

export const creditLink = (p) => (p ? `<a class="photo-credit" href="${esc(p.page)}" target="_blank" rel="noopener">Foto: Wikipedia</a>` : "");
