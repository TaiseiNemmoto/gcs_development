from __future__ import annotations

import hashlib
import json
import math
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import urlparse


MAX_BYTES = 2_000_000


CAMERA_ACTIONS = {"none", "photo", "interval-start", "interval-stop", "video-start", "video-stop"}


@dataclass
class Waypoint:
    lat: float
    lon: float
    alt: float
    hold_sec: float = 0.0
    heading: float | None = None
    gimbal: float | None = None
    camera_action: str = "none"
    camera_interval: str = "distance"
    camera_interval_value: float = 10.0


@dataclass
class MissionItem:
    frame: int
    command: int
    current: int
    autocontinue: int
    p1: float
    p2: float
    p3: float
    p4: float
    lat: float
    lon: float
    alt: float


@dataclass
class Mission:
    id: str
    name: str
    waypoints: list[Waypoint]
    items: list[MissionItem] | None
    fmt: str
    heading_mode: str = "course"
    heading_deg: float = 0.0
    rth_altitude_m: float = 30.0
    rth_speed_mps: float = 5.0

    def locks_yaw(self) -> bool:
        """固定機首、またはウェイポイント個別の機首がある。進行方向だけでは固定しない。"""
        if self.heading_mode == "fixed":
            return True
        return any(point.heading is not None for point in self.waypoints)


@dataclass
class StoredMission:
    mission: Mission
    path: Path
    sha256: str
    size: int


class MissionError(Exception):
    pass


def parse_mission(raw: bytes) -> Mission:
    text = raw.decode("utf-8-sig").strip()
    if not text:
        raise MissionError("mission file is empty")
    if text.startswith("QGC WPL"):
        return _parse_wpl(text)
    try:
        payload = json.loads(text)
    except json.JSONDecodeError as exc:
        raise MissionError(f"mission file is not JSON or QGC WPL: {exc}") from exc
    return _parse_json(payload)


def _parse_json(payload: Any) -> Mission:
    if isinstance(payload, list):
        payload = {"waypoints": payload}
    if not isinstance(payload, dict):
        raise MissionError("mission JSON must be an object or a waypoint array")
    points = payload.get("waypoints")
    if not isinstance(points, list) or len(points) == 0:
        raise MissionError("waypoints must be a non-empty array")
    waypoints: list[Waypoint] = []
    for index, point in enumerate(points, start=1):
        if not isinstance(point, dict):
            raise MissionError(f"waypoint {index} is not an object")
        try:
            lat = float(point["lat"])
            lon = float(point["lon"])
            alt = float(point.get("alt", 30))
            hold = float(point.get("hold_sec", 0) or 0)
        except (KeyError, TypeError, ValueError) as exc:
            raise MissionError(f"waypoint {index} needs numeric lat, lon, alt") from exc
        if not _finite(lat, lon, alt, hold) or not -90 <= lat <= 90 or not -180 <= lon <= 180:
            raise MissionError(f"waypoint {index} is outside lat/lon range")
        heading = _optional_angle(point, "heading", 0, 360, index)
        gimbal = _optional_angle(point, "gimbal", -90, 30, index)
        camera = _camera(point.get("camera"), index)
        waypoints.append(
            Waypoint(
                lat=lat,
                lon=lon,
                alt=alt,
                hold_sec=hold,
                heading=heading,
                gimbal=gimbal,
                camera_action=camera[0],
                camera_interval=camera[1],
                camera_interval_value=camera[2],
            )
        )
    flight = payload.get("flight") or {}
    if not isinstance(flight, dict):
        raise MissionError("flight must be an object")
    heading_mode = str(flight.get("headingMode") or "course")
    if heading_mode not in {"course", "fixed"}:
        raise MissionError("flight.headingMode must be course or fixed")
    try:
        heading_deg = float(flight.get("heading", 0) or 0)
        rth_altitude = float(flight.get("rthAltitude", 30) or 30)
        rth_speed = float(flight.get("rthSpeed", 5) or 5)
    except (TypeError, ValueError) as exc:
        raise MissionError("flight.heading must be numeric") from exc
    if not _finite(heading_deg) or not 0 <= heading_deg < 360:
        raise MissionError("flight.heading must be from 0 up to 360")
    if not _finite(rth_altitude, rth_speed) or rth_altitude <= 0 or rth_speed <= 0:
        raise MissionError("flight rth altitude and speed must be positive")
    mission_id = str(payload.get("id") or "mission")
    name = str(payload.get("name") or mission_id)
    return Mission(
        id=mission_id,
        name=name,
        waypoints=waypoints,
        items=None,
        fmt="json",
        heading_mode=heading_mode,
        heading_deg=heading_deg,
        rth_altitude_m=rth_altitude,
        rth_speed_mps=rth_speed,
    )


def _parse_wpl(text: str) -> Mission:
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    if not lines or not lines[0].startswith("QGC WPL"):
        raise MissionError("WPL header missing")
    items: list[MissionItem] = []
    for line in lines[1:]:
        parts = line.split()
        if len(parts) < 12:
            raise MissionError(f"WPL row is short: {line}")
        try:
            items.append(
                MissionItem(
                    frame=int(float(parts[2])),
                    command=int(float(parts[3])),
                    current=int(float(parts[1])),
                    autocontinue=int(float(parts[11])),
                    p1=float(parts[4]),
                    p2=float(parts[5]),
                    p3=float(parts[6]),
                    p4=float(parts[7]),
                    lat=float(parts[8]),
                    lon=float(parts[9]),
                    alt=float(parts[10]),
                )
            )
        except ValueError as exc:
            raise MissionError(f"WPL row is not numeric: {line}") from exc
    if not items:
        raise MissionError("WPL mission has no items")
    waypoints = [
        Waypoint(lat=item.lat, lon=item.lon, alt=item.alt)
        for item in items
        if item.command == 16
    ]
    return Mission(id="wpl", name="wpl", waypoints=waypoints, items=items, fmt="wpl")


def json_bytes(mission: Mission) -> bytes:
    payload = {
        "id": mission.id,
        "name": mission.name,
        "flight": {
            "headingMode": mission.heading_mode,
            "heading": mission.heading_deg,
            "rthAltitude": mission.rth_altitude_m,
            "rthSpeed": mission.rth_speed_mps,
        },
        "waypoints": [
            {
                "lat": point.lat,
                "lon": point.lon,
                "alt": point.alt,
                "hold_sec": point.hold_sec,
                "heading": point.heading,
                "gimbal": point.gimbal,
                "camera": {
                    "action": point.camera_action,
                    "interval": point.camera_interval,
                    "intervalValue": point.camera_interval_value,
                },
            }
            for point in mission.waypoints
        ],
    }
    return (json.dumps(payload, ensure_ascii=False, indent=2) + "\n").encode("utf-8")


def _finite(*values: float) -> bool:
    return all(math.isfinite(value) for value in values)


def _optional_angle(point: dict[str, Any], key: str, low: float, high: float, index: int) -> float | None:
    if key not in point or point[key] is None:
        return None
    try:
        value = float(point[key])
    except (TypeError, ValueError) as exc:
        raise MissionError(f"waypoint {index} {key} must be numeric") from exc
    if not math.isfinite(value) or value < low or value > high or (key == "heading" and value == high):
        if key == "gimbal":
            raise MissionError(f"waypoint {index} gimbal must be from -90 to 30")
        raise MissionError(f"waypoint {index} heading must be from 0 up to 360")
    return value


def _camera(raw: Any, index: int) -> tuple[str, str, float]:
    if raw is None:
        raw = {}
    if not isinstance(raw, dict):
        raise MissionError(f"waypoint {index} camera must be an object")
    action = str(raw.get("action") or "none")
    interval = str(raw.get("interval") or "distance")
    if action not in CAMERA_ACTIONS:
        raise MissionError(f"waypoint {index} camera action is unknown")
    if interval not in {"distance", "time"}:
        raise MissionError(f"waypoint {index} camera interval must be distance or time")
    try:
        amount = float(raw.get("intervalValue", 10) or 10)
    except (TypeError, ValueError) as exc:
        raise MissionError(f"waypoint {index} camera intervalValue must be numeric") from exc
    if not math.isfinite(amount) or amount <= 0:
        raise MissionError(f"waypoint {index} camera intervalValue must be greater than 0")
    return action, interval, amount


class MissionStore:
    def __init__(self, directory: Path) -> None:
        self.directory = directory
        self.body_path = directory / "current.body"
        self.meta_path = directory / "current.meta.json"
        self.directory.mkdir(parents=True, exist_ok=True)

    def save_bytes(self, raw: bytes) -> StoredMission:
        if len(raw) > MAX_BYTES:
            raise MissionError(f"mission file exceeds {MAX_BYTES} bytes")
        mission = parse_mission(raw)
        stored = raw if mission.fmt == "wpl" else json_bytes(mission)
        digest = hashlib.sha256(stored).hexdigest()
        temporary = self.body_path.with_suffix(".body.tmp")
        temporary.write_bytes(stored)
        temporary.replace(self.body_path)
        meta = {
            "id": mission.id,
            "name": mission.name,
            "format": mission.fmt,
            "sha256": digest,
            "bytes": len(stored),
            "waypoint_count": len(mission.waypoints),
            "item_count": len(mission.items) if mission.items is not None else None,
        }
        self.meta_path.write_text(json.dumps(meta, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        return StoredMission(mission=mission, path=self.body_path, sha256=digest, size=len(stored))

    def load(self) -> StoredMission | None:
        if not self.body_path.exists() or not self.meta_path.exists():
            return None
        raw = self.body_path.read_bytes()
        meta = json.loads(self.meta_path.read_text(encoding="utf-8"))
        mission = parse_mission(raw)
        return StoredMission(
            mission=mission,
            path=self.body_path,
            sha256=str(meta.get("sha256") or hashlib.sha256(raw).hexdigest()),
            size=len(raw),
        )

    def fetch(self, location_url: str | None = None, file_url: str | None = None) -> StoredMission:
        expect_sha = None
        if location_url:
            pointer = _get_json(location_url)
            if not isinstance(pointer, dict) or not pointer.get("url"):
                raise MissionError("location response needs a url field")
            file_url = str(pointer["url"])
            if pointer.get("sha256"):
                expect_sha = str(pointer["sha256"])
        if not file_url:
            raise MissionError("location_url or url is required")
        raw = _get_bytes(file_url)
        if expect_sha and hashlib.sha256(raw).hexdigest() != expect_sha:
            raise MissionError("downloaded file sha256 does not match the location response")
        return self.save_bytes(raw)


def _check_http_url(url: str) -> None:
    parsed = urlparse(url)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise MissionError("mission URL must be http or https")


def _get_bytes(url: str) -> bytes:
    _check_http_url(url)
    request = urllib.request.Request(url, headers={"Accept": "*/*"})
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            data = response.read(MAX_BYTES + 1)
    except urllib.error.URLError as exc:
        raise MissionError(f"download failed: {exc}") from exc
    if len(data) > MAX_BYTES:
        raise MissionError(f"download exceeds {MAX_BYTES} bytes")
    return data


def _get_json(url: str) -> Any:
    raw = _get_bytes(url)
    try:
        return json.loads(raw.decode("utf-8-sig"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise MissionError(f"location response is not JSON: {exc}") from exc
