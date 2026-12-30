"""バーチャルコントローラーのスティック入力を受ける WebSocket サーバー。"""

from __future__ import annotations

import base64
import hashlib
import json
import math
import select
import socket
import struct
import time
from http.server import BaseHTTPRequestHandler
from typing import Any

GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
MAX_FRAME = 1024
IDLE_TIMEOUT_SEC = 3.0
POLL_SEC = 0.2
AXES = ("forward", "right", "up", "yaw")

OP_TEXT, OP_CLOSE, OP_PING, OP_PONG = 0x1, 0x8, 0x9, 0xA


class Closed(Exception):
    pass


def parse_stick(raw: bytes) -> tuple[float, float, float, float] | None:
    try:
        body = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        return None
    if not isinstance(body, dict):
        return None
    values = []
    for axis in AXES:
        value = body.get(axis, 0)
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            return None
        try:
            number = float(value)
        except OverflowError:
            return None
        if not math.isfinite(number):
            return None
        values.append(number)
    return values[0], values[1], values[2], values[3]


def encode_frame(opcode: int, payload: bytes = b"") -> bytes:
    size = len(payload)
    header = bytes([0x80 | opcode])
    header += bytes([size]) if size < 126 else bytes([126]) + struct.pack("!H", size)
    return header + payload


def decode_frame(buffer: bytearray) -> tuple[int, bytes] | None:
    """クライアントからのフレームを 1 つ取り出す。足りなければ None。"""
    if len(buffer) < 2:
        return None
    first, second = buffer[0], buffer[1]
    if not first & 0x80 or first & 0x70 or not second & 0x80:
        raise Closed()
    size, offset = second & 0x7F, 2
    if size == 127:
        raise Closed()
    if size == 126:
        if len(buffer) < 4:
            return None
        size, offset = struct.unpack("!H", buffer[2:4])[0], 4
    if size > MAX_FRAME:
        raise Closed()
    end = offset + 4 + size
    if len(buffer) < end:
        return None
    mask = buffer[offset : offset + 4]
    payload = bytes(byte ^ mask[i % 4] for i, byte in enumerate(buffer[offset + 4 : end]))
    del buffer[:end]
    return first & 0x0F, payload


def _send_json(sock: socket.socket, body: dict[str, Any]) -> None:
    sock.sendall(encode_frame(OP_TEXT, json.dumps(body, ensure_ascii=False).encode("utf-8")))


def serve_stick(handler: BaseHTTPRequestHandler, vehicle: Any) -> None:
    key = handler.headers.get("Sec-WebSocket-Key", "")
    if handler.headers.get("Upgrade", "").lower() != "websocket" or not key:
        handler.send_error(400, "websocket upgrade required")
        return
    accept = base64.b64encode(hashlib.sha1((key + GUID).encode("ascii", "ignore")).digest()).decode("ascii")
    handler.close_connection = True
    handler.send_response(101)
    handler.send_header("Upgrade", "websocket")
    handler.send_header("Connection", "Upgrade")
    handler.send_header("Sec-WebSocket-Accept", accept)
    handler.end_headers()
    handler.wfile.flush()

    sock: socket.socket = handler.connection
    sock.settimeout(2.0)
    owner = object()
    try:
        # 断る理由をブラウザへ伝えるため、接続してから返す。
        refusal = vehicle.attach_stick(owner)
        if refusal:
            _send_json(sock, {"type": "refused", "error": refusal})
            sock.sendall(encode_frame(OP_CLOSE, struct.pack("!H", 1008)))
            return
        _send_json(sock, {"type": "ready"})
        _loop(sock, vehicle, owner)
    except (Closed, OSError):
        pass
    finally:
        vehicle.detach_stick(owner)


def _loop(sock: socket.socket, vehicle: Any, owner: object) -> None:
    buffer = bytearray()
    last = time.monotonic()
    while True:
        if not vehicle.owns_stick(owner):
            _send_json(sock, {"type": "ended"})
            sock.sendall(encode_frame(OP_CLOSE, struct.pack("!H", 1000)))
            return
        # 応答の無い接続が操作権を持ち続けないようにする。
        if time.monotonic() - last > IDLE_TIMEOUT_SEC:
            return
        readable, _, _ = select.select([sock], [], [], POLL_SEC)
        if not readable:
            continue
        chunk = sock.recv(4096)
        if not chunk:
            return
        buffer += chunk
        while True:
            frame = decode_frame(buffer)
            if frame is None:
                break
            opcode, payload = frame
            if opcode == OP_CLOSE:
                sock.sendall(encode_frame(OP_CLOSE, payload[:2]))
                return
            if opcode == OP_PING:
                sock.sendall(encode_frame(OP_PONG, payload))
            elif opcode == OP_TEXT:
                stick = parse_stick(payload)
                if stick is None:
                    raise Closed()
                vehicle.set_stick(owner, stick)
                last = time.monotonic()
            elif opcode != OP_PONG:
                raise Closed()
