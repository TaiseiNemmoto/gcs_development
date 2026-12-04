#!/usr/bin/env bash
# SITL、mavlink-router、Mosquitto、コンパニオンをまとめて起動する。
#   ./start-all.sh 1
#   ./start-all.sh 2
set -euo pipefail

if [[ $# -ne 1 || ! "$1" =~ ^[0-9]+$ || "$1" -lt 1 ]]; then
  echo "usage: sitl/start-all.sh N" >&2
  exit 2
fi
COUNT="$1"

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
RUN="$ROOT/sitl/run"
mkdir -p "$RUN"
rm -f "$RUN/ready"

SITL_PID=""
COMPANION_PID=""
cleanup() {
  if [[ -n "$COMPANION_PID" ]]; then
    kill "$COMPANION_PID" 2>/dev/null || true
  fi
  if [[ -n "$SITL_PID" ]]; then
    kill "$SITL_PID" 2>/dev/null || true
  fi
  wait 2>/dev/null || true
}
trap cleanup EXIT INT TERM

echo "[all] SITL ${COUNT} 台を起動します"
bash "$ROOT/sitl/start.sh" "$COUNT" &
SITL_PID=$!

for _ in $(seq 1 60); do
  if [[ -f "$RUN/ready" ]]; then
    break
  fi
  if ! kill -0 "$SITL_PID" 2>/dev/null; then
    echo "[all] SITL の起動に失敗しました" >&2
    wait "$SITL_PID" || true
    SITL_PID=""
    exit 1
  fi
  sleep 0.5
done
if [[ ! -f "$RUN/ready" ]]; then
  echo "[all] ポート割り当てがタイムアウトしました" >&2
  exit 1
fi

echo "[all] コンパニオンを起動します"
bash "$ROOT/companion/start.sh" &
COMPANION_PID=$!

wait -n "$SITL_PID" "$COMPANION_PID" || true
