from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class Settings:
    vehicle_id: str
    mavlink_url: str
    http_host: str
    http_port: int
    mqtt_host: str
    mqtt_port: int
    mqtt_prefix: str
    telemetry_hz: float
    heartbeat_sec: float
    mission_dir: Path

    @property
    def heartbeat_topic(self) -> str:
        return f"{self.mqtt_prefix}/{self.vehicle_id}/heartbeat"

    @property
    def telemetry_topic(self) -> str:
        return f"{self.mqtt_prefix}/{self.vehicle_id}/telemetry"


def load_settings() -> Settings:
    root = Path(__file__).resolve().parents[1]
    vehicle_id = os.environ.get("VEHICLE_ID", "1").strip() or "1"
    mission_dir = Path(os.environ.get("MISSION_DIR", root / "data" / vehicle_id))
    return Settings(
        vehicle_id=vehicle_id,
        mavlink_url=os.environ.get("MAVLINK_URL", "udp:127.0.0.1:14551"),
        http_host=os.environ.get("HTTP_HOST", "0.0.0.0"),
        http_port=int(os.environ.get("HTTP_PORT", "8080")),
        mqtt_host=os.environ.get("MQTT_HOST", "127.0.0.1"),
        mqtt_port=int(os.environ.get("MQTT_PORT", "1883")),
        mqtt_prefix=os.environ.get("MQTT_PREFIX", "gcs").strip("/") or "gcs",
        telemetry_hz=float(os.environ.get("TELEMETRY_HZ", "5")),
        heartbeat_sec=float(os.environ.get("HEARTBEAT_SEC", "1")),
        mission_dir=mission_dir,
    )
