// Connects to a shared stream on MediaMTX: WebRTC (WHEP, ~0.3 s delay) first,
// HLS as a fallback. Gives an AnalyserNode for the waterfall and a gain for listening.

export class LiveAudio {
  constructor() {
    this.ctx = null;
    this.pc = null;
    this.el = null;
    this.mode = null;
    this.session = null;
  }

  // transport: "auto" (WebRTC, HLS fallback), "hls" (always through the backend
  // proxy, works behind reverse proxies/CDNs) or "webrtc".
  async start(name, transport = "auto") {
    await this.stop();
    this.ctx ??= new AudioContext({ latencyHint: "playback" });
    if (this.ctx.state === "suspended") await this.ctx.resume();
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 4096;               // ~12 Hz per bin at 48 kHz
    this.analyser.smoothingTimeConstant = 0.5;
    this.setRange(this.range?.min ?? -100, this.range?.max ?? -25);
    this.gain = this.ctx.createGain();
    this.gain.gain.value = 0;
    this.gain.connect(this.ctx.destination);

    if (transport === "hls") {
      await this.#hls(name);
      this.mode = "HLS";
    } else {
      try {
        await this.#webrtc(name);
        this.mode = "WebRTC";
      } catch (err) {
        if (transport === "webrtc") throw err;
        console.info("WebRTC unavailable, using HLS:", err.message);
        await this.#hls(name);
        this.mode = "HLS";
      }
    }
    if (this.pitch) await this.setPitch(this.pitch);
    return this.mode;
  }

  async #webrtc(name) {
    const pc = new RTCPeerConnection();
    this.pc = pc;
    pc.addTransceiver("audio", { direction: "recvonly" });
    const track = new Promise((resolve, reject) => {
      pc.ontrack = (e) => resolve(e.streams[0] ?? new MediaStream([e.track]));
      setTimeout(() => reject(new Error("no media within 6 s")), 6000);
    });
    track.catch(() => {});
    await pc.setLocalDescription(await pc.createOffer());
    await new Promise((resolve) => {
      if (pc.iceGatheringState === "complete") return resolve();
      const t = setTimeout(resolve, 1200);
      pc.addEventListener("icegatheringstatechange", () => {
        if (pc.iceGatheringState === "complete") { clearTimeout(t); resolve(); }
      });
    });
    const res = await fetch(`/live/${encodeURIComponent(name)}/whep`, {
      method: "POST", headers: { "Content-Type": "application/sdp" }, body: pc.localDescription.sdp,
    });
    if (!res.ok) throw new Error(`WHEP ${res.status}`);
    const loc = res.headers.get("Location");
    this.session = loc ? new URL(loc, res.url).href : null;
    await pc.setRemoteDescription({ type: "answer", sdp: await res.text() });
    const stream = await track;
    // Chrome only feeds WebRTC audio into Web Audio when it also plays in an element.
    this.el = new Audio();
    this.el.muted = true;
    this.el.srcObject = stream;
    this.el.play().catch(() => {});
    const src = this.ctx.createMediaStreamSource(stream);
    this.#route(src);
  }

  async #hls(name) {
    const el = new Audio();
    const url = `/live/${encodeURIComponent(name)}/index.m3u8`;
    el.crossOrigin = "anonymous";
    this.el = el;
    if (el.canPlayType("application/vnd.apple.mpegurl")) {
      el.src = url;
    } else {
      // Browsers without native HLS (Firefox, most Chrome) when WebRTC cannot reach the
      // server (e.g. behind a router or reverse proxy): HLS via Media Source Extensions.
      const { default: Hls } = await import("./vendor/hls.light.min.mjs");
      if (!Hls.isSupported()) throw new Error("Denne browser kan ikke afspille live-lyd uden WebRTC.");
      this.hls = new Hls({
        enableWorker: false,
        // Whole ~1 s segments and a few seconds of buffer: steady sound through a proxy/CDN
        // matters more than sub-second delay for listening along.
        lowLatencyMode: false,
        liveSyncDurationCount: 4,
        liveMaxLatencyDurationCount: 10,
        maxLiveSyncPlaybackRate: 1,
        backBufferLength: 10,
      });
      this.hls.loadSource(url);
      this.hls.attachMedia(el);
      await new Promise((resolve, reject) => {
        this.hls.once(Hls.Events.MANIFEST_PARSED, resolve);
        this.hls.on(Hls.Events.ERROR, (_e, d) => { if (d.fatal) reject(new Error(d.details)); });
      });
    }
    await el.play();
    this.#route(this.ctx.createMediaElementSource(el));
  }

  /** The analyser always sees the original sound; the speakers get the (optionally shifted) sound. */
  #route(src) {
    this.src = src;
    src.connect(this.analyser);
    this.#toSpeakers();
  }

  #toSpeakers() {
    if (!this.src) return;
    // Never call disconnect(undefined): Firefox treats it as disconnect() and drops the analyser too.
    for (const node of [this.gain, this.shifter]) {
      if (!node) continue;
      try { this.src.disconnect(node); } catch { /* not connected */ }
    }
    if (this.shifter) this.src.connect(this.shifter);
    else this.src.connect(this.gain);
  }

  /** Minimum/maximum dB of the colour scale ("Forstærkning"). */
  setRange(min, max) {
    this.range = { min, max };
    if (this.analyser) {
      this.analyser.minDecibels = min;
      this.analyser.maxDecibels = Math.max(max, min + 5);
    }
  }

  /** Lower the pitch of what you hear by `semitones` (0 or null = off). Needs a secure context. */
  async setPitch(semitones) {
    this.pitch = semitones || 0;
    if (!this.ctx) return;
    if (!this.pitch) {
      this.shifter?.disconnect();
      this.shifter = null;
      this.#toSpeakers();
      return;
    }
    try {
      if (!this.ctx.audioWorklet) throw new Error("AudioWorklet kræver HTTPS eller localhost");
      if (!this.workletReady) this.workletReady = this.ctx.audioWorklet.addModule("/js/pitch-worklet.js");
      await this.workletReady;
      if (!this.shifter) {
        this.shifter = new AudioWorkletNode(this.ctx, "pitch-shift", { outputChannelCount: [1] });
        this.shifter.connect(this.gain);
      }
      this.shifter.parameters.get("ratio").value = 2 ** (this.pitch / 12);
      this.#toSpeakers();
    } catch (err) {
      console.info("Frekvensforskydning ikke tilgængelig:", err.message);
      this.workletReady = null;
      this.shifter = null;
      this.#toSpeakers();
    }
  }

  /** Silence "Lyt med" for a few seconds (a human sound was heard), then restore it. */
  duck(seconds) {
    if (!this.gain || this.wanted === false) return;
    this.gain.gain.cancelScheduledValues(this.ctx.currentTime);
    this.gain.gain.setTargetAtTime(0, this.ctx.currentTime, 0.02);
    clearTimeout(this.duckTimer);
    this.duckTimer = setTimeout(() => this.listen(this.wanted), seconds * 1000);
  }

  listen(on) {
    this.wanted = on;
    if (!this.gain) return;
    this.gain.gain.setTargetAtTime(on ? 1 : 0, this.ctx.currentTime, 0.05);
  }

  async stop() {
    if (this.session) {
      fetch(this.session, { method: "DELETE" }).catch(() => {});
      this.session = null;
    }
    this.hls?.destroy();
    this.hls = null;
    this.pc?.close();
    this.pc = null;
    if (this.el) { this.el.pause(); this.el.srcObject = null; this.el.removeAttribute("src"); this.el = null; }
    this.src = null;
    this.shifter?.disconnect();
    this.shifter = null;
    this.gain?.disconnect();
    this.analyser?.disconnect();
  }
}

export const liveAudio = new LiveAudio();
