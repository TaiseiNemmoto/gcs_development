"""GCS の画面と、機体・ミッション JSON の読み書き。"""

from __future__ import annotations

import hashlib
import json
import math
import re
import subprocess
import threading
from datetime import datetime, timezone
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse
from uuid import uuid4

ROOT = Path(__file__).resolve().parent
MACHINE = ROOT / "machine"
MISSION = ROOT / "misstion"
ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,80}$")
HOST = "127.0.0.1"
PORT = 5173
REACHABLE = ""


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def do_GET(self):
        path = urlparse(self.path).path
        if path == "/api/machines":
            vehicles = read_records(MACHINE)
            vehicles.sort(key=lambda item: item.get("createdAt", ""), reverse=True)
            self.send_json(200, vehicles)
            return
        if path == "/api/missions":
            missions = read_records(MISSION)
            missions.sort(key=lambda item: item.get("name", ""))
            self.send_json(200, missions)
            return
        if path == "/api/self":
            origin = f"http://{REACHABLE}:{PORT}" if REACHABLE else f"http://127.0.0.1:{PORT}"
            self.send_json(200, {"origin": origin})
            return
        mission = mission_route(path)
        if mission is not None:
            self.send_mission(mission)
            return
        super().do_GET()

    def do_POST(self):
        path = urlparse(self.path).path
        if path == "/api/missions":
            self.save_mission(None)
            return
        if path != "/api/machines":
            self.send_json(404, {"error": "not found"})
            return
        incoming = self.read_json()
        if incoming is None:
            return
        name = text_field(incoming, "name")
        if not name:
            self.send_json(400, {"error": "機体名がありません"})
            return
        created_at = text_field(incoming, "createdAt") or datetime.now(timezone.utc).astimezone().isoformat()
        vehicle = {
            "id": str(uuid4()),
            "name": name,
            "model": text_field(incoming, "model") or "ArduCopter",
            "companionUrl": text_field(incoming, "companionUrl"),
            "note": text_field(incoming, "note"),
            "createdAt": created_at,
        }
        write_record(MACHINE, vehicle["id"], vehicle)
        self.send_json(201, vehicle)

    def do_PUT(self):
        if urlparse(self.path).path.startswith("/api/missions/"):
            record_id = self.record_id("/api/missions/")
            if record_id is None:
                self.send_json(404, {"error": "not found"})
                return
            self.save_mission(record_id)
            return
        record_id = self.record_id("/api/machines/")
        if record_id is None:
            self.send_json(404, {"error": "not found"})
            return
        current = read_record(MACHINE, record_id)
        if current is None:
            self.send_json(404, {"error": "機体がありません"})
            return
        incoming = self.read_json()
        if incoming is None:
            return
        name = text_field(incoming, "name")
        if not name:
            self.send_json(400, {"error": "機体名がありません"})
            return
        current["name"] = name
        current["model"] = text_field(incoming, "model") or current.get("model", "ArduCopter")
        current["companionUrl"] = text_field(incoming, "companionUrl")
        current["note"] = text_field(incoming, "note")
        write_record(MACHINE, record_id, current)
        self.send_json(200, current)

    def do_DELETE(self):
        mission_id = self.record_id("/api/missions/")
        if mission_id is not None:
            path = MISSION / f"{mission_id}.json"
            if not path.is_file():
                self.send_json(404, {"error": "ミッションがありません"})
                return
            path.unlink()
            self.send_json(200, {"ok": True})
            return
        record_id = self.record_id("/api/machines/")
        if record_id is None:
            self.send_json(404, {"error": "not found"})
            return
        path = MACHINE / f"{record_id}.json"
        if not path.is_file():
            self.send_json(404, {"error": "機体がありません"})
            return
        path.unlink()
        self.send_json(200, {"ok": True})

    def record_id(self, prefix):
        path = urlparse(self.path).path
        if not path.startswith(prefix):
            return None
        return safe_id(path.removeprefix(prefix).strip("/"))

    def read_json(self):
        try:
            length = int(self.headers.get("Content-Length", "0") or "0")
        except ValueError:
            length = -1
        if length < 0 or length > 1_000_000:
            self.send_json(400, {"error": "本文が不正です"})
            return None
        raw = self.rfile.read(length)
        try:
            data = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            self.send_json(400, {"error": "JSON ではありません"})
            return None
        if not isinstance(data, dict):
            self.send_json(400, {"error": "JSON オブジェクトではありません"})
            return None
        return data

    def save_mission(self, record_id):
        incoming = self.read_json()
        if incoming is None:
            return
        name = text_field(incoming, "name")
        if not name:
            self.send_json(400, {"error": "ミッション名がありません"})
            return
        points = waypoint_list(incoming.get("waypoints"))
        if points is None:
            self.send_json(400, {"error": "ウェイポイントがありません"})
            return
        flight = flight_settings(incoming.get("flight"))
        if flight is None:
            self.send_json(400, {"error": "基本設定が不正です"})
            return
        if record_id is None:
            record_id = uuid4().hex
            status = 201
        elif read_record(MISSION, record_id) is None:
            self.send_json(404, {"error": "ミッションがありません"})
            return
        else:
            status = 200
        mission = {"id": record_id, "name": name, "flight": flight, "waypoints": points}
        if "survey" in incoming:
            survey = survey_settings(incoming.get("survey"))
            if incoming.get("survey") is not None and survey is None:
                self.send_json(400, {"error": "エリア設定が不正です"})
                return
            if survey is not None:
                mission["survey"] = survey
        write_record(MISSION, record_id, mission)
        self.send_json(status, mission)

    def send_mission(self, mission):
        kind, mission_id = mission
        path = MISSION / f"{mission_id}.json"
        if not path.is_file():
            self.send_json(404, {"error": "ミッションがありません"})
            return
        raw = path.read_bytes()
        if kind == "file":
            self.send_bytes(200, raw, "application/json; charset=utf-8")
            return
        host = self.headers.get("Host") or f"{HOST}:{PORT}"
        self.send_json(
            200,
            {
                "url": f"http://{host}/api/missions/{mission_id}/file",
                "sha256": hashlib.sha256(raw).hexdigest(),
            },
        )

    def send_json(self, status, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_bytes(status, body, "application/json; charset=utf-8")

    def send_bytes(self, status, body, content_type):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def mission_route(path):
    prefix = "/api/missions/"
    if not path.startswith(prefix):
        return None
    rest = path.removeprefix(prefix).strip("/")
    for kind, suffix in (("location", "/location"), ("file", "/file")):
        if rest.endswith(suffix):
            mission_id = safe_id(rest[: -len(suffix)].strip("/"))
            if mission_id is None:
                return None
            return kind, mission_id
    return None


def safe_id(value):
    if ID_RE.fullmatch(value or ""):
        return value
    return None


CAMERA_ACTIONS = {"none", "photo", "interval-start", "interval-stop", "video-start", "video-stop"}
INTERVAL_KINDS = {"distance", "time"}


def survey_settings(raw):
    if raw is None:
        return None
    if not isinstance(raw, dict):
        return None
    try:
        overlap = float(raw.get("overlap", 70))
        hfov = float(raw.get("hfov", 70))
        vfov = float(raw.get("vfov", 50))
    except (TypeError, ValueError):
        return None
    if not all(math.isfinite(value) for value in (overlap, hfov, vfov)):
        return None
    if not (10 <= overlap <= 90 and 10 <= hfov <= 140 and 10 <= vfov <= 120):
        return None
    edge = raw.get("edge") or "ortho"
    if edge not in {"flight", "photo", "ortho"}:
        return None
    points = raw.get("polygon")
    if not isinstance(points, list) or len(points) < 3:
        return None
    polygon = []
    for point in points:
        if not isinstance(point, dict):
            return None
        try:
            lat = float(point["lat"])
            lon = float(point["lon"])
        except (KeyError, TypeError, ValueError):
            return None
        if not (math.isfinite(lat) and math.isfinite(lon) and -90 <= lat <= 90 and -180 <= lon <= 180):
            return None
        polygon.append({"lat": lat, "lon": lon})
    return {"overlap": overlap, "hfov": hfov, "vfov": vfov, "edge": edge, "polygon": polygon}


def flight_settings(raw):
    if raw is None:
        raw = {}
    if not isinstance(raw, dict):
        return None
    try:
        altitude = float(raw.get("altitude", 30))
        speed = float(raw.get("speed", 5))
        rth_altitude = float(raw.get("rthAltitude", 30))
        rth_speed = float(raw.get("rthSpeed", 5))
        heading = float(raw.get("heading", 0))
    except (TypeError, ValueError):
        return None
    mode = raw.get("headingMode") or "course"
    if mode not in {"course", "fixed"}:
        return None
    if not all(math.isfinite(value) for value in (altitude, speed, rth_altitude, rth_speed, heading)):
        return None
    if altitude <= 0 or speed <= 0 or rth_altitude <= 0 or rth_speed <= 0 or not 0 <= heading < 360:
        return None
    return {
        "altitude": altitude,
        "speed": speed,
        "rthAltitude": rth_altitude,
        "rthSpeed": rth_speed,
        "headingMode": mode,
        "heading": heading,
    }


def camera_settings(raw):
    if raw is None:
        raw = {}
    if not isinstance(raw, dict):
        return None
    action = raw.get("action") or "none"
    interval = raw.get("interval") or "distance"
    if action not in CAMERA_ACTIONS or interval not in INTERVAL_KINDS:
        return None
    try:
        amount = float(raw.get("intervalValue", 10))
    except (TypeError, ValueError):
        return None
    if not math.isfinite(amount) or amount <= 0:
        return None
    return {"action": action, "interval": interval, "intervalValue": amount}


def optional_angle(point, key, low, high):
    if key not in point or point[key] is None:
        return None
    try:
        value = float(point[key])
    except (TypeError, ValueError):
        return False
    if not math.isfinite(value) or not low <= value <= high:
        return False
    return value


def waypoint_list(points):
    if not isinstance(points, list) or not points:
        return None
    cleaned = []
    for point in points:
        if not isinstance(point, dict):
            return None
        try:
            lat = float(point["lat"])
            lon = float(point["lon"])
            alt = float(point["alt"])
        except (KeyError, TypeError, ValueError):
            return None
        if not all(math.isfinite(value) for value in (lat, lon, alt)):
            return None
        if not (-90 <= lat <= 90 and -180 <= lon <= 180):
            return None
        heading = optional_angle(point, "heading", 0, 359.999)
        gimbal = optional_angle(point, "gimbal", -90, 30)
        if heading is False or gimbal is False:
            return None
        camera = camera_settings(point.get("camera"))
        if camera is None:
            return None
        cleaned.append({
            "lat": lat,
            "lon": lon,
            "alt": alt,
            "heading": heading,
            "gimbal": 0.0 if gimbal is None else gimbal,
            "camera": camera,
        })
    return cleaned


def text_field(data, key):
    value = data.get(key, "")
    if not isinstance(value, str):
        return ""
    return value.strip()


def read_records(folder):
    folder.mkdir(parents=True, exist_ok=True)
    records = []
    for path in folder.glob("*.json"):
        record = read_record(folder, path.stem)
        if record is not None and record.get("id") == path.stem:
            records.append(record)
    return records


def read_record(folder, record_id):
    if safe_id(record_id) is None:
        return None
    path = folder / f"{record_id}.json"
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    if not isinstance(data, dict):
        return None
    data["id"] = record_id
    return data


def write_record(folder, record_id, data):
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / f"{record_id}.json"
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def wsl_host_ip():
    try:
        out = subprocess.check_output(
            ["wsl", "-e", "bash", "-lc", "ip route show default | awk '{print $3}'"],
            text=True,
            timeout=8,
            stderr=subprocess.DEVNULL,
        )
    except (OSError, subprocess.SubprocessError):
        return ""
    lines = [line.strip() for line in out.splitlines() if line.strip()]
    ip = lines[-1] if lines else ""
    if re.fullmatch(r"(?:\d{1,3}\.){3}\d{1,3}", ip):
        return ip
    return ""


def main():
    global REACHABLE
    MACHINE.mkdir(parents=True, exist_ok=True)
    MISSION.mkdir(parents=True, exist_ok=True)
    REACHABLE = wsl_host_ip()
    servers = [ThreadingHTTPServer((HOST, PORT), Handler)]
    if REACHABLE and REACHABLE != HOST:
        try:
            servers.append(ThreadingHTTPServer((REACHABLE, PORT), Handler))
        except OSError:
            REACHABLE = ""
    print(f"GCS  http://127.0.0.1:{PORT}", flush=True)
    if REACHABLE:
        print(f"WSL  http://{REACHABLE}:{PORT}", flush=True)
    for extra in servers[1:]:
        threading.Thread(target=extra.serve_forever, daemon=True).start()
    servers[0].serve_forever()


if __name__ == "__main__":
    main()
