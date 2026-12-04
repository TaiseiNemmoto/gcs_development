#!/usr/bin/env bash
# N 台の ArduCopter SITL。各台に mavlink-router を1つ付ける。
#   ./start.sh 1
#   ./start.sh 3
# ポートは起動のたびに空いているものを使う。結果は sitl/run/fleet.json。
# Companion は別ターミナルで companion/start.sh を実行する。
set -euo pipefail

if [[ $# -ne 1 || ! "$1" =~ ^[0-9]+$ || "$1" -lt 1 ]]; then
  echo "usage: sitl/start.sh N" >&2
  exit 2
fi
COUNT="$1"

SITL_DIR="$(cd "$(dirname "$0")" && pwd)"
RUN="$SITL_DIR/run"
mkdir -p "$RUN"
rm -f "$RUN"/*.log "$RUN/ready"

if [[ -f "$HOME/.profile" ]]; then
  set +u
  # shellcheck disable=SC1090
  source "$HOME/.profile"
  set -u
fi
cd "$SITL_DIR"

ARDUPILOT="${ARDUPILOT_HOME:-$HOME/ardupilot}"
if [[ ! -x "$ARDUPILOT/Tools/autotest/sim_vehicle.py" ]]; then
  echo "sim_vehicle.py がありません: $ARDUPILOT" >&2
  exit 1
fi
if ! command -v mavlink-routerd >/dev/null 2>&1; then
  echo "mavlink-routerd がありません" >&2
  exit 1
fi

MP_HOST="${MP_HOST:-}"
if [[ -z "$MP_HOST" ]]; then
  MP_HOST="$(ip route show default 2>/dev/null | awk '{print $3; exit}')"
fi
if [[ -z "$MP_HOST" ]]; then
  MP_HOST="127.0.0.1"
fi

# 千葉県香取市昭和町の田んぼの中心。1台目がここ、以降は東へ 40 m。
HOME_LAT=35.905181
HOME_LON=140.455399
HOME_ALT=0
HOME_HDG=0

PY="${PYTHON:-/usr/bin/python3}"
"$PY" "$SITL_DIR/allocate_fleet.py" "$COUNT" "$RUN/fleet.json" >"$RUN/fleet.tsv"
mapfile -t FLEET <"$RUN/fleet.tsv"

PIDS=()
cleanup() {
  for pid in "${PIDS[@]}"; do
    kill "$pid" 2>/dev/null || true
  done
  pkill -f "$ARDUPILOT/build/sitl/bin/arducopter" 2>/dev/null || true
  wait 2>/dev/null || true
}
trap cleanup EXIT INT TERM

if command -v mosquitto >/dev/null 2>&1; then
  if ss -ltn 2>/dev/null | grep -q ':1883'; then
    echo "[sitl] mosquitto は既に 1883 を待受中"
  else
    mosquitto -c "$SITL_DIR/mosquitto.conf" >>"$RUN/mosquitto.log" 2>&1 &
    PIDS+=("$!")
    echo "[sitl] mosquitto  1883 (MQTT) / 9001 (WebSocket)"
  fi
else
  echo "[sitl] mosquitto が無いので MQTT は出ません。入れるなら: sudo apt install mosquitto"
fi

echo
echo "この起動の待受。GCS に登録するのは Companion の URL だけです。"
for line in "${FLEET[@]}"; do
  IFS=$'\t' read -r id sitl_tcp mavlink planner_port http_port <<<"$line"
  mav_port="${mavlink##*:}"
  echo "[sitl] 機体 ${id}  SITL TCP ${sitl_tcp} -> Python UDP ${mav_port} / Mission Planner ${MP_HOST}:${planner_port}"
  echo "       Companion  http://127.0.0.1:${http_port}"
  mavlink-routerd -t 0 \
    -p "127.0.0.1:${sitl_tcp}" \
    -e "127.0.0.1:${mav_port}" \
    -e "${MP_HOST}:${planner_port}" >>"$RUN/router-${id}.log" 2>&1 &
  PIDS+=("$!")
done
date -Iseconds >"$RUN/ready"
echo
echo "Companion は別ターミナルで:  bash companion/start.sh"
if [[ "$COUNT" -gt 1 ]]; then
  echo "機体は東へ 40 m 間隔で並びます"
fi
echo "ホーム: ${HOME_LAT},${HOME_LON}  画面が無い場合の SITL ログ: /tmp/ArduCopter.log"
echo

CMD=(
  "$ARDUPILOT/Tools/autotest/sim_vehicle.py"
  -v ArduCopter
  -N
  --no-mavproxy
  --auto-sysid
  -n "$COUNT"
  -l "${HOME_LAT},${HOME_LON},${HOME_ALT},${HOME_HDG}"
  --add-param-file "$SITL_DIR/camera-gimbal.parm"
)
if [[ "$COUNT" -gt 1 ]]; then
  SWARM="$RUN/east-40m.txt"
  : >"$SWARM"
  for ((i = 0; i < COUNT; i++)); do
    echo "${i}=$((i * 40)),0,0,${HOME_HDG}" >>"$SWARM"
  done
  CMD+=(--swarm "$SWARM")
fi

cd "$ARDUPILOT/ArduCopter"
"${CMD[@]}"
