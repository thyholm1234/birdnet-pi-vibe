// "Nu": live waterfall from the shared stream, today's numbers, a live feed and
// the day's activity per species and hour (with sunrise/sunset).
import { api } from "../api.js";
import { html, raw, render, $, $$, num, pct, prettyDate, localDate, addDays, hhmm, sunTimes, hourLabel, speciesHref, ago, hydrateVars } from "../util.js";
import { LiveSpectrogram, LIVE_WINDOWS, GAIN_DEFAULT } from "../spectrogram.js";
import { liveAudio } from "../live.js";
import { avatar, hydratePhotos } from "../images.js";
import { play, markRows } from "../player.js";
import { state } from "../state.js";
import { openDetection } from "../detail.js";
import { hBars } from "../charts.js";

let spectro = null;
let listening = false;

export const title = "Nu";

const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* blocked */ } },
};

function readGain() {
  try {
    const g = JSON.parse(store.get("bn-live-gain") || "null");
    if (g && Number.isFinite(g.min) && Number.isFinite(g.max)) return g;
  } catch { /* ignore */ }
  return { ...GAIN_DEFAULT };
}

export async function mount(root, { query }) {
  let date = query.get("date") || localDate();
  const savedWin = Number(store.get("bn-live-window"));
  const liveWindow = LIVE_WINDOWS.includes(savedWin) ? savedWin : 20;
  const gain = readGain();
  render(root, html`
    <header class="page-head">
      <h1>${state.config?.site_name || "Fuglene omkring dig"}</h1>
      <div class="date-nav" role="group" aria-label="Vælg dag">
        <button class="icon-btn" data-day="-1" aria-label="Forrige dag"><svg><use href="#i-left"/></svg></button>
        <input type="date" id="now-date" value="${date}" max="${localDate()}" aria-label="Dato">
        <button class="icon-btn" data-day="1" aria-label="Næste dag"><svg><use href="#i-right"/></svg></button>
      </div>
    </header>
    <div class="now-grid">
      <section class="card area-live" aria-labelledby="live-h">
        <div class="card-head">
          <h2 id="live-h">Live-spektrogram</h2>
          <div class="row">
            <select id="stream-pick" aria-label="Lydkilde"></select>
            <select id="live-window" aria-label="Tidsvindue">${LIVE_WINDOWS.map((w) => html`<option value="${w}" ${w === liveWindow ? "selected" : ""}>${w} sek.</option>`)}</select>
            <button class="btn small" type="button" popovertarget="gain-pop" id="gain-btn" aria-label="Forstærkning">Forstærkning</button>
            <button class="btn small" id="listen-btn" type="button" aria-pressed="false" hidden><svg><use href="#i-mute"/></svg><span>Lyt med</span></button>
          </div>
        </div>
        <div id="gain-pop" class="popover stack" popover>
          <label class="field range-field"><span>Nedre grænse <output id="gain-min-out">${gain.min} dB</output></span>
            <input type="range" id="gain-min" min="-130" max="-50" step="1" value="${gain.min}"></label>
          <label class="field range-field"><span>Øvre grænse <output id="gain-max-out">${gain.max} dB</output></span>
            <input type="range" id="gain-max" min="-60" max="0" step="1" value="${gain.max}"></label>
          <small class="muted">Sænk den nedre grænse for at se svagere lyde. Sænk den øvre grænse for stærkere farver.</small>
          <button class="btn small" type="button" id="gain-reset">Nulstil</button>
        </div>
        <div class="live-wrap">
          <canvas id="live-canvas" width="960" height="360" aria-label="Live-spektrogram fra mikrofonen"></canvas>
          <div class="live-axis" aria-hidden="true">${[0, 3, 6, 9, 12].map((k, i, a) => html`<span class="${i === 0 ? "first" : i === a.length - 1 ? "last" : ""}" data-v="${k / 12}">${k === 0 ? "0" : k === 12 ? "12 kHz" : k}</span>`)}</div>
          <div class="live-tags" id="live-tags"></div>
          <div class="live-private" id="live-private" hidden>Stemme – skjult</div>
          <div class="live-overlay" id="live-overlay">
            <div class="stack">
              <p id="live-msg">Se fuglesangen live, mens den sker.</p>
              <div><button class="btn primary" id="live-start" type="button"><svg><use href="#i-play"/></svg>Start live</button></div>
            </div>
          </div>
        </div>
        <div class="live-time" id="live-time" aria-hidden="true"></div>
      </section>

      <section class="card area-stats" aria-label="Tal for dagen">
        <div class="stat-row" id="stats">${[1, 2, 3, 4].map(() => html`<div class="stat"><strong class="skeleton">&nbsp;</strong><span>&nbsp;</span></div>`)}</div>
        <p class="muted" id="filtered-note"></p>
        <div class="top-today stack" id="top-today"></div>
      </section>

      <section class="card area-feed" aria-labelledby="feed-h">
        <div class="card-head"><h2 id="feed-h">Seneste fund</h2><a href="/optagelser" data-link class="btn small ghost">Alle</a></div>
        <div class="feed" id="feed" aria-live="polite"></div>
      </section>

      <section class="card area-day" aria-labelledby="day-h">
        <div class="card-head">
          <h2 id="day-h">Aktivitet pr. time <span class="muted" id="now-day">${prettyDate(date)}</span></h2>
          <div class="sun-legend" id="sun-legend"></div>
        </div>
        <div class="heat-scroll" id="heat"></div>
      </section>
    </div>`);

  hydrateVars(root);
  // --- live spectrogram ---
  const onPrivacy = (e) => {
    const sec = e.detail?.seconds || 6;
    spectro?.markPrivate(sec);
    liveAudio.duck(sec);
    const ov = $("#live-private", root);
    if (ov) { ov.hidden = false; clearTimeout(onPrivacy.t); onPrivacy.t = setTimeout(() => { ov.hidden = true; }, sec * 1000); }
  };
  document.addEventListener("privacy", onPrivacy);
  spectro = new LiveSpectrogram($("#live-canvas", root), { windowSeconds: liveWindow });
  liveAudio.setRange(gain.min, gain.max);
  liveAudio.setPitch(state.config?.freqshift?.enabled ? state.config.freqshift.pitch_semitones : 0);
  const drawTime = (w) => render($("#live-time", root), html`<span>−${w} s</span><span>−${Math.round(w * 2 / 3)}</span><span>−${Math.round(w / 3)}</span><span>nu</span>`);
  drawTime(liveWindow);
  $("#live-window", root).addEventListener("change", (e) => {
    const w = Number(e.target.value);
    spectro.setWindow(w);
    drawTime(w);
    store.set("bn-live-window", String(w));
  });
  const applyGain = () => {
    liveAudio.setRange(gain.min, gain.max);
    $("#gain-min-out", root).textContent = `${gain.min} dB`;
    $("#gain-max-out", root).textContent = `${gain.max} dB`;
    store.set("bn-live-gain", JSON.stringify(gain));
  };
  $("#gain-min", root).addEventListener("input", (e) => { gain.min = Number(e.target.value); applyGain(); });
  $("#gain-max", root).addEventListener("input", (e) => { gain.max = Number(e.target.value); applyGain(); });
  $("#gain-reset", root).addEventListener("click", () => {
    Object.assign(gain, GAIN_DEFAULT);
    $("#gain-min", root).value = gain.min; $("#gain-max", root).value = gain.max;
    applyGain();
  });
  const pick = $("#stream-pick", root);
  const streams = await loadStreams(pick);
  const startBtn = $("#live-start", root);
  const listenBtn = $("#listen-btn", root);
  if (!streams.length) {
    $("#live-msg", root).textContent = "Ingen lydkilde endnu. Sæt en USB-mikrofon i – den bliver fundet automatisk.";
    startBtn.hidden = true;
  }
  async function start() {
    const name = pick.value;
    if (!name) return;
    startBtn.setAttribute("aria-disabled", "true");
    $("#live-msg", root).textContent = "Forbinder…";
    try {
      const mode = await liveAudio.start(name, state.config?.live_transport);
      spectro.attach(liveAudio.analyser, liveAudio.ctx.sampleRate);
      liveAudio.listen(listening);
      $("#live-overlay", root).hidden = true;
      listenBtn.hidden = false;
      render($("#live-tags", root), html`<span>${name} · ${mode}</span>`);
      sessionStorage.setItem("bn-live", name);
    } catch (e) {
      $("#live-msg", root).textContent = `Kunne ikke forbinde: ${e.message}`;
    } finally {
      startBtn.removeAttribute("aria-disabled");
    }
  }
  startBtn.addEventListener("click", start);
  pick.addEventListener("change", () => { if (spectro.running) start(); });
  listenBtn.addEventListener("click", () => {
    listening = !listening;
    liveAudio.listen(listening);
    listenBtn.setAttribute("aria-pressed", String(listening));
    render(listenBtn, html`<svg><use href="#i-${listening ? "volume" : "mute"}"/></svg><span>${listening ? "Lytter" : "Lyt med"}</span>`);
  });
  // Resume automatically within the same session (a user gesture already happened).
  if (sessionStorage.getItem("bn-live") && streams.length && navigator.userActivation?.hasBeenActive) start();

  // --- day data ---
  const load = async () => {
    $("#now-day", root).textContent = prettyDate(date);
    let s;
    try {
      s = await api.get("summary", { date });
    } catch {
      render($("#feed", root), html`<div class="empty"><p>Ingen forbindelse til serveren.</p></div>`);
      render($("#stats", root), html``);
      return;
    }
    renderStats(root, s);
    renderFeed(root, s.recent, date === localDate());
    renderHeat(root, s, date);
  };
  const go = (d) => {
    if (d > localDate()) return;
    date = d;
    $("#now-date", root).value = d;
    history.replaceState(null, "", d === localDate() ? "/" : `/?date=${d}`);
    load();
  };
  $$("[data-day]", root).forEach((b) => b.addEventListener("click", () => go(addDays(date, Number(b.dataset.day)))));
  $("#now-date", root).addEventListener("change", (e) => e.target.value && go(e.target.value));
  await load();

  // --- live updates ---
  const onDetection = (e) => {
    if (date !== localDate()) return;
    const d = e.detail;
    const feed = $("#feed", root);
    feed.querySelector(".empty")?.remove();
    feed.insertAdjacentHTML("afterbegin", feedItem(d, true).toString());
    feed.querySelectorAll(".feed-item")[8]?.remove();
    hydratePhotos(feed);
    hydrateVars(feed);
    clearTimeout(onDetection.t);
    onDetection.t = setTimeout(load, 1500); // refresh numbers and the heat map
  };
  document.addEventListener("detection", onDetection);
  const timer = setInterval(() => $$(".feed-item time[data-ts]", root).forEach((t) => (t.textContent = ago(Number(t.dataset.ts)))), 30000);

  root.addEventListener("click", (e) => {
    const p = e.target.closest("[data-play]");
    if (p) {
      e.stopPropagation();
      api.get(`detections/${p.dataset.play}`).then(play);
      return;
    }
    const item = e.target.closest(".feed-item");
    if (item) openDetection(Number(item.dataset.id));
  });

  return () => {
    document.removeEventListener("detection", onDetection);
    document.removeEventListener("privacy", onPrivacy);
    clearInterval(timer);
    spectro?.destroy();
    liveAudio.stop();
    listening = false;
  };
}

async function loadStreams(pick) {
  try {
    const { streams = [] } = await api.get("streams");
    const list = streams.filter((s) => !s.raw && s.ready);
    const saved = sessionStorage.getItem("bn-live");
    render(pick, html`${list.map((s) => html`<option value="${s.name}" ${raw(s.name === saved ? "selected" : "")}>${s.name}</option>`)}`);
    pick.hidden = list.length < 2;
    return list;
  } catch {
    return [];
  }
}

function renderStats(root, s) {
  s.species ??= [];
  const newCount = s.species.filter((x) => x.new).length;
  const top = s.species.slice(0, 5).map((x) => ({ sci: x.sci, com: x.com, count: x.count }));
  const f = s.filtered || {};
  const nf = (f.voice || 0) + (f.sounds || 0) + (f.noise || 0);
  $("#filtered-note", root).textContent = nf ? `${num(nf)} lydstykker sorteret fra${f.voice ? ` (${num(f.voice)} pga. stemmer)` : ""}.` : "";
  render($("#top-today", root), top.length ? html`<h3 class="muted">Mest aktive</h3>${hBars(top, { href: (i) => speciesHref(i.sci) })}` : html``);
  hydrateVars($("#top-today", root));
  render($("#stats", root), html`
    <div class="stat"><strong>${num(s.total)}</strong><span>fund</span></div>
    <div class="stat"><strong>${num(s.species_count)}</strong><span>arter</span></div>
    <div class="stat"><strong>${num(newCount)}</strong><span>nye arter</span></div>
    <div class="stat"><strong>${num(s.all_time.species)}</strong><span>arter i alt</span></div>`);
}

function feedItem(d, fresh = false) {
  return html`
    <article class="feed-item ${fresh ? "fresh" : ""}" data-id="${d.id}">
      ${avatar(d.sci, d.com)}
      <div>
        <div class="name">${d.com} ${d.new_species ? html`<span class="chip new">Ny art</span>` : ""}</div>
        <div class="sub"><time data-ts="${d.ts}" datetime="${d.date}T${d.time}">${hhmm(d.time)}</time> · <span class="conf" data-c="${d.confidence}">${pct(d.confidence)}</span></div>
      </div>
      ${d.audio ? html`<button class="icon-btn" data-play="${d.id}" aria-label="Afspil ${d.com}"><svg><use href="#i-play"/></svg></button>` : html`<span></span>`}
    </article>`;
}

function renderFeed(root, recent, isToday) {
  const feed = $("#feed", root);
  if (!recent.length) {
    render(feed, html`<div class="empty"><svg><use href="#i-bird"/></svg><p>${isToday ? "Ingen fugle hørt endnu i dag." : "Ingen fund denne dag."}</p></div>`);
    return;
  }
  render(feed, html`${recent.map((d) => feedItem(d))}`);
  hydratePhotos(feed);
  hydrateVars(feed);
  markRows();
}

function renderHeat(root, s, date) {
  const box = $("#heat", root);
  const sun = sunTimes(date, state.config?.latitude, state.config?.longitude);
  render($("#sun-legend", root), sun
    ? html`<span><svg><use href="#i-sun"/></svg></span><span>Solopgang ${hourLabel(sun.sunrise)}</span><span>Solnedgang ${hourLabel(sun.sunset)}</span>`
    : html``);
  if (!s.species.length) {
    render(box, html`<div class="empty"><p>Når fuglene synger, ses det her time for time.</p></div>`);
    return;
  }
  const max = Math.max(1, ...s.species.flatMap((x) => x.hours));
  const night = (h) => sun && (h + 1 <= sun.sunrise || h >= sun.sunset);
  const hours = [...Array(24).keys()];
  render(box, html`
    <div class="heat" role="table" aria-label="Fund pr. art og time">
      <span role="columnheader"></span>
      ${hours.map((h) => html`<span class="heat-hour" role="columnheader">${h % 3 === 0 ? String(h).padStart(2, "0") : ""}</span>`)}
      <span class="heat-total" role="columnheader">I alt</span>
      ${s.species.map((sp) => html`
        <a class="heat-name" href="${speciesHref(sp.sci)}" data-link role="rowheader" title="${sp.com} (${sp.sci})">${sp.new ? "★ " : ""}${sp.com}</a>
        ${sp.hours.map((n, h) => html`<span class="heat-cell ${night(h) ? "night" : ""}" role="cell" data-n="${n}" data-v="${Math.sqrt(n / max).toFixed(3)}" title="${sp.com} ${String(h).padStart(2, "0")}:00 – ${n} fund"></span>`)}
        <span class="heat-total" role="cell">${num(sp.count)}</span>`)}
    </div>`);
  hydrateVars(box);
}
