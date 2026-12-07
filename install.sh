#!/usr/bin/env bash
# One-step installer for BirdNET Stream (Raspberry Pi OS, Debian, Ubuntu, Fedora …).
#
#   sudo ./install.sh          # interactive
#   sudo ./install.sh --yes    # accept every suggestion
#
# It installs Docker if needed, makes sure the USB sound driver is loaded (now and
# after reboots), writes .env with this machine's IP and time zone, finds an old
# BirdNET-Pi installation for import, and starts everything.
set -euo pipefail
cd "$(dirname "$0")"

YES=0; [[ "${1:-}" == "--yes" || "${1:-}" == "-y" ]] && YES=1
say()  { printf '\033[1;32m▶\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m!\033[0m %s\n' "$*"; }
ask()  { (( YES )) && return 0; read -r -p "$1 [J/n] " a; [[ -z "$a" || "$a" =~ ^[JjYy] ]]; }

if [[ $EUID -ne 0 ]]; then exec sudo -E bash "$0" "$@"; fi
REAL_USER="${SUDO_USER:-$(logname 2>/dev/null || echo root)}"
REAL_UID="$(id -u "$REAL_USER" 2>/dev/null || echo 1000)"

# 1. Docker ------------------------------------------------------------------
if ! command -v docker >/dev/null; then
  say "Docker mangler – installerer det"
  curl -fsSL https://get.docker.com | sh
fi
if ! docker compose version >/dev/null 2>&1; then
  say "Installerer Docker Compose"
  (apt-get update && apt-get install -y docker-compose-plugin) || (dnf install -y docker-compose-plugin) || true
fi
systemctl enable --now docker >/dev/null 2>&1 || true
[[ "$REAL_USER" != root ]] && usermod -aG docker,audio "$REAL_USER" 2>/dev/null || true

# 2. Sound driver --------------------------------------------------------------
say "Sikrer at USB-lyddriveren er indlæst"
if modprobe snd-usb-audio 2>/dev/null; then
  echo snd-usb-audio > /etc/modules-load.d/birdnet-stream.conf
else
  warn "Kunne ikke indlæse snd-usb-audio. På Raspberry Pi OS: sudo apt install --reinstall raspberrypi-kernel"
fi
if [[ -r /proc/asound/cards ]]; then
  echo "  Lydkort fundet:"; sed 's/^/    /' /proc/asound/cards
else
  warn "Ingen lydkort endnu – sæt USB-mikrofonen i; den bliver fundet automatisk."
fi

# An old BirdNET-Pi on this machine keeps the microphone busy.
for svc in birdnet_recording birdnet_analysis livestream; do
  if systemctl is-active --quiet "$svc" 2>/dev/null; then
    if ask "Den gamle BirdNET-Pi ($svc) bruger mikrofonen. Stop den?"; then
      systemctl disable --now "$svc" || true
    fi
  fi
done

# 3. Settings (.env) ------------------------------------------------------------
if [[ ! -f .env ]]; then
  cp .env.example .env
  ip="$(hostname -I 2>/dev/null | awk '{print $1}')"
  tz="$(timedatectl show -p Timezone --value 2>/dev/null || cat /etc/timezone 2>/dev/null || echo Europe/Copenhagen)"
  sed -i "s|^HOST_IP=.*|HOST_IP=${ip}|; s|^TZ=.*|TZ=${tz}|" .env
  for home in /home/*; do
    if [[ -f "$home/BirdNET-Pi/scripts/birds.db" ]]; then
      say "Fandt gammel BirdNET-Pi i $home – den kan importeres fra Indstillinger → Import"
      sed -i "s|^LEGACY_DIR=.*|LEGACY_DIR=${home}|" .env
      break
    fi
  done
  echo "PULSE_DIR=/run/user/${REAL_UID}/pulse" >> .env
  say ".env skrevet (IP ${ip:-ukendt}, tidszone ${tz})"
fi
mkdir -p legacy

# 4. Start ------------------------------------------------------------------------
say "Bygger og starter (første gang tager det et par minutter)"
docker compose up -d --build
port="$(grep -E '^WEB_PORT=' .env | cut -d= -f2)"
say "Færdig! Åbn http://$(hostname -I | awk '{print $1}'):${port:-8080} og vælg 'Installer app'."
