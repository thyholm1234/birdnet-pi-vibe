// The sub-pages of "Indstillinger". Each page has: title, form (true = one form with a Save
// button), render(ctx) → HTML, wire(root, ctx) → optional cleanup, poll(root, ctx).
import { api } from "../api.js";
import { html, raw, render, $, $$, num, bytes, esc, hydrateVars } from "../util.js";
import { toast, withAuth } from "../ui.js";
import { state } from "../state.js";
import { installButton } from "../install.js";
import { FMT } from "./settings.js";

const LANGS = { da: "Dansk", en: "English", de: "Deutsch", sv: "Svenska", no: "Norsk", nl: "Nederlands", fr: "Français", es: "Español", it: "Italiano", fi: "Suomi", pl: "Polski", cs: "Čeština", sk: "Slovenčina", hu: "Magyar", pt: "Português", ro: "Română", ru: "Русский", uk: "Українська", sl: "Slovenščina", tr: "Türkçe", ja: "日本語", ko: "한국어", zh: "中文", th: "ไทย", ar: "العربية", af: "Afrikaans" };

/* ---------------------------------------------------------- building blocks -- */

/** Slider with a read-out, a one-line explanation, BirdNET-Pi's default and a reset link. */
function range({ name, label, value, min, max, step, fmt, def, help }) {
  return html`<div class="field range-field">
    <label for="f-${name}"><span>${label}</span> <output>${FMT[fmt](value)}</output></label>
    <input type="range" id="f-${name}" name="${name}" min="${min}" max="${max}" step="${step}" value="${value}" data-fmt="${fmt}">
    <small>${help} <span class="def">Standard: ${FMT[fmt](def)}</span> <button type="button" class="linklike" data-reset="${name}" data-def="${def}">Nulstil til standard</button></small>
  </div>`;
}

function field(label, name, value, { type = "text", help = "", ...attrs } = {}) {
  const extra = Object.entries(attrs).map(([k, v]) => `${k}="${esc(v)}"`).join(" ");
  return html`<label class="field"><span>${label}</span><input type="${type}" name="${name}" value="${value ?? ""}" ${raw(extra)}>${help ? html`<small>${help}</small>` : ""}</label>`;
}

function switchRow(name, label, checked, help = "") {
  return html`<label class="switch"><span><strong>${label}</strong>${help ? html`<br><small class="muted">${help}</small>` : ""}</span><input type="checkbox" switch name="${name}" ${checked ? "checked" : ""}></label>`;
}

function copyField(text) {
  return html`<div class="copy-field"><code>${text}</code><button type="button" class="icon-btn" data-copy="${text}" aria-label="Kopiér"><svg><use href="#i-copy"/></svg></button></div>`;
}

const section = (heading, ...body) => html`<section class="card stack"><h2>${heading}</h2>${body}</section>`;

const mqttLabel = (m) => (m === "connected" ? "Forbundet" : m === "off" ? "Slået fra" : m === "connecting" ? "Forbinder…" : "Ikke forbundet");

/* ------------------------------------------------------- species list editor -- */

let labelCache = null;
const loadLabels = () => (labelCache ??= api.get("labels").catch(() => []));
const comName = (sci) => state.labelMap?.get(sci) || sci;

function listEditor(name, label, help, items) {
  return html`<div class="field" data-list="${name}">
    <span>${label}</span><small>${help}</small>
    <div class="tag-list">${items.map((sci) => chip(sci))}</div>
    <div class="combo">
      <input type="search" class="combo-input" placeholder="Søg på dansk eller videnskabeligt navn…" aria-label="Tilføj art til ${label}" autocomplete="off" role="combobox" aria-expanded="false">
      <ul class="combo-list" role="listbox" hidden></ul>
    </div>
  </div>`;
}
const chip = (sci) => html`<span class="chip" data-sci="${sci}" title="${sci}">${comName(sci)}<button type="button" aria-label="Fjern ${comName(sci)}"><svg><use href="#i-close"/></svg></button></span>`;

async function wireLists(root) {
  const labels = await loadLabels();
  state.labelMap = new Map(labels.map((l) => [l.sci, l.com]));
  // Names were only known by their scientific name when the chips were drawn.
  for (const c of $$(".tag-list .chip", root)) {
    const sci = c.dataset.sci;
    c.firstChild.textContent = comName(sci);
    c.title = sci;
  }
  for (const box of $$("[data-list]", root)) {
    const input = $(".combo-input", box), list = $(".combo-list", box), tags = $(".tag-list", box);
    let active = -1;
    const close = () => { list.hidden = true; input.setAttribute("aria-expanded", "false"); active = -1; };
    const add = (sci) => {
      if (sci && !tags.querySelector(`[data-sci="${CSS.escape(sci)}"]`)) {
        tags.insertAdjacentHTML("beforeend", chip(sci).toString());
        box.closest("form").dispatchEvent(new Event("input", { bubbles: true }));
      }
      input.value = "";
      close();
    };
    const show = () => {
      const q = input.value.trim().toLowerCase();
      if (!q) { close(); return; }
      const hits = labels.filter((l) => l.com.toLowerCase().includes(q) || l.sci.toLowerCase().includes(q)).slice(0, 8);
      list.innerHTML = hits.map((l, i) => `<li role="option" id="${box.dataset.list}-o${i}" data-sci="${esc(l.sci)}">${esc(l.com)} <em>${esc(l.sci)}</em></li>`).join("")
        || `<li class="none">Ingen arter fundet</li>`;
      list.hidden = false;
      input.setAttribute("aria-expanded", "true");
      active = hits.length ? 0 : -1;
      mark();
    };
    const mark = () => $$("li[role=option]", list).forEach((li, i) => li.setAttribute("aria-selected", String(i === active)));
    input.addEventListener("input", show);
    input.addEventListener("blur", () => setTimeout(close, 150));
    input.addEventListener("keydown", (e) => {
      const n = $$("li[role=option]", list).length;
      if (e.key === "ArrowDown" && n) { active = (active + 1) % n; mark(); e.preventDefault(); }
      else if (e.key === "ArrowUp" && n) { active = (active - 1 + n) % n; mark(); e.preventDefault(); }
      else if (e.key === "Enter") {
        e.preventDefault();
        const li = $$("li[role=option]", list)[active];
        if (li) add(li.dataset.sci);
        else if (input.value.trim()) add(input.value.trim());
      } else if (e.key === "Escape") close();
    });
    list.addEventListener("pointerdown", (e) => { const li = e.target.closest("li[data-sci]"); if (li) { e.preventDefault(); add(li.dataset.sci); } });
    tags.addEventListener("click", (e) => {
      const rm = e.target.closest("button");
      if (rm) { rm.closest("[data-sci]").remove(); box.closest("form").dispatchEvent(new Event("input", { bubbles: true })); }
    });
  }
}

/* ------------------------------------------------------------------ pages -- */

export const PAGES = {};
export const ORDER = ["sted", "genkendelse", "arter", "lyd", "lagring", "notifikationer", "integrationer", "import", "app"];

PAGES.sted = {
  title: "Sted", form: true,
  render({ s }) {
    return section("Hvor står mikrofonen?", html`
      <div class="form-grid">
        ${field("Navn på stedet", "site_name", s.site_name, { placeholder: "Fx Haven" })}
        <label class="field"><span>Sprog for fuglenavne</span><select name="language">${Object.entries(LANGS).map(([k, v]) => html`<option value="${k}" ${s.language === k ? "selected" : ""}>${v}</option>`)}</select></label>
        ${field("Breddegrad", "latitude", s.latitude, { type: "number", step: "0.0001", min: "-90", max: "90", inputmode: "decimal" })}
        ${field("Længdegrad", "longitude", s.longitude, { type: "number", step: "0.0001", min: "-180", max: "180", inputmode: "decimal" })}
      </div>
      <div class="row"><button type="button" class="btn small" id="geo" data-local>Brug min placering</button><a id="osm" class="small" href="https://www.openstreetmap.org/" target="_blank" rel="noopener" hidden>Se stedet på kortet</a></div>
      <p class="muted">Placeringen bruges til kun at foreslå arter, der findes hos dig på denne tid af året. Den er også med, når fund deles med BirdWeather.</p>
      <dl class="kv"><dt>Serverens tidszone</dt><dd id="tz">${state.config?.timezone || "ukendt"}</dd></dl>
      <p class="muted">Tidszonen sættes med <code>TZ</code> i <code>.env</code> og kan ikke ændres her.</p>`);
  },
  wire(root) {
    const osm = $("#osm", root);
    const lat = $("[name=latitude]", root), lon = $("[name=longitude]", root);
    const link = () => {
      const ok = lat.value !== "" && lon.value !== "";
      osm.hidden = !ok;
      if (ok) osm.href = `https://www.openstreetmap.org/?mlat=${lat.value}&mlon=${lon.value}#map=12/${lat.value}/${lon.value}`;
    };
    link();
    lat.addEventListener("input", link); lon.addEventListener("input", link);
    $("#geo", root).addEventListener("click", () => {
      navigator.geolocation?.getCurrentPosition(
        (p) => {
          lat.value = p.coords.latitude.toFixed(4);
          lon.value = p.coords.longitude.toFixed(4);
          lat.dispatchEvent(new Event("input", { bubbles: true }));
          toast("Placering udfyldt – husk at gemme.");
        },
        () => toast("Placeringen kunne ikke hentes."),
        { timeout: 10000 },
      );
    });
    api.get("system").then((s) => { if (s.timezone) $("#tz", root).textContent = `${s.timezone} · ${new Date(s.server_time).toLocaleTimeString("da-DK", { hour: "2-digit", minute: "2-digit" })}`; }).catch(() => {});
  },
};

PAGES.genkendelse = {
  title: "Genkendelse", form: true,
  render({ s }) {
    return section("Hvor sikker skal en fugl være?", html`
      <div class="form-grid">
        ${range({ name: "confidence", label: "Mindste sikkerhed", value: s.confidence, min: 0.1, max: 0.99, step: 0.01, fmt: "pct", def: 0.7, help: "Fund under denne sikkerhed gemmes ikke." })}
        ${range({ name: "sensitivity", label: "Følsomhed", value: s.sensitivity, min: 0.5, max: 1.5, step: 0.05, fmt: "n2", def: 1.25, help: "Højere finder flere (og mere usikre) fugle." })}
        ${range({ name: "overlap", label: "Overlap", value: s.overlap, min: 0, max: 2.5, step: 0.5, fmt: "s", def: 0, help: "Hvor meget hvert lydstykke overlapper det forrige. Mere overlap koster processorkraft." })}
      </div>`) + section("Artsfilter efter sted", html`
      <div class="field range-field">
        <label for="f-sf_thresh"><span>Tærskel</span></label>
        <div class="log-pair">
          <input type="number" id="f-sf_thresh" name="sf_thresh" min="0.0005" max="0.99" step="any" value="${s.sf_thresh}" required>
          <input type="range" min="0" max="1000" step="1" value="${Math.round(1000 * Math.log(s.sf_thresh / 0.0005) / Math.log(0.99 / 0.0005))}" data-log-for="sf_thresh" aria-label="Tærskel (logaritmisk)" data-local>
        </div>
        <small>Kun arter, der forventes hos dig i denne uge, accepteres. Lavere tærskel tillader flere arter. Værdier fra 0,0005 til 0,99. <span class="def">Standard: 0,03</span> <button type="button" class="linklike" data-reset="sf_thresh" data-def="0.03">Nulstil til standard</button></small>
      </div>
      <div class="row"><button type="button" class="btn small" id="show-filter" data-local>Vis arter der passerer filteret nu</button></div>
      <div id="filter-list"></div>`) + section("Privatliv", html`
      ${switchRow("privacy_filter", "Privatlivsfilter", s.privacy_filter, "Gem aldrig lyd, hvor der høres menneskestemmer.")}
      <div data-show-if="privacy_filter=true">${range({ name: "privacy_threshold", label: "Følsomhed over for stemmer", value: s.privacy_threshold, min: 0.01, max: 0.99, step: 0.01, fmt: "pct", def: 0.3, help: "Lavere værdi sorterer oftere lyd fra, når der muligvis tales." })}</div>`);
  },
  wire(root, { s }) {
    $("#show-filter", root).addEventListener("click", async () => {
      const box = $("#filter-list", root);
      render(box, html`<p class="muted">Henter…</p>`);
      try {
        const f = await api.get("species-filter");
        if (!f.updated) { render(box, html`<p class="notice warn">Genkenderen har ikke meldt listen endnu. Prøv igen om lidt.</p>`); return; }
        const when = new Date(f.updated * 1000).toLocaleTimeString("da-DK", { hour: "2-digit", minute: "2-digit" });
        render(box, html`<div class="stack">
          <p>${!f.filtered ? "Der er ikke sat en placering, så alle arter tillades." : html`<strong>${num(f.count)}</strong> arter passerer filteret i uge ${f.week} (tærskel ${String(f.sf_thresh).replace(".", ",")}).`} <span class="muted">Opdateret kl. ${when} med de gemte indstillinger.</span></p>
          <input type="search" id="filter-q" placeholder="Søg i listen…" aria-label="Søg i listen" data-local>
          <ul class="plain-list" id="filter-items"></ul></div>`);
        const draw = () => {
          const q = $("#filter-q", box).value.trim().toLowerCase();
          const hits = f.species.filter((x) => !q || x.com.toLowerCase().includes(q) || x.sci.toLowerCase().includes(q));
          $("#filter-items", box).innerHTML = hits.slice(0, 300).map((x) => `<li>${esc(x.com)} <em>${esc(x.sci)}</em></li>`).join("")
            + (hits.length > 300 ? `<li class="muted">…og ${hits.length - 300} flere. Brug søgningen.</li>` : "");
        };
        $("#filter-q", box).addEventListener("input", draw);
        draw();
      } catch (e) {
        render(box, html`<p class="notice bad">${e.message}</p>`);
      }
    });
    void s;
  },
};

PAGES.arter = {
  title: "Artslister", nav: "Arter", form: true,
  render({ s }) {
    return section("Hvilke arter tæller?", html`
      ${listEditor("include", "Kun disse arter", "Tom = alle arter, der forventes på stedet. Er listen udfyldt, tæller kun disse.", s.include)}
      ${listEditor("exclude", "Aldrig disse arter", "Fx arter, der ofte forveksles hos dig.", s.exclude)}
      ${listEditor("whitelist", "Tillad altid", "Arter, der skal accepteres, selvom artsfilteret ikke venter dem her. De skal stadig nå den mindste sikkerhed.", s.whitelist)}`);
  },
  wire(root) { wireLists(root); },
};

/* ---- audio sources (status block above the form) ---- */

function streamRow(entry = { name: "", url: "" }) {
  return html`<div class="row stream-row">
    <input data-k="name" value="${entry.name}" placeholder="Navn" aria-label="Navn" class="grow">
    <input data-k="url" value="${entry.url}" placeholder="rtsp://192.168.1.60/audio" aria-label="Adresse">
    <button type="button" class="icon-btn" data-rm-stream aria-label="Fjern"><svg><use href="#i-close"/></svg></button>
  </div>`;
}

PAGES.lyd = {
  title: "Lydkilder og optagelser", nav: "Lyd", form: true,
  render({ s }) {
    return html`
      <section class="card stack">
        <div class="card-head"><h2>Lydkilder</h2><button class="btn small" id="refresh-sources" type="button" data-local>Opdater</button></div>
        <p class="muted">Hvert USB-lydkort bliver automatisk til en stream, som appen, Home Assistant, VLC og andre kan lytte med på.</p>
        <div id="sources" class="stack"><p class="skeleton">&nbsp;</p></div>
        ${switchRow("auto_streams", "Analysér alle lydkort automatisk", s.auto_streams)}
        <div class="field"><span>Ekstra kilder (fx netværksmikrofon eller IP-kamera)</span>
          <div id="extra-streams" class="stack">${s.streams.map((e) => streamRow(e))}</div>
          <div><button type="button" class="btn small" id="add-stream" data-local>Tilføj kilde</button></div>
        </div>
        <p class="muted">Antal lydkanaler sættes med <code>AUDIO_CHANNELS</code> i <code>.env</code>.</p>
      </section>
      ${section("Optagelser", html`
        <div class="form-grid">
          ${range({ name: "clip_seconds", label: "Længde på optagelser", value: s.clip_seconds, min: 3, max: 15, step: 1, fmt: "s", def: 6, help: "Hvor meget lyd der gemmes omkring hvert fund." })}
          <label class="field"><span>Lydformat</span>
            <select name="audio_format">${[["mp3", "MP3"], ["ogg", "Ogg (Opus)"], ["flac", "FLAC (tabsfri)"], ["wav", "WAV (ukomprimeret)"]].map(([v, l]) => html`<option value="${v}" ${s.audio_format === v ? "selected" : ""}>${l}</option>`)}</select>
            <small>Gælder nye optagelser. Gamle beholder deres format.</small></label>
        </div>
        ${range({ name: "audio_bitrate", label: "Kvalitet (kun MP3 og Ogg)", value: s.audio_bitrate, min: 64, max: 320, step: 16, fmt: "kbps", def: 128, help: "Højere kvalitet fylder mere." })}
        ${switchRow("minimal_spectrograms", "Minimalistiske spektrogrammer", s.minimal_spectrograms, "Skjul akser og tal på spektrogrammerne.")}`)}`;
  },
  wire(root, { s }) {
    const extra = $("#extra-streams", root);
    $("#add-stream", root).addEventListener("click", () => { extra.insertAdjacentHTML("beforeend", streamRow().toString()); root.querySelector("form").dispatchEvent(new Event("input", { bubbles: true })); });
    extra.addEventListener("click", (e) => { const rm = e.target.closest("[data-rm-stream]"); if (rm) { rm.closest(".stream-row").remove(); root.querySelector("form").dispatchEvent(new Event("input", { bubbles: true })); } });
    // Bitrate only means something for lossy formats.
    const fmt = root.querySelector("[name=audio_format]"), br = root.querySelector("[name=audio_bitrate]");
    const sync = () => { br.disabled = fmt.value === "flac" || fmt.value === "wav"; };
    sync(); fmt.addEventListener("change", sync);
    $("#refresh-sources", root).addEventListener("click", () => loadSources(root));
    loadSources(root);
    void s;
  },
  poll(root) { loadSources(root); },
};

async function loadSources(root) {
  const box = $("#sources", root);
  if (!box?.isConnected) return;
  const host = location.hostname;
  try {
    const r = await api.get("streams");
    const rtsp = state.config.rtsp_port, hls = state.config.hls_port;
    const analyzer = r.analyzer?.streams || [];
    const cap = r.capture;
    const items = r.streams.filter((x) => !x.raw);
    render(box, html`${diagnose(r)}${items.map((x) => {
      const a = analyzer.find((y) => y.name === x.name);
      const card = cap?.cards?.find((c) => c.stream === x.name);
      return html`<div class="stream-item">
        <div class="row between">
          <strong>${card?.label || x.name}</strong>
          <span class="row">
            <span class="chip ${x.ready ? "ok" : "bad"}">${x.ready ? "Sender" : "Stille"}</span>
            ${a ? html`<span class="chip ${a.connected ? "ok" : "bad"}">${a.connected ? `Analyseres · ${num(a.detections)} fund` : "Analyse afbrudt"}</span>` : html`<span class="muted">Analyseres ikke</span>`}
            <span class="muted">${x.readers} lytter</span>
          </span>
        </div>
        <small class="muted">RTSP (VLC, Home Assistant, Frigate, andre servere)</small>${copyField(`rtsp://${host}:${rtsp}/${x.name}`)}
        <small class="muted">HLS (alle afspillere)</small>${copyField(`http://${host}:${hls}/${x.name}/index.m3u8`)}
        ${a?.error ? html`<p class="notice warn">${a.error}</p>` : ""}
      </div>`;
    })}`);
  } catch (e) {
    render(box, html`<p class="notice bad">Kunne ikke hente lydkilder: ${e.message}</p>`);
  }
}

/** Plain-language explanation of what the capture service found. */
function diagnose(r) {
  const cap = r.capture;
  const notes = [];
  if (!r.hub_online) notes.push(["bad", "Stream-serveren (MediaMTX) svarer ikke. Den genstarter normalt selv – vent et øjeblik."]);
  if (!cap) {
    notes.push(["warn", "Lydkort-tjenesten har ikke meldt sig endnu. Den starter automatisk sammen med resten."]);
  } else {
    if (cap.usb_without_driver?.length) {
      notes.push(["warn", `USB-lydenhed fundet uden driver: ${cap.usb_without_driver.join(", ")}. Der forsøges automatisk at indlæse driveren${cap.driver_error ? ` – det lykkedes ikke (${cap.driver_error}). Kør install.sh på maskinen` : ""}.`]);
    }
    const streaming = r.streams.some((s) => s.ready && !s.raw);
    if (!cap.cards?.length && !cap.usb_without_driver?.length && !streaming) {
      notes.push(["warn", cap.capture_devices
        ? "Der er lydkort, men ingen USB-mikrofon. Sæt AUDIO_DEVICES=all i .env for at bruge de indbyggede."
        : "Ingen mikrofon fundet. Sæt en USB-mikrofon eller et USB-lydkort i – den bliver fundet automatisk inden for få sekunder."]);
    }
    for (const c of cap.cards || []) {
      if (c.state === "error") {
        const busy = /busy/i.test(c.error);
        notes.push(["bad", `${c.label || c.id}: ${busy ? "lydkortet bruges af et andet program (fx den gamle BirdNET-Pi). Stop det, så overtager vi automatisk." : c.error || "kan ikke åbnes – prøver andre indstillinger automatisk."}`]);
      }
    }
  }
  if (r.analyzer && Date.now() / 1000 - r.analyzer.updated > 90) notes.push(["warn", "Fugle-genkenderen har ikke meldt sig i et stykke tid – den genstarter automatisk."]);
  if (!notes.length) return html`<p class="notice">Alt kører ✓ ${r.analyzer?.inference_ms ? html`<span class="muted">(analyse: ${Math.round(r.analyzer.inference_ms)} ms pr. 3 sek. lyd)</span>` : ""}</p>`;
  return html`${notes.map(([kind, text]) => html`<p class="notice ${kind}">${text}</p>`)}`;
}

PAGES.lagring = {
  title: "Lagring", form: true,
  render({ s }) {
    return section("Plads til optagelser", html`
      <div id="disk" class="stack"><p class="skeleton">&nbsp;</p></div>
      <div class="form-grid">
        <label class="field"><span>Slet optagelser ældre end (dage)</span><input name="retention_days" type="number" min="0" step="1" value="${s.retention_days}"><small>0 = gem altid</small></label>
        <label class="field"><span>Behold altid de bedste pr. art</span><input name="keep_best" type="number" min="0" max="100" step="1" value="${s.keep_best}"><small>Gælder både oprydning efter alder og når disken er ved at være fuld.</small></label>
        <label class="field"><span>Hold mindst så meget plads fri (GB)</span><input name="min_free_gb" type="number" min="0" step="0.5" value="${s.min_free_gb}"></label>
      </div>
      <fieldset class="stack plain"><legend><strong>Når disken er fuld</strong></legend>
        <label class="radio"><input type="radio" name="full_disk" value="purge" ${s.full_disk === "purge" ? "checked" : ""}><span>Slet de ældste optagelser (bortset fra de bedste)</span></label>
        <label class="radio"><input type="radio" name="full_disk" value="keep" ${s.full_disk === "keep" ? "checked" : ""}><span>Behold alt og stop med at gemme lyd (fundene gemmes stadig)</span></label>
      </fieldset>
      <p class="muted">Fundene bliver altid i databasen – kun lydfilerne ryddes op.</p>`);
  },
  poll(root) { loadDisk(root); },
  wire(root) { loadDisk(root); },
};

async function loadDisk(root) {
  const disk = $("#disk", root);
  if (!disk?.isConnected) return;
  try {
    const s = await api.get("system");
    if (!s.disk.total) { render(disk, html`<p class="muted">Diskforbrug kendes ikke.</p>`); return; }
    const used = 1 - s.disk.free / s.disk.total;
    render(disk, html`<div class="row between"><span>${bytes(s.disk.total - s.disk.free)} brugt af ${bytes(s.disk.total)}</span><span class="muted">Optagelser: ${bytes(s.clips_bytes)} · Database: ${bytes(s.db_bytes)}</span></div>
      <div class="progress" role="progressbar" aria-valuenow="${Math.round(used * 100)}" aria-valuemax="100" aria-label="Diskforbrug"><span data-p="${used.toFixed(3)}"></span></div>`);
    hydrateVars(disk);
  } catch { /* offline */ }
}

PAGES.notifikationer = {
  title: "Notifikationer", form: true,
  render({ s }) {
    const n = s.notifications;
    return section("Beskeder om fund", html`
      <p class="muted">Genkenderen sender beskeder via <a href="https://github.com/caronc/apprise/wiki" target="_blank" rel="noopener">Apprise</a>, som kender over 100 tjenester (ntfy, Gotify, Telegram, Pushover, Discord, e-mail, webhooks …).</p>
      ${switchRow("notifications.enabled", "Send beskeder", n.enabled)}
      <label class="field"><span>Apprise-adresser (én pr. linje)</span>
        <textarea name="notifications.apprise_urls" data-lines rows="3" spellcheck="false" placeholder="ntfy://ntfy.sh/mit-emne&#10;tgram://bot-token/chat-id">${n.apprise_urls.join("\n")}</textarea>
        <small>Adresserne kan indeholde hemmeligheder og vises derfor skjult efter de er gemt. Lad en skjult linje stå, for at beholde den.</small></label>
      <div class="form-grid">
        ${field("Titel", "notifications.title", n.title)}
        ${field("Tekst", "notifications.body", n.body)}
      </div>
      <p class="muted">Variabler: <code>$comname</code> <code>$sciname</code> <code>$confidence</code> <code>$date</code> <code>$time</code> <code>$listenurl</code> <code>$friendlyurl</code>. De to adresser kræver, at den offentlige adresse er sat under Integrationer.</p>`)
    + section("Hvornår?", html`
      ${switchRow("notifications.new_species", "Første gang en art høres nogensinde", n.new_species)}
      ${switchRow("notifications.new_species_today", "Første gang en art høres i dag", n.new_species_today)}
      ${switchRow("notifications.each_detection", "Hvert eneste fund", n.each_detection, "Kan blive mange beskeder.")}
      ${switchRow("notifications.weekly_report", "Ugerapport hver mandag", n.weekly_report)}
      <label class="field"><span>Mindst så mange sekunder mellem beskeder om samme art</span><input type="number" name="notifications.min_seconds_per_species" min="0" step="1" value="${n.min_seconds_per_species}"></label>
      ${listEditor("notifications.only_species", "Kun disse arter", "Tom = alle arter.", n.only_species)}
      ${listEditor("notifications.exclude_species", "Aldrig disse arter", "", n.exclude_species)}
      <div class="row"><button type="button" class="btn" id="notify-test" data-local>Send testbesked</button><small class="muted" id="notify-hint">Sendes med de gemte indstillinger.</small></div>`)
    + html`<section class="card stack"><h2>Beskeder i browseren</h2><div id="push" class="stack"></div></section>`;
  },
  wire(root, ctx) {
    wireLists(root);
    $("#notify-test", root).addEventListener("click", async () => {
      const btn = $("#notify-test", root);
      btn.disabled = true;
      try {
        const r = await withAuth(() => api.post("notifications/test"));
        if (r) toast("Testbeskeden er sendt ✓");
      } catch (e) {
        toast(`Testbesked: ${e.message}`);
      } finally { btn.disabled = false; }
    });
    root.querySelector("form").addEventListener("input", () => {
      $("#notify-hint", root).textContent = "Du har ændringer, der ikke er gemt. Testen bruger de gemte indstillinger.";
    });
    const push = $("#push", root);
    const paint = () => {
      const p = window.Notification?.permission;
      render(push, !window.Notification
        ? html`<p class="muted">Denne browser understøtter ikke beskeder.</p>`
        : p === "granted" ? html`<p>Slået til på denne enhed. Du får besked om nye arter, når appen ikke er åben.</p>`
        : p === "denied" ? html`<p class="muted">Blokeret i browseren. Slå det til i browserens indstillinger for siden.</p>`
        : html`<p class="muted">Få besked om nye arter på denne enhed, mens appen er lukket.</p><div><button class="btn" type="button" id="push-on">Slå til</button></div>`);
    };
    paint();
    push.addEventListener("click", async (e) => { if (e.target.closest("#push-on")) { await Notification.requestPermission(); paint(); } });
    void ctx;
  },
};

PAGES.integrationer = {
  title: "Integrationer", form: true,
  render({ s }) {
    const https = location.protocol === "https:";
    return section("Home Assistant (MQTT)", html`
      <div class="row between"><p class="muted">En «BirdNET»-enhed dukker automatisk op med sensorer for seneste fugl, dagens fund og en hændelse pr. fund.</p><span class="chip" id="mqtt-status">…</span></div>
      ${switchRow("mqtt.enabled", "Send til Home Assistant", s.mqtt.enabled)}
      <div class="form-grid">
        ${field("MQTT-broker", "mqtt.url", s.mqtt.url, { placeholder: "homeassistant.local:1883" })}
        ${field("Brugernavn", "mqtt.username", s.mqtt.username, { autocomplete: "off" })}
        ${field("Adgangskode", "mqtt.password", s.mqtt.password, { type: "password", autocomplete: "new-password" })}
        ${field("Emne", "mqtt.topic", s.mqtt.topic)}
      </div>
      <div><button type="button" class="btn small" id="mqtt-test" data-local>Test forbindelse</button></div>`)
    + html`<section class="card stack"><h2>Uden MQTT</h2>
        <p class="muted">Sensor via REST (configuration.yaml):</p>
        <pre class="snippet">${restYaml()}</pre>
        <p class="muted">Vis appen i et dashboard: tilføj et «Webside»-kort med adressen</p>
        ${copyField(location.origin)}
        <p class="muted">Står Home Assistant på HTTPS, skal denne app også nås over HTTPS (fx via en omvendt proxy), ellers blokerer browseren siden i kortet.${https ? "" : " Over almindelig HTTP virker login i kortet kun, hvis Home Assistant også bruger HTTP."}</p></section>`
    + section("BirdWeather", html`
      <div class="row between"><p class="muted"><a href="https://app.birdweather.com" target="_blank" rel="noopener">BirdWeather</a> er et verdenskort over fuglelyde. Opret en station på <a href="https://app.birdweather.com/account/stations" target="_blank" rel="noopener">app.birdweather.com/account/stations</a> og indsæt dens token. Stationens placering skal passe med placeringen her.</p><span class="chip" id="bw-status">…</span></div>
      ${switchRow("birdweather.enabled", "Del med BirdWeather", s.birdweather.enabled)}
      ${field("Stationens token", "birdweather.token", s.birdweather.token, { type: "password", autocomplete: "off", spellcheck: "false" })}
      <small class="muted">Når du slår det til, samtykker du til, at lydklip og fund deles med BirdWeather. Fund, der ikke kan sendes, ligger i kø og sendes senere.</small>`)
    + section("Adresser", html`
      <div class="form-grid">
        ${field("Offentlig adresse", "public_url", s.public_url, { type: "url", placeholder: "https://fugle.example.dk", help: "Bruges i links i beskeder og Home Assistant. Tom = PUBLIC_URL fra .env." })}
        ${field("Heartbeat-adresse", "heartbeat_url", s.heartbeat_url, { type: "url", placeholder: "https://hc-ping.com/…", help: "Genkenderen kalder den højst hvert minut, mens den lytter (Healthchecks.io, Uptime Kuma)." })}
      </div>`);
  },
  wire(root) {
    $("#mqtt-test", root).addEventListener("click", async () => {
      const f = root.querySelector("form");
      try {
        const r = await withAuth(() => api.post("mqtt/test", { url: f.elements["mqtt.url"].value, username: f.elements["mqtt.username"].value, password: f.elements["mqtt.password"].value }));
        if (r) toast("Forbindelsen til MQTT virker ✓");
      } catch (e) { toast(`MQTT: ${e.message}`); }
    });
  },
  async poll(root) {
    try {
      const s = await api.get("system");
      const st = $("#mqtt-status", root);
      if (st) { st.textContent = mqttLabel(s.mqtt); st.className = `chip ${s.mqtt === "connected" ? "ok" : s.mqtt === "off" ? "" : "bad"}`; }
      const bw = $("#bw-status", root);
      if (bw) {
        const b = s.birdweather;
        bw.textContent = !b || !b.enabled ? "Slået fra" : b.error ? "Fejl" : b.queued ? `${b.queued} i kø` : b.last_ok ? "Sender" : "Klar";
        bw.className = `chip ${b && b.enabled ? (b.error ? "bad" : "ok") : ""}`;
        bw.title = b?.error || (b?.last_ok ? `Sidst sendt ${new Date(b.last_ok * 1000).toLocaleString("da-DK")}` : "");
      }
    } catch { /* offline */ }
  },
};

function restYaml() {
  return `rest:
  - resource: ${location.origin}/api/ha
    scan_interval: 60
    sensor:
      - name: "Seneste fugl"
        value_template: "{{ value_json.state }}"
        json_attributes: [last, today_detections, today_species]
      - name: "Fugle i dag"
        value_template: "{{ value_json.today_detections }}"`;
}

/* ---- import ---- */

PAGES.import = {
  title: "Import fra den gamle BirdNET-Pi", nav: "Import", form: false,
  render() { return section("Flyt dine gamle data", html`<div id="import" class="stack"></div>`); },
  wire(root) {
    const box = $("#import", root);
    let preview = null, source = null, timer = null;
    const show = async () => {
      if (!box.isConnected) return;
      const st = await api.get("import");
      const job = st.job;
      if (job.state === "running") {
        render(box, html`<p>Importerer… ${num(job.done)} af ${num(job.total)}</p>
          <div class="progress" role="progressbar" aria-valuenow="${job.done}" aria-valuemax="${job.total}"><span data-p="${job.total ? (job.done / job.total).toFixed(3) : 0}"></span></div>`);
        hydrateVars(box);
        clearTimeout(timer);
        timer = setTimeout(show, 1000);
        return;
      }
      const doneMsg = job.state === "done"
        ? html`<p class="notice">Import færdig: ${num(job.imported)} nye fund${job.with_audio ? `, ${num(job.with_audio)} med lyd` : ""}${job.skipped ? `, ${num(job.skipped)} sprunget over (fandtes allerede)` : ""}.</p>`
        : job.state === "error" ? html`<p class="notice bad">Importen fejlede: ${job.error}</p>` : "";
      render(box, html`
        ${doneMsg}
        <p class="muted">Dine gamle fund, optagelser, placering, indstillinger og artslister kan flyttes med. Det er sikkert at importere flere gange – dubletter springes over.</p>
        <div class="two-col">
          <div class="stream-item">
            <strong>Fra den gamle mappe</strong>
            <small class="muted">${st.folder ? "Fundet: den gamle BirdNET-Pi er monteret." : "Sæt LEGACY_DIR i .env til den gamle hjemmemappe (fx /home/pi). install.sh gør det selv, når den finder den."}</small>
            <div><button class="btn small" id="imp-folder" type="button" ${st.folder ? "" : "disabled"}>Se hvad der kan importeres</button></div>
          </div>
          <div class="stream-item">
            <strong>Upload birds.db</strong>
            <small class="muted">Findes på den gamle Pi i BirdNET-Pi/scripts/birds.db (kun fund, ingen lyd).</small>
            <input type="file" id="imp-file" accept=".db,.sqlite,application/octet-stream">
          </div>
        </div>
        <div id="imp-preview"></div>`);
      $("#imp-folder", box)?.addEventListener("click", async () => {
        try { source = "folder"; preview = await withAuth(() => api.post("import/preview", { source })); if (preview) drawPreview(); }
        catch (e) { toast(e.message); }
      });
      $("#imp-file", box).addEventListener("change", async (e) => {
        const file = e.target.files[0];
        if (!file) return;
        render($("#imp-preview", box), html`<p class="muted">Uploader ${bytes(file.size)}…</p>`);
        try { source = "upload"; preview = await withAuth(() => api.upload("import/upload", file)); if (preview) drawPreview(); else render($("#imp-preview", box), html``); }
        catch (err) { render($("#imp-preview", box), html`<p class="notice bad">${err.message}</p>`); }
      });
    };
    const drawPreview = () => {
      const p = preview;
      render($("#imp-preview", box), html`
        <div class="stack mt-4">
          <dl class="kv">
            <dt>Fund</dt><dd>${num(p.rows)}</dd>
            <dt>Periode</dt><dd>${p.first_date} – ${p.last_date}</dd>
            <dt>Arter</dt><dd>${num(p.species)}</dd>
            ${source === "folder" ? html`<dt>Lydfiler</dt><dd>${p.audio_dir ? `${p.audio_found} af ${p.audio_checked} stikprøver fundet` : "Ingen BirdSongs-mappe fundet"}</dd>` : ""}
            ${p.config_file ? html`<dt>Indstillinger</dt><dd>${Object.entries(p.config).map(([k, v]) => `${k}=${v}`).join(", ")}</dd>` : ""}
          </dl>
          ${source === "folder" && p.audio_dir ? html`<fieldset class="stack plain"><legend><strong>Lydfiler</strong></legend>
            <label class="radio"><input type="radio" name="audio" value="link" checked><span>Afspil fra den gamle mappe (ingen kopi, sparer plads)</span></label>
            <label class="radio"><input type="radio" name="audio" value="copy"><span>Kopiér ind (den gamle mappe kan slettes bagefter)</span></label>
            <label class="radio"><input type="radio" name="audio" value="none"><span>Kun fund, ingen lyd</span></label></fieldset>` : ""}
          ${p.config_file && source === "folder" ? html`<label class="switch"><span>Overtag placering, tærskler, lydformat, notifikationer, billedkilde og artslister</span><input type="checkbox" switch id="imp-settings" checked></label>` : ""}
          <div><button class="btn primary" id="imp-start" type="button">Importér ${num(p.rows)} fund</button></div>
        </div>`);
      $("#imp-start", box).addEventListener("click", async () => {
        try {
          await withAuth(() => api.post("import/start", {
            source,
            audio: box.querySelector("[name=audio]:checked")?.value || "none",
            apply_settings: !!$("#imp-settings", box)?.checked,
          }));
          show();
        } catch (e) { toast(e.message); }
      });
    };
    show();
    return () => clearTimeout(timer);
  },
};

/* ---- app and system ---- */

PAGES.app = {
  title: "App og system", nav: "App", form: true,
  render({ s }) {
    const authOn = state.config?.auth_required;
    return html`
      <section class="card stack"><h2>Denne enhed</h2>
        <div class="row" id="install-row"></div>
        <div class="row between"><span><strong>Tema</strong></span>
          <div class="seg" role="radiogroup" aria-label="Tema">
            ${[["auto", "Automatisk"], ["light", "Lyst"], ["dark", "Mørkt"]].map(([v, l]) => html`<label><input type="radio" data-local name="theme" value="${v}" ${(localStorage.getItem("bn-theme") || "auto") === v ? "checked" : ""}>${l}</label>`)}
          </div>
        </div>
        <div><button class="btn small ghost" id="rerun-setup" type="button" data-local>Kør opsætningsguiden igen</button></div>
      </section>`
    + section("Fuglebilleder", html`
      <label class="field"><span>Billedkilde</span>
        <select name="image_source">${[["wikipedia", "Wikipedia"], ["flickr", "Flickr"], ["none", "Ingen billeder"]].map(([v, l]) => html`<option value="${v}" ${s.image_source === v ? "selected" : ""}>${l}</option>`)}</select>
        <small>Billeder hentes, når du er online. Wikipedia kræver ingen nøgle.</small></label>
      <div class="form-grid" data-show-if="image_source=flickr">
        ${field("Flickr API-nøgle", "flickr_api_key", s.flickr_api_key, { type: "password", autocomplete: "off", spellcheck: "false", help: "Opret en nøgle på flickr.com/services/apps. Nøglen bliver på serveren." })}
        ${field("Kun fotos fra bruger (valgfrit)", "flickr_user", s.flickr_user, { help: "Flickr-bruger-id eller e-mail. Tom = alle med fri licens." })}
      </div>`)
    + section("Hør højere fugle", html`
      ${switchRow("freqshift.enabled", "Frekvensforskydning i «Lyt med»", s.freqshift.enabled, "Sænker tonehøjden på live-lyden, så høje fuglestemmer kan høres ved nedsat hørelse. Spektrogrammet viser altid den rigtige frekvens.")}
      <div data-show-if="freqshift.enabled=true">${range({ name: "freqshift.pitch_semitones", label: "Sænkning", value: s.freqshift.pitch_semitones, min: -12, max: 0, step: 1, fmt: "st", def: -5, help: "Kræver HTTPS eller localhost." })}</div>`)
    + section("Login og logning", html`
      ${authOn ? html`<p>Ændringer er beskyttet med en adgangskode. Brug knappen øverst på siden til at logge ind og ud.</p>`
        : html`<p class="notice">Ingen adgangskode er sat, så alle på netværket kan ændre indstillinger. Sæt <code>ADMIN_PASSWORD=din-kode</code> i <code>.env</code> og kør <code>docker compose up -d</code> igen.</p>`}
      <label class="field"><span>Logniveau</span>
        <select name="log_level">${[["error", "Kun fejl"], ["info", "Normal"], ["debug", "Detaljeret"]].map(([v, l]) => html`<option value="${v}" ${s.log_level === v ? "selected" : ""}>${l}</option>`)}</select>
        <small>Gælder genkender og server (docker compose logs).</small></label>`)
    + html`<section class="card stack"><h2>System</h2><dl class="kv" id="sysinfo"></dl></section>`;
  },
  wire(root) {
    const btn = installButton();
    if (btn) $("#install-row", root).append(btn);
    $("#rerun-setup", root).addEventListener("click", () => import("../setup.js").then((m) => m.openSetup(true)));
    root.addEventListener("change", (e) => {
      if (e.target.name === "theme") {
        localStorage.setItem("bn-theme", e.target.value);
        document.documentElement.dataset.theme = e.target.value === "auto" ? "" : e.target.value;
      }
    });
  },
  async poll(root) {
    const el = $("#sysinfo", root);
    if (!el?.isConnected) return;
    try {
      const s = await api.get("system");
      const a = s.analyzer;
      const svc = (k, label) => {
        const x = s.services?.[k];
        return html`<dt>${label}</dt><dd>${x?.ok ? "Kører" : "Ikke set"}${x?.seen ? html` <span class="muted">· sidst set ${new Date(x.seen * 1000).toLocaleTimeString("da-DK", { hour: "2-digit", minute: "2-digit", second: "2-digit" })}</span>` : ""}</dd>`;
      };
      render(el, html`
        <dt>Version</dt><dd>${s.version}</dd>
        <dt>Genkendelsesmodel</dt><dd>${s.model?.name} ${s.model?.version}${s.model?.variant ? ` (${s.model.variant})` : ""}</dd>
        <dt>Fugle-genkender</dt><dd>${a ? `${a.windows ? num(a.windows) + " lydstykker analyseret" : "starter"}${a.inference_ms ? ` · ${Math.round(a.inference_ms)} ms pr. stykke` : ""}${a.species_filter ? ` · ${a.species_filter} mulige arter her` : ""}` : "ikke startet"}</dd>
        ${svc("capture", "Lydoptagelse")}${svc("mediamtx", "Stream-server")}${svc("analyzer", "Genkender")}${svc("api", "Server")}
        <dt>Tidszone</dt><dd>${s.timezone} · ${new Date(s.server_time).toLocaleTimeString("da-DK", { hour: "2-digit", minute: "2-digit" })} <span class="muted">(sættes med TZ i .env)</span></dd>
        <dt>Home Assistant</dt><dd>${mqttLabel(s.mqtt)}</dd>
        <dt>Database</dt><dd>${bytes(s.db_bytes)}</dd>
        <dt>Optagelser</dt><dd>${bytes(s.clips_bytes)}</dd>
        <dt>Disk</dt><dd>${s.disk.free ? `${bytes(s.disk.free)} fri af ${bytes(s.disk.total)}` : "ukendt"}</dd>`);
    } catch { /* offline */ }
  },
};
