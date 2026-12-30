from __future__ import annotations

import math
import os
from dataclasses import dataclass
from pathlib import Path


ROOT = Path(__file__).resolve().parent


def _env(name: str, default: str) -> str:
    value = os.environ.get(name)
    if value is None or value.strip() == "":
        return default
    return value.strip()


def _positive(name: str, default: float) -> float:
    try:
        value = float(_env(name, str(default)))
    except ValueError:
        raise SystemExit(f"{name} must be a number") from None
    if not math.isfinite(value) or value <= 0:
        raise SystemExit(f"{name} must be > 0")
    return value


@dataclass(frozen=True)
class Settings:
    vehicle_id: str
    mavlink_url: str
    http_host: str
    http_port: int
    mqtt_host: str
    mqtt_port: int
    mqtt_ws_port: int
    mqtt_prefix: str
    telemetry_hz: float
    heartbeat_sec: float
    mission_dir: Path
    arm_force: bool
    control_speed_mps: float = 5.0
    control_climb_mps: float = 2.0
    control_yaw_dps: float = 45.0

    @property
    def telemetry_topic(self) -> str:
        return f"{self.mqtt_prefix}/{self.vehicle_id}/telemetry"

    @property
    def heartbeat_topic(self) -> str:
        return f"{self.mqtt_prefix}/{self.vehicle_id}/heartbeat"

    @property
    def mavlink_enabled(self) -> bool:
        return self.mavlink_url.lower() not in {"", "none", "off"}


def load_settings() -> Settings:
    vehicle_id = _env("VEHICLE_ID", "1")
    mission_dir = Path(_env("MISSION_DIR", str(ROOT / "data" / vehicle_id)))
    hz = float(_env("TELEMETRY_HZ", "5"))
    if hz <= 0:
        raise SystemExit("TELEMETRY_HZ must be > 0")
    return Settings(
        vehicle_id=vehicle_id,
        mavlink_url=_env("MAVLINK_URL", "udp:127.0.0.1:14551"),
        http_host=_env("HTTP_HOST", "0.0.0.0"),
        http_port=int(_env("HTTP_PORT", "8080")),
        mqtt_host=_env("MQTT_HOST", "127.0.0.1"),
        mqtt_port=int(_env("MQTT_PORT", "1883")),
        mqtt_ws_port=int(_env("MQTT_WS_PORT", "9001")),
        mqtt_prefix=_env("MQTT_PREFIX", "gcs").strip("/"),
        telemetry_hz=hz,
        heartbeat_sec=float(_env("HEARTBEAT_SEC", "1")),
        mission_dir=mission_dir,
        arm_force=_env("ARM_FORCE", "0") in {"1", "true", "TRUE", "yes"},
        control_speed_mps=_positive("CONTROL_SPEED_MPS", 5.0),
        control_climb_mps=_positive("CONTROL_CLIMB_MPS", 2.0),
        control_yaw_dps=_positive("CONTROL_YAW_DPS", 45.0),
    )
