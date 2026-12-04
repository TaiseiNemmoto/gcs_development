from __future__ import annotations

import hashlib
import json
import threading
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any


MAX_BYTES = 2_000_000

# NAV commands that carry a coordinate we keep as a waypoint.
_WAYPOINT_COMMANDS = {16, 21, 22}


class MissionError(Exception):
    pass


def parse_mission(raw: bytes) -> dict[str, Any]:
    text = raw.decode("utf-8-sig").strip()
    if not text:
        raise MissionError("mission file is empty")
    if text.startswith("{") or text.startswith("["):
        return _parse_json(text)
    if text.startswith("QGC WPL"):
        return _parse_wpl(text)
    raise MissionError("mission file must be JSON or QGC WPL 110")


def _parse_json(text: str) -> dict[str, Any]:
    try:
        body = json.loads(text)
    except json.JSONDecodeError as exc:
        raise MissionError(f"invalid JSON: {exc}") from exc
    if isinstance(body, list):
        body = {"waypoints": body}
    if not isinstance(body, dict):
        raise MissionError("mission JSON must be an object or a waypoint array")
    points = body.get("waypoints")
    if not isinstance(points, list) or not points:
        raise MissionError("waypoints must be a non-empty array")
    waypoints = [_waypoint(point, index) for index, point in enumerate(points)]
    return {
        "id": str(body.get("id") or ""),
        "name": str(body.get("name") or ""),
        "waypoints": waypoints,
    }


def _waypoint(point: Any, index: int) -> dict[str, float | int]:
    if not isinstance(point, dict):
        raise MissionError(f"waypoint {index + 1} is not an object")
    try:
        lat = float(point["lat"])
        lon = float(point["lon"])
        alt = float(point.get("alt", 30))
        hold = float(point.get("hold_sec") or 0)
    except (KeyError, TypeError, ValueError) as exc:
        raise MissionError(f"waypoint {index + 1} needs numeric lat, lon, alt") from exc
    if not -90 <= lat <= 90 or not -180 <= lon <= 180:
        raise MissionError(f"waypoint {index + 1} is outside lat/lon range")
    return {"lat": lat, "lon": lon, "alt": alt, "hold_sec": hold}


def _parse_wpl(text: str) -> dict[str, Any]:
    rows: list[dict[str, float | int]] = []
    for line in text.splitlines()[1:]:
        line = line.strip()
        if not line:
            continue
        parts = line.split()
        if len(parts) < 12:
            continue
        try:
            frame = int(float(parts[2]))
            command = int(float(parts[3]))
            hold = float(parts[4])
            lat = float(parts[8])
            lon = float(parts[9])
            alt = float(parts[10])
        except ValueError:
            continue
        rows.append(
            {"seq": int(float(parts[0])), "frame": frame, "command": command, "lat": lat, "lon": lon, "alt": alt, "hold_sec": hold}
        )
    # Seq 0 in QGC WPL is the home position, not a point to fly.
    flown = [
        row
        for row in rows
        if row["command"] in _WAYPOINT_COMMANDS and not (row["seq"] == 0 and row["command"] == 16 and row["frame"] == 0)
    ]
    # Takeoff is added again when the file is sent to the vehicle.
    waypoints = [_waypoint(row, index) for index, row in enumerate(flown) if row["command"] == 16]
    if not waypoints:
        raise MissionError("WPL file has no NAV_WAYPOINT items")
    return {"id": "", "name": "", "waypoints": waypoints}


class MissionStore:
    def __init__(self, directory: Path) -> None:
        self.directory = directory
        self.path = directory / "current.json"
        self.directory.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()

    def save(self, raw: bytes) -> dict[str, Any]:
        mission = parse_mission(raw)
        payload = json.dumps(mission, ensure_ascii=False, indent=2).encode("utf-8") + b"\n"
        with self._lock:
            self.path.write_bytes(payload)
        return self.describe(mission, payload)

    def load(self) -> tuple[dict[str, Any], bytes]:
        with self._lock:
            if not self.path.is_file():
                raise MissionError("no mission file stored")
            payload = self.path.read_bytes()
        return parse_mission(payload), payload

    def status(self) -> dict[str, Any]:
        with self._lock:
            if not self.path.is_file():
                return {"stored": False, "bytes": 0, "sha256": None, "mission_id": None, "name": None, "waypoint_count": 0}
            payload = self.path.read_bytes()
        try:
            mission = parse_mission(payload)
        except MissionError:
            mission = {"id": "", "name": "", "waypoints": []}
        info = self.describe(mission, payload)
        return info

    @staticmethod
    def describe(mission: dict[str, Any], payload: bytes) -> dict[str, Any]:
        return {
            "stored": True,
            "bytes": len(payload),
            "sha256": hashlib.sha256(payload).hexdigest(),
            "mission_id": mission.get("id") or None,
            "name": mission.get("name") or None,
            "waypoint_count": len(mission.get("waypoints") or []),
        }


def fetch_mission(location_url: str | None, file_url: str | None, expected_sha256: str | None) -> bytes:
    """Resolve a save location, then download the mission file over HTTP."""
    sha = (expected_sha256 or "").strip().lower() or None
    url = (file_url or "").strip()
    if location_url:
        meta = _get_json(location_url.strip())
        if not isinstance(meta, dict) or not isinstance(meta.get("url"), str) or not meta["url"].strip():
            raise MissionError("location response needs a url field")
        url = meta["url"].strip()
        if isinstance(meta.get("sha256"), str) and meta["sha256"].strip():
            sha = meta["sha256"].strip().lower()
    if not url:
        raise MissionError("location_url or url is required")
    raw = _get_bytes(url)
    if sha and hashlib.sha256(raw).hexdigest() != sha:
        raise MissionError("downloaded file sha256 does not match")
    return raw


def _get_bytes(url: str) -> bytes:
    _check_url(url)
    request = urllib.request.Request(url, headers={"Accept": "application/json, text/plain, */*"})
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            data = response.read(MAX_BYTES + 1)
    except urllib.error.HTTPError as exc:
        raise MissionError(f"download failed: HTTP {exc.code} {url}") from exc
    except urllib.error.URLError as exc:
        raise MissionError(f"download failed: {exc.reason}") from exc
    if len(data) > MAX_BYTES:
        raise MissionError("mission file is larger than 2 MB")
    return data


def _get_json(url: str) -> Any:
    raw = _get_bytes(url)
    try:
        return json.loads(raw.decode("utf-8-sig"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise MissionError("location response is not JSON") from exc


def _check_url(url: str) -> None:
    if not (url.startswith("http://") or url.startswith("https://")):
        raise MissionError("mission URL must start with http:// or https://")
