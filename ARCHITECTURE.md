# 全体構成

日付: 2026-12-04

機体側の MAVLink は **mavlink-router** が1本受け、Python と Mission Planner へ分けます。GCS アプリは機体にも SITL にも直接つなぎません。

Python から見た接続は、実機も検証も同じです。

| 接続 | ポート |
|---|---|
| mavlink-router → Python / pymavlink | UDP `127.0.0.1:14551`（例） |
| mavlink-router → Mission Planner（監視） | UDP `14550` |
| Python ↔ GCS | HTTP、WebSocket |
| Python → MQTTブローカー → GCS | テレメトリ、アプリ心拍 |

`14551` は例です。番号は実装時に決めて、実機と検証で同じにします。

上流だけ環境で違います。

| 環境 | mavlink-router の上流 |
|---|---|
| 実機 | フライトコントローラのシリアル（TELEM / USB） |
| 検証 | SITL の TCP `5760` |

講習図の MAVProxy と、アプリから SITL への TCP `5762` 直結は、このデータ経路には入れていません。中継は mavlink-router にまとめています。

## 実機

```mermaid
flowchart LR
  FC["フライトコントローラ"]

  subgraph pi["Raspberry Pi（BlueOS）"]
    RT["mavlink-router"]
    PY["Python / pymavlink"]
    BR["MQTTブローカー"]
  end

  subgraph win["PC（Windows）"]
    GCS["GCSアプリ"]
    MP["Mission Planner（監視）"]
  end

  FC <-->|"シリアル MAVLink"| RT
  RT <-->|"UDP 127.0.0.1:14551"| PY
  RT <-->|"UDP 14550"| MP
  GCS <-->|"HTTP ミッション・離散コマンド"| PY
  GCS <-->|"WebSocket スティック"| PY
  PY -->|"テレメトリ・アプリ心拍"| BR
  BR --> GCS
```

シリアルを掴むのは mavlink-router だけです。MAVLink HEARTBEAT は Python とフライトコントローラの間（ルーター経由）に残します。MQTT に載せる心拍は、Python プロセスの生存確認です。

WebSocket が切れたら、Python は RC override の送信を止めます。モード変更、アーム、ミッション開始は HTTP だけから出します。

機上の分け方は、どの到達経路でも同じです。GCS に登録する Companion URL のホストだけが経路で変わります。MQTT の WebSocket はそのホストの `9001`、Mission Planner 用の UDP `14550` はその経路で見える PC のアドレスへ出します。

### Tailscale：PC（Wi-Fi）とドローン（通常 SIM）

PC は Wi-Fi でインターネットへ出ます。ドローンは通常の SIM で LTE に出ます。両方で Tailscale を動かし、GCS は機体の Tailscale アドレスへ繋ぎます。

```mermaid
flowchart LR
  PC["地上 PC（Wi-Fi）<br/>GCS・Mission Planner・Tailscale"]
  INET["インターネット"]
  SIM["ドローン LTEモデム<br/>通常 SIM・Tailscale"]
  PI["機上 Raspberry Pi<br/>Python・mavlink-router・MQTT"]

  PC <-->|"Wi-Fi"| INET
  INET <-->|"LTE"| SIM
  SIM <-->|"USB など"| PI
```

### PC（Wi-Fi）とドローン（SORACOM 閉域）

ドローンの Air SIM は専用 VPG Type-F に入り、インターネットゲートウェイは切ります。地上 PC は Wi-Fi のまま、SORACOM Arc で同じ VPG に入ります。GCS は機体の VPG 内アドレスへ繋ぎます。

```mermaid
flowchart LR
  PC["地上 PC（Wi-Fi）<br/>GCS・Mission Planner・SORACOM Arc"]
  INET["インターネット"]
  VPG["専用 VPG Type-F<br/>インターネットゲートウェイ OFF"]
  SIM["機上 LTEモデム<br/>SORACOM Air SIM"]
  PI["機上 Raspberry Pi<br/>Python・mavlink-router・MQTT"]

  PC <-->|"Wi-Fi"| INET
  INET <-->|"Arc"| VPG
  VPG <-->|"LTE"| SIM
  SIM <-->|"USB など"| PI
```

### PC（SORACOM 閉域）とドローン（SORACOM 閉域）

地上と機体の両方に SORACOM Air の SIM を入れ、同じ VPG Type-F で Gate のデバイス間通信を有効にします。インターネットゲートウェイは切ります。GCS は機体の VPG 内アドレスへ繋ぎます。

```mermaid
flowchart LR
  PC["地上 PC<br/>GCS・Mission Planner"]
  PCM["地上 LTEモデム<br/>SORACOM Air SIM"]
  VPG["専用 VPG Type-F<br/>Gate D2D 有効<br/>インターネットゲートウェイ OFF"]
  SIM["機上 LTEモデム<br/>SORACOM Air SIM"]
  PI["機上 Raspberry Pi<br/>Python・mavlink-router・MQTT"]

  PC <-->|"USB など"| PCM
  PCM <-->|"LTE"| VPG
  VPG <-->|"LTE"| SIM
  SIM <-->|"USB など"| PI
```

## 検証

```mermaid
flowchart LR
  SIM["Gazebo"]

  subgraph wsl["WSL"]
    SITL["SITL（ArduPilot）"]
    RT["mavlink-router"]
    PY["Python / pymavlink"]
    BR["MQTTブローカー"]
  end

  subgraph win["PC（Windows）"]
    GCS["GCSアプリ"]
    MP["Mission Planner（監視）"]
  end

  SIM <--> SITL
  SITL <-->|"TCP 5760"| RT
  RT <-->|"UDP 127.0.0.1:14551"| PY
  RT <-->|"UDP 14550"| MP
  GCS <-->|"HTTP ミッション・離散コマンド"| PY
  GCS <-->|"WebSocket スティック"| PY
  PY -->|"テレメトリ・アプリ心拍"| BR
  BR --> GCS
```

検証のシミュレータは Gazebo です。Gazebo は SITL とだけ結び、MAVLink の相手は SITL のままです。撮影画像は Gazebo のカメラから取ります。

複数台は、SITL とコンパニオンを 1 対 1 で並べます。GCS が登録する Companion URL は固定で、1 台目が `http://127.0.0.1:8080`、2 台目が `http://127.0.0.1:8081` です。MQTT は同じホストの WebSocket `9001` で、トピックは各コンパニオンの `GET /health` が返します。検証スクリプトは割り当て結果を `sitl/run/fleet.json` に残します。

SITL は `sim_vehicle.py --no-mavproxy` で起動します。mavlink-router がその TCP を、同じ機体の Python が待つ UDP へ分けます。上の `14551` と `14550` は 1 台の例です。

この検証で見えるのは、ルーターのエンドポイント分割と、GCS との HTTP / MQTT / WebSocket です。シリアルと BlueOS 上のルーターは含みません。実機の前に、Raspberry Pi 上の mavlink-router へ SITL または机上のフライトコントローラをつなぐ段階を入れます。
