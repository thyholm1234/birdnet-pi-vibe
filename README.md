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

## Robusthed

* USB-lydkort kan sættes i og tages ud mens det kører.
* Mangler driveren, indlæses `snd-usb-audio` automatisk.
* Hvert kort prøver flere lydformater, indtil ét virker; holdes kortet af PipeWire/PulseAudio,
  bruges lydserveren i stedet.
* Problemer forklares i almindeligt sprog under **Indstillinger → Lyd**.
* Alle tjenester genstarter selv; logs er små og komprimerede (skåner SD-kort).

## Indstillinger

Indstillingerne er delt i undersider med en fast sidemenu: **Sted**, **Genkendelse** (sikkerhed,
følsomhed, overlap, artsfilter med liste over arter der passerer nu, privatlivsfilter), **Arter**
(kun / aldrig / tillad altid), **Lyd** (kilder, klip-længde, lydformat mp3/ogg/flac/wav og kvalitet,
minimalistiske spektrogrammer), **Lagring** (alder, plads, hvad der sker når disken er fuld),
**Notifikationer**, **Integrationer** (Home Assistant, BirdWeather, heartbeat, offentlig adresse),
**Import** og **App** (tema, billedkilde, frekvensforskydning, logniveau, systemstatus).
Hver underside gemmer for sig; Gem-knappen er slukket, til noget ændres, og siden advarer ved
ugemte ændringer.

Beskyt ændringer med `ADMIN_PASSWORD` i `.env`. Uden login er siderne skrivebeskyttede.

## Notifikationer (Apprise)

Genkenderen sender beskeder med [Apprise](https://github.com/caronc/apprise/wiki), som kender over
100 tjenester (ntfy, Gotify, Telegram, Pushover, Discord, e-mail, webhooks …). Indsæt én adresse pr.
linje under **Indstillinger → Notifikationer**, vælg hvornår der sendes (ny art, ny art i dag, hvert
fund, ugerapport hver mandag, mindste tid pr. art, kun/udelad arter) og tryk **Send testbesked**.
Titel og tekst kan bruge `$comname $sciname $confidence $date $time $listenurl $friendlyurl`; de to
sidste kræver en offentlig adresse (`public_url` eller `PUBLIC_URL`). Adresserne kan indeholde
hemmeligheder og vises skjult efter de er gemt. Browser-beskeder er en separat, lokal mulighed.

## Fuglebilleder

Billedkilden vælges under **App**: Wikipedia (standard, ingen nøgle), Flickr eller ingen. Flickr
kræver en API-nøgle fra flickr.com/services/apps; den bliver på serveren, som slår billeder op
(kun fotos med fri licens, eller kun en bestemt brugers) og husker svarene i databasen.

## Home Assistant

Slå MQTT til under **Indstillinger → Integrationer**. En "BirdNET"-enhed dukker op med sensorerne
*Seneste fugl*, *Seneste sikkerhed*, *Fund i dag*, *Arter i dag* og en hændelse (`detection` /
`new_species`) for hvert fund – klar til automatiseringer. Uden MQTT: REST-sensor på `/api/ha`.

Appen kan vises i et dashboard med et Webside-kort. Står Home Assistant på HTTPS, skal appen også
nås over HTTPS (fx bag en omvendt proxy). Så sættes login-cookien med `SameSite=None; Secure;
Partitioned`, og som reserve sendes en signeret token som `Authorization: Bearer`, hvis browseren
alligevel blokerer cookies i kortet. Over almindelig HTTP bruges `SameSite=Lax`.

## Live-spektrogram og «Lyt med»

Spektrogrammet viser et fast tidsvindue (10, 20, 30 eller 60 sekunder) uanset skærmens frekvens.
**Forstærkning** justerer farveskalaen. Under **App** kan **frekvensforskydning** sænke tonehøjden
på «Lyt med», så høje fuglestemme kan høres ved nedsat hørelse (kræver HTTPS eller localhost);
spektrogrammet viser altid den rigtige frekvens.

## Import fra den gamle BirdNET-Pi

Sæt `LEGACY_DIR` i `.env` til den gamle hjemmemappe (fx `/home/pi`, eller en kopi), og vælg
**Indstillinger → Import**. Fund, optagelser (afspilles direkte fra den gamle mappe eller kopieres
ind), placering, tærskler, lydformat, notifikationer (`apprise.txt`), Flickr, frekvensforskydning og
artslister (også «tillad altid») flyttes med. Man kan også uploade `birds.db` direkte.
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
