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
    this.analyser.fftSize = 2048;
    this.analyser.smoothingTimeConstant = 0.2;
    this.analyser.minDecibels = -100;
    this.analyser.maxDecibels = -25;
    this.gain = this.ctx.createGain();
    this.gain.gain.value = 0;
    this.gain.connect(this.ctx.destination);

    if (transport === "hls") {
      await this.#hls(name);
      this.mode = "HLS";
      return this.mode;
    }
    try {
      await this.#webrtc(name);
      this.mode = "WebRTC";
    } catch (err) {
      if (transport === "webrtc") throw err;
      console.info("WebRTC unavailable, using HLS:", err.message);
      await this.#hls(name);
      this.mode = "HLS";
    }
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
    src.connect(this.analyser);
    src.connect(this.gain);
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
      this.hls = new Hls({ enableWorker: false, lowLatencyMode: true, liveSyncDurationCount: 2 });
      this.hls.loadSource(url);
      this.hls.attachMedia(el);
      await new Promise((resolve, reject) => {
        this.hls.once(Hls.Events.MANIFEST_PARSED, resolve);
        this.hls.on(Hls.Events.ERROR, (_e, d) => { if (d.fatal) reject(new Error(d.details)); });
      });
    }
    await el.play();
    const src = this.ctx.createMediaElementSource(el);
    src.connect(this.analyser);
    src.connect(this.gain);
  }

  listen(on) {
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
    this.gain?.disconnect();
    this.analyser?.disconnect();
  }
}

export const liveAudio = new LiveAudio();
