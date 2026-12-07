// First-run guide: place, language and a check that a microphone is streaming.
import { api } from "./api.js";
import { html, render, $ } from "./util.js";
import { state } from "./state.js";
import { toast, requireLogin } from "./ui.js";

const dlg = $("#setup-dialog");

export async function openSetup(force = false) {
  if (!force && (state.config.setup_done || sessionStorage.getItem("bn-setup-skip"))) return;
  let step = 0;
  const data = { latitude: state.config.latitude ?? "", longitude: state.config.longitude ?? "", site_name: state.config.site_name || "", language: state.config.language || "da" };

  const steps = [
    () => html`
      <h2 id="setup-title">Velkommen 🐦</h2>
      <p>BirdNET Stream lytter med på din mikrofon og fortæller, hvilke fugle der synger. Tre hurtige trin, så kører det.</p>
      <p class="muted">Har du en gammel BirdNET-Pi? Den kan importeres bagefter under Indstillinger → Import.</p>`,
    () => html`
      <h2 id="setup-title">Hvor lytter du?</h2>
      <p class="muted">Placeringen bruges kun til at vide, hvilke arter der findes hos dig på årstiden. Den forlader ikke maskinen.</p>
      <label class="field"><span>Navn på stedet</span><input name="site_name" value="${data.site_name}" placeholder="Fx Haven"></label>
      <div class="form-grid">
        <label class="field"><span>Breddegrad</span><input name="latitude" type="number" step="0.0001" value="${data.latitude}" inputmode="decimal"></label>
        <label class="field"><span>Længdegrad</span><input name="longitude" type="number" step="0.0001" value="${data.longitude}" inputmode="decimal"></label>
      </div>
      <div><button type="button" class="btn small" data-geo>Brug min placering</button></div>`,
    () => html`
      <h2 id="setup-title">Mikrofon</h2>
      <div id="mic-check" class="stack"><p class="muted">Leder efter mikrofoner…</p></div>`,
  ];

  const draw = () => {
    render(dlg, html`
      <form class="stack" method="dialog">
        <div class="steps" aria-hidden="true">${steps.map((_, i) => html`<span class="${i <= step ? "done" : ""}"></span>`)}</div>
        ${steps[step]()}
        <div class="row between">
          <button type="button" class="btn ghost" data-skip>${step === 0 ? "Spring over" : "Tilbage"}</button>
          <button class="btn primary" data-next>${step === steps.length - 1 ? "Færdig" : "Næste"}</button>
        </div>
      </form>`);
    if (step === 2) checkMic();
  };

  const collect = () => {
    for (const el of dlg.querySelectorAll("input[name]")) data[el.name] = el.value;
  };

  async function checkMic() {
    const box = $("#mic-check", dlg);
    if (!box) return;
    try {
      const r = await api.get("streams");
      const live = r.streams.filter((s) => !s.raw && s.ready);
      if (live.length) {
        render(box, html`<p class="notice">Fundet: ${live.map((s) => s.name).join(", ")} ✓</p><p class="muted">Lyden deles som stream, så den også kan bruges i Home Assistant, VLC m.m.</p>`);
      } else {
        const why = r.capture?.usb_without_driver?.length ? "En USB-lydenhed er fundet – driveren indlæses automatisk." : "Sæt en USB-mikrofon eller et USB-lydkort i. Den bliver fundet automatisk.";
        render(box, html`<p class="notice warn">${why}</p><p class="muted">Du kan godt gøre opsætningen færdig nu – fuglene begynder at dukke op, så snart lyden er der.</p>`);
        setTimeout(() => dlg.open && step === 2 && checkMic(), 4000);
      }
    } catch {
      render(box, html`<p class="notice warn">Tjenesterne starter stadig – prøv igen om lidt.</p>`);
    }
  }

  dlg.onclick = (e) => {
    if (e.target.closest("[data-geo]")) {
      navigator.geolocation?.getCurrentPosition((p) => {
        dlg.querySelector("[name=latitude]").value = p.coords.latitude.toFixed(4);
        dlg.querySelector("[name=longitude]").value = p.coords.longitude.toFixed(4);
      }, () => toast("Placeringen kunne ikke hentes – skriv den gerne selv."));
    }
    if (e.target.closest("[data-skip]")) {
      collect();
      if (step === 0) { sessionStorage.setItem("bn-setup-skip", "1"); dlg.close(); return; }
      step--; draw();
    }
  };
  dlg.onsubmit = async (e) => {
    e.preventDefault();
    collect();
    if (step < steps.length - 1) { step++; draw(); return; }
    if (!(await requireLogin())) return;
    const patch = { site_name: data.site_name, setup_done: true };
    if (data.latitude !== "" && data.longitude !== "") { patch.latitude = Number(data.latitude); patch.longitude = Number(data.longitude); }
    try {
      await api.put("settings", patch);
      Object.assign(state.config, patch);
      document.dispatchEvent(new CustomEvent("config-changed"));
      dlg.close();
      toast("Klar! Fuglene dukker op her, efterhånden som de synger.");
    } catch (err) {
      toast(`Kunne ikke gemme: ${err.message}`);
    }
  };
  draw();
  dlg.showModal();
}
