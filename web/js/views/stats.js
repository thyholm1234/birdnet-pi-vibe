// "Statistik": totals over a period, top species, new species and time of day.
import { api } from "../api.js";
import { html, render, $, num, prettyDate, speciesHref, hydrateVars } from "../util.js";
import { barChart, dailySeries, hBars } from "../charts.js";

export const title = "Statistik";

export async function mount(root, { query }) {
  let days = Number(query.get("days")) || 30;
  render(root, html`
    <header class="page-head">
      <h1>Statistik</h1>
      <div class="seg" role="radiogroup" aria-label="Periode">
        ${[[7, "7 dage"], [30, "30 dage"], [90, "90 dage"], [365, "1 år"]].map(([v, l]) => html`
          <label><input type="radio" name="days" value="${v}" ${days === v ? "checked" : ""}>${l}</label>`)}
      </div>
    </header>
    <div id="stats-body" class="two-col"><div class="card skeleton full">&nbsp;</div></div>`);

  const load = async () => {
    const s = await api.get("stats", { days });
    const series = dailySeries(s.daily, days);
    const total = series.reduce((a, d) => a + d.count, 0);
    const every = days <= 7 ? 1 : days <= 30 ? 5 : days <= 90 ? 15 : 60;
    render($("#stats-body", root), html`
      <section class="card full">
        <div class="card-head">
          <h2>Fund pr. dag</h2>
          <span class="muted">${num(total)} fund · linjen viser antal arter</span>
        </div>
        ${barChart(series.map((d) => d.count), {
          labels: series.map((d) => d.label), line: series.map((d) => d.species), labelEvery: every,
          title: "Fund og arter pr. dag", href: (i) => `/?date=${series[i].date}`,
        })}
      </section>
      <section class="card"><div class="card-head"><h2>Mest hørte arter</h2></div>
        ${s.top.length ? hBars(s.top, { href: (i) => speciesHref(i.sci) }) : html`<p class="muted">Ingen fund i perioden.</p>`}
      </section>
      <section class="card"><div class="card-head"><h2>Tid på døgnet</h2></div>
        ${barChart(s.hours, { labels: s.hours.map((_, h) => String(h).padStart(2, "0")), labelEvery: 3, title: "Fund pr. time" })}
      </section>
      <section class="card"><div class="card-head"><h2>Nye arter</h2></div>
        ${s.new_species.length ? html`<ul role="list" class="stack">${s.new_species.map((n) => html`
          <li class="row between"><a href="${speciesHref(n.sci)}" data-link>${n.com}</a><span class="muted">${prettyDate(n.first)}</span></li>`)}</ul>`
          : html`<p class="muted">Ingen nye arter i perioden.</p>`}
      </section>
      ${(s.filtered.voice + s.filtered.sounds + s.filtered.noise) ? html`<section class="card full"><div class="card-head"><h2>Sorteret fra</h2></div>
        <p class="muted">Lydstykker, der er holdt ude af optagelserne i perioden. Der gemmes kun antal, aldrig lyd.</p>
        <dl class="kv"><dt>Menneskestemmer</dt><dd>${num(s.filtered.voice)}</dd><dt>Andre menneskelyde</dt><dd>${num(s.filtered.sounds)}</dd><dt>Anden støj</dt><dd>${num(s.filtered.noise)}</dd></dl></section>` : ""}`);
    hydrateVars(root);
  };
  root.addEventListener("change", (e) => {
    if (e.target.name !== "days") return;
    days = Number(e.target.value);
    history.replaceState(null, "", `/statistik?days=${days}`);
    load();
  });
  await load();
}
