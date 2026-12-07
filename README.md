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

## Konti og login

`ADMIN_PASSWORD` i `.env` opretter første gang kontoen **admin** med den adgangskode. Derefter styres
alt i appen under **Indstillinger → Brugere** og **Min konto**:

- **Administrator** må alt. **Bruger** må se alt og slette fund, men ikke åbne indstillinger.
- **Totrinsbekræftelse:** godkendelses-app (TOTP), passkeys (fingeraftryk, ansigt, PIN eller
  sikkerhedsnøgle) og 10 genoprettelseskoder, der hver kan bruges én gang. Passkeys kræver HTTPS.
  Man kan også logge ind med kun en passkey.
- **Mistet adgang?** Sæt `ADMIN_RESET=1` ved siden af `ADMIN_PASSWORD` i `.env` og kør
  `docker compose up -d`. Det sætter adminens adgangskode igen og fjerner dens totrinsbekræftelse.
  Fjern `ADMIN_RESET` bagefter.
- Skifter man adgangskode, ændrer rolle eller sletter en konto, bliver dens sessioner afsluttet.

## Notifikationer (Apprise)

Genkenderen sender beskeder med [Apprise](https://github.com/caronc/apprise/wiki), som kender over
100 tjenester (ntfy, Gotify, Telegram, Pushover, Discord, e-mail, webhooks …). Indsæt én adresse pr.
linje under **Indstillinger → Notifikationer**, vælg hvornår der sendes (ny art, ny art i dag, hvert
fund, ugerapport hver mandag, mindste tid pr. art, kun/udelad arter) og tryk **Send testbesked**.
Titel og tekst kan bruge `$comname $sciname $confidence $date $time $listenurl $friendlyurl`; de to
sidste kræver en offentlig adresse (`public_url` eller `PUBLIC_URL`). Adresserne kan indeholde
hemmeligheder og vises skjult efter de er gemt. Browser-beskeder er en separat, lokal mulighed.

## Privatliv og støj

BirdNET-modellen kender selv klasserne «Human vocal», «Human non-vocal» og «Human whistle» samt
støj som motorer, sirener, skud, værktøj, fyrværkeri og hunde. Under **Indstillinger → Genkendelse**
vælger du pr. gruppe, om den skal filtreres, og hvor følsomt (lavere tærskel = flere stykker sorteres
fra). Vælg, om hele fundet skal droppes, eller om det gemmes uden lyd. En sikkerhedsmargen (standard 6 s)
kasserer også lyd før og efter en menneskelyd, så en stemme ikke kan sidde i kanten af et klip.
BirdWeather og notifikationer får aldrig lyd fra et sådant interval. Der tælles kun, hvor mange stykker
der er sorteret fra (vist på Nu og Statistik), aldrig lyd. «Dæmp live» skjuler live-lyden i appen, men
RTSP- og HLS-streams uden for appen filtreres ikke. Ved import fra BirdNET-Pi omregnes
`PRIVACY_THRESHOLD` (0–3 %, 0 = fra) til tærsklen for stemmer: 1 → 0,4, 2 → 0,3, 3 → 0,2.

## Optagelser på et netværksdrev (SMB eller NFS)

Lyd og spektrogrammer kan ligge på en NAS eller en anden server. **Databasen bliver altid lokalt**,
fordi SQLite over et netværksdrev er upålideligt. Sæt det op i `.env`, eller kør
`sudo ./install.sh --smb //nas/birdnet` eller `sudo ./install.sh --nfs 192.168.1.20:/srv/birdnet`
(scriptet tester forbindelsen først og giver danske fejlbeskeder):

```bash
# SMB
CLIPS_SMB_SHARE=//nas/birdnet
CLIPS_SMB_ADDR=nas
CLIPS_SMB_USER=bruger
CLIPS_SMB_PASSWORD=kode            # ingen kommaer
COMPOSE_FILE=docker-compose.yml:docker-compose.smb.yml

# NFS (fx en Fedora-server)
CLIPS_NFS_SERVER=192.168.1.20
CLIPS_NFS_PATH=/srv/birdnet
COMPOSE_FILE=docker-compose.yml:docker-compose.nfs.yml
```

* Forsvinder drevet, gemmes fundene stadig i databasen, og lyden venter i en lokal spool (højst 2 GB), til
  drevet er tilbage. Så flyttes den automatisk. Under **Indstillinger → Lagring** ses status.
* Oprydning sletter intet, mens drevet er væk. Hver nat tages en kopi af databasen (de sidste 7) i
  `backup/` ved siden af optagelserne.
* Fedora som NFS-server: `sudo dnf install nfs-utils`, læg en linje i `/etc/exports`
  (`/srv/birdnet 192.168.1.0/24(rw,sync,no_root_squash)`), `sudo exportfs -ra`,
  `sudo firewall-cmd --permanent --add-service=nfs && sudo firewall-cmd --reload`, og
  `sudo setsebool -P nfs_export_all_rw 1`. Tag gerne snapshots af mappen (btrfs + snapper), så
  slettede optagelser kan fortrydes. Det erstatter ikke en backup på en anden disk.
* Eksisterende optagelser flyttes med:
  `docker run --rm -v app_birdnet-data:/from -v app_birdnet-clips:/to alpine cp -a /from/clips/. /to/`
  (navnene på volumenerne afhænger af mappenavnet; se `docker volume ls`).

## Åbn mod internettet

1. Sæt `ADMIN_PASSWORD` (opretter kontoen «admin»), og opret evt. flere konti under **Brugere**. `VIEWER_PASSWORD` giver stadig en gæstekode, der kun må se.
2. Vælg **Indstillinger → App → Adgang**: «Kun med login (konto eller seerkode)» eller «Kun med login (kun konti)». Så er
   fund, optagelser, placering og live-lyd skjult for alle, der ikke er logget ind, og appen viser kun en
   login-skærm. Gæster kan ikke ændre noget (serveren svarer 403).
3. Brug en omvendt proxy med HTTPS, fx Caddy:
   ```
   fugle.example.dk {
       reverse_proxy localhost:8080
   }
   ```
   og sæt `TRUSTED_PROXIES=127.0.0.1/32,172.16.0.0/12` i `.env`, så `X-Forwarded-For/Proto` bliver troet
   (det giver også sikre login-cookies og `Strict-Transport-Security`).
4. Åbn kun port 443 på routeren, **ikke** 8554, 8888, 8889 eller 8189. De går uden om appens login. Vil du
   alligevel beskytte dem, så aktiver `docker-compose.mediaauth.yml` (`MEDIA_USER` / `MEDIA_PASS` i
   `.env`). Streams kræver så brugernavn og kode, også i VLC og Home Assistant
   (`rtsp://bruger:kode@host:8554/navn`; administratoren ser adresserne under Indstillinger → Lyd).
5. Home Assistants REST-sensor bruger et token, som laves under Adgang og vises én gang:
   `resource: https://fugle.example.dk/api/ha?token=…`. MQTT påvirkes ikke.
6. WebRTC-live over internettet kræver en TURN-server. Ellers bruger appen HLS via proxyen, som er beskyttet.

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
