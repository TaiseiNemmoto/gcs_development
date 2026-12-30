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
- WSL の Ubuntu 22.04 または 24.04。起動スクリプトの既定ディストロは `Ubuntu-24.04` です。
- その Ubuntu でビルドした ArduPilot。`~/ardupilot/Tools/autotest/sim_vehicle.py` を使います。場所が違うときは `ARDUPILOT_HOME` を置きます。別の Ubuntu でビルドした実行ファイルは使えません。
- 同じ Ubuntu 内の `mavlink-routerd`。
- 同じ Ubuntu 内の `mosquitto`。テレメトリを GCS へ出すときに使います。未インストールなら `sudo apt install mosquitto`。

companion の依存（`pymavlink`、`paho-mqtt`）は、初回の `companion/start.sh` が `companion/.venv` を作って入れます。

## 起動

Windows の PowerShell で、リポジトリ直下から台数を指定します。GCS と、WSL 側の SITL・ルーター・Mosquitto・companion をまとめて上げます。

```powershell
.\start-all.ps1 -Count 1
```

Ubuntu 22.04 の登録名が `Ubuntu-22.04` のときは、ディストロ名を渡します。

```powershell
.\start-all.ps1 -Count 1 -Distro Ubuntu-22.04
```

ブラウザで `http://127.0.0.1:5173` を開きます。機体一覧に登録するのは companion の URL だけです。起動ログに `http://127.0.0.1:8080` のように出ます。

分けて起動する場合も、22.04 では `-Distro Ubuntu-22.04` を付けます。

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

## 操作

機体詳細のボタンは、待機中、実行中、一時停止中、RTH 中、緊急着陸中で変わります。

- アップロードは待機中だけです。ミッションの選択は飛行中でもできます。「実行」は機体に入っているミッションを開始または再開するだけで、その前にアップロードしません。
- 一時停止は、速度を 0 にして、機首も高度も変えずにその場でホバリングします。実行で再開するとミッションを続けます。最後のウェイポイントからホームへ戻っている途中でも同じです。
- ミッションが終わってモーターが止まると、フライトモードが AUTO のままでも待機中に戻します。

## バーチャルコントローラー

「バーチャルコントローラー」タブで機体を選び、「介入」を押すと、自律飛行中か一時停止中の機体をキーボードで操作できます。地上からは介入できません。

- `W` / `S` で上昇・下降、`A` / `D` で左旋回・右旋回します。
- 矢印キーで、機首を基準に前後左右へ移動します。
- キーを離すと止まります。対地高度 2 m 以下では下降しません。
- 「終了してAUTOに戻す」を押すと、介入時に向かっていたウェイポイントからミッションを続けます。
- 通信が切れたり画面を離れたりすると、機体はその場でホバリングします。画面に戻れば操作を続けられます。
