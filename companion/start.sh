#!/usr/bin/env bash
# Companion を起動する。
#   ./start.sh         sitl/run/fleet.json の台数だけ起動する。無ければ 1 台
#   ./start.sh --one   常に 1 台。実機はこの形。ポートは環境変数
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"
FLEET="$ROOT/../sitl/run/fleet.json"
MODE="${1:-}"
if [[ -n "$MODE" && "$MODE" != "--one" ]]; then
  echo "usage: companion/start.sh [--one]" >&2
  exit 2
fi

PY_BOOT="${PYTHON:-/usr/bin/python3}"
if [[ ! -x "$ROOT/.venv/bin/python" ]]; then
  "$PY_BOOT" -m venv "$ROOT/.venv"
  "$ROOT/.venv/bin/pip" install -r "$ROOT/requirements.txt"
fi
PY="$ROOT/.venv/bin/python"
export PYTHONUNBUFFERED=1

if [[ "$MODE" == "--one" || ! -f "$FLEET" ]]; then
  if [[ ! -f "$FLEET" && "$MODE" != "--one" ]]; then
    echo "[companion] fleet.json が無いので 1 台で起動します"
  fi
  exec "$PY" -u app.py
fi

FLEET_FILE="$(mktemp)"
"$PY" -c "
import json
fleet = json.load(open('$FLEET', encoding='utf-8'))
for vehicle in fleet['vehicles']:
    print(f\"{vehicle['id']}\t{vehicle['mavlink']}\t{vehicle['http_port']}\")
" >"$FLEET_FILE"
mapfile -t FLEET_LINES <"$FLEET_FILE"
rm -f "$FLEET_FILE"

PIDS=()
cleanup() {
  for pid in "${PIDS[@]}"; do
    kill "$pid" 2>/dev/null || true
  done
}
trap cleanup EXIT INT TERM

for line in "${FLEET_LINES[@]}"; do
  IFS=$'\t' read -r id mavlink http_port <<<"$line"
  echo "[companion] 機体 ${id}  MAVLink ${mavlink}  HTTP :${http_port}"
  VEHICLE_ID="$id" MAVLINK_URL="$mavlink" HTTP_PORT="$http_port" "$PY" -u app.py &
  PIDS+=("$!")
done
wait
