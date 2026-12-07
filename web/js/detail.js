// Detection details in a dialog (opened from anywhere, also via ?detection=<id>).
import { api } from "./api.js";
import { html, render, $, pct, prettyDate, speciesHref, hydrateVars } from "./util.js";
import { avatar, hydratePhotos } from "./images.js";
import { play } from "./player.js";
import { specView, hydrateSpec } from "./specview.js";
import { toast, withAuth, role } from "./ui.js";

const dlg = $("#detail-dialog");

export async function openDetection(id) {
  let d;
  try {
    d = await api.get(`detections/${id}`);
  } catch {
    toast("Fundet findes ikke længere.");
    return;
  }
  render(dlg, html`
    <div class="sheet-body stack">
      <button class="icon-btn sheet-close" data-close aria-label="Luk"><svg><use href="#i-close"/></svg></button>
      <div class="row">
        ${avatar(d.sci, d.com, 64)}
        <div>
          <h2 id="detail-title">${d.com}</h2>
          <p class="muted"><em>${d.sci}</em></p>
        </div>
      </div>
      ${d.audio ? html`
        <div data-spec-id="${d.id}">${specView({ src: d.spectrogram, audio: d.audio, duration: d.duration })}</div>` : html`<p class="notice">${d.private ? "Lyd ikke gemt (stemme i nærheden)." : "Optagelsen er ikke gemt (slettet for at spare plads, eller importeret uden lyd)."}</p>`}
      <dl class="kv">
        <dt>Tid</dt><dd>${prettyDate(d.date)} kl. ${d.time}</dd>
        <dt>Sikkerhed</dt><dd><span class="conf" data-c="${d.confidence}">${pct(d.confidence)}</span></dd>
        <dt>Kilde</dt><dd>${d.source === "legacy" ? "Importeret fra BirdNET-Pi" : d.source}</dd>
        ${d.duration ? html`<dt>Længde</dt><dd>${d.duration.toFixed(1)} s</dd>` : ""}
      </dl>
      <div class="row">
        ${d.audio ? html`<button class="btn primary" data-act="play"><svg><use href="#i-play"/></svg>Afspil</button>
          <a class="btn" href="${d.audio}" download>Hent lyd</a>` : ""}
        <a class="btn" href="${speciesHref(d.sci)}" data-link data-close>Om arten</a>
        <a class="btn ghost" href="https://www.xeno-canto.org/explore?query=${encodeURIComponent(d.sci)}" target="_blank" rel="noopener">Sammenlign på xeno-canto</a>
        ${role() === "viewer" ? "" : html`<button class="btn ghost danger" data-act="delete">Slet</button>`}
      </div>
    </div>`);
  hydratePhotos(dlg);
  hydrateVars(dlg);
  hydrateSpec(dlg);
  dlg.onclick = async (e) => {
    if (e.target.closest("[data-close]")) { dlg.close(); return; }
    const act = e.target.closest("[data-act]")?.dataset.act;
    if (act === "play") play(d);
    if (act === "delete") {
      if (!confirm(`Slet dette fund af ${d.com}? Optagelsen slettes også.`)) return;
      try { if ((await withAuth(() => api.del(`detections/${d.id}`), "user")) === undefined) return; }
      catch (err) { toast(`Kunne ikke slette: ${err.message}`); return; }
      dlg.close();
      document.querySelectorAll(`[data-id="${d.id}"]`).forEach((n) => n.remove());
      toast(`${d.com} slettet`);
    }
  };
  dlg.showModal();
}
