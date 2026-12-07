// "Optagelser": the fast file view. Filters live in the address bar, pages load
// with keyset cursors (constant speed at any depth), rows outside the screen are
// skipped by the browser (content-visibility) and images load lazily.
import { api } from "../api.js";
import { html, render, $, $$, pct, prettyDate, hhmm, speciesHref, debounce, hydrateVars, yieldToMain } from "../util.js";
import { play, markRows, seekPlay } from "../player.js";
import { openDetection } from "../detail.js";
import { toast, withAuth } from "../ui.js";
import { renderClip } from "../spectrogram.js";

export const title = "Optagelser";

export async function mount(root, { query }) {
  const f = {
    q: query.get("q") || "",
    sci: query.get("sci") || "",
    date: query.get("date") || "",
    min_conf: query.get("min_conf") || "",
    sort: query.get("sort") || "",
    audio: query.get("audio") || "",
  };
  render(root, html`
    <header class="page-head">
      <h1>Optagelser</h1>
      <a class="btn small" id="export" href="/api/export.csv" download>Eksporter CSV</a>
    </header>
    <form class="toolbar" id="filters" role="search">
      <input type="search" name="q" placeholder="Søg art…" value="${f.q}" aria-label="Søg efter art" autocomplete="off">
      <input type="date" name="date" value="${f.date}" aria-label="Dato">
      <select name="min_conf" aria-label="Mindste sikkerhed">
        <option value="">Alle sikkerheder</option>
        ${["0.75", "0.85", "0.95"].map((v) => html`<option value="${v}" ${f.min_conf === v ? "selected" : ""}>Over ${pct(v)}</option>`)}
      </select>
      <select name="sort" aria-label="Sortering">
        <option value="">Nyeste først</option>
        <option value="confidence" ${f.sort === "confidence" ? "selected" : ""}>Mest sikre først</option>
      </select>
      <label class="switch"><span class="muted">Kun med lyd</span><input type="checkbox" switch name="audio" value="1" ${f.audio ? "checked" : ""}></label>
      ${f.sci ? html`<span class="chip ok">${f.sci} <button type="button" id="clear-sci" aria-label="Fjern artsfilter"><svg><use href="#i-close"/></svg></button></span>` : ""}
    </form>
    <div id="list"></div>
    <div class="load-more" id="more" aria-live="polite"></div>
    <div class="sentinel" id="sentinel"></div>`);

  const list = $("#list", root);
  const more = $("#more", root);
  let cursor = "";
  let loading = false;
  let done = false;
  let lastDate = null;
  let generation = 0;
  const byId = new Map();

  const params = () => ({ ...f, cursor, limit: 60 });

  async function next() {
    if (loading || done) return;
    loading = true;
    const gen = generation;
    more.textContent = "Henter…";
    try {
      const { items, next } = await api.get("detections", params());
      if (gen !== generation) return;
      cursor = next;
      done = !next;
      await append(items);
      more.textContent = done ? (byId.size ? `${byId.size} optagelser vist` : "") : "";
      if (!byId.size) render(list, html`<div class="empty"><svg><use href="#i-files"/></svg><p>Ingen optagelser matcher.</p></div>`);
    } catch (e) {
      more.textContent = `Kunne ikke hente: ${e.message}`;
    } finally {
      loading = false;
    }
    // Keep filling while the sentinel is still on screen.
    if (!done && isVisible($("#sentinel", root))) next();
  }

  async function append(items) {
    let group = list.lastElementChild?.matches(".day-group") ? list.lastElementChild : null;
    let chunk = "";
    const flush = () => {
      if (!chunk) return;
      $(".rec-list", group).insertAdjacentHTML("beforeend", chunk);
      chunk = "";
    };
    for (const d of items) {
      byId.set(d.id, d);
      if (f.sort !== "confidence" && d.date !== lastDate) {
        flush();
        lastDate = d.date;
        list.insertAdjacentHTML("beforeend", html`<section class="day-group"><h2 class="day-head">${prettyDate(d.date)} <span>${d.date}</span></h2><div class="rec-list"></div></section>`.toString());
        group = list.lastElementChild;
      } else if (!group) {
        list.insertAdjacentHTML("beforeend", `<section class="day-group"><div class="rec-list"></div></section>`);
        group = list.lastElementChild;
      }
      chunk += row(d, f.sort === "confidence").toString();
    }
    flush();
    hydrateVars(list);
    markRows();
    await yieldToMain();
    // Old imports without a picture get one drawn in the browser when they scroll into view.
    for (const c of $$("canvas[data-render]:not([data-done])", list)) { c.dataset.done = "1"; specIO.observe(c); }
  }

  const specIO = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      specIO.unobserve(e.target);
      renderClip(e.target.dataset.render, e.target).catch(() => {});
    }
  }, { rootMargin: "300px" });

  function reset() {
    generation++;
    cursor = ""; done = false; lastDate = null; byId.clear();
    list.replaceChildren();
    const url = new URL(location.href);
    url.search = new URLSearchParams(Object.entries(f).filter(([, v]) => v)).toString();
    history.replaceState(null, "", url);
    $("#export", root).href = `/api/export.csv${f.date ? `?from=${f.date}&to=${f.date}` : ""}`;
    loading = false;
    next();
  }

  const form = $("#filters", root);
  const onFilter = debounce(() => {
    const fd = new FormData(form);
    f.q = fd.get("q").trim(); f.date = fd.get("date"); f.min_conf = fd.get("min_conf"); f.sort = fd.get("sort");
    f.audio = fd.get("audio") ? "1" : "";
    reset();
  }, 200);
  form.addEventListener("input", onFilter);
  form.addEventListener("submit", (e) => e.preventDefault());
  $("#clear-sci", root)?.addEventListener("click", (e) => { f.sci = ""; e.target.closest(".chip").remove(); reset(); });

  const io = new IntersectionObserver((es) => es[0].isIntersecting && next(), { rootMargin: "800px" });
  io.observe($("#sentinel", root));

  root.addEventListener("click", async (e) => {
    const p = e.target.closest("[data-play]");
    if (p) { play(byId.get(Number(p.dataset.play))); return; }
    const del = e.target.closest("[data-del]");
    if (del) {
      const d = byId.get(Number(del.dataset.del));
      if (!confirm(`Slet dette fund af ${d.com}?`)) return;
      try { if ((await withAuth(() => api.del(`detections/${d.id}`), "user")) === undefined) return; }
      catch (err) { toast(`Kunne ikke slette: ${err.message}`); return; }
      $$(`[data-id="${d.id}"]`, root).forEach((n) => n.remove());
      toast(`${d.com} slettet`);
      return;
    }
    const sp = e.target.closest(".rec .spec");
    if (sp) {
      const d = byId.get(Number(sp.closest(".rec").dataset.id));
      if (d?.audio) { const r = sp.getBoundingClientRect(); seekPlay(d, Math.max(0, Math.min(1, (e.clientX - r.left) / r.width))); }
      return;
    }
    const info = e.target.closest("[data-info]");
    if (info) openDetection(Number(info.dataset.info));
  });

  await next();
  return () => { io.disconnect(); specIO.disconnect(); };
}

function isVisible(el) {
  const r = el.getBoundingClientRect();
  return r.top < innerHeight + 800;
}

function row(d, showDate) {
  return html`
    <article class="rec" data-id="${d.id}">
      ${d.audio
        ? html`<button class="icon-btn filled" data-play="${d.id}" aria-label="Afspil ${d.com} ${hhmm(d.time)}"><svg><use href="#i-play"/></svg></button>`
        : html`<span class="icon-btn" aria-hidden="true"></span>`}
      <div>
        <a class="name" href="${speciesHref(d.sci)}" data-link>${d.com}</a>
        <div class="sub"><span>${showDate ? `${prettyDate(d.date)} ` : ""}${hhmm(d.time)}</span><span class="conf" data-c="${d.confidence}">${pct(d.confidence)}</span>${d.legacy ? html`<span class="imported">importeret</span>` : ""}${d.private && !d.audio ? html`<span class="imported">lyd ikke gemt (stemme i nærheden)</span>` : ""}</div>
      </div>
      <div class="spec ${d.audio ? "seekable" : ""}">${d.spectrogram
        ? html`<img src="${d.spectrogram}" alt="" loading="lazy" decoding="async">`
        : d.audio ? html`<canvas data-render="${d.audio}" aria-hidden="true"></canvas>` : ""}<span class="playhead"></span></div>
      <div class="rec-actions">
        <button class="icon-btn" data-info="${d.id}" aria-label="Detaljer om ${d.com}"><svg><use href="#i-more"/></svg></button>
      </div>
    </article>`;
}
