from __future__ import annotations

import math
import queue
import threading
import time
from dataclasses import dataclass
from typing import Any

from mission import Mission, MissionItem, Waypoint


Command = tuple[str, dict[str, Any], "queue.Queue[dict[str, Any]]"]


def blank_state() -> dict[str, Any]:
    return {
        "connected": False,
        "lat": None,
        "lon": None,
        "alt": None,
        "relative_alt": None,
        "speed": None,
        "heading": None,
        "battery": None,
        "voltage": None,
        "satellites": None,
        "mode": None,
        "armed": False,
        "mission_seq": 0,
        "mission_count": 0,
        "mission_phase": None,
        "waypoint_number": None,
        "waypoint_count": 0,
        "control_active": False,
        "control_connected": False,
        "home_lat": None,
        "home_lon": None,
        "home_alt": None,
        "sysid": None,
    }


NAV_WAYPOINT = 16
NAV_TAKEOFFS = {22, 84}


class MissionLayout:
    """MAVLink のミッション項目番号を、画面のウェイポイント番号へ対応づける。"""

    def __init__(self, items: list[MissionItem]) -> None:
        # 項目 0 はホーム。ArduPilot の MISSION_CURRENT.total はホームを含まない。
        self.total = max(0, len(items) - 1)
        self.waypoint_seqs = [seq for seq, item in enumerate(items) if seq > 0 and item.command == NAV_WAYPOINT]
        first = self.waypoint_seqs[0] if self.waypoint_seqs else len(items)
        self.takeoff_seq = max(
            (seq for seq, item in enumerate(items[:first]) if seq > 0 and item.command in NAV_TAKEOFFS),
            default=0,
        )

    def progress(self, seq: int) -> dict[str, Any]:
        count = len(self.waypoint_seqs)
        if count == 0:
            return unknown_progress()
        if seq <= self.takeoff_seq:
            return {"mission_phase": "takeoff", "waypoint_number": 0, "waypoint_count": count}
        # 機首・ジンバル・カメラの項目は、その直後のウェイポイントへ向かう区間に含める。
        for number, waypoint_seq in enumerate(self.waypoint_seqs, start=1):
            if seq <= waypoint_seq:
                return {"mission_phase": "waypoint", "waypoint_number": number, "waypoint_count": count}
        return {"mission_phase": "return", "waypoint_number": count, "waypoint_count": count}


def unknown_progress() -> dict[str, Any]:
    return {"mission_phase": None, "waypoint_number": None, "waypoint_count": 0}


CONTROL_PERIOD_SEC = 0.1
CONTROL_INPUT_TIMEOUT_SEC = 0.5
CONTROL_MIN_ALT_M = 2.0
CONTROL_START_ALT_M = 1.0
NEUTRAL_STICK = (0.0, 0.0, 0.0, 0.0)


@dataclass(frozen=True)
class ControlLimits:
    speed_mps: float = 5.0
    climb_mps: float = 2.0
    yaw_dps: float = 45.0


def control_velocity(
    stick: tuple[float, float, float, float],
    limits: ControlLimits,
    heading_deg: float | None,
    altitude_m: float | None,
) -> tuple[float, float, float, float]:
    """機首基準の入力 (-1..1) を、北・東・下の速度 (m/s) と旋回速度 (rad/s) にする。"""
    forward, right, up, yaw = stick
    length = math.hypot(forward, right)
    if length > 1:
        forward, right = forward / length, right / length
    north = east = 0.0
    if heading_deg is not None:
        angle = math.radians(heading_deg)
        north = (forward * math.cos(angle) - right * math.sin(angle)) * limits.speed_mps
        east = (forward * math.sin(angle) + right * math.cos(angle)) * limits.speed_mps
    climb = up * limits.climb_mps
    if climb < 0:
        margin = 0.0 if altitude_m is None else altitude_m - CONTROL_MIN_ALT_M
        # 下限の手前で減速し、行き過ぎを抑える。
        climb = 0.0 if margin <= 0 else -min(-climb, max(0.2, margin * 0.5))
    return north, east, -climb, math.radians(yaw * limits.yaw_dps)


class VehicleLink:
    """MAVLink session to mavlink-router. Commands run on this thread only."""

    def __init__(
        self,
        url: str,
        arm_force: bool = False,
        stored_mission: Mission | None = None,
        limits: ControlLimits | None = None,
    ) -> None:
        self.url = url
        self.arm_force = arm_force
        self._state = blank_state()
        self._limits = limits or ControlLimits()
        self._control = False
        self._control_sent = 0.0
        self._stick = NEUTRAL_STICK
        self._stick_at = 0.0
        self._stick_owner: object | None = None
        self._layout: MissionLayout | None = None
        self._stored_mission = stored_mission
        self._last_status = ""
        self._was_armed = False
        self._mission_state = None
        self._want_guided = False
        self._guided_sent = 0.0
        self._rtl_sent = 0.0
        self._hovering = False
        self._hold_sent = 0.0
        self._hold_heading = None
        self._lock_yaw = False
        self._lock = threading.Lock()
        self._commands: queue.Queue[Command] = queue.Queue()
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        self._thread = threading.Thread(target=self._run, name="mavlink", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            return dict(self._state)

    def request(self, name: str, payload: dict[str, Any] | None = None, timeout: float = 30) -> dict[str, Any]:
        done: queue.Queue[dict[str, Any]] = queue.Queue(maxsize=1)
        self._commands.put((name, payload or {}, done))
        try:
            return done.get(timeout=timeout)
        except queue.Empty:
            return {"ok": False, "error": "command timed out", "command": name}

    def control_limits(self) -> dict[str, float]:
        return {
            "speed_mps": self._limits.speed_mps,
            "climb_mps": self._limits.climb_mps,
            "yaw_dps": self._limits.yaw_dps,
            "min_alt_m": CONTROL_MIN_ALT_M,
            "start_alt_m": CONTROL_START_ALT_M,
            "input_timeout_sec": CONTROL_INPUT_TIMEOUT_SEC,
        }

    def attach_stick(self, owner: object) -> str | None:
        """スティック入力の送り手を 1 つだけ受け付ける。断るときは理由を返す。"""
        with self._lock:
            if not self._state["control_active"]:
                return "介入中ではありません"
            if self._stick_owner is not None:
                return "別の画面が操作中です"
            self._stick_owner = owner
            self._stick = NEUTRAL_STICK
            self._stick_at = 0.0
            self._state["control_connected"] = True
        return None

    def detach_stick(self, owner: object) -> None:
        with self._lock:
            if self._stick_owner is not owner:
                return
            self._stick_owner = None
            self._stick = NEUTRAL_STICK
            self._stick_at = 0.0
            self._state["control_connected"] = False

    def owns_stick(self, owner: object) -> bool:
        with self._lock:
            return self._stick_owner is owner

    def set_stick(self, owner: object, stick: tuple[float, float, float, float]) -> None:
        clamped = tuple(max(-1.0, min(1.0, float(value))) for value in stick)
        with self._lock:
            if self._stick_owner is owner:
                self._stick = clamped
                self._stick_at = time.monotonic()

    def _set(self, **fields: Any) -> None:
        with self._lock:
            self._state.update(fields)

    def _run(self) -> None:
        while not self._stop.is_set():
            try:
                from pymavlink import mavutil
            except ImportError:
                print("[mavlink] pymavlink is not installed", flush=True)
                self._stop.wait(5)
                continue
            master = None
            try:
                print(f"[mavlink] connecting {self.url}", flush=True)
                master = mavutil.mavlink_connection(self.url, source_system=255, source_component=190)
                self._wait_vehicle(master, mavutil)
                print(
                    f"[mavlink] heartbeat sys={master.target_system} comp={master.target_component}",
                    flush=True,
                )
                self._set(connected=True)
                self._was_armed = False
                self._mission_state = None
                self._want_guided = False
                self._request_rates(master, mavutil)
                self._restore_layout(master, mavutil)
                last_hb = 0.0
                while not self._stop.is_set():
                    self._dispatch(master, mavutil)
                    now = time.monotonic()
                    if now - last_hb >= 1:
                        self._send_heartbeat(master, mavutil)
                        last_hb = now
                    msg = master.recv_match(blocking=True, timeout=0.05 if self._control else 0.2)
                    if msg is not None:
                        self._ingest(master, mavutil, msg)
                    self._drive_control(master, mavutil)
                    self._settle_after_flight(master, mavutil)
            except Exception as exc:
                print(f"[mavlink] link error: {exc}", flush=True)
            finally:
                self._set(connected=False)
                if master is not None:
                    try:
                        master.close()
                    except Exception:
                        pass
            self._stop.wait(2)

    def _wait_vehicle(self, master: Any, mavutil: Any) -> None:
        deadline = time.time() + 30
        while time.time() < deadline and not self._stop.is_set():
            self._dispatch(master, mavutil)
            msg = master.recv_match(type="HEARTBEAT", blocking=True, timeout=0.5)
            if msg is None or not self._is_vehicle_heartbeat(mavutil, msg):
                continue
            master.target_system = msg.get_srcSystem()
            master.target_component = msg.get_srcComponent()
            self._ingest(master, mavutil, msg)
            return
        raise TimeoutError("no vehicle heartbeat")

    def _dispatch(self, master: Any, mavutil: Any) -> None:
        while True:
            try:
                name, payload, done = self._commands.get_nowait()
            except queue.Empty:
                return
            try:
                if master.target_system == 0:
                    result = {"ok": False, "error": "vehicle link is down", "command": name}
                else:
                    result = self._handle(master, mavutil, name, payload)
            except Exception as exc:
                result = {"ok": False, "error": str(exc), "command": name}
            done.put(result)

    def _handle(self, master: Any, mavutil: Any, name: str, payload: dict[str, Any]) -> dict[str, Any]:
        if name == "control_start":
            return self._control_start(master, mavutil)
        if name == "control_stop":
            return self._control_stop(master, mavutil)
        if self._control:
            if name in {"upload", "start", "pause", "resume", "home"}:
                return {"ok": False, "error": "遠隔操作中は実行できません", "command": name}
            if name in {"rth", "land", "mode"}:
                target = {"rth": "RTL", "land": "LAND"}.get(name) or str(payload.get("mode") or "")
                result = self._set_mode(master, mavutil, target)
                if self._mode_family(str(self.snapshot().get("mode") or "")) != "GUIDED":
                    self._end_control()
                return result
        if name == "upload":
            return self._upload(master, mavutil, payload["mission"])
        if name == "start":
            self._hovering = False
            return self._start(master, mavutil)
        if name == "pause":
            return self._pause(master, mavutil, pause=True)
        if name == "resume":
            return self._pause(master, mavutil, pause=False)
        if name == "rth":
            self._hovering = False
            return self._set_mode(master, mavutil, "RTL")
        if name == "land":
            # 現在位置で降下する。ホームには戻らない。着陸後の GUIDED は _settle_after_flight。
            self._hovering = False
            return self._set_mode(master, mavutil, "LAND")
        if name == "home":
            return self._set_home(master, mavutil)
        if name == "arm":
            ok = self._arm(master, mavutil, True)
            return {"ok": ok, "command": "arm", "armed": self.snapshot()["armed"]}
        if name == "disarm":
            ok = self._arm(master, mavutil, False)
            return {"ok": ok, "command": "disarm", "armed": self.snapshot()["armed"]}
        if name == "mode":
            return self._set_mode(master, mavutil, str(payload.get("mode") or ""))
        return {"ok": False, "error": f"unknown command: {name}", "command": name}

    def _send_heartbeat(self, master: Any, mavutil: Any) -> None:
        master.mav.heartbeat_send(
            mavutil.mavlink.MAV_TYPE_GCS,
            mavutil.mavlink.MAV_AUTOPILOT_INVALID,
            0,
            0,
            0,
        )

    def _request_rates(self, master: Any, mavutil: Any) -> None:
        rates = (
            (mavutil.mavlink.MAVLINK_MSG_ID_GLOBAL_POSITION_INT, 5),
            (mavutil.mavlink.MAVLINK_MSG_ID_VFR_HUD, 5),
            (mavutil.mavlink.MAVLINK_MSG_ID_SYS_STATUS, 1),
            (mavutil.mavlink.MAVLINK_MSG_ID_GPS_RAW_INT, 2),
            (mavutil.mavlink.MAVLINK_MSG_ID_MISSION_CURRENT, 2),
            (mavutil.mavlink.MAVLINK_MSG_ID_HOME_POSITION, 1),
            (mavutil.mavlink.MAVLINK_MSG_ID_HEARTBEAT, 1),
        )
        for msg_id, hz in rates:
            master.mav.command_long_send(
                master.target_system,
                master.target_component,
                mavutil.mavlink.MAV_CMD_SET_MESSAGE_INTERVAL,
                0,
                msg_id,
                1_000_000 / hz,
                0,
                0,
                0,
                0,
                0,
            )

    def _is_vehicle_heartbeat(self, mavutil: Any, msg: Any) -> bool:
        """Ignore GCS / gimbal / companion heartbeats that break mode display."""
        if msg.get_srcSystem() == 255:
            return False
        if msg.get_srcComponent() == mavutil.mavlink.MAV_COMP_ID_GIMBAL:
            return False
        if int(getattr(msg, "type", 0)) in {
            mavutil.mavlink.MAV_TYPE_GCS,
            mavutil.mavlink.MAV_TYPE_GIMBAL,
            mavutil.mavlink.MAV_TYPE_ADSB,
            mavutil.mavlink.MAV_TYPE_ONBOARD_CONTROLLER,
        }:
            return False
        if int(getattr(msg, "autopilot", 0)) == mavutil.mavlink.MAV_AUTOPILOT_INVALID:
            return False
        return True

    def _flight_mode_name(self, mavutil: Any, msg: Any) -> str | None:
        """Return a named flight mode, or None when pymavlink falls back to Mode(0x...)."""
        try:
            mode = mavutil.mode_string_v10(msg)
        except Exception:
            return None
        if not mode or mode.startswith("Mode("):
            return None
        return mode

    def _ingest(self, master: Any, mavutil: Any, msg: Any) -> None:
        kind = msg.get_type()
        if kind in {"BAD_DATA", "UNKNOWN"}:
            return
        if kind == "HEARTBEAT" and self._is_vehicle_heartbeat(mavutil, msg):
            master.target_system = msg.get_srcSystem()
            master.target_component = msg.get_srcComponent()
            armed = bool(msg.base_mode & mavutil.mavlink.MAV_MODE_FLAG_SAFETY_ARMED)
            mode = self._flight_mode_name(mavutil, msg)
            fields: dict[str, Any] = {
                "connected": True,
                "armed": armed,
                "sysid": msg.get_srcSystem(),
            }
            if mode is not None:
                fields["mode"] = mode
            self._set(**fields)
        elif kind == "GLOBAL_POSITION_INT":
            heading = None if int(msg.hdg) == 65535 else int(msg.hdg) / 100.0
            speed = ((msg.vx**2 + msg.vy**2) ** 0.5) / 100.0
            self._set(
                lat=msg.lat / 1e7,
                lon=msg.lon / 1e7,
                alt=msg.alt / 1000.0,
                relative_alt=msg.relative_alt / 1000.0,
                heading=heading,
                speed=speed,
            )
        elif kind == "VFR_HUD":
            self._set(speed=float(msg.groundspeed), heading=float(msg.heading))
        elif kind == "SYS_STATUS":
            remaining = int(msg.battery_remaining)
            voltage = int(msg.voltage_battery) / 1000.0
            self._set(
                battery=None if remaining < 0 else remaining,
                voltage=None if voltage <= 0 else voltage,
            )
        elif kind == "GPS_RAW_INT":
            self._set(satellites=int(msg.satellites_visible))
        elif kind == "STATUSTEXT":
            text = str(getattr(msg, "text", "")).rstrip("\x00")
            if text:
                # 6=INFO, 5=NOTICE は状態表示。警告以上だけを失敗理由に残す。
                severity = int(getattr(msg, "severity", 6))
                if severity <= mavutil.mavlink.MAV_SEVERITY_WARNING:
                    self._last_status = text
                print(f"[mavlink] {text}", flush=True)
        elif kind == "HOME_POSITION":
            self._set(
                home_lat=msg.latitude / 1e7,
                home_lon=msg.longitude / 1e7,
                home_alt=msg.altitude / 1000.0,
            )
        elif kind == "MISSION_CURRENT":
            fields = {"mission_seq": int(msg.seq)}
            total = getattr(msg, "total", None)
            if total:
                fields["mission_count"] = int(total)
            layout = self._layout
            # 機体上の項目数が合わないときは、別のミッションが入っているとみなす。
            if layout is not None and (not total or int(total) in {layout.total, layout.total + 1}):
                fields.update(layout.progress(int(msg.seq)))
            else:
                fields.update(unknown_progress())
            state_id = getattr(msg, "mission_state", None)
            if state_id is not None:
                self._mission_state = int(state_id)
            self._set(**fields)

    def _pump(self, master: Any, mavutil: Any, seconds: float) -> None:
        deadline = time.time() + seconds
        while time.time() < deadline:
            self._send_heartbeat(master, mavutil)
            msg = master.recv_match(blocking=True, timeout=0.3)
            if msg is not None:
                self._ingest(master, mavutil, msg)

    def _arm(self, master: Any, mavutil: Any, arm: bool) -> bool:
        master.mav.command_long_send(
            master.target_system,
            master.target_component,
            mavutil.mavlink.MAV_CMD_COMPONENT_ARM_DISARM,
            0,
            1 if arm else 0,
            21196 if arm and self.arm_force else 0,
            0,
            0,
            0,
            0,
            0,
        )
        deadline = time.time() + 5
        while time.time() < deadline:
            msg = master.recv_match(blocking=True, timeout=0.3)
            if msg is not None:
                self._ingest(master, mavutil, msg)
            if bool(self.snapshot()["armed"]) == arm:
                return True
        return False

    def _set_home(self, master: Any, mavutil: Any) -> dict[str, Any]:
        master.mav.command_long_send(
            master.target_system,
            master.target_component,
            mavutil.mavlink.MAV_CMD_DO_SET_HOME,
            0,
            1,
            0,
            0,
            0,
            0,
            0,
            0,
        )
        deadline = time.time() + 4
        while time.time() < deadline:
            msg = master.recv_match(blocking=True, timeout=0.3)
            if msg is None:
                continue
            self._ingest(master, mavutil, msg)
            if msg.get_type() != "COMMAND_ACK" or int(msg.command) != mavutil.mavlink.MAV_CMD_DO_SET_HOME:
                continue
            if int(msg.result) == mavutil.mavlink.MAV_RESULT_ACCEPTED:
                state = self.snapshot()
                return {
                    "ok": True,
                    "command": "home",
                    "home_lat": state.get("home_lat"),
                    "home_lon": state.get("home_lon"),
                    "home_alt": state.get("home_alt"),
                }
            return {"ok": False, "command": "home", "error": f"home was rejected ({int(msg.result)})"}
        return {"ok": False, "command": "home", "error": "home was not acknowledged"}

    def _mode_family(self, mode: str) -> str:
        mode = mode.upper()
        for name in ("AUTO", "RTL", "LAND", "GUIDED"):
            if mode == name or mode.startswith(name + "."):
                return name
        return mode

    def _send_mode(self, master: Any, mavutil: Any, mode: str) -> bool:
        mode = mode.strip().upper()
        mapping = master.mode_mapping() or {}
        if mode not in mapping:
            return False
        master.mav.set_mode_send(
            master.target_system,
            mavutil.mavlink.MAV_MODE_FLAG_CUSTOM_MODE_ENABLED,
            mapping[mode],
        )
        return True

    def _settle_after_flight(self, master: Any, mavutil: Any) -> None:
        """After a mission or RTL lands and disarms, wait in GUIDED."""
        state = self.snapshot()
        mode = self._mode_family(str(state.get("mode") or ""))
        armed = bool(state.get("armed"))
        if self._hovering and not armed:
            self._hovering = False
            self._hold_heading = None
        if self._hovering and armed:
            # 帰還の着陸や LOITER へ戻されると、その場で降下する。GUIDED の速度 0 で止める。
            now = time.monotonic()
            if mode != "GUIDED":
                if now - self._guided_sent >= 0.5 and self._send_mode(master, mavutil, "GUIDED"):
                    self._guided_sent = now
            elif now - self._hold_sent >= 0.2:
                self._hold_velocity(master, mavutil)
                self._hold_sent = now
            self._was_armed = armed
            return
        if (
            not self._hovering
            and armed
            and mode == "AUTO"
            and self._mission_state == mavutil.mavlink.MISSION_STATE_COMPLETE
        ):
            altitude = state.get("relative_alt")
            speed = state.get("speed") or 0
            on_ground = altitude is not None and altitude < 1 and speed < 1
            now = time.monotonic()
            if not on_ground and now - self._rtl_sent >= 2 and self._send_mode(master, mavutil, "RTL"):
                self._rtl_sent = now
        if self._was_armed and not armed and mode in {"AUTO", "RTL", "LAND"}:
            self._want_guided = True
        self._was_armed = armed
        if mode == "GUIDED":
            self._want_guided = False
            return
        if not self._want_guided or armed:
            return
        now = time.monotonic()
        if now - self._guided_sent < 1:
            return
        if self._send_mode(master, mavutil, "GUIDED"):
            self._guided_sent = now

    def _set_mode(self, master: Any, mavutil: Any, mode: str) -> dict[str, Any]:
        mode = mode.strip().upper()
        if not self._send_mode(master, mavutil, mode):
            mapping = master.mode_mapping() or {}
            return {"ok": False, "error": f"mode is not available: {mode}", "command": "mode", "modes": sorted(mapping)}
        deadline = time.time() + 4
        while time.time() < deadline:
            msg = master.recv_match(blocking=True, timeout=0.3)
            if msg is not None:
                self._ingest(master, mavutil, msg)
            current = str(self.snapshot().get("mode") or "").upper()
            if current == mode or current.startswith(mode + "."):
                return {"ok": True, "command": "mode", "mode": current}
        return {"ok": False, "error": f"mode did not become {mode}", "command": "mode", "mode": self.snapshot().get("mode")}

    def _hold_velocity(self, master: Any, mavutil: Any) -> None:
        """GUIDED に速度 0 と、一時停止したときの機首を渡す。高度は指定しない。"""
        mask = (
            mavutil.mavlink.POSITION_TARGET_TYPEMASK_X_IGNORE
            | mavutil.mavlink.POSITION_TARGET_TYPEMASK_Y_IGNORE
            | mavutil.mavlink.POSITION_TARGET_TYPEMASK_Z_IGNORE
            | mavutil.mavlink.POSITION_TARGET_TYPEMASK_AX_IGNORE
            | mavutil.mavlink.POSITION_TARGET_TYPEMASK_AY_IGNORE
            | mavutil.mavlink.POSITION_TARGET_TYPEMASK_AZ_IGNORE
            | mavutil.mavlink.POSITION_TARGET_TYPEMASK_YAW_RATE_IGNORE
        )
        yaw = 0.0
        if self._hold_heading is None:
            mask |= mavutil.mavlink.POSITION_TARGET_TYPEMASK_YAW_IGNORE
        else:
            yaw = math.radians(float(self._hold_heading) % 360.0)
        master.mav.set_position_target_global_int_send(
            0,
            master.target_system,
            master.target_component,
            mavutil.mavlink.MAV_FRAME_GLOBAL_RELATIVE_ALT_INT,
            mask,
            0,
            0,
            0,
            0,
            0,
            0,
            0,
            0,
            0,
            yaw,
            0,
        )

    def _pause(self, master: Any, mavutil: Any, pause: bool) -> dict[str, Any]:
        if not pause:
            self._hovering = False
            self._hold_heading = None
            master.mav.command_long_send(
                master.target_system,
                master.target_component,
                mavutil.mavlink.MAV_CMD_DO_PAUSE_CONTINUE,
                0,
                1,
                0,
                0,
                0,
                0,
                0,
                0,
            )
            mode = self._set_mode(master, mavutil, "AUTO")
            return {"ok": bool(mode.get("ok")), "command": "resume", "mode": mode.get("mode")}

        # 最後の WP からの帰還は一時停止を拒否し、降下目標を残す。
        # LOITER や高度指定だと、その目標まで降りて着陸する。
        # GUIDED で速度だけを 0 にし、高度も機首も変えない。
        heading = self.snapshot().get("heading")
        self._hold_heading = None if heading is None else float(heading)
        self._hovering = True
        guided = self._set_mode(master, mavutil, "GUIDED")
        if not guided.get("ok"):
            self._hovering = False
            self._hold_heading = None
            return {
                "ok": False,
                "command": "pause",
                "mode": guided.get("mode"),
                "error": guided.get("error") or "ホバリングに入れませんでした",
            }
        self._hold_velocity(master, mavutil)
        self._hold_sent = time.monotonic()
        self._pump(master, mavutil, 0.4)
        return {"ok": True, "command": "pause", "mode": guided.get("mode")}

    def _control_start(self, master: Any, mavutil: Any) -> dict[str, Any]:
        state = self.snapshot()
        mode = self._mode_family(str(state.get("mode") or ""))
        if self._control:
            return {"ok": True, "command": "control_start", "mode": mode}
        altitude = state.get("relative_alt")
        airborne = bool(state.get("armed")) and altitude is not None and altitude > CONTROL_START_ALT_M
        paused = self._hovering or mode in {"LOITER", "BRAKE"} or (mode == "GUIDED" and state.get("mission_count", 0) > 0)
        if not airborne or not (mode == "AUTO" or paused):
            return {"ok": False, "command": "control_start", "error": "介入できるのは自律飛行中か一時停止中だけです"}
        if mode != "GUIDED":
            guided = self._set_mode(master, mavutil, "GUIDED")
            if not guided.get("ok"):
                return {"ok": False, "command": "control_start", "error": guided.get("error") or "GUIDED に入れませんでした"}
        self._hovering = False
        self._hold_heading = None
        self._control = True
        self._end_stick()
        self._set(control_active=True)
        self._send_velocity(master, mavutil, NEUTRAL_STICK)
        print("[control] started", flush=True)
        return {"ok": True, "command": "control_start", "mode": "GUIDED"}

    def _control_stop(self, master: Any, mavutil: Any) -> dict[str, Any]:
        if not self._control:
            return {"ok": False, "command": "control_stop", "error": "介入中ではありません"}
        with self._lock:
            self._stick = NEUTRAL_STICK
            self._stick_at = 0.0
        self._send_velocity(master, mavutil, NEUTRAL_STICK)
        self._pump(master, mavutil, 0.2)
        mode = self._set_mode(master, mavutil, "AUTO")
        if not mode.get("ok"):
            return {"ok": False, "command": "control_stop", "error": mode.get("error") or "AUTO に戻せませんでした"}
        self._end_control()
        return {"ok": True, "command": "control_stop", "mode": mode.get("mode")}

    def _end_stick(self) -> None:
        with self._lock:
            self._stick_owner = None
            self._stick = NEUTRAL_STICK
            self._stick_at = 0.0
            self._state["control_connected"] = False

    def _end_control(self) -> None:
        self._control = False
        self._end_stick()
        self._set(control_active=False)
        print("[control] ended", flush=True)

    def _drive_control(self, master: Any, mavutil: Any) -> None:
        if not self._control:
            return
        state = self.snapshot()
        if not state.get("armed") or self._mode_family(str(state.get("mode") or "")) != "GUIDED":
            self._end_control()
            return
        now = time.monotonic()
        if now - self._control_sent < CONTROL_PERIOD_SEC:
            return
        with self._lock:
            fresh = self._stick_owner is not None and now - self._stick_at <= CONTROL_INPUT_TIMEOUT_SEC
            stick = self._stick if fresh else NEUTRAL_STICK
        self._send_velocity(master, mavutil, stick)

    def _send_velocity(self, master: Any, mavutil: Any, stick: tuple[float, float, float, float]) -> None:
        # SET_POSITION_TARGET_GLOBAL_INT の速度は北・東・下で渡す。旋回速度 0 で機首を保つ。
        state = self.snapshot()
        north, east, down, yaw_rate = control_velocity(stick, self._limits, state.get("heading"), state.get("relative_alt"))
        mav = mavutil.mavlink
        mask = (
            mav.POSITION_TARGET_TYPEMASK_X_IGNORE
            | mav.POSITION_TARGET_TYPEMASK_Y_IGNORE
            | mav.POSITION_TARGET_TYPEMASK_Z_IGNORE
            | mav.POSITION_TARGET_TYPEMASK_AX_IGNORE
            | mav.POSITION_TARGET_TYPEMASK_AY_IGNORE
            | mav.POSITION_TARGET_TYPEMASK_AZ_IGNORE
            | mav.POSITION_TARGET_TYPEMASK_YAW_IGNORE
        )
        master.mav.set_position_target_global_int_send(
            0,
            master.target_system,
            master.target_component,
            mav.MAV_FRAME_GLOBAL_RELATIVE_ALT_INT,
            mask,
            0,
            0,
            0,
            north,
            east,
            down,
            0,
            0,
            0,
            0,
            yaw_rate,
        )
        self._control_sent = time.monotonic()

    def _start(self, master: Any, mavutil: Any) -> dict[str, Any]:
        if not self.snapshot().get("armed"):
            # RTL や LAND のままではアームできない。
            guided = self._set_mode(master, mavutil, "GUIDED")
            if not guided.get("ok"):
                return {"ok": False, "command": "start", "error": guided.get("error") or "could not enter GUIDED"}
            self._last_status = ""
            if not self._arm(master, mavutil, True):
                return {"ok": False, "command": "start", "error": self._last_status or "アームできませんでした"}
        self._apply_yaw_behavior(master, mavutil)
        mode = self._set_mode(master, mavutil, "AUTO")
        master.mav.command_long_send(
            master.target_system,
            master.target_component,
            mavutil.mavlink.MAV_CMD_MISSION_START,
            0,
            0,
            0,
            0,
            0,
            0,
            0,
            0,
        )
        self._pump(master, mavutil, 0.4)
        return {"ok": bool(mode.get("ok")), "command": "start", "mode": self.snapshot().get("mode"), "armed": True}

    def _upload(self, master: Any, mavutil: Any, mission: Mission) -> dict[str, Any]:
        if mission.items is not None:
            items = mission.items
            self._lock_yaw = False
        else:
            items = self._items_for(master, mavutil, mission)
        mission_type = mavutil.mavlink.MAV_MISSION_TYPE_MISSION
        master.mav.mission_clear_all_send(master.target_system, master.target_component, mission_type)
        self._pump(master, mavutil, 0.4)
        count = len(items)
        self._layout = None
        self._set(mission_count=count, mission_seq=0, **unknown_progress())
        master.mav.mission_count_send(master.target_system, master.target_component, count, mission_type)
        got: set[int] = set()
        deadline = time.time() + 25
        ack_type = None
        last_hb = 0.0
        while len(got) < count and time.time() < deadline:
            now = time.monotonic()
            if now - last_hb >= 1:
                self._send_heartbeat(master, mavutil)
                last_hb = now
            msg = master.recv_match(blocking=True, timeout=1.0)
            if msg is None:
                master.mav.mission_count_send(master.target_system, master.target_component, count, mission_type)
                continue
            kind = msg.get_type()
            if kind not in {"MISSION_REQUEST", "MISSION_REQUEST_INT", "MISSION_ACK"}:
                self._ingest(master, mavutil, msg)
                continue
            if kind == "MISSION_ACK":
                ack_type = int(msg.type)
                break
            seq = int(msg.seq)
            if seq < 0 or seq >= count:
                continue
            item = items[seq]
            master.mav.mission_item_int_send(
                master.target_system,
                master.target_component,
                seq,
                item.frame,
                item.command,
                item.current,
                item.autocontinue,
                float(item.p1),
                float(item.p2),
                float(item.p3),
                float(item.p4),
                int(round(item.lat * 1e7)),
                int(round(item.lon * 1e7)),
                float(item.alt),
                mission_type,
            )
            got.add(seq)
        if ack_type is None:
            ack = master.recv_match(type="MISSION_ACK", blocking=True, timeout=5)
            ack_type = int(ack.type) if ack is not None else None
        accepted = ack_type == mavutil.mavlink.MAV_MISSION_ACCEPTED and len(got) == count
        if not accepted:
            return {
                "ok": False,
                "command": "upload",
                "error": "mission was rejected or incomplete",
                "count": count,
                "sent": len(got),
                "ack": ack_type,
            }
        self._layout = MissionLayout(items)
        self._set(mission_seq=0, **self._layout.progress(0))
        self._apply_yaw_behavior(master, mavutil)
        if mission.items is None:
            self._apply_rth_params(master, mavutil, mission)
        return {"ok": True, "command": "upload", "count": count, "ack": ack_type}

    def _restore_layout(self, master: Any, mavutil: Any) -> None:
        """再起動前に機体へ入れたミッションの対応表を、保存済みファイルから作り直す。"""
        mission, self._stored_mission = self._stored_mission, None
        if mission is None or self._layout is not None:
            return
        if mission.items is not None:
            self._layout = MissionLayout(mission.items)
            return
        lock_yaw = self._lock_yaw
        self._layout = MissionLayout(self._items_for(master, mavutil, mission))
        self._lock_yaw = lock_yaw

    def _apply_yaw_behavior(self, master: Any, mavutil: Any) -> None:
        # 0 は機首を維持する。2 は次のウェイポイントを向く（RTL 中は除く）。
        value = 0.0 if self._lock_yaw else 2.0
        if not self._set_param(master, mavutil, "WP_YAW_BEHAVIOR", value):
            print(f"[mavlink] WP_YAW_BEHAVIOR {value:g} was not confirmed", flush=True)

    def _apply_rth_params(self, master: Any, mavutil: Any, mission: Mission) -> None:
        # ArduCopter 4.7 は RTL_ALT_M（m）と RTL_SPEED_MS（m/s）。
        # 高度は帰還前に上がる最低高度。それより高く飛んでいるときは現在高度のまま戻る。
        if not self._set_param(master, mavutil, "RTL_ALT_M", mission.rth_altitude_m):
            print(f"[mavlink] RTL_ALT_M {mission.rth_altitude_m:g} was not confirmed", flush=True)
        if not self._set_param(master, mavutil, "RTL_SPEED_MS", mission.rth_speed_mps):
            print(f"[mavlink] RTL_SPEED_MS {mission.rth_speed_mps:g} was not confirmed", flush=True)

    def _set_param(self, master: Any, mavutil: Any, name: str, value: float) -> bool:
        master.mav.param_set_send(
            master.target_system,
            master.target_component,
            name.encode("utf-8"),
            float(value),
            mavutil.mavlink.MAV_PARAM_TYPE_REAL32,
        )
        deadline = time.time() + 2
        while time.time() < deadline:
            msg = master.recv_match(blocking=True, timeout=0.3)
            if msg is None:
                continue
            if msg.get_type() != "PARAM_VALUE":
                self._ingest(master, mavutil, msg)
                continue
            raw_id = msg.param_id
            if isinstance(raw_id, bytes):
                raw_id = raw_id.decode("ascii", "ignore")
            if str(raw_id).split("\x00", 1)[0] == name and abs(float(msg.param_value) - value) < 0.5:
                return True
        return False

    def _items_for(self, master: Any, mavutil: Any, mission: Mission) -> list[MissionItem]:
        waypoints = mission.waypoints
        self._lock_yaw = mission.locks_yaw()
        home_lat, home_lon, home_alt = self._mission_home(waypoints)
        items = [
            MissionItem(
                frame=mavutil.mavlink.MAV_FRAME_GLOBAL,
                command=mavutil.mavlink.MAV_CMD_NAV_WAYPOINT,
                current=1,
                autocontinue=1,
                p1=0,
                p2=0,
                p3=0,
                p4=0,
                lat=home_lat,
                lon=home_lon,
                alt=home_alt,
            ),
            MissionItem(
                frame=mavutil.mavlink.MAV_FRAME_GLOBAL_RELATIVE_ALT,
                command=mavutil.mavlink.MAV_CMD_NAV_TAKEOFF,
                current=0,
                autocontinue=1,
                p1=0,
                p2=0,
                p3=0,
                p4=0,
                lat=home_lat,
                lon=home_lon,
                alt=waypoints[0].alt,
            ),
        ]
        previous_lat, previous_lon = home_lat, home_lon
        for point in waypoints:
            yaw = self._yaw_for(mission, point, previous_lat, previous_lon)
            if yaw is not None:
                items.append(self._command(mavutil, mavutil.mavlink.MAV_CMD_CONDITION_YAW, p1=yaw))
            if point.gimbal is not None:
                items.append(self._command(mavutil, mavutil.mavlink.MAV_CMD_DO_MOUNT_CONTROL, p1=point.gimbal))
            items.extend(self._camera_items(mavutil, point))
            items.append(
                MissionItem(
                    frame=mavutil.mavlink.MAV_FRAME_GLOBAL_RELATIVE_ALT,
                    command=mavutil.mavlink.MAV_CMD_NAV_WAYPOINT,
                    current=0,
                    autocontinue=1,
                    p1=point.hold_sec,
                    p2=0,
                    p3=0,
                    p4=0,
                    lat=point.lat,
                    lon=point.lon,
                    alt=point.alt,
                )
            )
            previous_lat, previous_lon = point.lat, point.lon
        items.extend(self._finish_with_rth(mavutil))
        return items

    def _yaw_for(self, mission: Mission, point: Waypoint, origin_lat: float, origin_lon: float) -> float | None:
        if point.heading is not None:
            return point.heading
        if mission.heading_mode == "fixed":
            return mission.heading_deg
        if self._lock_yaw:
            return _bearing_deg(origin_lat, origin_lon, point.lat, point.lon)
        return None

    def _camera_items(self, mavutil: Any, point: Waypoint) -> list[MissionItem]:
        action = point.camera_action
        if action == "photo":
            return [self._command(mavutil, mavutil.mavlink.MAV_CMD_IMAGE_START_CAPTURE, p3=1)]
        if action == "interval-start" and point.camera_interval == "time":
            return [self._command(mavutil, mavutil.mavlink.MAV_CMD_IMAGE_START_CAPTURE, p2=point.camera_interval_value)]
        if action == "interval-start":
            return [
                self._command(
                    mavutil,
                    mavutil.mavlink.MAV_CMD_DO_SET_CAM_TRIGG_DIST,
                    p1=point.camera_interval_value,
                    p3=1,
                )
            ]
        if action == "interval-stop":
            return [
                self._command(mavutil, mavutil.mavlink.MAV_CMD_DO_SET_CAM_TRIGG_DIST),
                self._command(mavutil, mavutil.mavlink.MAV_CMD_IMAGE_STOP_CAPTURE),
            ]
        if action == "video-start":
            return [self._command(mavutil, mavutil.mavlink.MAV_CMD_VIDEO_START_CAPTURE)]
        if action == "video-stop":
            return [self._command(mavutil, mavutil.mavlink.MAV_CMD_VIDEO_STOP_CAPTURE)]
        return []

    def _command(
        self,
        mavutil: Any,
        command: int,
        p1: float = 0,
        p2: float = 0,
        p3: float = 0,
        p4: float = 0,
    ) -> MissionItem:
        return MissionItem(
            frame=mavutil.mavlink.MAV_FRAME_MISSION,
            command=command,
            current=0,
            autocontinue=1,
            p1=p1,
            p2=p2,
            p3=p3,
            p4=p4,
            lat=0,
            lon=0,
            alt=0,
        )

    def _mission_home(self, waypoints: list[Waypoint]) -> tuple[float, float, float]:
        state = self.snapshot()
        if state["home_lat"] is not None and state["home_lon"] is not None:
            return float(state["home_lat"]), float(state["home_lon"]), float(state["home_alt"] or 0)
        if state["lat"] is not None and state["lon"] is not None:
            return float(state["lat"]), float(state["lon"]), float(state["alt"] or 0)
        return float(waypoints[0].lat), float(waypoints[0].lon), 0.0

    def _finish_with_rth(self, mavutil: Any) -> list[MissionItem]:
        return [
            MissionItem(
                frame=mavutil.mavlink.MAV_FRAME_GLOBAL_RELATIVE_ALT,
                command=mavutil.mavlink.MAV_CMD_NAV_RETURN_TO_LAUNCH,
                current=0,
                autocontinue=1,
                p1=0,
                p2=0,
                p3=0,
                p4=0,
                lat=0,
                lon=0,
                alt=0,
            ),
        ]


def _bearing_deg(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    phi1 = math.radians(lat1)
    phi2 = math.radians(lat2)
    dlon = math.radians(lon2 - lon1)
    y = math.sin(dlon) * math.cos(phi2)
    x = math.cos(phi1) * math.sin(phi2) - math.sin(phi1) * math.cos(phi2) * math.cos(dlon)
    return (math.degrees(math.atan2(y, x)) + 360.0) % 360.0
