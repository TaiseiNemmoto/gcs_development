# GCS

ArduPilot 向けの自作グランドコントロールステーションです。Windows の GCS は機体へ MAVLink を直接張らず、機体側の Python（companion）と HTTP / MQTT で話します。MAVLink は mavlink-router が受け、companion と Mission Planner へ分けます。

全体の接続は [ARCHITECTURE.md](ARCHITECTURE.md)、companion の API は [companion/README.md](companion/README.md) にあります。

## 構成

| 場所 | 役割 |
|---|---|
| `gcs/` | Windows 上の GCS。機体・ミッションの画面と JSON の保存。`http://127.0.0.1:5173` |
| `companion/` | 機体側の Python。pymavlink、ミッションのアップロード、離散コマンド、MQTT へのテレメトリ |
| `sitl/` | WSL 上の検証。ArduCopter SITL、mavlink-router、Mosquitto の起動 |

検証では SITL と companion を 1 対 1 で並べます。GCS に登録する URL は、1 台目が `http://127.0.0.1:8080`、2 台目が `http://127.0.0.1:8081` です。割り当て結果は `sitl/run/fleet.json` に残ります。

## 必要なもの

- Windows の Python 3（`py -3`）。GCS の待受に使います。
- WSL の Ubuntu 24.04。起動スクリプトの既定ディストロは `Ubuntu-24.04` です。
- WSL 内の ArduPilot。`~/ardupilot/Tools/autotest/sim_vehicle.py` を使います。場所が違うときは `ARDUPILOT_HOME` を置きます。
- WSL 内の `mavlink-routerd`。
- WSL 内の `mosquitto`。テレメトリを GCS へ出すときに使います。未インストールなら `sudo apt install mosquitto`。

companion の依存（`pymavlink`、`paho-mqtt`）は、初回の `companion/start.sh` が `companion/.venv` を作って入れます。

## 起動

Windows の PowerShell で、リポジトリ直下から台数を指定します。GCS と、WSL 側の SITL・ルーター・Mosquitto・companion をまとめて上げます。

```powershell
.\start-all.ps1 -Count 1
```

ブラウザで `http://127.0.0.1:5173` を開きます。機体一覧に登録するのは companion の URL だけです。起動ログに `http://127.0.0.1:8080` のように出ます。

分けて起動する場合:

```powershell
.\gcs\start.ps1
.\sitl\start.ps1 -Count 1
.\companion\start.ps1
```

WSL のシェルから直接上げる場合:

```bash
bash sitl/start-all.sh 1
```

実機の companion を 1 台だけ起動するときは `.\companion\start.ps1 -One`（WSL では `bash companion/start.sh --one`）です。接続先の初期値は `MAVLINK_URL=udp:127.0.0.1:14551`、HTTP は `8080` で、環境変数で変えます。

Mission Planner で監視するときは、起動ログの `Mission Planner` 行の UDP ポートへ接続します。操作は GCS から出します。
