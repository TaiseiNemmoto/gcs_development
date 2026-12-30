from __future__ import annotations

import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import urlparse

from config import Settings
from mission import MissionError, MissionStore
from mqtt_io import MqttBus
from stick_ws import serve_stick
from vehicle import VehicleLink


class App:
    def __init__(self, settings: Settings, store: MissionStore, vehicle: VehicleLink, mqtt: MqttBus) -> None:
        self.settings = settings
        self.store = store
        self.vehicle = vehicle
        self.mqtt = mqtt


def serve(app: App) -> ThreadingHTTPServer:
    handler = _handler_factory(app)
    # 直前のコンパニオンが残した TIME_WAIT でも同じポートで待受できるようにする。
    ThreadingHTTPServer.allow_reuse_address = True
    server = ThreadingHTTPServer((app.settings.http_host, app.settings.http_port), handler)
    print(
        f"[http] vehicle {app.settings.vehicle_id} http://{app.settings.http_host}:{app.settings.http_port}",
        flush=True,
    )
    return server


def _handler_factory(app: App) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt: str, *args: Any) -> None:
            print(f"[http {app.settings.vehicle_id}] {self.address_string()} {fmt % args}", flush=True)

        def do_OPTIONS(self) -> None:
            self._send(204, b"", "text/plain")

        def do_GET(self) -> None:
            path = _path(self.path)
            if path == "/":
                self._json(200, {"ok": True, "vehicle_id": app.settings.vehicle_id, "routes": _routes()})
            elif path == "/health":
                self._json(200, _health(app, self.headers.get("Host")))
            elif path == "/telemetry":
                self._json(200, {"type": "telemetry", "vehicle_id": app.settings.vehicle_id, **app.vehicle.snapshot()})
            elif path == "/control":
                serve_stick(self, app.vehicle)
            elif path == "/missions/location":
                self._json(200, _location(app, self.headers.get("Host")))
            elif path == "/missions/file":
                stored = app.store.load()
                if stored is None:
                    self._json(404, {"ok": False, "error": "no mission file stored"})
                    return
                content_type = "application/json" if stored.mission.fmt == "json" else "text/plain"
                self._send(200, stored.path.read_bytes(), content_type)
            else:
                self._json(404, {"ok": False, "error": "not found"})

        def do_POST(self) -> None:
            path = _path(self.path)
            if path == "/missions/file":
                self._save_body()
            elif path == "/missions/fetch":
                self._fetch()
            elif path == "/missions/upload":
                if self._consume_body():
                    self._upload()
            elif path == "/commands/mission/start":
                if self._consume_body():
                    self._command("start")
            elif path == "/commands/mission/pause":
                if self._consume_body():
                    self._command("pause")
            elif path == "/commands/mission/resume":
                if self._consume_body():
                    self._command("resume")
            elif path == "/commands/control/start":
                if self._consume_body():
                    self._command("control_start")
            elif path == "/commands/control/stop":
                if self._consume_body():
                    self._command("control_stop")
            elif path == "/commands/rth":
                if self._consume_body():
                    self._command("rth")
            elif path == "/commands/land":
                if self._consume_body():
                    self._command("land")
            elif path == "/commands/home":
                if self._consume_body():
                    self._command("home")
            elif path == "/commands/arm":
                if self._consume_body():
                    self._command("arm")
            elif path == "/commands/disarm":
                if self._consume_body():
                    self._command("disarm")
            elif path == "/commands/mode":
                body = self._read_json()
                if body is None:
                    return
                mode = str(body.get("mode") or "")
                if not mode:
                    self._json(400, {"ok": False, "error": "mode is required"})
                    return
                self._command("mode", {"mode": mode})
            else:
                if self._consume_body():
                    self._json(404, {"ok": False, "error": "not found"})

        def _save_body(self) -> None:
            raw = self._read_body()
            if raw is None:
                return
            try:
                stored = app.store.save_bytes(raw)
            except MissionError as exc:
                self._json(400, {"ok": False, "error": str(exc)})
                return
            self._json(200, {"ok": True, **_location(app, self.headers.get("Host")), "sha256": stored.sha256})

        def _fetch(self) -> None:
            body = self._read_json()
            if body is None:
                return
            if not body.get("location_url") and not body.get("url"):
                self._json(400, {"ok": False, "error": "location_url or url is required"})
                return
            try:
                stored = app.store.fetch(
                    location_url=body.get("location_url"),
                    file_url=body.get("url"),
                )
            except MissionError as exc:
                self._json(502, {"ok": False, "error": str(exc)})
                return
            payload = {"ok": True, **_location(app, self.headers.get("Host")), "sha256": stored.sha256}
            if body.get("upload"):
                result = app.vehicle.request("upload", {"mission": stored.mission}, timeout=40)
                payload["upload"] = result
                self._json(200 if result.get("ok") else 409, payload)
                return
            self._json(200, payload)

        def _upload(self) -> None:
            stored = app.store.load()
            if stored is None:
                self._json(404, {"ok": False, "error": "no mission file stored"})
                return
            if not app.vehicle.snapshot()["connected"]:
                self._json(409, {"ok": False, "error": "vehicle link is down"})
                return
            result = app.vehicle.request("upload", {"mission": stored.mission}, timeout=40)
            code = 200 if result.get("ok") else 502
            self._json(code, result)

        def _command(self, name: str, payload: dict[str, Any] | None = None) -> None:
            if not app.vehicle.snapshot()["connected"]:
                self._json(409, {"ok": False, "error": "vehicle link is down", "command": name})
                return
            result = app.vehicle.request(name, payload)
            self._json(200 if result.get("ok") else 502, result)

        def _read_json(self) -> dict[str, Any] | None:
            raw = self._read_body()
            if raw is None:
                return None
            if not raw:
                return {}
            try:
                body = json.loads(raw.decode("utf-8-sig"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                self._json(400, {"ok": False, "error": "body is not JSON"})
                return None
            if not isinstance(body, dict):
                self._json(400, {"ok": False, "error": "JSON body must be an object"})
                return None
            return body

        def _consume_body(self) -> bool:
            return self._read_body() is not None

        def _read_body(self) -> bytes | None:
            length = int(self.headers.get("Content-Length") or "0")
            if length > 2_000_000:
                self._json(400, {"ok": False, "error": "body is too large"})
                return None
            return self.rfile.read(length) if length else b""

        def _json(self, code: int, payload: dict[str, Any]) -> None:
            body = (json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8")
            self._send(code, body, "application/json; charset=utf-8")

        def _send(self, code: int, body: bytes, content_type: str) -> None:
            self.send_response(code)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            if body:
                self.wfile.write(body)

    return Handler


def _path(raw: str) -> str:
    path = urlparse(raw).path.rstrip("/")
    return path or "/"


def _public_base(settings: Settings, host_header: str | None) -> str:
    host = host_header or f"127.0.0.1:{settings.http_port}"
    return f"http://{host}"


def _health(app: App, host_header: str | None) -> dict[str, Any]:
    state = app.vehicle.snapshot()
    return {
        "ok": True,
        "vehicle_id": app.settings.vehicle_id,
        "mavlink": app.settings.mavlink_url,
        "connected": state["connected"],
        "sysid": state["sysid"],
        "mode": state["mode"],
        "armed": state["armed"],
        "mqtt_connected": app.mqtt.connected,
        "mqtt_ws_port": app.settings.mqtt_ws_port,
        "telemetry_topic": app.settings.telemetry_topic,
        "heartbeat_topic": app.settings.heartbeat_topic,
        "heartbeat_sec": app.settings.heartbeat_sec,
        "control": app.vehicle.control_limits(),
        "mission": _location(app, host_header),
    }


def _location(app: App, host_header: str | None) -> dict[str, Any]:
    stored = app.store.load()
    base = _public_base(app.settings, host_header)
    body = {
        "ok": True,
        "vehicle_id": app.settings.vehicle_id,
        "directory": str(app.store.directory),
        "filename": app.store.body_path.name,
        "upload_url": f"{base}/missions/file",
        "download_url": f"{base}/missions/file",
        "stored": stored is not None,
    }
    if stored is None:
        return body
    body.update(
        {
            "mission_id": stored.mission.id,
            "name": stored.mission.name,
            "format": stored.mission.fmt,
            "bytes": stored.size,
            "sha256": stored.sha256,
            "waypoint_count": len(stored.mission.waypoints),
        }
    )
    return body


def _routes() -> list[str]:
    return [
        "GET /health",
        "GET /telemetry",
        "GET /missions/location",
        "GET /missions/file",
        "POST /missions/file",
        "POST /missions/fetch",
        "POST /missions/upload",
        "POST /commands/mission/start",
        "POST /commands/mission/pause",
        "POST /commands/mission/resume",
        "POST /commands/control/start",
        "POST /commands/control/stop",
        "GET /control",
        "POST /commands/rth",
        "POST /commands/land",
        "POST /commands/home",
        "POST /commands/arm",
        "POST /commands/disarm",
        "POST /commands/mode",
    ]
