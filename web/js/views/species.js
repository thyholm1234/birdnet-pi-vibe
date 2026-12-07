// "Arter": every species heard, and a page per species.
import { api } from "../api.js";
import { html, render, $, num, pct, prettyDate, speciesHref, debounce, hydrateVars, localDate } from "../util.js";
import { avatar, hydratePhotos, photo, creditLink } from "../images.js";
import { barChart, dailySeries } from "../charts.js";
import { play, markRows } from "../player.js";

export const title = "Arter";

export async function mount(root, { params, query }) {
  if (params.sci) return detail(root, decodeURIComponent(params.sci));
  const period = query.get("period") || "all";
  render(root, html`
    <header class="page-head">
      <div><p class="eyebrow">Artsliste</p><h1>Arter</h1><p id="sp-count">&nbsp;</p></div>
      <div class="row">
        <div class="seg" role="radiogroup" aria-label="Periode">
          ${[["7", "7 dage"], ["30", "30 dage"], ["365", "År"], ["all", "Altid"]].map(([v, l]) => html`
            <label><input type="radio" name="period" value="${v}" ${period === v ? "checked" : ""}>${l}</label>`)}
        </div>
      </div>
    </header>
    <div class="toolbar">
      <input type="search" id="sp-search" placeholder="Find art…" aria-label="Find art" autocomplete="off">
      <select id="sp-sort" aria-label="Sortering">
        <option value="count">Flest fund</option>
        <option value="recent">Senest hørt</option>
        <option value="name">Navn</option>
        <option value="first">Nyeste art</option>
      </select>
    </div>
    <div class="species-grid" id="sp-grid">${[...Array(8)].map(() => html`<div class="sp-card"><span class="avatar skeleton"></span><span class="skeleton">&nbsp;</span></div>`)}</div>`);

  let all = [];
  const grid = $("#sp-grid", root);
  const draw = () => {
    const q = $("#sp-search", root).value.trim().toLowerCase();
    const sort = $("#sp-sort", root).value;
    let list = all.filter((s) => !q || s.com.toLowerCase().includes(q) || s.sci.toLowerCase().includes(q));
    const by = {
      count: (a, b) => b.count - a.count,
      recent: (a, b) => b.last.localeCompare(a.last),
      name: (a, b) => a.com.localeCompare(b.com, "da"),
      first: (a, b) => b.first.localeCompare(a.first),
    }[sort];
    list = list.toSorted(by);
    $("#sp-count", root).textContent = `${num(list.length)} arter`;
    if (!list.length) {
      render(grid, html`<div class="empty full"><svg><use href="#i-bird"/></svg><p>Ingen arter endnu.</p></div>`);
      return;
    }
    render(grid, html`${list.map((s) => html`
      <a class="sp-card" href="${speciesHref(s.sci)}" data-link>
        ${avatar(s.sci, s.com)}
        <div>
          <strong>${s.com}</strong>
          <em>${s.sci}</em>
          <div class="meta"><span>${num(s.count)} fund</span><span>·</span><span>${prettyDate(s.last.slice(0, 10))}</span></div>
        </div>
      </a>`)}`);
    hydratePhotos(grid);
  };
  const load = async (p) => {
    const from = p === "all" ? "" : localDate(new Date(Date.now() - (Number(p) - 1) * 86400000));
    all = await api.get("species", { from });
    draw();
  };
  root.addEventListener("change", (e) => {
    if (e.target.name === "period") {
      history.replaceState(null, "", e.target.value === "all" ? "/arter" : `/arter?period=${e.target.value}`);
      load(e.target.value);
    }
    if (e.target.id === "sp-sort") draw();
  });
  $("#sp-search", root).addEventListener("input", debounce(draw, 120));
  await load(period);
}

const MONTHS = ["jan", "feb", "mar", "apr", "maj", "jun", "jul", "aug", "sep", "okt", "nov", "dec"];

async function detail(root, sci) {
  render(root, html`<p class="skeleton">&nbsp;</p>`);
  let s;
  try {
    s = await api.get(`species/${encodeURIComponent(sci)}`, { days: 60 });
  } catch {
    render(root, html`<div class="empty"><p>Ingen fund af ${sci}.</p><a class="btn" href="/arter" data-link>Til artslisten</a></div>`);
    return;
  }
  const series = dailySeries(s.daily, 60);
  render(root, html`
    <nav class="row" aria-label="Brødkrumme"><a href="/arter" data-link class="btn small ghost"><svg><use href="#i-left"/></svg>Arter</a></nav>
    <header class="sp-hero">
      ${avatar(s.sci, s.com, 128)}
      <div class="stack">
        <div><h1>${s.com}</h1><em>${s.sci}</em></div>
        <div class="row">
          <span class="chip ok">${num(s.count)} fund</span>
          <span class="chip">Først hørt ${prettyDate(s.first)}</span>
          <span class="chip">Senest ${prettyDate(s.last.slice(0, 10))} ${s.last.slice(11, 16)}</span>
          <span class="chip">Bedste ${pct(s.max_conf)}</span>
        </div>
        <div class="row">
          <a class="btn small" href="/optagelser?sci=${encodeURIComponent(s.sci)}" data-link>Alle optagelser</a>
          <a class="btn small ghost" href="https://en.wikipedia.org/wiki/${encodeURIComponent(s.sci.replace(/ /g, "_"))}" target="_blank" rel="noopener">Wikipedia</a>
          <a class="btn small ghost" href="https://www.xeno-canto.org/explore?query=${encodeURIComponent(s.sci)}" target="_blank" rel="noopener">xeno-canto</a>
          <span id="credit"></span>
        </div>
      </div>
    </header>
    <div class="two-col">
      <section class="card full"><div class="card-head"><h2>Bedste optagelser</h2></div>
        <div class="rec-list">${s.best.length ? s.best.map((d) => html`
          <article class="rec" data-id="${d.id}">
            <button class="icon-btn filled" data-play="${d.id}" aria-label="Afspil"><svg><use href="#i-play"/></svg></button>
            <div><span class="name">${prettyDate(d.date)}</span><div class="sub"><span>${d.time.slice(0, 5)}</span><span class="conf" data-c="${d.confidence}">${pct(d.confidence)}</span></div></div>
            <div class="spec">${d.spectrogram ? html`<img src="${d.spectrogram}" alt="" loading="lazy" decoding="async">` : ""}</div>
            <span></span>
          </article>`) : html`<p class="muted">Ingen gemte optagelser.</p>`}</div>
      </section>
      <section class="card"><div class="card-head"><h2>De sidste 60 dage</h2></div>
        ${barChart(series.map((d) => d.count), { labels: series.map((d) => d.label), labelEvery: 10, title: "Fund pr. dag" })}
      </section>
      <section class="card"><div class="card-head"><h2>Tid på døgnet</h2></div>
        ${barChart(s.hours, { labels: s.hours.map((_, h) => String(h).padStart(2, "0")), labelEvery: 3, title: "Fund pr. time" })}
      </section>
      <section class="card"><div class="card-head"><h2>Måneder</h2></div>
        ${barChart(s.months, { labels: MONTHS, title: "Fund pr. måned" })}
      </section>
    </div>`);
  hydratePhotos(root);
  hydrateVars(root);
  markRows();
  photo(s.sci).then((p) => { if (p) $("#credit", root).innerHTML = creditLink(p); });
  const byId = new Map(s.best.map((d) => [d.id, d]));
  root.addEventListener("click", (e) => {
    const b = e.target.closest("[data-play]");
    if (b) play(byId.get(Number(b.dataset.play)));
  });
  document.title = `${s.com} · BirdNET Stream`;
}
