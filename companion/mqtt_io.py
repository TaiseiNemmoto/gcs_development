from __future__ import annotations

import json
import threading
import time
from typing import Any, Callable

from config import Settings


class MqttBus:
    def __init__(self, settings: Settings, snapshot: Callable[[], dict[str, Any]]) -> None:
        self.settings = settings
        self._snapshot = snapshot
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self.connected = False
        self._client: Any = None
        self._seq = 0

    def start(self) -> None:
        self._thread = threading.Thread(target=self._run, name="mqtt", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        client = self._client
        if client is not None:
            try:
                client.disconnect()
            except Exception:
                pass

    def _run(self) -> None:
        try:
            import paho.mqtt.client as mqtt
        except ImportError:
            print("[mqtt] paho-mqtt is not installed", flush=True)
            return

        def on_connect(client: Any, _userdata: Any, _flags: Any, reason_code: Any, _properties: Any = None) -> None:
            self.connected = int(getattr(reason_code, "value", reason_code)) == 0
            print(f"[mqtt] connect {self.settings.mqtt_host}:{self.settings.mqtt_port} ok={self.connected}", flush=True)

        def on_disconnect(client: Any, _userdata: Any, _flags: Any, reason_code: Any, _properties: Any = None) -> None:
            self.connected = False
            print(f"[mqtt] disconnect {reason_code}", flush=True)

        client = mqtt.Client(
            mqtt.CallbackAPIVersion.VERSION2,
            client_id=f"gcs-companion-{self.settings.vehicle_id}",
        )
        client.on_connect = on_connect
        client.on_disconnect = on_disconnect
        self._client = client
        while not self._stop.is_set():
            try:
                client.connect(self.settings.mqtt_host, self.settings.mqtt_port, keepalive=20)
                client.loop_start()
                deadline = time.time() + 5
                while not self.connected and not self._stop.is_set() and time.time() < deadline:
                    self._stop.wait(0.05)
                if self.connected:
                    self._publish_until_drop(client)
            except Exception as exc:
                print(f"[mqtt] {exc}", flush=True)
            finally:
                self.connected = False
                try:
                    client.loop_stop()
                except Exception:
                    pass
                try:
                    client.disconnect()
                except Exception:
                    pass
            self._stop.wait(2)

    def _publish_until_drop(self, client: Any) -> None:
        next_heartbeat = 0.0
        next_telemetry = 0.0
        period = 1.0 / self.settings.telemetry_hz
        while not self._stop.is_set() and self.connected:
            now = time.monotonic()
            if now >= next_heartbeat:
                self._seq += 1
                self._publish(
                    client,
                    self.settings.heartbeat_topic,
                    {
                        "type": "heartbeat",
                        "vehicle_id": self.settings.vehicle_id,
                        "ts": time.time(),
                        "seq": self._seq,
                        "connected": bool(self._snapshot().get("connected")),
                        "mavlink": self.settings.mavlink_url,
                    },
                    retain=True,
                )
                next_heartbeat = now + self.settings.heartbeat_sec
            if now >= next_telemetry:
                state = self._snapshot()
                self._publish(
                    client,
                    self.settings.telemetry_topic,
                    {
                        "type": "telemetry",
                        "vehicle_id": self.settings.vehicle_id,
                        "ts": time.time(),
                        **state,
                    },
                    retain=False,
                )
                next_telemetry = now + period
            self._stop.wait(0.05)

    def _publish(self, client: Any, topic: str, payload: dict[str, Any], retain: bool) -> None:
        try:
            client.publish(topic, json.dumps(payload, ensure_ascii=False), qos=0, retain=retain)
        except Exception as exc:
            print(f"[mqtt] publish {topic} failed: {exc}", flush=True)
