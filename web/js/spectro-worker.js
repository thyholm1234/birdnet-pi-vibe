// Off-main-thread STFT → RGBA pixels for a spectrogram image.

function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti;
        re[a] += tr; im[a] += ti;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr; cr = ncr;
      }
    }
  }
}

// Same picture as the analyzer's (analyzer.py spectrogram_rgb): 21 ms Hann window zero-padded
// to 2048, rows averaged from FFT bins, levels from the clip's own noise floor and peak.
self.onmessage = ({ data }) => {
  try {
    const { id, samples, sampleRate, width, height, maxFreq, colormap } = data;
    const N = 1024, PAD = 2048; // clips are decoded at 48 kHz
    const win = new Float32Array(N).map((_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1)));
    const top = Math.min(PAD / 2, Math.round((maxFreq / (sampleRate / 2)) * (PAD / 2)));
    const edges = Array.from({ length: height + 1 }, (_, r) => Math.floor((r * top) / height));
    const span = Math.max(0, samples.length - N);
    const db = new Float32Array(width * height);
    const re = new Float32Array(PAD), im = new Float32Array(PAD);
    let mean = 0;
    for (let i = 0; i < samples.length; i++) mean += samples[i];
    mean /= samples.length || 1;
    for (let x = 0; x < width; x++) {
      const off = Math.round((x * span) / Math.max(1, width - 1));
      re.fill(0); im.fill(0);
      for (let i = 0; i < N; i++) re[i] = ((samples[off + i] ?? mean) - mean) * win[i];
      fft(re, im);
      for (let r = 0; r < height; r++) {
        const a = edges[r], b = Math.max(a + 1, edges[r + 1]);
        let sum = 0;
        for (let k = a; k < b; k++) sum += re[k] * re[k] + im[k] * im[k];
        db[x * height + r] = 10 * Math.log10(sum / (b - a) + 1e-12);
      }
    }
    // Noise floor = median level, top = 99.95th percentile, at least 45 dB apart.
    const sorted = Float32Array.from(db).sort();
    const lo = sorted[Math.floor(sorted.length * 0.5)] + 4;
    const hi = Math.max(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.9995))], lo + 45);
    const pixels = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
      const r = height - 1 - y;
      for (let x = 0; x < width; x++) {
        const t = Math.min(1, Math.max(0, (db[x * height + r] - lo) / (hi - lo)));
        const v = Math.floor(t ** 0.75 * 255);
        const p = (y * width + x) * 4;
        pixels[p] = colormap[v * 3]; pixels[p + 1] = colormap[v * 3 + 1]; pixels[p + 2] = colormap[v * 3 + 2]; pixels[p + 3] = 255;
      }
    }
    self.postMessage({ id, pixels }, [pixels.buffer]);
  } catch (e) {
    self.postMessage({ id: data.id, error: String(e) });
  }
};
