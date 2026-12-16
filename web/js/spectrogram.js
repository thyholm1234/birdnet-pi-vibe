// Spectrograms drawn in the browser: a live waterfall from the shared stream,
// and a still image for recordings that came without one (old imports).

/** Viridis-like colour map, 256 RGB entries. */
export const COLORMAP = (() => {
  const stops = [
    [0, 12, 6, 23], [0.15, 59, 15, 112], [0.3, 108, 33, 139], [0.45, 165, 54, 126],
    [0.6, 212, 85, 96], [0.75, 245, 136, 56], [0.88, 252, 196, 52], [1, 240, 249, 33],
  ];
  const lut = new Uint8ClampedArray(256 * 3);
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    let k = 0;
    while (k < stops.length - 2 && t > stops[k + 1][0]) k++;
    const [t0, r0, g0, b0] = stops[k], [t1, r1, g1, b1] = stops[k + 1];
    const f = (t - t0) / (t1 - t0);
    lut[i * 3] = r0 + (r1 - r0) * f;
    lut[i * 3 + 1] = g0 + (g1 - g0) * f;
    lut[i * 3 + 2] = b0 + (b1 - b0) * f;
  }
  return lut;
})();

/** Viridis, the colour map of saved spectrograms (same stops as the analyzer's). */
const VIRIDIS = (() => {
  const stops = [
    [0, 68, 1, 84], [0.13, 71, 44, 122], [0.25, 59, 81, 139], [0.38, 44, 113, 142], [0.5, 33, 144, 141],
    [0.63, 39, 173, 129], [0.75, 92, 200, 99], [0.88, 170, 220, 50], [1, 253, 231, 37],
  ];
  const lut = new Uint8ClampedArray(256 * 3);
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    let k = 0;
    while (k < stops.length - 2 && t > stops[k + 1][0]) k++;
    const [t0, ...c0] = stops[k], [t1, ...c1] = stops[k + 1];
    for (let c = 0; c < 3; c++) lut[i * 3 + c] = c0[c] + (c1[c] - c0[c]) * ((t - t0) / (t1 - t0));
  }
  return lut;
})();

export const LIVE_WINDOWS = [10, 20, 30, 60];
export const GAIN_DEFAULT = { min: -100, max: -25 };
const COLUMN_MS = 25;          // analysis rate: one spectrum snapshot every ~25 ms
const BG = "#0c0617";

/**
 * Live waterfall with a fixed time window: the picture always shows `windowSeconds`
 * across the full canvas width, whatever the screen's refresh rate or pixel ratio.
 * Fractions of a pixel are carried over between frames and only whole columns are drawn.
 * Draws only while visible; costs a few percent of one CPU core.
 */
export class LiveSpectrogram {
  constructor(canvas, { maxFreq = 12000, windowSeconds = 20 } = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d", { alpha: false });
    this.maxFreq = maxFreq;
    this.windowSeconds = windowSeconds;
    this.running = false;
    this.acc = 0;            // fractional pixels not yet drawn
    this.last = 0;           // time of the previous frame
    this.lastSample = 0;
    this.ctx.fillStyle = BG;
    this.ctx.fillRect(0, 0, canvas.width, canvas.height);
    this.resize = new ResizeObserver(() => this.#fit());
    this.resize.observe(canvas);
    this.onVisibility = () => { if (!document.hidden && this.running) { this.last = 0; this.#loop(); } };
    document.addEventListener("visibilitychange", this.onVisibility);
  }

  setWindow(seconds) { this.windowSeconds = seconds; }

  /** A human sound was filtered: draw grey columns for the next few seconds. */
  markPrivate(seconds) { this.privateUntil = performance.now() + seconds * 1000; }

  #fit() {
    const r = this.canvas.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const w = Math.max(200, Math.round(r.width * Math.min(devicePixelRatio, 2)));
    const h = Math.max(100, Math.round(r.height * Math.min(devicePixelRatio, 2)));
    if (w === this.canvas.width && h === this.canvas.height) return;
    const old = this.ctx.getImageData(0, 0, this.canvas.width, this.canvas.height);
    this.canvas.width = w; this.canvas.height = h;
    this.ctx.fillStyle = BG;
    this.ctx.fillRect(0, 0, w, h);
    this.ctx.putImageData(old, w - old.width, 0);
    this.#prepare();
  }

  #prepare() {
    const h = this.canvas.height;
    this.column = this.ctx.createImageData(1, h);
    if (this.topBin) {
      this.binForY = new Uint16Array(h);
      for (let y = 0; y < h; y++) this.binForY[y] = Math.min(this.topBin - 1, Math.floor(((h - 1 - y) / h) * this.topBin));
    }
  }

  attach(analyser, sampleRate) {
    this.analyser = analyser;
    this.bins = new Uint8Array(analyser.frequencyBinCount);
    this.peak = new Uint8Array(analyser.frequencyBinCount);
    this.topBin = Math.max(1, Math.min(this.bins.length, Math.round((this.maxFreq / (sampleRate / 2)) * this.bins.length)));
    this.#fit();
    this.#prepare();
    this.acc = 0; this.last = 0;
    this.running = true;
    this.#loop();
  }

  #loop() {
    if (!this.running || document.hidden) return;
    cancelAnimationFrame(this.raf);
    this.raf = requestAnimationFrame((now) => {
      this.#draw(now);
      this.#loop();
    });
  }

  #draw(now) {
    const { ctx, canvas, analyser } = this;
    if (!analyser) return;
    // Sample the spectrum about every 25 ms and keep the loudest value per bin until the next column is drawn.
    if (now - this.lastSample >= COLUMN_MS - 2) {
      this.lastSample = now;
      analyser.getByteFrequencyData(this.bins);
      const { bins, peak } = this;
      for (let i = 0; i < this.topBin; i++) if (bins[i] > peak[i]) peak[i] = bins[i];
    }
    const dt = this.last ? now - this.last : 0;
    this.last = now;
    if (dt > 1000) { this.acc = 0; this.peak.fill(0); return; }  // tab was hidden: skip, don't draw hundreds of columns
    this.acc += dt * (canvas.width / (this.windowSeconds * 1000));
    const n = Math.min(Math.floor(this.acc), canvas.width);
    if (n < 1) return;
    this.acc -= n;
    const h = canvas.height, data = this.column.data, { peak, binForY } = this;
    if (now < (this.privateUntil || 0)) {
      for (let y = 0; y < h; y++) { data[y * 4] = data[y * 4 + 1] = data[y * 4 + 2] = 70; data[y * 4 + 3] = 255; }
      peak.fill(0);
      ctx.drawImage(canvas, -n, 0);
      for (let x = 0; x < n; x++) ctx.putImageData(this.column, canvas.width - n + x, 0);
      return;
    }
    for (let y = 0; y < h; y++) {
      const v = peak[binForY[y]];
      data[y * 4] = COLORMAP[v * 3];
      data[y * 4 + 1] = COLORMAP[v * 3 + 1];
      data[y * 4 + 2] = COLORMAP[v * 3 + 2];
      data[y * 4 + 3] = 255;
    }
    peak.fill(0);
    ctx.drawImage(canvas, -n, 0);
    for (let x = 0; x < n; x++) ctx.putImageData(this.column, canvas.width - n + x, 0);
  }

  stop() {
    this.running = false;
    cancelAnimationFrame(this.raf);
  }

  destroy() {
    this.stop();
    this.resize.disconnect();
    document.removeEventListener("visibilitychange", this.onVisibility);
  }
}

/* ------------------------------------------------ still spectrograms -- */

let worker;
let seq = 0;
const pending = new Map();
function getWorker() {
  if (!worker) {
    worker = new Worker("/js/spectro-worker.js");
    worker.onmessage = ({ data }) => {
      const p = pending.get(data.id);
      pending.delete(data.id);
      if (p) data.error ? p.reject(new Error(data.error)) : p.resolve(data);
    };
  }
  return worker;
}

let decodeCtx;
/** Render a recording's spectrogram into a canvas (FFT runs in a worker). */
export async function renderClip(url, canvas) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const buf = await res.arrayBuffer();
  decodeCtx ??= new OfflineAudioContext(1, 1, 48000);
  const audio = await decodeCtx.decodeAudioData(buf);
  const samples = audio.getChannelData(0);
  const width = 1200, height = 384; // ffmpeg hangs on a height of 400, 384 is the nearest safe size
  const id = ++seq;
  const result = await new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    getWorker().postMessage({ id, samples, sampleRate: audio.sampleRate, width, height, maxFreq: 12000, colormap: VIRIDIS }, [samples.buffer]);
  });
  canvas.width = width; canvas.height = height;
  canvas.getContext("2d").putImageData(new ImageData(result.pixels, width, height), 0, 0);
  canvas.hidden = false;
}
