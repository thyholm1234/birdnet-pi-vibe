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

/**
 * Live waterfall. Feed it a MediaStream (WebRTC) or a media element (HLS).
 * Draws only while visible; costs a few percent of one CPU core.
 */
export class LiveSpectrogram {
  constructor(canvas, { maxFreq = 12000 } = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d", { alpha: false });
    this.maxFreq = maxFreq;
    this.running = false;
    this.ctx.fillStyle = "#0c0617";
    this.ctx.fillRect(0, 0, canvas.width, canvas.height);
    this.resize = new ResizeObserver(() => this.#fit());
    this.resize.observe(canvas);
    this.onVisibility = () => { if (!document.hidden && this.running) this.#loop(); };
    document.addEventListener("visibilitychange", this.onVisibility);
  }

  #fit() {
    const r = this.canvas.getBoundingClientRect();
    const w = Math.max(200, Math.round(r.width * Math.min(devicePixelRatio, 2)));
    const h = Math.max(100, Math.round(r.height * Math.min(devicePixelRatio, 2)));
    if (w === this.canvas.width && h === this.canvas.height) return;
    const old = this.ctx.getImageData(0, 0, this.canvas.width, this.canvas.height);
    this.canvas.width = w; this.canvas.height = h;
    this.ctx.fillStyle = "#0c0617";
    this.ctx.fillRect(0, 0, w, h);
    this.ctx.putImageData(old, w - old.width, 0);
    this.column = this.ctx.createImageData(1, h);
  }

  attach(analyser, sampleRate) {
    this.analyser = analyser;
    this.bins = new Uint8Array(analyser.frequencyBinCount);
    this.topBin = Math.min(this.bins.length, Math.round((this.maxFreq / (sampleRate / 2)) * this.bins.length));
    this.#fit();
    this.column = this.ctx.createImageData(1, this.canvas.height);
    this.running = true;
    this.#loop();
  }

  #loop() {
    if (!this.running || document.hidden) return;
    this.raf = requestAnimationFrame(() => {
      this.#draw();
      this.#loop();
    });
  }

  #draw() {
    const { ctx, canvas, analyser, bins, column } = this;
    if (!analyser) return;
    analyser.getByteFrequencyData(bins);
    const step = 2;
    ctx.drawImage(canvas, -step, 0);
    const h = canvas.height, data = column.data;
    for (let y = 0; y < h; y++) {
      const bin = Math.floor(((h - 1 - y) / h) * this.topBin);
      const v = bins[bin];
      data[y * 4] = COLORMAP[v * 3];
      data[y * 4 + 1] = COLORMAP[v * 3 + 1];
      data[y * 4 + 2] = COLORMAP[v * 3 + 2];
      data[y * 4 + 3] = 255;
    }
    for (let x = 0; x < step; x++) ctx.putImageData(column, canvas.width - step + x, 0);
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
  const buf = await (await fetch(url)).arrayBuffer();
  decodeCtx ??= new OfflineAudioContext(1, 1, 48000);
  const audio = await decodeCtx.decodeAudioData(buf);
  const samples = audio.getChannelData(0);
  const width = 960, height = 240;
  const id = ++seq;
  const result = await new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    getWorker().postMessage({ id, samples, sampleRate: audio.sampleRate, width, height, maxFreq: 12000, colormap: COLORMAP }, [samples.buffer]);
  });
  canvas.width = width; canvas.height = height;
  canvas.getContext("2d").putImageData(new ImageData(result.pixels, width, height), 0, 0);
  canvas.hidden = false;
}
