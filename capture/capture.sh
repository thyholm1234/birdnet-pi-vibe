#!/usr/bin/env bash
# Turns every attached (or forwarded) USB sound card into two streams on MediaMTX:
#   <card>      Opus  – for browsers (WebRTC/HLS), Home Assistant, VLC …
#   <card>_raw  PCM   – lossless 48 kHz mono for the BirdNET analyzer
#
# Self-healing:
#   * cards can be plugged in and out at any time (rescanned every few seconds)
#   * a USB audio device without a driver gets `modprobe snd-usb-audio`
#   * each card tries several ALSA modes (converting plughw first, then raw hw at
#     48/44.1 kHz, mono/stereo) until one works
#   * when a desktop sound server (PipeWire/PulseAudio) holds the card, its
#     socket is used instead
#   * everything it finds is written to /data/capture.json, so the app can show
#     what is wrong in plain words
set -u

MTX="${MTX_RTSP:-rtsp://mediamtx:8554}"
DEVICES="${AUDIO_DEVICES:-auto}"
CHANNELS="${AUDIO_CHANNELS:-1}"
OPUS_BITRATE="${OPUS_BITRATE:-96k}"
SCAN_INTERVAL="${SCAN_INTERVAL:-5}"
STATUS_FILE="${STATUS_FILE:-/data/capture.json}"
STATE_DIR=/tmp/capture
PULSE_SOCKET="${PULSE_SOCKET:-/run/pulse/native}"
mkdir -p "$STATE_DIR" "$(dirname "$STATUS_FILE")"

declare -A PIDS=()
log() { echo "[capture] $*"; }
json_str() { printf '%s' "$1" | tr -d '"\\\n\r' | cut -c1-200; }

stream_name() { echo "$1" | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9_\n-' '_'; }

# USB audio interfaces the kernel sees but no driver has claimed.
unbound_usb_audio() {
  for intf in /sys/bus/usb/devices/*:*; do
    [[ -r "$intf/bInterfaceClass" ]] || continue
    [[ "$(cat "$intf/bInterfaceClass")" == "01" ]] || continue
    [[ -e "$intf/driver" ]] && continue
    local dev="${intf%:*}"
    local name; name="$(cat "$dev/product" 2>/dev/null || echo "USB audio")"
    echo "$name"
  done | sort -u
}

try_load_driver() {
  [[ -n "$(unbound_usb_audio)" ]] || return 0
  [[ -f "$STATE_DIR/modprobe-tried" ]] && return 0
  touch "$STATE_DIR/modprobe-tried"
  log "USB sound device without a driver – loading snd-usb-audio"
  if modprobe snd-usb-audio 2>"$STATE_DIR/modprobe.err"; then
    log "driver loaded"; sleep 2
  else
    log "could not load the driver: $(cat "$STATE_DIR/modprobe.err")"
  fi
}

detect_cards() {
  if [[ "$DEVICES" != "auto" && "$DEVICES" != "all" ]]; then
    for id in $DEVICES; do echo "$id"; done
    return
  fi
  for dir in /proc/asound/card[0-9]*; do
    [[ -r "$dir/id" ]] || continue
    compgen -G "$dir/pcm*c" >/dev/null || continue          # must have a microphone input
    if [[ "$DEVICES" == "auto" && ! -e "$dir/usbid" ]]; then continue; fi
    cat "$dir/id"
  done
}

card_label() {
  grep -E "^ *[0-9]+ \[$1 *\]" /proc/asound/cards 2>/dev/null | sed 's/.*]: *//' | head -n1
}

set_state() { printf '%s|%s\n' "$2" "$(json_str "${3:-}")" > "$STATE_DIR/$1.state"; }

publish() {
  # $1 stream name, rest: input arguments
  local name="$1"; shift
  ffmpeg -nostdin -hide_banner -loglevel error \
    -thread_queue_size 4096 "$@" \
    -map 0:a ${AUDIO_FILTER:+-af "$AUDIO_FILTER"} -ac 1 -ar 48000 -c:a pcm_s16be \
      -f rtsp -rtsp_transport tcp "${MTX}/${name}_raw" \
    -map 0:a ${AUDIO_FILTER:+-af "$AUDIO_FILTER"} -ac 1 -ar 48000 -c:a libopus -b:a "$OPUS_BITRATE" -application audio -frame_duration 20 \
      -f rtsp -rtsp_transport tcp "${MTX}/${name}" \
    2>"$STATE_DIR/$name.err"
}

run_card() {
  local id="$1" name ff="" delay=2 attempt=0
  name="$(stream_name "$id")"
  trap 'kill $ff 2>/dev/null; exit 0' TERM INT
  # Input modes tried in turn until one keeps running.
  local modes=(
    ${ALSA_INPUT:+"$ALSA_INPUT"}
    "-f alsa -sample_rate 48000 -channels $CHANNELS -i plughw:CARD=${id},DEV=0"
    "-f alsa -sample_rate 48000 -channels 2 -i hw:CARD=${id},DEV=0"
    "-f alsa -sample_rate 44100 -channels 2 -i hw:CARD=${id},DEV=0"
    "-f alsa -sample_rate 44100 -channels 1 -i hw:CARD=${id},DEV=0"
    "-f alsa -i default:CARD=${id}"
  )
  while true; do
    local mode="${modes[$(( attempt % ${#modes[@]} ))]}"
    if (( attempt >= ${#modes[@]} )) && [[ -S "$PULSE_SOCKET" ]] && grep -qi busy "$STATE_DIR/$name.err" 2>/dev/null; then
      mode="-f pulse -i default"   # the desktop sound server owns the card
    fi
    log "card '$id' → '$name' ($mode)"
    set_state "$name" running ""
    local started=$SECONDS
    # shellcheck disable=SC2086
    PULSE_SERVER="unix:$PULSE_SOCKET" publish "$name" $mode &
    ff=$!
    wait "$ff"
    local err; err="$(tail -n 3 "$STATE_DIR/$name.err" 2>/dev/null | tr '\n' ' ')"
    if (( SECONDS - started < 20 )); then
      attempt=$(( attempt + 1 ))
      delay=$(( delay < 20 ? delay * 2 : 20 ))
      set_state "$name" error "$err"
    else
      delay=2
      set_state "$name" restarting "$err"
    fi
    log "card '$id' stopped (${err:-no message}); retrying in ${delay}s"
    sleep "$delay"
  done
}

write_status() {
  local cards_json="" first=1 id name st msg label
  for id in "$@"; do
    [[ -n "$id" ]] || continue
    name="$(stream_name "$id")"
    IFS='|' read -r st msg < "$STATE_DIR/$name.state" 2>/dev/null || { st=starting; msg=""; }
    label="$(json_str "$(card_label "$id")")"
    (( first )) || cards_json+=","
    first=0
    cards_json+="{\"id\":\"$(json_str "$id")\",\"label\":\"$label\",\"stream\":\"$name\",\"state\":\"$st\",\"error\":\"$msg\"}"
  done
  local unbound="" u
  while IFS= read -r u; do
    [[ -n "$u" ]] || continue
    [[ -n "$unbound" ]] && unbound+=","
    unbound+="\"$(json_str "$u")\""
  done < <(unbound_usb_audio)
  local all_cards=""
  if [[ -r /proc/asound/cards ]]; then
    all_cards="$(json_str "$(grep -E '^ *[0-9]+ ' /proc/asound/cards | sed 's/  */ /g' | tr '\n' ';')")"
  fi
  local devsnd=false pulse=false modprobe_err=""
  compgen -G "/dev/snd/pcmC*c" >/dev/null && devsnd=true
  [[ -S "$PULSE_SOCKET" ]] && pulse=true
  [[ -f "$STATE_DIR/modprobe.err" ]] && modprobe_err="$(json_str "$(cat "$STATE_DIR/modprobe.err")")"
  cat > "$STATUS_FILE.tmp" <<EOF
{"updated":$(date +%s),"selection":"$(json_str "$DEVICES")","cards":[${cards_json}],"usb_without_driver":[${unbound}],"alsa_cards":"${all_cards}","capture_devices":${devsnd},"pulse":${pulse},"driver_error":"${modprobe_err}"}
EOF
  mv "$STATUS_FILE.tmp" "$STATUS_FILE"
}

cleanup() { for pid in "${PIDS[@]}"; do kill "$pid" 2>/dev/null; done; exit 0; }
trap cleanup INT TERM

log "device selection: $DEVICES"
quiet=0
while true; do
  try_load_driver
  mapfile -t cards < <(detect_cards)
  # Nothing over ALSA, but a desktop sound server is shared with us: use it.
  if (( ${#cards[@]} == 0 )) && [[ -S "$PULSE_SOCKET" && "$DEVICES" == "auto" ]]; then
    cards=("pulse")
  fi
  declare -A want=()
  for id in "${cards[@]}"; do [[ -n "$id" ]] && want["$id"]=1; done

  for id in "${!want[@]}"; do
    if [[ -z "${PIDS[$id]:-}" ]] || ! kill -0 "${PIDS[$id]}" 2>/dev/null; then
      if [[ "$id" == "pulse" ]]; then
        ( trap 'exit 0' TERM; while true; do set_state pulse running ""; PULSE_SERVER="unix:$PULSE_SOCKET" publish pulse -f pulse -i default; set_state pulse error "$(tail -n 2 "$STATE_DIR/pulse.err" | tr '\n' ' ')"; sleep 5; done ) &
      else
        run_card "$id" &
      fi
      PIDS["$id"]=$!
    fi
  done
  for id in "${!PIDS[@]}"; do
    if [[ -z "${want[$id]:-}" ]]; then
      log "card '$id' removed"
      kill "${PIDS[$id]}" 2>/dev/null
      rm -f "$STATE_DIR/$(stream_name "$id").state"
      unset "PIDS[$id]"
    fi
  done
  if (( ${#want[@]} == 0 )); then
    (( quiet++ % 12 == 0 )) && log "no sound card found yet (looking every ${SCAN_INTERVAL}s)"
    # a newly plugged device gets a fresh driver attempt
    [[ -z "$(unbound_usb_audio)" ]] && rm -f "$STATE_DIR/modprobe-tried"
  fi
  write_status "${!want[@]}"
  unset want
  sleep "$SCAN_INTERVAL" & wait $!
done
