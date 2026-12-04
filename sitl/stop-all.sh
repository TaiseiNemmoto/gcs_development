#!/usr/bin/env bash
# start-all で起動した SITL、mavlink-router、Mosquitto、コンパニオンを止める。
#   ./stop-all.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
RUN="$ROOT/sitl/run"
SELF=$$

kill_term() {
  local pid="$1"
  local sig="${2:-TERM}"
  if [[ -z "$pid" || "$pid" -eq "$SELF" || "$pid" -eq "${PPID:-0}" ]]; then
    return
  fi
  if [[ ! -d "/proc/$pid" ]]; then
    return
  fi
  local cmd
  cmd="$(tr '\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null || true)"
  if [[ "$cmd" == *stop-all.sh* ]]; then
    return
  fi
  echo "[stop] ${sig} ${pid} ${cmd}"
  kill "-${sig}" "$pid" 2>/dev/null || true
}

pids_matching() {
  local pattern="$1"
  local pid cmd
  while read -r pid; do
    [[ -z "$pid" ]] && continue
    cmd="$(tr '\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null || true)"
    if [[ "$cmd" == *stop-all.sh* ]]; then
      continue
    fi
    printf '%s\n' "$pid"
  done < <(pgrep -f "$pattern" || true)
}

stop_pattern() {
  local pattern="$1"
  local sig="${2:-TERM}"
  local pid
  while read -r pid; do
    kill_term "$pid" "$sig"
  done < <(pids_matching "$pattern")
}

echo "[stop] start-all を停止します"
stop_pattern 'sitl/start-all\.sh'

for _ in 1 2 3 4 5 6 7 8; do
  if ! pgrep -f 'sitl/start-all\.sh|sitl/start\.sh|companion/start\.sh' >/dev/null 2>&1; then
    break
  fi
  sleep 0.5
done

echo "[stop] 残っているプロセスを停止します"
stop_pattern "${ROOT}/sitl/start\\.sh"
stop_pattern "${ROOT}/companion/start\\.sh"
stop_pattern "${ROOT}/companion/.venv/bin/python -u app.py"
stop_pattern "${ROOT}/sitl/camera-gimbal\\.parm"
stop_pattern "${ROOT}/sitl/mosquitto\\.conf"

if [[ -f "$RUN/fleet.json" ]]; then
  while read -r port; do
    [[ -z "$port" ]] && continue
    stop_pattern "mavlink-routerd.*127\\.0\\.0\\.1:${port}"
  done < <("$ROOT/companion/.venv/bin/python" -c "
import json
fleet = json.load(open('$RUN/fleet.json', encoding='utf-8'))
for vehicle in fleet.get('vehicles', []):
    print(vehicle.get('sitl_tcp', ''))
" 2>/dev/null || true)
fi

sleep 1
stop_pattern 'sitl/start-all\.sh' KILL
stop_pattern "${ROOT}/sitl/start\\.sh" KILL
stop_pattern "${ROOT}/companion/start\\.sh" KILL
stop_pattern "${ROOT}/companion/.venv/bin/python -u app.py" KILL
stop_pattern "${ROOT}/sitl/camera-gimbal\\.parm" KILL

rm -f "$RUN/ready"
echo "[stop] 停止しました"
