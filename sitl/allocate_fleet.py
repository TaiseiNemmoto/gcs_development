"""Write sitl/run/fleet.json for N SITL/companion pairs.

Companion HTTP is fixed: vehicle 1 is 8080, vehicle 2 is 8081, then 8082.
GCS stores that URL. SITL TCP follows ArduPilot (5760 + 10*i). The UDP ports
between the router and companion are chosen from free ports.
"""

from __future__ import annotations

import json
import socket
import sys
from pathlib import Path

HTTP_BASE = 8080


def free_port(kind: str) -> int:
    sock_type = socket.SOCK_DGRAM if kind == "udp" else socket.SOCK_STREAM
    with socket.socket(socket.AF_INET, sock_type) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def tcp_is_free(port: int) -> bool:
    """待受が無ければ空いている。止めた直後の TIME_WAIT は使用中にしない。"""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            sock.bind(("127.0.0.1", port))
        except OSError:
            return False
    return True


def main() -> None:
    if len(sys.argv) != 3:
        raise SystemExit("usage: allocate_fleet.py COUNT OUT.json")
    count = int(sys.argv[1])
    if count < 1:
        raise SystemExit("count must be >= 1")
    vehicles = []
    for index in range(count):
        sitl_tcp = 5760 + 10 * index
        if not tcp_is_free(sitl_tcp):
            raise SystemExit(f"SITL 用の TCP {sitl_tcp} は使用中です。前の SITL を止めてから起動してください。")
        http_port = HTTP_BASE + index
        if not tcp_is_free(http_port):
            raise SystemExit(
                f"Companion の HTTP {http_port} は使用中です。前のコンパニオンを止めてから起動してください。"
            )
        mav_port = free_port("udp")
        planner_port = free_port("udp")
        vehicles.append(
            {
                "id": str(index + 1),
                "sitl_tcp": sitl_tcp,
                "mavlink": f"udp:127.0.0.1:{mav_port}",
                "http_port": http_port,
                "planner_port": planner_port,
            }
        )
    out = Path(sys.argv[2])
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps({"vehicles": vehicles}, indent=2) + "\n", encoding="utf-8")
    for vehicle in vehicles:
        print(
            f"{vehicle['id']}\t{vehicle['sitl_tcp']}\t{vehicle['mavlink']}\t"
            f"{vehicle['planner_port']}\t{vehicle['http_port']}"
        )


if __name__ == "__main__":
    main()
