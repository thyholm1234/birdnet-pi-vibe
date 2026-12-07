// "Indstillinger": everything on one page, saved per section. Saves send only
// that section's fields with If-Match, so two open tabs never overwrite each other.
import { api } from "../api.js";
import { html, render, $, $$, num, bytes, esc, copyText, hydrateVars, pct } from "../util.js";
import { toast, requireLogin } from "../ui.js";
import { state } from "../state.js";
import { installButton } from "../install.js";

export const title = "Indstillinger";

const LANGS = { da: "Dansk", en: "English", de: "Deutsch", sv: "Svenska", no: "Norsk", nl: "Nederlands", fr: "Français", es: "Español", it: "Italiano", fi: "Suomi", pl: "Polski", cs: "Čeština", sk: "Slovenčina", hu: "Magyar", pt: "Português", ro: "Română", ru: "Русский", uk: "Українська", sl: "Slovenščina", tr: "Türkçe", ja: "日本語", ko: "한국어", zh: "中文", th: "ไทย", ar: "العربية", af: "Afrikaans" };

let etag = null;
let settings = null;

export async function mount(root) {
  const res = await api.getWithEtag("settings");
  settings = res.data;
  etag = res.etag;
  const s = settings;
  const host = location.hostname;
  render(root, html`
    <header class="page-head"><div><p class="eyebrow">Opsætning</p><h1>Indstillinger</h1></div></header>
    <div class="settings">
      <nav class="settings-toc" aria-label="Afsnit">
        <a href="#s-detect">Genkendelse</a><a href="#s-sources">Lydkilder</a><a href="#s-ha">Home Assistant</a><a href="#s-birdweather">BirdWeather</a>
        <a href="#s-species">Artslister</a><a href="#s-storage">Lagring</a><a href="#s-import">Import</a><a href="#s-app">App</a>
      </nav>
      <div class="settings-body">

        <section class="card" id="s-detect" aria-labelledby="h-detect">
          <form data-section class="stack">
            <div class="card-head"><h2 id="h-detect">Sted og genkendelse</h2><button class="btn primary small">Gem</button></div>
            <div class="form-grid">
              <label class="field"><span>Navn på stedet</span><input name="site_name" value="${s.site_name}" placeholder="Fx Haven"></label>
              <label class="field"><span>Sprog for fuglenavne</span><select name="language">${Object.entries(LANGS).map(([k, v]) => html`<option value="${k}" ${s.language === k ? "selected" : ""}>${v}</option>`)}</select></label>
              <label class="field"><span>Breddegrad</span><input name="latitude" type="number" step="0.0001" min="-90" max="90" value="${s.latitude ?? ""}" inputmode="decimal"></label>
              <label class="field"><span>Længdegrad</span><input name="longitude" type="number" step="0.0001" min="-180" max="180" value="${s.longitude ?? ""}" inputmode="decimal"></label>
            </div>
            <div class="row"><button type="button" class="btn small" id="geo">Brug min placering</button><small class="muted">Placeringen bruges til kun at foreslå arter, der findes hos dig på denne tid af året.</small></div>
            <div class="form-grid">
              ${range("confidence", "Mindste sikkerhed", s.confidence, 0.1, 0.99, 0.01, pct)}
              ${range("sensitivity", "Følsomhed", s.sensitivity, 0.5, 1.5, 0.05, (v) => Number(v).toFixed(2))}
              ${range("overlap", "Overlap (sek.)", s.overlap, 0, 2.5, 0.5, (v) => `${v} s`)}
              ${range("clip_seconds", "Længde på optagelser", s.clip_seconds, 3, 15, 1, (v) => `${v} s`)}
              ${range("sf_thresh", "Artsfilter-tærskel", s.sf_thresh, 0.01, 0.2, 0.01, (v) => Number(v).toFixed(2))}
            </div>
            <label class="switch"><span><strong>Privatlivsfilter</strong><br><small class="muted">Gem aldrig lyd, hvor der høres menneskestemmer.</small></span><input type="checkbox" switch name="privacy_filter" ${s.privacy_filter ? "checked" : ""}></label>
          </form>
        </section>

        <section class="card" id="s-sources" aria-labelledby="h-sources">
          <div class="card-head"><h2 id="h-sources">Lydkilder og streams</h2><button class="btn small" id="refresh-sources" type="button">Opdater</button></div>
          <p class="muted">Hvert USB-lydkort bliver automatisk til en stream, som appen, Home Assistant, VLC og andre kan lytte med på – så mange steder du vil.</p>
          <div id="sources" class="stack mt-4"><p class="skeleton">&nbsp;</p></div>
          <form data-section class="stack mt-4">
            <label class="switch"><span><strong>Analysér alle lydkort automatisk</strong></span><input type="checkbox" switch name="auto_streams" ${s.auto_streams ? "checked" : ""}></label>
            <div class="field"><span>Ekstra kilder (fx netværksmikrofon eller IP-kamera)</span>
              <div id="extra-streams" class="stack"></div>
              <div class="row"><button type="button" class="btn small" id="add-stream">Tilføj kilde</button><button class="btn primary small">Gem</button></div>
            </div>
          </form>
        </section>

        <section class="card" id="s-ha" aria-labelledby="h-ha">
          <form data-section="mqtt" class="stack">
            <div class="card-head"><h2 id="h-ha">Home Assistant</h2><span class="chip" id="mqtt-status">…</span></div>
            <p class="muted">Via MQTT dukker en «BirdNET»-enhed automatisk op i Home Assistant med sensorer for seneste fugl, dagens fund og en hændelse for hvert fund.</p>
            <label class="switch"><span><strong>Send til Home Assistant (MQTT)</strong></span><input type="checkbox" switch name="enabled" ${s.mqtt.enabled ? "checked" : ""}></label>
            <div class="form-grid">
              <label class="field"><span>MQTT-broker</span><input name="url" value="${s.mqtt.url}" placeholder="homeassistant.local:1883"></label>
              <label class="field"><span>Brugernavn</span><input name="username" value="${s.mqtt.username}" autocomplete="off"></label>
              <label class="field"><span>Adgangskode</span><input name="password" type="password" value="${s.mqtt.password}" autocomplete="new-password"></label>
              <label class="field"><span>Emne</span><input name="topic" value="${s.mqtt.topic}"></label>
            </div>
            <div class="row"><button type="button" class="btn small" id="mqtt-test">Test forbindelse</button><button class="btn primary small">Gem</button></div>
            <details>
              <summary>Uden MQTT: REST-sensor, live-lyd og dashboard</summary>
              <div class="stack mt-4">
                <p class="muted">Sensor via REST (configuration.yaml):</p>
                <pre class="snippet">${restYaml()}</pre>
                <p class="muted">Vis appen i et dashboard: tilføj et «Webside»-kort med adressen</p>
                ${copyField(location.origin)}
              </div>
            </details>
          </form>
        </section>

        <section class="card" id="s-birdweather" aria-labelledby="h-bw">
          <form data-section="birdweather" class="stack">
            <div class="card-head"><h2 id="h-bw">BirdWeather</h2><span class="chip" id="bw-status">…</span></div>
            <p class="muted"><a href="https://app.birdweather.com" target="_blank" rel="noopener">BirdWeather</a> er et verdenskort over fuglelyde. Din station sender lydklip og fund dertil. Opret en konto, tilføj en station på <a href="https://app.birdweather.com/account/stations" target="_blank" rel="noopener">app.birdweather.com/account/stations</a>, og indsæt stationens token her. Stationens placering på BirdWeather skal passe med placeringen i denne app.</p>
            <label class="switch"><span><strong>Del med BirdWeather</strong></span><input type="checkbox" switch name="enabled" ${s.birdweather.enabled ? "checked" : ""}></label>
            <label class="field"><span>Stationens token</span><input name="token" type="password" value="${s.birdweather.token}" autocomplete="off" spellcheck="false"></label>
            <small class="muted">Når du slår det til, samtykker du til, at lydklip og fund deles med BirdWeather. Menneskestemmer sorteres fra, før lyd gemmes (hvis privatlivsfilteret er slået til). Fund, der ikke kan sendes, ligger i kø og sendes senere.</small>
            <div class="row"><button class="btn primary small">Gem</button></div>
          </form>
        </section>

        <section class="card" id="s-species" aria-labelledby="h-species">
          <form data-section class="stack">
            <div class="card-head"><h2 id="h-species">Artslister</h2><button class="btn primary small">Gem</button></div>
            <datalist id="labels"></datalist>
            ${listEditor("include", "Kun disse arter", "Tom = alle arter, der forventes på stedet.", s.include)}
            ${listEditor("exclude", "Aldrig disse arter", "Fx arter, der ofte forveksles hos dig.", s.exclude)}
          </form>
        </section>

        <section class="card" id="s-storage" aria-labelledby="h-storage">
          <form data-section class="stack">
            <div class="card-head"><h2 id="h-storage">Lagring</h2><button class="btn primary small">Gem</button></div>
            <div id="disk" class="stack"></div>
            <div class="form-grid">
              <label class="field"><span>Slet optagelser ældre end (dage)</span><input name="retention_days" type="number" min="0" value="${s.retention_days}"><small>0 = gem altid</small></label>
              <label class="field"><span>Behold altid de bedste pr. art</span><input name="keep_best" type="number" min="0" max="100" value="${s.keep_best}"></label>
              <label class="field"><span>Hold mindst så meget plads fri (GB)</span><input name="min_free_gb" type="number" min="0" step="0.5" value="${s.min_free_gb}"></label>
            </div>
            <small class="muted">Fundene bliver altid i databasen – kun lydfilerne ryddes op.</small>
          </form>
        </section>

        <section class="card" id="s-import" aria-labelledby="h-import">
          <div class="card-head"><h2 id="h-import">Import fra den gamle BirdNET-Pi</h2></div>
          <div id="import" class="stack"></div>
        </section>

        <section class="card" id="s-app" aria-labelledby="h-app">
          <div class="card-head"><h2 id="h-app">App</h2></div>
          <div class="stack">
            <div class="row" id="install-row"></div>
            <div class="row between"><span><strong>Tema</strong></span>
              <div class="seg" role="radiogroup" aria-label="Tema">
                ${[["auto", "Automatisk"], ["light", "Lyst"], ["dark", "Mørkt"]].map(([v, l]) => html`<label><input type="radio" name="theme" value="${v}" ${(localStorage.getItem("bn-theme") || "auto") === v ? "checked" : ""}>${l}</label>`)}
              </div>
            </div>
            <form data-section class="stack">
              <label class="switch"><span><strong>Vis fuglebilleder</strong><br><small class="muted">Hentes fra Wikipedia, når du er online.</small></span><input type="checkbox" switch name="show_images" ${s.show_images ? "checked" : ""}></label>
            </form>
            <div class="row">
              ${state.config.auth_required ? html`<button class="btn small" id="logout" type="button">Log ud</button>` : html`<small class="muted">Tip: sæt ADMIN_PASSWORD for at beskytte indstillingerne.</small>`}
              <button class="btn small ghost" id="rerun-setup" type="button">Kør opsætningsguiden igen</button>
            </div>
            <dl class="kv" id="sysinfo"></dl>
          </div>
        </section>
      </div>
    </div>`);

  hydrateVars(root);
  wireForms(root);
  wireSources(root, host);
  wireImport(root);
  wireLists(root);
  loadSystem(root);
  const btn = installButton();
  if (btn) $("#install-row", root).append(btn);

  root.addEventListener("input", (e) => {
    if (e.target.type === "range") e.target.closest(".range-field").querySelector("output").textContent = e.target.dataset.fmt === "pct" ? pct(e.target.value) : e.target.value;
  });
  root.addEventListener("change", (e) => {
    if (e.target.name === "theme") {
      localStorage.setItem("bn-theme", e.target.value);
      document.documentElement.dataset.theme = e.target.value === "auto" ? "" : e.target.value;
    }
  });
  $("#geo", root).addEventListener("click", () => {
    navigator.geolocation?.getCurrentPosition(
      (p) => {
        root.querySelector("[name=latitude]").value = p.coords.latitude.toFixed(4);
        root.querySelector("[name=longitude]").value = p.coords.longitude.toFixed(4);
        toast("Placering udfyldt – husk at gemme.");
      },
      () => toast("Placeringen kunne ikke hentes."),
      { timeout: 10000 },
    );
  });
  $("#logout", root)?.addEventListener("click", async () => {
    await api.post("logout");
    state.config.logged_in = false;
    toast("Logget ud");
  });
  $("#rerun-setup", root).addEventListener("click", () => import("../setup.js").then((m) => m.openSetup(true)));
  $("#mqtt-test", root).addEventListener("click", async () => {
    const fd = new FormData(root.querySelector("[data-section=mqtt]"));
    if (!(await requireLogin())) return;
    try {
      await api.post("mqtt/test", { url: fd.get("url"), username: fd.get("username"), password: fd.get("password") });
      toast("Forbindelsen til MQTT virker ✓");
    } catch (e) {
      toast(`MQTT: ${e.message}`);
    }
  });
  const poll = setInterval(() => loadSystem(root), 15000);
  return () => clearInterval(poll);
}

function range(name, label, value, min, max, step, fmt) {
  return html`<label class="field range-field"><span>${label} <output>${fmt(value)}</output></span>
    <input type="range" name="${name}" min="${min}" max="${max}" step="${step}" value="${value}" data-fmt="${fmt === pct ? "pct" : ""}"></label>`;
}

function copyField(text) {
  return html`<div class="copy-field"><code>${text}</code><button type="button" class="icon-btn" data-copy="${text}" aria-label="Kopiér"><svg><use href="#i-copy"/></svg></button></div>`;
}

function listEditor(name, label, help, items) {
  return html`<div class="field" data-list="${name}">
    <span>${label}</span><small>${help}</small>
    <div class="tag-list">${items.map((sci) => tag(sci))}</div>
    <div class="row"><input list="labels" placeholder="Skriv et artsnavn…" aria-label="Tilføj art til ${label}"><button type="button" class="btn small" data-add>Tilføj</button></div>
  </div>`;
}
const tag = (sci) => html`<span class="chip" data-sci="${sci}">${sci}<button type="button" aria-label="Fjern ${sci}"><svg><use href="#i-close"/></svg></button></span>`;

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

/* ---------------------------------------------------------- saving -- */

function formPatch(form) {
  const patch = {};
  for (const el of form.elements) {
    if (!el.name || el.closest("[data-list]") || el.name === "theme") continue;
    if (el.type === "checkbox") patch[el.name] = el.checked;
    else if (el.type === "number" || el.type === "range") patch[el.name] = el.value === "" ? null : Number(el.value);
    else patch[el.name] = el.value;
  }
  for (const list of form.querySelectorAll("[data-list]")) {
    patch[list.dataset.list] = [...list.querySelectorAll("[data-sci]")].map((c) => c.dataset.sci);
  }
  const extra = form.querySelector("#extra-streams");
  if (extra) {
    patch.streams = [...extra.querySelectorAll(".stream-row")].map((r) => ({
      name: r.querySelector("[data-k=name]").value.trim(), url: r.querySelector("[data-k=url]").value.trim(), enabled: true,
    })).filter((x) => x.url);
  }
  if (form.dataset.section === "mqtt") return { mqtt: { ...settings.mqtt, ...patch } };
  if (form.dataset.section === "birdweather") return { birdweather: { ...settings.birdweather, ...patch } };
  return patch;
}

async function save(form) {
  if (!(await requireLogin())) return;
  try {
    const r = await api.put("settings", formPatch(form), etag);
    settings = r.data;
    etag = r.etag;
    Object.assign(state.config, { site_name: settings.site_name, latitude: settings.latitude, longitude: settings.longitude, show_images: settings.show_images, language: settings.language });
    document.dispatchEvent(new CustomEvent("config-changed"));
    toast("Gemt ✓");
  } catch (e) {
    toast(e.status === 412 ? e.message : `Kunne ikke gemme: ${e.message}`);
    if (e.status === 412) {
      const fresh = await api.getWithEtag("settings");
      settings = fresh.data; etag = fresh.etag;
    }
  }
}

function wireForms(root) {
  for (const form of root.querySelectorAll("form[data-section]")) {
    form.addEventListener("submit", (e) => { e.preventDefault(); save(form); });
  }
  // Switches outside a section with its own button save at once.
  root.querySelector("[name=show_images]").addEventListener("change", (e) => save(e.target.form));
  root.addEventListener("click", (e) => {
    const c = e.target.closest("[data-copy]");
    if (c) copyText(c.dataset.copy)?.then(() => toast("Kopieret"));
  });
}

function wireLists(root) {
  api.get("labels").then((labels) => {
    $("#labels", root).innerHTML = labels.map((l) => `<option value="${esc(l.sci)}">${esc(l.com)}</option>`).join("");
  }).catch(() => {});
  root.addEventListener("click", (e) => {
    const rm = e.target.closest("[data-sci] button");
    if (rm) { rm.closest("[data-sci]").remove(); return; }
    const add = e.target.closest("[data-add]");
    if (!add) return;
    const box = add.closest("[data-list]");
    const input = box.querySelector("input");
    const v = input.value.trim();
    if (v && !box.querySelector(`[data-sci="${CSS.escape(v)}"]`)) box.querySelector(".tag-list").insertAdjacentHTML("beforeend", tag(v).toString());
    input.value = "";
  });
}

/* --------------------------------------------------------- sources -- */

function streamRow(entry = { name: "", url: "" }) {
  return html`<div class="row stream-row">
    <input data-k="name" value="${entry.name}" placeholder="Navn" aria-label="Navn" class="grow">
    <input data-k="url" value="${entry.url}" placeholder="rtsp://192.168.1.60/audio" aria-label="Adresse">
    <button type="button" class="icon-btn" data-rm-stream aria-label="Fjern"><svg><use href="#i-close"/></svg></button>
  </div>`;
}

function wireSources(root, host) {
  const extra = $("#extra-streams", root);
  render(extra, html`${settings.streams.map((e) => streamRow(e))}`);
  $("#add-stream", root).addEventListener("click", () => extra.insertAdjacentHTML("beforeend", streamRow().toString()));
  extra.addEventListener("click", (e) => e.target.closest("[data-rm-stream]")?.closest(".stream-row").remove());
  const load = async () => {
    const box = $("#sources", root);
    try {
      const r = await api.get("streams");
      const rtsp = state.config.rtsp_port, hls = state.config.hls_port;
      const analyzer = r.analyzer?.streams || [];
      const cap = r.capture;
      const items = r.streams.filter((s) => !s.raw);
      const parts = [];
      parts.push(diagnose(r));
      if (items.length) {
        parts.push(html`${items.map((s) => {
          const a = analyzer.find((x) => x.name === s.name);
          const card = cap?.cards?.find((c) => c.stream === s.name);
          return html`<div class="stream-item">
            <div class="row between">
              <strong>${card?.label || s.name}</strong>
              <span class="row">
                <span class="chip ${s.ready ? "ok" : "bad"}">${s.ready ? "Sender" : "Stille"}</span>
                <span class="chip">${s.readers} lytter</span>
                ${a ? html`<span class="chip ${a.connected ? "ok" : "bad"}">${a.connected ? `Analyseres · ${num(a.detections)} fund` : "Analyse afbrudt"}</span>` : html`<span class="chip">Analyseres ikke</span>`}
              </span>
            </div>
            <small class="muted">RTSP (VLC, Home Assistant, Frigate, andre servere)</small>${copyField(`rtsp://${host}:${rtsp}/${s.name}`)}
            <small class="muted">HLS (alle afspillere)</small>${copyField(`http://${host}:${hls}/${s.name}/index.m3u8`)}
            ${a?.error ? html`<p class="notice warn">${a.error}</p>` : ""}
          </div>`;
        })}`);
      }
      render(box, html`${parts}`);
    } catch (e) {
      render(box, html`<p class="notice bad">Kunne ikke hente lydkilder: ${e.message}</p>`);
    }
  };
  $("#refresh-sources", root).addEventListener("click", load);
  load();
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

/* ---------------------------------------------------------- import -- */

function wireImport(root) {
  const box = $("#import", root);
  let preview = null;
  let source = null;
  let poll = null;

  const show = async () => {
    const st = await api.get("import");
    const job = st.job;
    if (job.state === "running") {
      render(box, html`<p>Importerer… ${num(job.done)} af ${num(job.total)}</p>
        <div class="progress" role="progressbar" aria-valuenow="${job.done}" aria-valuemax="${job.total}"><span data-p="${job.total ? (job.done / job.total).toFixed(3) : 0}"></span></div>`);
      hydrateVars(box);
      clearTimeout(poll);
      poll = setTimeout(show, 1000);
      return;
    }
    const doneMsg = job.state === "done"
      ? html`<p class="notice">Import færdig: ${num(job.imported)} nye fund${job.with_audio ? `, ${num(job.with_audio)} med lyd` : ""}${job.skipped ? `, ${num(job.skipped)} sprunget over (fandtes allerede)` : ""}.</p>`
      : job.state === "error" ? html`<p class="notice bad">Importen fejlede: ${job.error}</p>` : "";
    render(box, html`
      ${doneMsg}
      <p class="muted">Dine gamle fund, optagelser, placering og artslister kan flyttes med. Det er sikkert at importere flere gange – dubletter springes over.</p>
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
      if (!(await requireLogin())) return;
      try { source = "folder"; preview = await api.post("import/preview", { source }); drawPreview(); }
      catch (e) { toast(e.message); }
    });
    $("#imp-file", box).addEventListener("change", async (e) => {
      const file = e.target.files[0];
      if (!file || !(await requireLogin())) return;
      render($("#imp-preview", box), html`<p class="muted">Uploader ${bytes(file.size)}…</p>`);
      try { source = "upload"; preview = await api.upload("import/upload", file); drawPreview(); }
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
        ${source === "folder" && p.audio_dir ? html`<fieldset class="stack"><legend>Lydfiler</legend>
          <label><input type="radio" name="audio" value="link" checked> Afspil fra den gamle mappe (ingen kopi, sparer plads)</label>
          <label><input type="radio" name="audio" value="copy"> Kopiér ind (den gamle mappe kan slettes bagefter)</label>
          <label><input type="radio" name="audio" value="none"> Kun fund, ingen lyd</label></fieldset>` : ""}
        ${p.config_file && source === "folder" ? html`<label class="switch"><span>Overtag placering, tærskler og artslister</span><input type="checkbox" switch id="imp-settings" checked></label>` : ""}
        <div><button class="btn primary" id="imp-start" type="button">Importér ${num(p.rows)} fund</button></div>
      </div>`);
    $("#imp-start", box).addEventListener("click", async () => {
      if (!(await requireLogin())) return;
      try {
        await api.post("import/start", {
          source,
          audio: box.querySelector("[name=audio]:checked")?.value || "none",
          apply_settings: !!$("#imp-settings", box)?.checked,
        });
        show();
      } catch (e) { toast(e.message); }
    });
  };
  show();
}

async function loadSystem(root) {
  const el = $("#sysinfo", root);
  if (!el?.isConnected) return;
  try {
    const s = await api.get("system");
    const a = s.analyzer;
    render(el, html`
      <dt>Version</dt><dd>${s.version}</dd>
      <dt>Fugle-genkender</dt><dd>${a ? `${a.windows ? num(a.windows) + " lydstykker analyseret" : "starter"}${a.inference_ms ? ` · ${Math.round(a.inference_ms)} ms pr. stykke` : ""}${a.species_filter ? ` · ${a.species_filter} mulige arter her` : ""}` : "ikke startet"}</dd>
      <dt>Home Assistant</dt><dd>${mqttLabel(s.mqtt)}</dd>
      <dt>Database</dt><dd>${bytes(s.db_bytes)}</dd>
      <dt>Optagelser</dt><dd>${bytes(s.clips_bytes)}</dd>
      <dt>Disk</dt><dd>${s.disk.free ? `${bytes(s.disk.free)} fri af ${bytes(s.disk.total)}` : "ukendt"}</dd>`);
    const st = $("#mqtt-status", root);
    if (st) { st.textContent = mqttLabel(s.mqtt); st.className = `chip ${s.mqtt === "connected" ? "ok" : s.mqtt === "off" ? "" : "bad"}`; }
    const bw = $("#bw-status", root);
    if (bw) {
      const b = s.birdweather;
      bw.textContent = !b || !b.enabled ? "Slået fra" : b.error ? "Fejl" : b.queued ? `${b.queued} i kø` : b.last_ok ? "Sender" : "Klar";
      bw.className = `chip ${b && b.enabled ? (b.error ? "bad" : "ok") : ""}`;
      bw.title = b?.error || (b?.last_ok ? `Sidst sendt ${new Date(b.last_ok * 1000).toLocaleString()}` : "");
    }
    const disk = $("#disk", root);
    if (disk && s.disk.total) {
      const used = 1 - s.disk.free / s.disk.total;
      render(disk, html`<div class="row between"><span>${bytes(s.disk.total - s.disk.free)} brugt af ${bytes(s.disk.total)}</span><span class="muted">Optagelser: ${bytes(s.clips_bytes)}</span></div>
        <div class="progress"><span data-p="${used.toFixed(3)}"></span></div>`);
      hydrateVars(disk);
    }
  } catch { /* offline */ }
}

const mqttLabel = (m) => (m === "connected" ? "Forbundet" : m === "off" ? "Slået fra" : m === "connecting" ? "Forbinder…" : "Ikke forbundet");
