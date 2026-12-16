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
import shutil
import signal
import sqlite3
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from string import Template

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
    "noise_filter": {
        "human_voice": {"enabled": True, "threshold": 0.3},
        "human_sounds": {"enabled": True, "threshold": 0.5},
        "other_noise": {"enabled": False, "threshold": 0.6,
                        "classes": ["Engine", "Siren", "Gun", "Power tools", "Fireworks", "Dog"]},
        "action": "drop", "guard_seconds": 6, "mute_live": False,
    },
    "clip_seconds": 6,
    "language": DEFAULT_LANGUAGE,
    "include": [],
    "exclude": [],
    "auto_streams": True,
    "streams": [],
    "birdweather": {"enabled": False, "token": ""},
    "audio_format": "mp3",
    "audio_bitrate": 128,
    "full_disk": "purge",
    "min_free_gb": 1,
    "public_url": "",
    "heartbeat_url": "",
    "log_level": "info",
    "whitelist": [],
    "notifications": {
        "enabled": False, "apprise_urls": [], "title": "Ny fugl: $comname",
        "body": "$comname ($sciname) blev hørt med $confidence sikkerhed kl. $time",
        "each_detection": False, "new_species": True, "new_species_today": False, "weekly_report": False,
        "min_seconds_per_species": 0, "only_species": [], "exclude_species": [],
    },
}

PUBLIC_URL_ENV = os.environ.get("PUBLIC_URL", "").rstrip("/")
MODEL_INFO = {"name": "BirdNET GLOBAL 6K", "version": "V2.4", "variant": "FP16"}
AUDIO_FORMATS = {  # setting -> (file extension, ffmpeg codec arguments; {br} is the bitrate in kbit/s)
    "mp3": (".mp3", ["-c:a", "libmp3lame", "-b:a", "{br}k"]),
    "ogg": (".ogg", ["-c:a", "libopus", "-b:a", "{br}k"]),
    "flac": (".flac", ["-c:a", "flac"]),
    "wav": (".wav", ["-c:a", "pcm_s16le"]),
}

STOP = threading.Event()


LEVELS = {"error": 0, "info": 1, "debug": 2}


def mtx_request(url: str) -> urllib.request.Request:
    """A request to MediaMTX; signs in when MEDIA_USER/MEDIA_PASS are set (docker-compose.mediaauth.yml)."""
    req = urllib.request.Request(url)
    if os.environ.get("MEDIA_USER"):
        import base64
        cred = f"{os.environ['MEDIA_USER']}:{os.environ.get('MEDIA_PASS', '')}".encode()
        req.add_header("Authorization", "Basic " + base64.b64encode(cred).decode())
    return req


def log(*args, level: str = "info"):
    """Print a line when the chosen log level (settings) includes `level`."""
    try:
        wanted = LEVELS.get(str(SETTINGS["log_level"]), 1)
    except NameError:  # before the settings exist
        wanted = 1
    if LEVELS.get(level, 1) <= wanted:
        print(f"[analyzer {datetime.now():%H:%M:%S}]", *args, flush=True)


def elog(*args):
    log(*args, level="error")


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
        # Filter groups, matched on the scientific part of the label so the language does not matter.
        sci_lower = [s.lower() for s, _ in labels]
        self.grp_voice = np.array([s == "human vocal" for s in sci_lower])
        self.grp_sounds = np.array([s in ("human non-vocal", "human whistle") for s in sci_lower])
        self.noise_key = None
        log("noise filter groups: voice =", [s for s, _ in labels if s.lower() == "human vocal"],
            "sounds =", [s for s, _ in labels if s.lower() in ("human non-vocal", "human whistle")])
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

    def filter_report(self, now: datetime) -> dict:
        """The species that pass the location filter now (what the UI lists), computed from the cached mask."""
        allowed = self.location_filter(now)
        keep = ~self.non_species
        if allowed is not None:
            keep = keep & allowed
        species = [{"sci": s, "com": c} for (s, c), k in zip(self.labels, keep) if k]
        return {"week": week48(now), "sf_thresh": float(SETTINGS["sf_thresh"]), "language": self.language,
                "filtered": allowed is not None, "count": len(species), "species": species}

    def noise_mask(self) -> np.ndarray:
        """Classes of the 'other noise' group, rebuilt when the settings change."""
        classes = tuple(c.lower() for c in (SETTINGS["noise_filter"] or {}).get("other_noise", {}).get("classes", []))
        if classes != self.noise_key:
            self.noise_key = classes
            self.grp_noise = np.array([s.lower() in classes for s, _ in self.labels])
            log("noise filter 'other noise' matched:", [s for (s, _), k in zip(self.labels, self.grp_noise) if k])
        return self.grp_noise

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
    done: list = field(default_factory=list)      # finished detections waiting for the privacy guard
    private: list = field(default_factory=list)   # [start, end) sample ranges around human sounds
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


# ------------------------------------------------------------ spectrograms --

SPEC_W, SPEC_H, SPEC_MAX_HZ = 1200, 384, 12000


def _viridis() -> np.ndarray:
    stops = [(0, (68, 1, 84)), (0.13, (71, 44, 122)), (0.25, (59, 81, 139)), (0.38, (44, 113, 142)),
             (0.5, (33, 144, 141)), (0.63, (39, 173, 129)), (0.75, (92, 200, 99)), (0.88, (170, 220, 50)),
             (1, (253, 231, 37))]
    t = np.linspace(0, 1, 256)
    xs = [s[0] for s in stops]
    return np.stack([np.interp(t, xs, [s[1][c] for s in stops]) for c in range(3)], 1).astype(np.uint8)


VIRIDIS = _viridis()


def spectrogram_rgb(samples: np.ndarray, width: int = SPEC_W, height: int = SPEC_H) -> np.ndarray:
    """0–12 kHz spectrogram as rows×cols×RGB, high frequencies at the top.

    Levels follow the clip, not full scale: the noise floor (median level) is just above
    the darkest colour and the loudest sound is the brightest, with at least 45 dB between
    them so a clip of pure noise stays dark. A quiet bird far away is as readable as a loud
    one nearby (ffmpeg's showspectrumpic measures from 0 dBFS, which left field recordings
    almost black)."""
    n_fft, pad = 1024, 2048                    # 21 ms window at 48 kHz, zero-padded for smooth rows
    x = samples.astype(np.float32) / 32768.0
    x = x - x.mean()
    if len(x) < n_fft:
        x = np.pad(x, (0, n_fft - len(x)))
    starts = np.linspace(0, len(x) - n_fft, width).astype(np.int64)
    frames = x[starts[:, None] + np.arange(n_fft)] * np.hanning(n_fft).astype(np.float32)
    power = np.abs(np.fft.rfft(frames, n=pad, axis=1)) ** 2
    top = int(round(SPEC_MAX_HZ / (SR / 2) * (pad // 2)))
    edges = np.linspace(0, top, height + 1).astype(np.int64)
    rows = np.add.reduceat(power[:, :top], edges[:-1], axis=1) / np.maximum(1, np.diff(edges))
    db = 10 * np.log10(rows + 1e-12)
    lo = float(np.median(db)) + 4.0
    hi = max(float(np.percentile(db, 99.95)), lo + 45.0)
    v = np.clip((db - lo) / (hi - lo), 0, 1) ** 0.75
    img = VIRIDIS[(v * 255).astype(np.uint8)]  # (width, height, 3)
    return np.ascontiguousarray(img.transpose(1, 0, 2)[::-1])


def write_spectrogram(samples: np.ndarray, path: str) -> str:
    """Writes a WebP spectrogram; returns an error text, empty on success."""
    try:
        img = spectrogram_rgb(samples)
        res = subprocess.run(
            ["ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
             "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{img.shape[1]}x{img.shape[0]}", "-i", "-",
             "-frames:v", "1", "-c:v", "libwebp", "-quality", "70", path],
            input=img.tobytes(), capture_output=True, timeout=60)
        return res.stderr.decode(errors="replace")[-300:] if res.returncode != 0 else ""
    except (subprocess.TimeoutExpired, OSError, ValueError) as exc:
        return type(exc).__name__


class Writer:
    """Encodes clips + spectrograms off the audio thread and stores rows."""

    def __init__(self):
        self.pool = ThreadPoolExecutor(max_workers=1)
        self.con = db_connect()
        self.count_lock = threading.Lock()

    def count_filtered(self, when: datetime, grp: str):
        """Count a filtered snippet per day, hour and group. No audio and no exact time is kept."""
        try:
            with self.count_lock:
                self.con.execute(
                    "INSERT INTO filtered(date, hour, grp, count) VALUES(?,?,?,1) "
                    "ON CONFLICT(date, hour, grp) DO UPDATE SET count = count + 1",
                    (when.strftime("%Y-%m-%d"), when.hour, grp))
        except sqlite3.Error as exc:
            elog("filtered counter:", exc)

    def submit(self, stream: StreamState, p: Pending, audio: np.ndarray, meta: dict):
        self.pool.submit(self._write, stream.name, p, audio, meta)

    def _write(self, source: str, p: Pending, audio: np.ndarray, meta: dict):
        try:
            when = datetime.fromtimestamp(p.ts)
            date, clock = when.strftime("%Y-%m-%d"), when.strftime("%H:%M:%S")
            # Notifications need to know if this is the first time ever / today, so ask before inserting.
            first_ever, first_today = NOTIFIER.novelty(self.con, p.sci, date)
            audio_rel = spec_rel = None
            if audio is None:
                pass  # a human sound was nearby: the detection is kept, the sound is not
            elif not STORAGE.ok and not STORAGE.spool_has_room():
                elog(f"the clips storage is away and the local spool is full: no audio for {p.com}")
            elif SETTINGS["full_disk"] == "keep" and disk_low():
                log(f"disk is nearly full: not saving audio for {p.com} (full_disk=keep)")
            else:
                fmt = SETTINGS["audio_format"] if SETTINGS["audio_format"] in AUDIO_FORMATS else "mp3"
                ext, codec = AUDIO_FORMATS[fmt]
                codec = [c.replace("{br}", str(int(SETTINGS["audio_bitrate"]))) for c in codec]
                rel_dir = os.path.join("clips", date, safe(p.sci))
                # The share is away: park the clip in the local spool (the row still names the final path).
                out_root = STORAGE.root_for_write()
                os.makedirs(os.path.join(out_root, rel_dir), exist_ok=True)
                base = f"{safe(p.com)}-{round(p.confidence * 100)}-{date}-{when:%H%M%S}-{safe(source)}"
                audio_rel = os.path.join(rel_dir, base + ext)
                spec_rel = os.path.join(rel_dir, base + ".webp")
                cmd = [
                    "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
                    "-f", "s16le", "-ar", str(SR), "-ac", "1", "-i", "-",
                    *codec, os.path.join(out_root, audio_rel),
                ]
                try:
                    res = subprocess.run(cmd, input=audio.tobytes(), capture_output=True, timeout=60)
                    failed = res.stderr.decode(errors="replace")[-300:] if res.returncode != 0 else ""
                except (subprocess.TimeoutExpired, OSError) as exc:  # e.g. a share that hangs
                    failed = type(exc).__name__
                failed = failed or write_spectrogram(audio, os.path.join(out_root, spec_rel))
                if failed:
                    elog("clip encoding failed:", failed)
                    spec_rel = None if not os.path.exists(os.path.join(out_root, spec_rel)) else spec_rel
                    if not os.path.exists(os.path.join(out_root, audio_rel)):
                        audio_rel = None
            cur = self.con.execute(
                """INSERT OR IGNORE INTO detections
                   (ts, date, time, sci_name, com_name, confidence, source, lat, lon, cutoff, week,
                    sens, overlap, file, spectrogram, duration, private)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                (int(p.ts), date, clock, p.sci, p.com, round(float(p.confidence), 4), source,
                 meta["lat"], meta["lon"], meta["cutoff"], meta["week"], meta["sens"], meta["overlap"],
                 audio_rel, spec_rel, round(len(audio) / SR, 2) if audio is not None else None, meta.get("private", 0)),
            )
            log(f"{source}: {p.com} ({p.sci}) {p.confidence:.0%}")
            notify(cur.lastrowid)
            if cur.rowcount:
                NOTIFIER.on_detection(cur.lastrowid, p, date, clock, first_ever, first_today)
            if cur.rowcount and audio is not None and BIRDWEATHER.wanted():
                BIRDWEATHER.enqueue(p, audio, meta)
        except Exception as exc:  # never let one clip stop the analyzer
            elog("could not save detection:", exc)


# ------------------------------------------------------------------ storage --

CLIPS_KIND = os.environ.get("CLIPS_KIND", "local")        # local, smb or nfs
SPOOL_DIR = os.path.join(DATA_DIR, "spool")
SPOOL_MAX = 2 * 1024 ** 3                                  # local spool limit while the share is away
CLIPS_MARKER = os.path.join(CLIPS_DIR, ".birdnet-clips")


class StorageMonitor:
    """Knows whether the clips folder (a network share, maybe) is really there, and moves clips that were
    parked in the local spool back to it. Checks run in a thread: a hung mount must never block analysis."""

    def __init__(self):
        self.ok = True
        self.error = ""
        self.moved = 0
        self.lock = threading.Lock()

    def start(self):
        if CLIPS_KIND != "local":
            # First start: leave a marker, so an empty, unmounted folder can be told from the share.
            try:
                if not os.path.exists(CLIPS_MARKER):
                    with open(CLIPS_MARKER, "w") as fh:
                        fh.write("BirdNET Stream clips\n")
            except OSError as exc:
                self.ok, self.error = False, f"Kan ikke skrive til lageret ({exc.strerror})"
        threading.Thread(target=self._run, name="storage", daemon=True).start()

    def _probe(self) -> tuple[bool, str]:
        if CLIPS_KIND == "local":
            return True, ""
        try:
            if not os.path.exists(CLIPS_MARKER):
                return False, "Mærkefilen mangler – drevet er ikke monteret"
            probe = os.path.join(CLIPS_DIR, ".write-test")
            with open(probe, "w") as fh:
                fh.write("x")
            os.remove(probe)
            return True, ""
        except OSError as exc:
            return False, f"Lageret kan ikke bruges ({exc.strerror})"

    def _run(self):
        while not STOP.is_set():
            ex = ThreadPoolExecutor(max_workers=1)
            fut = ex.submit(self._probe)
            try:
                ok, err = fut.result(timeout=8)
            except Exception:
                ok, err = False, "Lageret svarer ikke"
            ex.shutdown(wait=False)
            if ok != self.ok:
                log("clips storage is", "back" if ok else f"unavailable: {err}")
            self.ok, self.error = ok, err
            if ok:
                self._drain_spool()
            self._publish()
            STOP.wait(15 if ok else 10)

    def spool_usage(self) -> tuple[int, int]:
        files = size = 0
        for root, _, names in os.walk(SPOOL_DIR):
            for n in names:
                files += 1
                try:
                    size += os.path.getsize(os.path.join(root, n))
                except OSError:
                    pass
        return files, size

    def spool_has_room(self) -> bool:
        return self.spool_usage()[1] < SPOOL_MAX

    def _drain_spool(self):
        base = os.path.join(SPOOL_DIR, "clips")
        for root, _, names in os.walk(base):
            for n in names:
                src = os.path.join(root, n)
                dst = os.path.join(CLIPS_DIR, os.path.relpath(src, base))
                try:
                    os.makedirs(os.path.dirname(dst), exist_ok=True)
                    shutil.move(src, dst)
                    self.moved += 1
                except OSError as exc:
                    self.error = f"Kunne ikke flytte klip ({exc.strerror})"
                    return

    def _publish(self):
        files, size = self.spool_usage()
        try:
            con = db_connect()
            put_status(con, "storage", {"kind": CLIPS_KIND, "ok": self.ok, "error": self.error,
                                        "spool_files": files, "spool_bytes": size, "moved": self.moved})
            con.close()
        except sqlite3.Error:
            pass

    def root_for_write(self) -> str:
        """Where a new clip goes: the share when it is up, else the local spool (same relative path)."""
        return DATA_DIR if self.ok else SPOOL_DIR


STORAGE = StorageMonitor()


def disk_low() -> bool:
    try:
        return shutil.disk_usage(CLIPS_DIR).free / 1e9 < float(SETTINGS["min_free_gb"])
    except OSError:
        return False


def public_url() -> str:
    return (SETTINGS["public_url"] or PUBLIC_URL_ENV or "").rstrip("/")


# ----------------------------------------------------------- notifications --

def send_apprise(urls: list[str], title: str, body: str) -> tuple[bool, str]:
    """Send through Apprise (all of its URL schemes). Returns (ok, error). URLs are never logged."""
    try:
        import apprise
    except ImportError:
        return False, "Apprise er ikke installeret i genkenderen"
    ap = apprise.Apprise()
    added = 0
    for url in urls:
        if ap.add(url):
            added += 1
    if not added:
        return False, "Ingen af adresserne er gyldige Apprise-adresser"
    try:
        ok = ap.notify(title=title, body=body)
    except Exception as exc:
        return False, f"Afsendelse fejlede ({type(exc).__name__})"
    return (True, "") if ok else (False, "Mindst én modtager svarede ikke – tjek adresserne")


class Notifier:
    """Sends Apprise messages for detections and the weekly report, never blocking the analyzer."""

    def __init__(self):
        self.q: queue.Queue = queue.Queue(maxsize=50)
        self.last_sent: dict[str, float] = {}
        self.thread = threading.Thread(target=self._run, name="notify", daemon=True)

    def start(self):
        self.thread.start()

    def cfg(self) -> dict:
        return {**DEFAULTS["notifications"], **(SETTINGS["notifications"] or {})}

    def active(self) -> bool:
        c = self.cfg()
        return bool(c["enabled"] and c["apprise_urls"])

    @staticmethod
    def novelty(con: sqlite3.Connection, sci: str, date: str) -> tuple[bool, bool]:
        try:
            ever = con.execute("SELECT COUNT(*) FROM detections WHERE sci_name=?", (sci,)).fetchone()[0] == 0
            today = con.execute("SELECT COUNT(*) FROM detections WHERE sci_name=? AND date=?", (sci, date)).fetchone()[0] == 0
            return ever, today
        except sqlite3.Error:
            return False, False

    @staticmethod
    def _match(names: list[str], p: "Pending") -> bool:
        wanted = {n.strip().lower() for n in names}
        return p.sci.lower() in wanted or p.com.lower() in wanted

    def on_detection(self, det_id: int, p: "Pending", date: str, clock: str, first_ever: bool, first_today: bool):
        if not self.active():
            return
        c = self.cfg()
        if not (c["each_detection"] or (c["new_species"] and first_ever) or (c["new_species_today"] and first_today)):
            return
        if c["only_species"] and not self._match(c["only_species"], p):
            return
        if c["exclude_species"] and self._match(c["exclude_species"], p):
            return
        now = time.time()
        if now - self.last_sent.get(p.sci, 0) < int(c["min_seconds_per_species"] or 0):
            return
        self.last_sent[p.sci] = now
        base = public_url()
        values = {
            "comname": p.com, "sciname": p.sci, "confidence": f"{round(p.confidence * 100)}%",
            "date": date, "time": clock[:5],
            "listenurl": f"{base}/?detection={det_id}" if base else "",
            "friendlyurl": f"{base}/arter/{urllib.parse.quote(p.sci)}" if base else "",
        }
        try:
            self.q.put_nowait((list(c["apprise_urls"]), Template(c["title"]).safe_substitute(values),
                               Template(c["body"]).safe_substitute(values)))
        except queue.Full:
            log("notifications are backed up, dropping one")

    def _run(self):
        while not STOP.is_set():
            try:
                urls, title, body = self.q.get(timeout=1)
            except queue.Empty:
                continue
            ok, err = send_apprise(urls, title, body)
            if not ok:
                elog("notification failed:", err)

    def send_test(self) -> tuple[bool, str]:
        c = self.cfg()
        if not c["apprise_urls"]:
            return False, "Ingen Apprise-adresser er gemt"
        values = {"comname": "Solsort", "sciname": "Turdus merula", "confidence": "93%", "date": f"{datetime.now():%Y-%m-%d}",
                  "time": f"{datetime.now():%H:%M}", "listenurl": public_url(), "friendlyurl": public_url()}
        return send_apprise(list(c["apprise_urls"]), "[Test] " + Template(c["title"]).safe_substitute(values),
                            Template(c["body"]).safe_substitute(values))

    def weekly(self, con: sqlite3.Connection):
        """On Mondays after 07:00: top species of the last seven days, once per week."""
        c = self.cfg()
        now = datetime.now()
        if not (self.active() and c["weekly_report"]) or now.weekday() != 0 or now.hour < 7:
            return
        key = now.strftime("%G-W%V")
        row = con.execute("SELECT value FROM status WHERE key='weekly_report_sent'").fetchone()
        if row and row[0] == key:
            return
        since = (now - timedelta(days=7)).strftime("%Y-%m-%d")
        total, species = con.execute("SELECT COUNT(*), COUNT(DISTINCT sci_name) FROM detections WHERE date >= ?", (since,)).fetchone()
        top = con.execute("SELECT MAX(com_name), COUNT(*) FROM detections WHERE date >= ? GROUP BY sci_name ORDER BY 2 DESC LIMIT 10", (since,)).fetchall()
        body = f"{total} fund af {species} arter de sidste 7 dage.\n" + "\n".join(f"{n}: {k}" for n, k in top)
        con.execute("INSERT INTO status(key, value, updated) VALUES('weekly_report_sent', ?, ?) "
                    "ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated=excluded.updated", (key, int(time.time())))
        self.q.put_nowait((list(c["apprise_urls"]), "Ugerapport", body))


NOTIFIER = Notifier()


# --------------------------------------------------------------- heartbeat --

_hb = {"last": 0.0}


def heartbeat():
    """GET the heartbeat URL at most once a minute while analysing (Healthchecks.io, Uptime Kuma …)."""
    url = str(SETTINGS["heartbeat_url"] or "").strip()
    if not url or time.time() - _hb["last"] < 60:
        return
    _hb["last"] = time.time()

    def ping():
        try:
            urllib.request.urlopen(url, timeout=5).close()
        except Exception:
            pass  # a missing heartbeat is itself the signal; never disturb the analyzer
    threading.Thread(target=ping, daemon=True).start()


# -------------------------------------------------------------- birdweather --

BW_API = "https://app.birdweather.com/api/v1/stations"
BW_DIR = os.path.join(DATA_DIR, "birdweather")
BW_MAX_AGE = 3 * 24 * 3600     # give up on a detection after three days offline
BW_MAX_QUEUE = 500             # …or when more than this many wait (protects the disk)
BW_BACKOFF = (30, 120, 600, 1800, 3600)


def english_names() -> dict[str, str]:
    names: dict[str, str] = {}
    try:
        with open(os.path.join(MODEL_DIR, "labels", "labels_en.txt"), encoding="utf-8") as fh:
            for line in fh:
                sci, _, com = line.rstrip("\n").partition("_")
                if sci:
                    names[sci] = com or sci
    except OSError:
        pass
    return names


class BirdWeather:
    """Shares each detection (its audio clip + a detection record) with BirdWeather.

    Detections go through a persistent outbox, so a network outage never loses them and
    uploading never blocks the analyzer. The station token lives in the URL, so URLs are
    never logged.
    """

    def __init__(self):
        self.con = None
        self.names = english_names()
        self.wake = threading.Event()
        self.thread = None
        self.sent = 0
        self.last_ok = 0
        self.last_error = ""

    def wanted(self) -> bool:
        cfg = SETTINGS["birdweather"] or {}
        return bool(cfg.get("enabled") and str(cfg.get("token", "")).strip())

    def start(self):
        os.makedirs(BW_DIR, exist_ok=True)
        self.con = db_connect()
        self.con.execute("""CREATE TABLE IF NOT EXISTS birdweather_outbox (
            id INTEGER PRIMARY KEY, created INTEGER NOT NULL, ts_iso TEXT NOT NULL,
            sci TEXT NOT NULL, com TEXT NOT NULL, confidence REAL NOT NULL,
            lat REAL, lon REAL, t_start REAL NOT NULL, t_end REAL NOT NULL,
            clip TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
            next_try INTEGER NOT NULL DEFAULT 0, error TEXT NOT NULL DEFAULT '')""")
        self.thread = threading.Thread(target=self._run, name="birdweather", daemon=True)
        self.thread.start()

    # -- producer (called from the writer thread) --
    def enqueue(self, p: "Pending", audio: np.ndarray, meta: dict):
        try:
            pad = max(0.0, (float(SETTINGS["clip_seconds"]) - 3.0) / 2.0)
            clip_len = len(audio) / SR
            # Where in the clip the detection sits (the clip may be shorter at the edges).
            t_start = max(0.0, min(pad, clip_len))
            t_end = min(clip_len, t_start + max(3.0, (p.end - p.start) / SR))
            when = datetime.fromtimestamp(p.ts).astimezone()
            name = f"{int(p.ts)}-{safe(p.sci)}.flac"
            path = os.path.join(BW_DIR, name)
            res = subprocess.run(
                ["ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
                 "-f", "s16le", "-ar", str(SR), "-ac", "1", "-i", "-", "-c:a", "flac", path],
                input=audio.tobytes(), capture_output=True, timeout=60)
            if res.returncode != 0:
                elog("birdweather: FLAC encoding failed:", res.stderr.decode(errors="replace")[-200:])
                return
            lat, lon = meta.get("lat"), meta.get("lon")
            self.con.execute(
                """INSERT INTO birdweather_outbox(created, ts_iso, sci, com, confidence, lat, lon, t_start, t_end, clip)
                   VALUES (?,?,?,?,?,?,?,?,?,?)""",
                (int(time.time()), when.isoformat(timespec="seconds"), p.sci, self.names.get(p.sci, p.com), round(float(p.confidence), 4),
                 float(lat) if lat not in (None, "") else None, float(lon) if lon not in (None, "") else None,
                 round(t_start, 2), round(t_end, 2), name))
            self.wake.set()
        except Exception as exc:
            elog("birdweather: could not queue detection:", exc)

    # -- consumer --
    def _run(self):
        while not STOP.is_set():
            try:
                self._drain()
                self._publish_status()
            except Exception as exc:
                elog("birdweather:", exc)
            self.wake.wait(15)
            self.wake.clear()

    def _pending(self) -> int:
        return self.con.execute("SELECT COUNT(*) FROM birdweather_outbox").fetchone()[0]

    def _drain(self):
        now = int(time.time())
        # Drop what is hopelessly old, and the oldest entries beyond the cap.
        for row in self.con.execute("SELECT id, clip FROM birdweather_outbox WHERE created < ? "
                                    "OR id <= (SELECT COALESCE(MAX(id), 0) - ? FROM birdweather_outbox)",
                                    (now - BW_MAX_AGE, BW_MAX_QUEUE)).fetchall():
            self._finish(row[0], row[1])
        if not self.wanted():
            return  # switched off: keep the outbox, send when it is switched on again
        cfg = SETTINGS["birdweather"]
        token = str(cfg["token"]).strip()
        rows = self.con.execute("SELECT id, ts_iso, sci, com, confidence, lat, lon, t_start, t_end, clip, attempts "
                                "FROM birdweather_outbox WHERE next_try <= ? ORDER BY id LIMIT 20", (now,)).fetchall()
        for row in rows:
            if STOP.is_set() or not self.wanted():
                return
            ok, permanent, err = self._send(token, row)
            if ok:
                self.sent += 1
                self.last_ok = int(time.time())
                self.last_error = ""
                self._finish(row[0], row[9])
            elif permanent:
                self.last_error = err
                elog("birdweather: dropped detection:", err)
                self._finish(row[0], row[9])
            else:
                self.last_error = err
                wait = BW_BACKOFF[min(row[10], len(BW_BACKOFF) - 1)]
                self.con.execute("UPDATE birdweather_outbox SET attempts=attempts+1, next_try=?, error=? WHERE id=?",
                                 (int(time.time()) + wait, err[:200], row[0]))
                # The network or the service is probably down: stop and try again later.
                break

    def _finish(self, row_id: int, clip: str):
        self.con.execute("DELETE FROM birdweather_outbox WHERE id=?", (row_id,))
        try:
            os.remove(os.path.join(BW_DIR, clip))
        except OSError:
            pass

    def _post(self, url: str, body: bytes, ctype: str, timeout: int):
        req = urllib.request.Request(url, data=body, method="POST", headers={"Content-Type": ctype})
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.status, r.read()
        except urllib.error.HTTPError as exc:
            return exc.code, exc.read()

    def _send(self, token: str, row) -> tuple[bool, bool, str]:
        """Returns (ok, permanent_failure, error text). The token is never part of the error."""
        _, ts_iso, sci, com, conf, lat, lon, t_start, t_end, clip, _ = row
        path = os.path.join(BW_DIR, clip)
        try:
            with open(path, "rb") as fh:
                flac = fh.read()
        except OSError:
            return False, True, "clip missing"
        base = f"{BW_API}/{urllib.parse.quote(token, safe='')}"
        try:
            code, body = self._post(f"{base}/soundscapes?timestamp={urllib.parse.quote(ts_iso)}", flac, "audio/flac", 30)
            try:
                sdata = json.loads(body)
            except ValueError:
                sdata = {}
            if code >= 500 or code == 429:
                return False, False, f"BirdWeather svarede {code}"
            if code in (401, 403, 404):
                return False, False, "BirdWeather afviste tokenet – tjek at det er rigtigt"
            if code >= 400 or not sdata.get("success"):
                return False, True, f"soundscape afvist ({code}): {str(sdata.get('message', ''))[:120]}"
            payload = {
                "timestamp": ts_iso, "soundscapeId": sdata["soundscape"]["id"],
                "soundscapeStartTime": t_start, "soundscapeEndTime": t_end,
                "commonName": com, "scientificName": sci,
                "algorithm": "2p4", "confidence": conf,
            }
            if lat is not None and lon is not None:
                payload["lat"], payload["lon"] = lat, lon
            code, body = self._post(f"{base}/detections", json.dumps(payload).encode(), "application/json", 20)
            if code >= 500 or code == 429:
                return False, False, f"BirdWeather svarede {code}"
            if code >= 400:
                return False, True, f"fund afvist ({code})"
            return True, False, ""
        except (urllib.error.URLError, OSError, TimeoutError, KeyError) as exc:
            reason = getattr(exc, "reason", exc)
            return False, False, f"ingen forbindelse til BirdWeather ({type(reason).__name__})"

    def _publish_status(self):
        status = {"enabled": self.wanted(), "queued": self._pending(), "sent": self.sent,
                  "last_ok": self.last_ok, "error": self.last_error}
        self.con.execute("INSERT INTO status(key, value, updated) VALUES('birdweather', ?, ?) "
                         "ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated=excluded.updated",
                         (json.dumps(status), int(time.time())))


BIRDWEATHER = BirdWeather()


def internal_headers() -> dict:
    """The API only accepts /api/internal/notify with the shared token it keeps in the data folder."""
    headers = {"Content-Type": "application/json"}
    try:
        with open(os.path.join(DATA_DIR, ".internal-token")) as fh:
            headers["X-Internal-Token"] = fh.read().strip()
    except OSError:
        pass
    return headers


def notify_privacy(seconds: float):
    """Tell the app a human sound is being filtered now (it can mute the live sound)."""
    try:
        req = urllib.request.Request(f"{API_URL}/api/internal/notify", data=json.dumps({"privacy": True, "seconds": seconds}).encode(),
                                     headers=internal_headers(), method="POST")
        urllib.request.urlopen(req, timeout=2).close()
    except Exception:
        pass


def notify(det_id):
    try:
        req = urllib.request.Request(f"{API_URL}/api/internal/notify", data=json.dumps({"id": det_id}).encode(),
                                     headers=internal_headers(), method="POST")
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
        heartbeat()
        nf = {**DEFAULTS["noise_filter"], **(SETTINGS["noise_filter"] or {})}
        triggered = []
        for grp, key, mask_ in (("voice", "human_voice", m.grp_voice), ("sounds", "human_sounds", m.grp_sounds),
                                ("noise", "other_noise", m.noise_mask())):
            cfg = nf.get(key) or {}
            if cfg.get("enabled") and mask_.any() and scores[mask_].max() >= float(cfg.get("threshold", 0.5)):
                triggered.append(grp)
        if triggered:
            self._privacy_hit(start, ts, triggered, nf)
            if nf.get("action", "drop") == "drop":
                return  # never keep a detection from a window with a human sound
        mask = scores >= float(SETTINGS["confidence"])
        mask &= ~m.non_species
        allowed = m.location_filter(datetime.fromtimestamp(ts))
        include = set(SETTINGS["include"] or [])
        exclude = set(SETTINGS["exclude"] or [])
        if include:
            mask &= np.array([s in include for s, _ in m.labels])
        elif allowed is not None:
            # "Allow always" species skip the location filter (never the confidence limit).
            white = set(SETTINGS["whitelist"] or [])
            mask &= allowed | np.array([s in white for s, _ in m.labels]) if white else allowed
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
                        st.done.append(p)
                        del st.pending[sci]
                    st.pending[sci] = Pending(sci, com, conf, start, end, ts)

    def _privacy_hit(self, start: int, ts: float, groups: list, nf: dict):
        """A human sound was heard in this window: protect the audio around it and count it."""
        st = self.state
        guard = int(float(nf.get("guard_seconds", 6)) * SR)
        with self.lock:
            st.private.append((start - guard, start + WINDOW + guard))
            floor = st.total - len(st.ring)
            st.private = [iv for iv in st.private if iv[1] > floor]
        when = datetime.fromtimestamp(ts)
        for grp in groups:
            self.writer.count_filtered(when, grp)
        if nf.get("mute_live"):
            notify_privacy(float(nf.get("guard_seconds", 6)) + 3)

    def _flush(self, force: bool):
        st = self.state
        pad = max(0.0, (float(SETTINGS["clip_seconds"]) - 3.0) / 2.0)
        nf = SETTINGS["noise_filter"] or {}
        active = any((nf.get(k) or {}).get("enabled") for k in ("human_voice", "human_sounds", "other_noise"))
        # With the filter on, wait until the guard time after the clip has been analysed too.
        extra = (float(nf.get("guard_seconds", 6)) + 3.0) if active else 0.0
        step = max(0.5, 3.0 - float(SETTINGS["overlap"]))
        with self.lock:
            # Wait until the audio after the song (plus padding) has arrived and the next
            # window has been analysed, so a continuing song becomes one detection.
            ready = lambda p: force or st.total >= p.end + int((max(pad, step) + 1.5 + extra) * SR)
            for sci in list(st.pending):
                if ready(st.pending[sci]):
                    self._save(st.pending.pop(sci))
            for p in [p for p in st.done if ready(p)]:
                st.done.remove(p)
                self._save(p)

    def _save(self, p: Pending):
        st = self.state
        pad = int(max(0.0, (float(SETTINGS["clip_seconds"]) - 3.0) / 2.0) * SR)
        a = max(p.start - pad, st.total - len(st.ring) + 1, 0)
        b = min(p.end + pad, st.total)
        audio = st.slice(a, b)
        if audio is None:
            return
        nf = SETTINGS["noise_filter"] or {}
        private = any(a < iv[1] and b > iv[0] for iv in st.private)
        if private and nf.get("action", "drop") == "drop":
            log(f"{st.name}: {p.com} dropped (human sound nearby)", level="debug")
            return
        if private:
            audio = None  # keep the detection, never the sound
        when = datetime.fromtimestamp(p.ts)
        meta = {
            "lat": SETTINGS["latitude"], "lon": SETTINGS["longitude"], "cutoff": SETTINGS["confidence"],
            "week": week48(when), "sens": SETTINGS["sensitivity"], "overlap": SETTINGS["overlap"],
        }
        st.detections += 1
        meta["private"] = 1 if private else 0
        self.writer.submit(st, p, audio, meta)


def discover_streams() -> dict[str, str]:
    wanted: dict[str, str] = {}
    if SETTINGS["auto_streams"]:
        try:
            with urllib.request.urlopen(mtx_request(f"{MTX_API}/v3/paths/list?itemsPerPage=200"), timeout=3) as r:
                items = json.load(r).get("items", [])
            for item in items:
                name = item.get("name", "")
                if name.endswith("_raw") and item.get("ready"):
                    wanted[name[:-4]] = f"{MTX_RTSP}/{name}"
        except Exception as exc:
            log("stream list unavailable:", exc, level="debug")
    for entry in SETTINGS["streams"] or []:
        if isinstance(entry, dict) and entry.get("url") and entry.get("enabled", True):
            wanted[safe(entry.get("name") or entry["url"])] = entry["url"]
        elif isinstance(entry, str) and entry:
            wanted[safe(entry)] = entry
    return wanted


def put_status(con: sqlite3.Connection, key: str, value: dict):
    con.execute("INSERT INTO status(key, value, updated) VALUES(?, ?, ?) "
                "ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated=excluded.updated",
                (key, json.dumps(value, ensure_ascii=False), int(time.time())))


_seen = {"test": None, "filter": None, "weekly": 0.0}


def handle_requests(con: sqlite3.Connection, model: Model):
    """Small jobs from the API: a test notification, the species-filter list, the weekly report."""
    try:
        row = con.execute("SELECT value FROM status WHERE key='notify_test_request'").fetchone()
        if row:
            req = json.loads(row[0])
            if req.get("id") != _seen["test"]:
                _seen["test"] = req.get("id")
                ok, err = NOTIFIER.send_test()
                put_status(con, "notify_test_result", {"id": req.get("id"), "ok": ok, "error": err})
        # Re-publish the species list when what it depends on (settings, week) changed.
        key = (SETTINGS.version, week48(datetime.now()))
        if key != _seen["filter"]:
            _seen["filter"] = key
            if SETTINGS["language"] != model.language:
                model.load_labels(SETTINGS["language"])
            put_status(con, "species_filter", model.filter_report(datetime.now()))
        if time.time() - _seen["weekly"] > 600:
            _seen["weekly"] = time.time()
            NOTIFIER.weekly(con)
    except (sqlite3.Error, ValueError) as exc:
        elog("requests:", exc)


def main():
    signal.signal(signal.SIGTERM, lambda *_: STOP.set())
    signal.signal(signal.SIGINT, lambda *_: STOP.set())
    os.makedirs(CLIPS_DIR, exist_ok=True)
    wait_for_schema()
    STORAGE.start()
    con = db_connect()
    SETTINGS.refresh(con)
    model = Model()
    log(f"model loaded ({THREADS} threads)")
    writer = Writer()
    BIRDWEATHER.start()
    NOTIFIER.start()
    workers: dict[str, StreamWorker] = {}
    started = time.time()
    last_discover = 0.0
    while not STOP.is_set():
        try:
            SETTINGS.refresh(con)
        except sqlite3.Error as exc:
            elog("settings:", exc)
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
                "model": MODEL_INFO,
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
                elog("status:", exc)
        handle_requests(con, model)
        STOP.wait(2)
    for w in workers.values():
        w.close()
    writer.pool.shutdown(wait=True)


if __name__ == "__main__":
    main()
