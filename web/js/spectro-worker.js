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

self.onmessage = ({ data }) => {
  try {
    const { id, samples, sampleRate, width, height, maxFreq, colormap } = data;
    const N = 1024;
    const win = new Float32Array(N).map((_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1)));
    const topBin = Math.min(N / 2, Math.round((maxFreq / (sampleRate / 2)) * (N / 2)));
    const hop = Math.max(1, Math.floor((samples.length - N) / width));
    const mags = new Float32Array(width * topBin);
    const re = new Float32Array(N), im = new Float32Array(N);
    let peak = -Infinity;
    for (let x = 0; x < width; x++) {
      const off = x * hop;
      for (let i = 0; i < N; i++) { re[i] = (samples[off + i] || 0) * win[i]; im[i] = 0; }
      fft(re, im);
      for (let b = 0; b < topBin; b++) {
        const db = 10 * Math.log10(re[b] * re[b] + im[b] * im[b] + 1e-12);
        mags[x * topBin + b] = db;
        if (db > peak) peak = db;
      }
    }
    const range = 90; // same dynamic range as ffmpeg's drange=90
    const pixels = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
      const b = Math.floor(((height - 1 - y) / height) * topBin);
      for (let x = 0; x < width; x++) {
        const v = Math.max(0, Math.min(255, Math.round(((mags[x * topBin + b] - (peak - range)) / range) * 255)));
        const p = (y * width + x) * 4;
        pixels[p] = colormap[v * 3]; pixels[p + 1] = colormap[v * 3 + 1]; pixels[p + 2] = colormap[v * 3 + 2]; pixels[p + 3] = 255;
      }
    }
    self.postMessage({ id, pixels }, [pixels.buffer]);
  } catch (e) {
    self.postMessage({ id: data.id, error: String(e) });
  }
};
