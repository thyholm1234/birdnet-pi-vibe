"""BirdNET analyzer for BirdNET Stream.

Listens to every sound-card stream on MediaMTX (the lossless "<card>_raw" paths,
plus any extra stream URLs from the settings), runs the BirdNET V2.4 model on
sliding 3-second windows and stores each detection with a short audio clip and a
spectrogram image. One shared model instance serves all streams.

Only the standard library, numpy and LiteRT are used, so it stays small.
"""

from __future__ import annotations

import json
import math
import os
import queue
import re
import signal
import sqlite3
import subprocess
import threading
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from datetime import datetime

import numpy as np

try:
    from ai_edge_litert.interpreter import Interpreter
except ImportError:  # older images
    from tflite_runtime.interpreter import Interpreter  # type: ignore

SR = 48000
WINDOW = 3 * SR
RING_SECONDS = 60

MODEL_DIR = os.environ.get("MODEL_DIR", "/models")
DATA_DIR = os.environ.get("DATA_DIR", "/data")
DB_PATH = os.path.join(DATA_DIR, "birdnet.db")
CLIPS_DIR = os.path.join(DATA_DIR, "clips")
MTX_API = os.environ.get("MTX_API", "http://mediamtx:9997")
MTX_RTSP = os.environ.get("MTX_RTSP", "rtsp://mediamtx:8554")
API_URL = os.environ.get("API_URL", "http://api:8080")
THREADS = int(os.environ.get("THREADS", "2"))
DEFAULT_LANGUAGE = os.environ.get("LANGUAGE", "da")

DEFAULTS = {
    "latitude": None,
    "longitude": None,
    "confidence": 0.7,
    "sensitivity": 1.25,
    "overlap": 0.0,
    "sf_thresh": 0.03,
    "privacy_filter": True,
    "privacy_threshold": 0.3,
    "clip_seconds": 6,
    "language": DEFAULT_LANGUAGE,
    "include": [],
    "exclude": [],
    "auto_streams": True,
    "streams": [],
}

STOP = threading.Event()


def log(*args):
    print(f"[analyzer {datetime.now():%H:%M:%S}]", *args, flush=True)


# ---------------------------------------------------------------- database --

def db_connect() -> sqlite3.Connection:
    con = sqlite3.connect(DB_PATH, timeout=10, isolation_level=None, check_same_thread=False)
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("PRAGMA busy_timeout=10000")
    con.execute("PRAGMA synchronous=NORMAL")
    return con


def wait_for_schema():
    """The API owns the schema; wait until it has created it."""
    while not STOP.is_set():
        try:
            con = db_connect()
            ok = con.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='detections'").fetchone()
            con.close()
            if ok:
                return
        except sqlite3.Error:
            pass
        log("waiting for the database …")
        time.sleep(2)


class Settings:
    def __init__(self):
        self.values = dict(DEFAULTS)
        self.version = None
        self.lock = threading.Lock()

    def refresh(self, con: sqlite3.Connection) -> bool:
        row = con.execute("SELECT value, updated FROM settings WHERE key='config'").fetchone()
        if not row or row[1] == self.version:
            return False
        try:
            loaded = json.loads(row[0])
        except ValueError:
            return False
        with self.lock:
            self.values = {**DEFAULTS, **loaded}
            self.version = row[1]
        return True

    def __getitem__(self, key):
        with self.lock:
            return self.values.get(key, DEFAULTS.get(key))


SETTINGS = Settings()


# ------------------------------------------------------------------- model --

def week48(d: datetime) -> int:
    """BirdNET's 48-week year: four 'weeks' per month."""
    return (d.month - 1) * 4 + min(4, (d.day - 1) // 7 + 1)


class Model:
    def __init__(self):
        self.lock = threading.Lock()
        self.interp = Interpreter(model_path=os.path.join(MODEL_DIR, "model.tflite"), num_threads=THREADS)
        self.interp.allocate_tensors()
        self.inp = self.interp.get_input_details()[0]["index"]
        self.out = self.interp.get_output_details()[0]["index"]
        self.meta = Interpreter(model_path=os.path.join(MODEL_DIR, "mdata.tflite"))
        self.meta.allocate_tensors()
        self.meta_in = self.meta.get_input_details()[0]["index"]
        self.meta_out = self.meta.get_output_details()[0]["index"]
        self.labels: list[tuple[str, str]] = []
        self.language = None
        self.allowed: np.ndarray | None = None
        self.allowed_key = None
        self.non_species = np.zeros(0, dtype=bool)
        self.human = np.zeros(0, dtype=bool)
        self.load_labels(SETTINGS["language"])
        self.last_ms = 0.0
        self.windows = 0

    def load_labels(self, language: str):
        language = (language or "en").lower()
        path = os.path.join(MODEL_DIR, "labels", f"labels_{language}.txt")
        if not os.path.exists(path):
            path, language = os.path.join(MODEL_DIR, "labels", "labels_en.txt"), "en"
        labels = []
        with open(path, encoding="utf-8") as fh:
            for line in fh:
                line = line.rstrip("\n")
                if not line:
                    continue
                sci, _, com = line.partition("_")
                labels.append((sci, com or sci))
        self.labels = labels
        self.language = language
        # Classes like "Human vocal_Human vocal", "Dog_Dog", "Engine_Engine" are not species.
        self.non_species = np.array([s == c or s.lower() in ("human", "dog", "engine") for s, c in labels])
        self.human = np.array(["human" in s.lower() for s, _ in labels])
        self.allowed_key = None
        tmp = os.path.join(DATA_DIR, "labels.json.tmp")
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump([{"sci": s, "com": c} for (s, c), ns in zip(labels, self.non_species) if not ns], fh, ensure_ascii=False)
        os.replace(tmp, os.path.join(DATA_DIR, "labels.json"))
        log(f"labels: {len(labels)} classes, language '{language}'")

    def location_filter(self, now: datetime) -> np.ndarray | None:
        lat, lon = SETTINGS["latitude"], SETTINGS["longitude"]
        if lat is None or lon is None or lat == "" or lon == "":
            return None
        key = (float(lat), float(lon), week48(now), float(SETTINGS["sf_thresh"]))
        if key != self.allowed_key:
            sample = np.array([[key[0], key[1], key[2]]], dtype=np.float32)
            with self.lock:
                self.meta.set_tensor(self.meta_in, sample)
                self.meta.invoke()
                scores = self.meta.get_tensor(self.meta_out)[0]
            self.allowed = scores >= key[3]
            self.allowed_key = key
            log(f"location filter: {int(self.allowed.sum())} species expected this week")
        return self.allowed

    def predict(self, window: np.ndarray) -> np.ndarray:
        x = np.expand_dims(window.astype(np.float32) / 32768.0, 0)
        t0 = time.perf_counter()
        with self.lock:
            self.interp.set_tensor(self.inp, x)
            self.interp.invoke()
            logits = self.interp.get_tensor(self.out)[0].astype(np.float32)
        self.last_ms = (time.perf_counter() - t0) * 1000
        self.windows += 1
        sens = float(SETTINGS["sensitivity"])
        return 1.0 / (1.0 + np.exp(-sens * np.clip(logits, -30, 30)))


# ------------------------------------------------------------- detections --

@dataclass
class Pending:
    sci: str
    com: str
    confidence: float
    start: int       # absolute sample index of the first detecting window
    end: int         # absolute sample index where the last detecting window ends
    ts: float        # wall clock of `start`


@dataclass
class StreamState:
    name: str
    url: str
    ring: np.ndarray = field(default_factory=lambda: np.zeros(RING_SECONDS * SR, dtype=np.int16))
    total: int = 0                   # samples received since start
    wall: float = 0.0                # wall clock of sample `total`
    pending: dict = field(default_factory=dict)
    connected: bool = False
    detections: int = 0
    error: str = ""

    def slice(self, start: int, end: int) -> np.ndarray | None:
        size = len(self.ring)
        if end > self.total or start < self.total - size or start >= end:
            return None
        a, b = start % size, end % size
        if a < b:
            return self.ring[a:b].copy()
        return np.concatenate([self.ring[a:], self.ring[:b]])

    def wall_at(self, sample: int) -> float:
        return self.wall - (self.total - sample) / SR


def safe(s: str) -> str:
    return re.sub(r"[^\w.-]+", "_", s, flags=re.UNICODE).strip("_")[:80]


class Writer:
    """Encodes clips + spectrograms off the audio thread and stores rows."""

    def __init__(self):
        self.pool = ThreadPoolExecutor(max_workers=1)
        self.con = db_connect()

    def submit(self, stream: StreamState, p: Pending, audio: np.ndarray, meta: dict):
        self.pool.submit(self._write, stream.name, p, audio, meta)

    def _write(self, source: str, p: Pending, audio: np.ndarray, meta: dict):
        try:
            when = datetime.fromtimestamp(p.ts)
            date, clock = when.strftime("%Y-%m-%d"), when.strftime("%H:%M:%S")
            rel_dir = os.path.join("clips", date, safe(p.sci))
            os.makedirs(os.path.join(DATA_DIR, rel_dir), exist_ok=True)
            base = f"{safe(p.com)}-{round(p.confidence * 100)}-{date}-{when:%H%M%S}-{safe(source)}"
            audio_rel = os.path.join(rel_dir, base + ".mp3")
            spec_rel = os.path.join(rel_dir, base + ".webp")
            cmd = [
                "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
                "-f", "s16le", "-ar", str(SR), "-ac", "1", "-i", "-",
                "-filter_complex",
                "[0:a]asplit[a][s];[s]showspectrumpic=s=960x240:legend=0:fscale=lin:scale=log:"
                "color=viridis:stop=12000:drange=90[img]",
                "-map", "[a]", "-c:a", "libmp3lame", "-b:a", "128k", os.path.join(DATA_DIR, audio_rel),
                "-map", "[img]", "-frames:v", "1", "-c:v", "libwebp", "-quality", "72",
                os.path.join(DATA_DIR, spec_rel),
            ]
            res = subprocess.run(cmd, input=audio.tobytes(), capture_output=True, timeout=60)
            if res.returncode != 0:
                log("clip encoding failed:", res.stderr.decode(errors="replace")[-300:])
                spec_rel = None if not os.path.exists(os.path.join(DATA_DIR, spec_rel)) else spec_rel
                if not os.path.exists(os.path.join(DATA_DIR, audio_rel)):
                    audio_rel = None
            cur = self.con.execute(
                """INSERT OR IGNORE INTO detections
                   (ts, date, time, sci_name, com_name, confidence, source, lat, lon, cutoff, week,
                    sens, overlap, file, spectrogram, duration)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                (int(p.ts), date, clock, p.sci, p.com, round(float(p.confidence), 4), source,
                 meta["lat"], meta["lon"], meta["cutoff"], meta["week"], meta["sens"], meta["overlap"],
                 audio_rel, spec_rel, round(len(audio) / SR, 2)),
            )
            log(f"{source}: {p.com} ({p.sci}) {p.confidence:.0%}")
            notify(cur.lastrowid)
        except Exception as exc:  # never let one clip stop the analyzer
            log("could not save detection:", exc)


def notify(det_id):
    try:
        req = urllib.request.Request(f"{API_URL}/api/internal/notify", data=json.dumps({"id": det_id}).encode(),
                                     headers={"Content-Type": "application/json"}, method="POST")
        urllib.request.urlopen(req, timeout=2).close()
    except Exception:
        pass  # the API also polls the database


# ----------------------------------------------------------------- streams --

class StreamWorker:
    def __init__(self, name: str, url: str, model: Model, writer: Writer):
        self.state = StreamState(name=name, url=url)
        self.model, self.writer = model, writer
        self.stop = threading.Event()
        self.jobs: queue.Queue[int] = queue.Queue(maxsize=8)
        self.proc: subprocess.Popen | None = None
        self.lock = threading.Lock()
        threading.Thread(target=self._read_loop, daemon=True, name=f"read-{name}").start()
        threading.Thread(target=self._infer_loop, daemon=True, name=f"infer-{name}").start()

    def close(self):
        self.stop.set()
        if self.proc:
            self.proc.kill()

    def _ffmpeg(self) -> subprocess.Popen:
        url = self.state.url
        args = ["ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error"]
        if url.startswith("rtsp"):
            args += ["-rtsp_transport", "tcp", "-timeout", "10000000"]
        else:
            args += ["-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "10"]
        args += ["-i", url, "-vn", "-ac", "1", "-ar", str(SR), "-f", "s16le", "-"]
        return subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE)

    def _read_loop(self):
        st = self.state
        chunk = SR // 10  # 100 ms
        delay = 2
        while not self.stop.is_set() and not STOP.is_set():
            self.proc = self._ffmpeg()
            next_window = None
            started = time.time()
            try:
                while not self.stop.is_set():
                    data = self.proc.stdout.read(chunk * 2)
                    if not data:
                        break
                    samples = np.frombuffer(data, dtype=np.int16)
                    with self.lock:
                        size = len(st.ring)
                        a = st.total % size
                        n = len(samples)
                        first = min(n, size - a)
                        st.ring[a:a + first] = samples[:first]
                        if n > first:
                            st.ring[:n - first] = samples[first:]
                        st.total += n
                        st.wall = time.time()
                        st.connected = True
                        st.error = ""
                    if next_window is None:
                        next_window = st.total + WINDOW
                    step = max(int((3.0 - float(SETTINGS["overlap"])) * SR), SR // 2)
                    while st.total >= next_window:
                        try:
                            self.jobs.put_nowait(next_window - WINDOW)
                        except queue.Full:
                            log(f"{st.name}: analysis is behind, skipping a window")
                        next_window += step
                    self._flush(force=False)
            except Exception as exc:
                st.error = str(exc)
            err = self.proc.stderr.read().decode(errors="replace").strip() if self.proc.poll() is not None else ""
            self.proc.kill()
            st.connected = False
            if err:
                st.error = err.splitlines()[-1][:200]
            self._flush(force=True)
            delay = 2 if time.time() - started > 30 else min(delay * 2, 30)
            if not self.stop.is_set():
                time.sleep(delay)

    def _infer_loop(self):
        st = self.state
        while not self.stop.is_set() and not STOP.is_set():
            try:
                start = self.jobs.get(timeout=1)
            except queue.Empty:
                continue
            with self.lock:
                window = st.slice(start, start + WINDOW)
                ts = st.wall_at(start)
            if window is None:
                continue
            self._analyze(window, start, ts)

    def _analyze(self, window: np.ndarray, start: int, ts: float):
        m = self.model
        lang = SETTINGS["language"]
        if lang != m.language:
            m.load_labels(lang)
        scores = m.predict(window)
        if SETTINGS["privacy_filter"] and m.human.any() and scores[m.human].max() >= float(SETTINGS["privacy_threshold"]):
            return  # a human voice: never store this audio
        mask = scores >= float(SETTINGS["confidence"])
        mask &= ~m.non_species
        allowed = m.location_filter(datetime.fromtimestamp(ts))
        include = set(SETTINGS["include"] or [])
        exclude = set(SETTINGS["exclude"] or [])
        if include:
            mask &= np.array([s in include for s, _ in m.labels])
        elif allowed is not None:
            mask &= allowed
        if exclude:
            mask &= np.array([s not in exclude for s, _ in m.labels])
        st = self.state
        end = start + WINDOW
        with self.lock:
            for i in np.flatnonzero(mask):
                sci, com = m.labels[i]
                conf = float(scores[i])
                p = st.pending.get(sci)
                # A song that continues over neighbouring windows becomes one detection.
                if p and start <= p.end + SR and end - p.start <= 15 * SR:
                    p.end = max(p.end, end)
                    p.confidence = max(p.confidence, conf)
                else:
                    if p:
                        self._save(p)
                        del st.pending[sci]
                    st.pending[sci] = Pending(sci, com, conf, start, end, ts)

    def _flush(self, force: bool):
        st = self.state
        pad = max(0.0, (float(SETTINGS["clip_seconds"]) - 3.0) / 2.0)
        with self.lock:
            for sci in list(st.pending):
                p = st.pending[sci]
                # Wait until the audio after the song (plus padding) has arrived and the
                # next window has been analysed, so a continuing song becomes one detection.
                step = max(0.5, 3.0 - float(SETTINGS["overlap"]))
                if force or st.total >= p.end + int((max(pad, step) + 1.5) * SR):
                    self._save(p)
                    del st.pending[sci]

    def _save(self, p: Pending):
        st = self.state
        pad = int(max(0.0, (float(SETTINGS["clip_seconds"]) - 3.0) / 2.0) * SR)
        a = max(p.start - pad, st.total - len(st.ring) + 1, 0)
        b = min(p.end + pad, st.total)
        audio = st.slice(a, b)
        if audio is None:
            return
        when = datetime.fromtimestamp(p.ts)
        meta = {
            "lat": SETTINGS["latitude"], "lon": SETTINGS["longitude"], "cutoff": SETTINGS["confidence"],
            "week": week48(when), "sens": SETTINGS["sensitivity"], "overlap": SETTINGS["overlap"],
        }
        st.detections += 1
        self.writer.submit(st, p, audio, meta)


def discover_streams() -> dict[str, str]:
    wanted: dict[str, str] = {}
    if SETTINGS["auto_streams"]:
        try:
            with urllib.request.urlopen(f"{MTX_API}/v3/paths/list?itemsPerPage=200", timeout=3) as r:
                items = json.load(r).get("items", [])
            for item in items:
                name = item.get("name", "")
                if name.endswith("_raw") and item.get("ready"):
                    wanted[name[:-4]] = f"{MTX_RTSP}/{name}"
        except Exception as exc:
            log("stream list unavailable:", exc)
    for entry in SETTINGS["streams"] or []:
        if isinstance(entry, dict) and entry.get("url") and entry.get("enabled", True):
            wanted[safe(entry.get("name") or entry["url"])] = entry["url"]
        elif isinstance(entry, str) and entry:
            wanted[safe(entry)] = entry
    return wanted


def main():
    signal.signal(signal.SIGTERM, lambda *_: STOP.set())
    signal.signal(signal.SIGINT, lambda *_: STOP.set())
    os.makedirs(CLIPS_DIR, exist_ok=True)
    wait_for_schema()
    con = db_connect()
    SETTINGS.refresh(con)
    model = Model()
    log(f"model loaded ({THREADS} threads)")
    writer = Writer()
    workers: dict[str, StreamWorker] = {}
    started = time.time()
    last_discover = 0.0
    while not STOP.is_set():
        try:
            SETTINGS.refresh(con)
        except sqlite3.Error as exc:
            log("settings:", exc)
        if time.time() - last_discover > 15:
            last_discover = time.time()
            wanted = discover_streams()
            for name in list(workers):
                if name not in wanted or workers[name].state.url != wanted[name]:
                    log(f"stream '{name}' stopped")
                    workers.pop(name).close()
            for name, url in wanted.items():
                if name not in workers:
                    log(f"listening to '{name}' ({url})")
                    workers[name] = StreamWorker(name, url, model, writer)
            status = {
                "started": int(started),
                "updated": int(time.time()),
                "inference_ms": round(model.last_ms, 1),
                "windows": model.windows,
                "language": model.language,
                "species_filter": int(model.allowed.sum()) if model.allowed is not None else None,
                "streams": [
                    {"name": w.state.name, "url": w.state.url, "connected": w.state.connected,
                     "detections": w.state.detections, "error": w.state.error}
                    for w in workers.values()
                ],
            }
            try:
                con.execute("INSERT INTO status(key, value, updated) VALUES('analyzer', ?, ?) "
                            "ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated=excluded.updated",
                            (json.dumps(status), int(time.time())))
            except sqlite3.Error as exc:
                log("status:", exc)
        STOP.wait(5)
    for w in workers.values():
        w.close()
    writer.pool.shutdown(wait=True)


if __name__ == "__main__":
    main()
