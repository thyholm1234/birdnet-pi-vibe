// A spectrogram with axes (0–12 kHz left, 0 s … duration below) and a full-screen view.
// Axes are plain HTML on top of the picture, so they stay sharp at any size and work
// with spectrograms of any resolution.
import { html, raw, $, hydrateVars } from "./util.js";
import { state } from "./state.js";
import { renderClip } from "./spectrogram.js";

const KHZ = [0, 3, 6, 9, 12];

/** Markup. Call hydrateSpec(root, {audio}) afterwards to draw clips that came without a picture. */
export function specView({ src, audio, duration, label = "Spektrogram af optagelsen" }) {
  const dur = duration || 0;
  const times = dur ? [0, 0.25, 0.5, 0.75, 1].map((f) => `${(dur * f).toFixed(f === 0 || dur >= 10 ? 0 : 1)}${f === 1 ? " s" : ""}`) : [];
  return html`
    <figure class="specview ${state.config?.minimal_spectrograms ? "minimal" : ""}" data-full="${src || ""}">
      <div class="spec-plot" role="button" tabindex="0" aria-label="${label} – åbn i fuld skærm">
        ${src ? html`<img src="${src}" alt="" decoding="async">` : html`<canvas data-render="${audio || ""}"></canvas>`}
        <span class="playhead"></span>
        <div class="axis-y" aria-hidden="true">${KHZ.map((k, i) => html`<span class="${i === 0 ? "first" : i === 4 ? "last" : ""}" data-v="${k / 12}">${k === 12 ? "12 kHz" : k}</span>`)}</div>
      </div>
      ${times.length ? html`<div class="axis-x" aria-hidden="true">${times.map((t) => html`<span>${t}</span>`)}</div>` : ""}
    </figure>`;
}

export function hydrateSpec(root) {
  hydrateVars(root);
  for (const c of root.querySelectorAll("canvas[data-render]:not([data-done])")) {
    c.dataset.done = "1";
    if (c.dataset.render) renderClip(c.dataset.render, c).catch(() => {});
  }
}

let dlg;
function dialog() {
  if (dlg) return dlg;
  dlg = document.createElement("dialog");
  dlg.className = "sheet spec-full";
  dlg.setAttribute("closedby", "any");
  dlg.setAttribute("aria-label", "Spektrogram i fuld skærm");
  dlg.innerHTML = `<button class="icon-btn sheet-close" type="button" aria-label="Luk"><svg><use href="#i-close"/></svg></button><div class="spec-full-body"></div>`;
  dlg.addEventListener("click", () => dlg.close());
  document.body.append(dlg);
  return dlg;
}

/** Full-resolution view; Esc or a tap closes it. */
export function openFull(el) {
  const d = dialog();
  const body = $(".spec-full-body", d);
  const media = el.querySelector("img, canvas");
  if (!media) return;
  body.replaceChildren();
  const img = new Image();
  img.alt = "Spektrogram";
  img.src = media instanceof HTMLCanvasElement ? media.toDataURL() : media.currentSrc || media.src;
  body.append(img);
  d.showModal();
  d.querySelector("button").focus();
}

/** Delegated: click/Enter on any .spec-plot (not inside a row that seeks instead) opens it. */
document.addEventListener("click", (e) => {
  const plot = e.target.closest(".specview .spec-plot");
  if (plot && !plot.closest("dialog.spec-full")) openFull(plot);
});
document.addEventListener("keydown", (e) => {
  if ((e.key === "Enter" || e.key === " ") && e.target.matches?.(".specview .spec-plot")) { e.preventDefault(); openFull(e.target); }
});
