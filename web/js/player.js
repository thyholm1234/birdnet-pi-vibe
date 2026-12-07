// One shared player for every recording in the app, kept across navigation.
import { $, pct, prettyDate, hhmm } from "./util.js";
import { renderClip } from "./spectrogram.js";

const root = $("#player");
const audio = $("audio", root);
const toggle = $(".player-toggle", root);
const spec = $(".player-spec", root);
const img = $("img", spec);
const canvas = $("canvas", spec);
let current = null;
let raf = 0;

function setIcon(playing) {
  toggle.innerHTML = `<svg><use href="#i-${playing ? "pause" : "play"}"/></svg>`;
  toggle.setAttribute("aria-label", playing ? "Pause" : "Afspil");
}

function tick() {
  const p = audio.duration ? audio.currentTime / audio.duration : 0;
  spec.style.setProperty("--progress", p.toFixed(4));
  spec.setAttribute("aria-valuenow", Math.round(p * 100));
  // The same position shows as a playhead on the playing row's / dialog's spectrogram.
  if (current) for (const el of document.querySelectorAll(`[data-id="${current.id}"] .spec, [data-spec-id="${current.id}"]`)) { el.style.setProperty("--progress", p.toFixed(4)); el.dataset.live = "1"; }
  if (!audio.paused) raf = requestAnimationFrame(tick);
}

function markRows() {
  document.querySelectorAll(".rec.playing").forEach((r) => r.classList.remove("playing"));
  if (current) document.querySelectorAll(`[data-id="${current.id}"]`).forEach((r) => r.classList.add("playing"));
  document.querySelectorAll("[data-play]").forEach((b) => {
    const on = current && Number(b.dataset.play) === current.id && !audio.paused;
    b.innerHTML = `<svg><use href="#i-${on ? "pause" : "play"}"/></svg>`;
    b.setAttribute("aria-label", on ? "Pause" : "Afspil");
  });
}

export function play(det) {
  if (!det?.audio) return;
  if (current?.id === det.id) {
    audio.paused ? audio.play() : audio.pause();
    return;
  }
  current = det;
  root.hidden = false;
  $(".player-title", root).textContent = det.com;
  $(".player-sub", root).textContent = `${prettyDate(det.date)} ${hhmm(det.time)} · ${pct(det.confidence)}`;
  canvas.hidden = true;
  if (det.spectrogram) {
    img.hidden = false;
    img.src = det.spectrogram;
  } else {
    img.hidden = true;
    renderClip(det.audio, canvas).catch(() => {});
  }
  audio.src = det.audio;
  audio.play().catch(() => {});
  if ("mediaSession" in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({ title: det.com, artist: det.sci, album: "BirdNET Stream" });
  }
}

/** Start (or continue) playing `det` and jump to a fraction (0–1) of the clip. */
export function seekPlay(det, fraction) {
  if (!det?.audio) return;
  const go = () => { if (audio.duration) { audio.currentTime = fraction * audio.duration; tick(); } };
  if (current?.id !== det.id) {
    play(det);
    audio.addEventListener("loadedmetadata", go, { once: true });
  } else {
    go();
    if (audio.paused) audio.play().catch(() => {});
  }
}

export const isCurrent = (id) => current?.id === id;

toggle.addEventListener("click", () => (audio.paused ? audio.play() : audio.pause()));
$(".player-close", root).addEventListener("click", () => {
  audio.pause();
  root.hidden = true;
  current = null;
  markRows();
});
audio.addEventListener("play", () => { setIcon(true); cancelAnimationFrame(raf); tick(); markRows(); });
audio.addEventListener("pause", () => { setIcon(false); markRows(); });
audio.addEventListener("ended", () => { setIcon(false); spec.style.setProperty("--progress", 1); markRows(); });

function seek(clientX) {
  const r = spec.getBoundingClientRect();
  if (audio.duration) audio.currentTime = Math.max(0, Math.min(1, (clientX - r.left) / r.width)) * audio.duration;
  tick();
}
spec.addEventListener("pointerdown", (e) => { seek(e.clientX); spec.setPointerCapture(e.pointerId); });
spec.addEventListener("pointermove", (e) => { if (spec.hasPointerCapture(e.pointerId)) seek(e.clientX); });
spec.addEventListener("keydown", (e) => {
  if (!audio.duration) return;
  if (e.key === "ArrowRight") audio.currentTime = Math.min(audio.duration, audio.currentTime + 0.5);
  else if (e.key === "ArrowLeft") audio.currentTime = Math.max(0, audio.currentTime - 0.5);
  else return;
  e.preventDefault();
  tick();
});

// Space toggles the player when not typing.
document.addEventListener("keydown", (e) => {
  if (e.code !== "Space" || root.hidden || e.target.closest("input, textarea, select, button, [contenteditable]")) return;
  e.preventDefault();
  audio.paused ? audio.play() : audio.pause();
});

export { markRows };
