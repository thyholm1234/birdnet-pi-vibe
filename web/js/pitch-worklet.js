// Frequency shift for "Lyt med": a small granular pitch shifter (two crossfading taps on
// a delay line). It only changes what you hear, never the spectrogram.
// pitch is a frequency ratio, e.g. 0.75 (about −5 semitones). Loaded as an AudioWorklet module.
class PitchShift extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [{ name: "ratio", defaultValue: 0.75, minValue: 0.25, maxValue: 2, automationRate: "k-rate" }];
  }

  constructor() {
    super();
    this.size = 1 << 15;               // ~0.68 s at 48 kHz, plenty for a 50 ms grain
    this.buf = new Float32Array(this.size);
    this.w = 0;
    this.phase = 0;
    this.grain = Math.round(sampleRate * 0.06);
  }

  tap(delay) {
    let pos = this.w - delay;
    while (pos < 0) pos += this.size;
    const i = Math.floor(pos), f = pos - i;
    const a = this.buf[i % this.size], b = this.buf[(i + 1) % this.size];
    return a + (b - a) * f;
  }

  process(inputs, outputs, params) {
    const input = inputs[0]?.[0];
    const out = outputs[0]?.[0];
    if (!out) return true;
    const step = (1 - params.ratio[0]) / this.grain;   // how fast the delay drifts per sample
    for (let n = 0; n < out.length; n++) {
      this.buf[this.w] = input ? input[n] : 0;
      const pa = this.phase, pb = (this.phase + 0.5) % 1;
      const ga = Math.sin(Math.PI * pa) ** 2, gb = Math.sin(Math.PI * pb) ** 2; // always sum to 1
      out[n] = this.tap(pa * this.grain + 1) * ga + this.tap(pb * this.grain + 1) * gb;
      this.w = (this.w + 1) % this.size;
      this.phase += step;
      if (this.phase >= 1) this.phase -= 1;
      else if (this.phase < 0) this.phase += 1;
    }
    return true;
  }
}
registerProcessor("pitch-shift", PitchShift);
