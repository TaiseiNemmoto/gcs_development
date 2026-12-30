from __future__ import annotations

import threading

from config import load_settings
from http_api import App, serve
from mission import MissionError, MissionStore
from mqtt_io import MqttBus
from vehicle import ControlLimits, VehicleLink


def main() -> None:
    settings = load_settings()
    store = MissionStore(settings.mission_dir)
    try:
        stored = store.load()
    except (OSError, ValueError, MissionError) as exc:
        print(f"[companion] stored mission ignored: {exc}", flush=True)
        stored = None
    vehicle = VehicleLink(
        settings.mavlink_url,
        arm_force=settings.arm_force,
        stored_mission=stored.mission if stored else None,
        limits=ControlLimits(settings.control_speed_mps, settings.control_climb_mps, settings.control_yaw_dps),
    )
    mqtt = MqttBus(settings, vehicle.snapshot)
    if settings.mavlink_enabled:
        vehicle.start()
    else:
        print("[mavlink] disabled", flush=True)
    mqtt.start()
    app = App(settings, store, vehicle, mqtt)
    server = serve(app)
    thread = threading.Thread(target=server.serve_forever, name="http", daemon=True)
    thread.start()
    try:
        thread.join()
    except KeyboardInterrupt:
        print("[companion] stopping", flush=True)
    finally:
        mqtt.stop()
        vehicle.stop()
        server.shutdown()


if __name__ == "__main__":
    main()
