# BirdNET Stream

En moderne, let genopbygning af [BirdNET-Pi](https://github.com/mcguirepr89/BirdNET-Pi): den lytter på din
mikrofon, genkender fuglene med BirdNET-modellen og viser dem i en hurtig app, du kan installere på
telefon og computer. Kører med Docker Compose.

## Kom i gang (ét trin)

```bash
sudo ./install.sh
```

Scriptet installerer Docker hvis det mangler, indlæser USB-lyddriveren (også efter genstart), skriver
`.env` med maskinens IP og tidszone, finder en gammel BirdNET-Pi til import, stopper den gamle
optagelse hvis den holder mikrofonen, og starter det hele. Åbn derefter `http://<maskinens-ip>:8080`
og tryk **Installer app**.

Manuelt: `cp .env.example .env && docker compose up -d --build`.

## Sådan hænger det sammen

| Tjeneste   | Hvad den gør                                                                 | RAM (målt) |
|------------|------------------------------------------------------------------------------|-----------:|
| `capture`  | Gør hvert USB-lydkort til en stream (finder nye kort af sig selv)            | ~2 MB      |
| `mediamtx` | Deler streamen ubegrænset: RTSP, WebRTC og HLS                               | ~27 MB     |
| `analyzer` | BirdNET V2.4 på glidende 3-sekunders vinduer, gemmer klip + spektrogram       | ~190 MB    |
| `api`      | Én lille Go-binær: app (PWA), API, live-hændelser, import, Home Assistant    | ~10 MB     |

Hvert lydkort `<navn>` findes som:

* `rtsp://<ip>:8554/<navn>` – VLC, Home Assistant, Frigate, andre servere
* `http://<ip>:8888/<navn>/index.m3u8` – HLS, alle afspillere
* WebRTC i appen (live-spektrogram og "Lyt med", ~0,3 s forsinkelse, kræver ingen IP-opsætning)
* `<navn>_raw` – tabsfri PCM, som genkenderen lytter på

### Bag en reverse proxy (nginx, Cloudflare …)

WebRTC-lyden kræver, at browseren kan nå port `8189` direkte. Bag en proxy/CDN sættes
`LIVE_TRANSPORT=hls`, så live-lyden altid går gennem appen selv (HLS, ~1–2 s forsinkelse).
Alle JS/CSS-filer får `?v=<build-version>`, så en ny version aldrig hænger i en CDN- eller
browsercache.

## Robusthed

* USB-lydkort kan sættes i og tages ud mens det kører.
* Mangler driveren, indlæses `snd-usb-audio` automatisk.
* Hvert kort prøver flere lydformater, indtil ét virker; holdes kortet af PipeWire/PulseAudio,
  bruges lydserveren i stedet.
* Problemer forklares i almindeligt sprog under **Indstillinger → Lydkilder**.
* Alle tjenester genstarter selv; logs er små og komprimerede (skåner SD-kort).

## Home Assistant

Slå MQTT til under **Indstillinger → Home Assistant**. En "BirdNET"-enhed dukker op med sensorerne
*Seneste fugl*, *Seneste sikkerhed*, *Fund i dag*, *Arter i dag* og en hændelse (`detection` /
`new_species`) for hvert fund – klar til automatiseringer. Uden MQTT: REST-sensor på `/api/ha`.
Appen kan vises i et dashboard med et Webside-kort.

## Import fra den gamle BirdNET-Pi

Sæt `LEGACY_DIR` i `.env` til den gamle hjemmemappe (fx `/home/pi`, eller en kopi), og vælg
**Indstillinger → Import**. Fund, optagelser (afspilles direkte fra den gamle mappe eller kopieres
ind), placering, tærskler og artslister flyttes med. Man kan også uploade `birds.db` direkte.
Import kan køres flere gange; dubletter springes over.

## Bygget med

* Vanilla HTML/CSS/JS uden byggeværktøjer – efter [Modern Web Guidance](https://github.com/GoogleChrome/modern-web-guidance):
  `light-dark()` tema, cascade layers, container queries, `content-visibility` i lange lister,
  native `<dialog>`/popover, View Transitions, Web Install API med fallback, service worker.
* Inspiration fra [Chirpity](https://github.com/Mattk70/Chirpity-Electron) og
  [BirdNET-PiPy](https://github.com/Suncuss/BirdNET-PiPy) (opsætningsguide, fuglebilleder,
  solopgang/-nedgang, sikre indstillinger).

## Licens

BirdNET-modellen (hentes under byggeriet) er © K. Lisa Yang Center for Conservation Bioacoustics,
Cornell Lab of Ornithology & TU Chemnitz, licenseret CC BY-NC-SA 4.0 – kun til ikke-kommerciel brug.
