# Companion

機体側の Python です。MAVLink は mavlink-router の UDP を受け、GCS とは HTTP、MQTT、スティック入力用の WebSocket で話します。

図の通り、SITL とコンパニオンは 1 対 1 です。GCS に登録する Companion URL は固定です。機体 1 は `http://127.0.0.1:8080`、機体 2 は `http://127.0.0.1:8081`、以降は 1 つずつ増えます。

```bash
bash sitl/start.sh 1          # 検証。引数は台数
bash sitl/start.sh 3
bash companion/start.sh       # sitl/run/fleet.json の台数だけ起動
bash companion/start.sh --one # 実機の 1 台。ポートは環境変数
```

Windows では `sitl/start.ps1 -Count 2`、コンパニオンは `companion/start.ps1`。実機だけなら `companion/start.ps1 -One`。

`sitl/start.sh` は起動ログと `sitl/run/fleet.json` に Companion の URL を出します。GCS の機体へ登録するのはその URL です。MQTT の待受は `ws://同じホスト:9001/mqtt` で、トピックは `GET /health` の `telemetry_topic` と `heartbeat_topic` です。

MQTT の待受はコンパニオン自身ではなくブローカーです。検証用の設定は `sitl/mosquitto.conf`（TCP 1883、ブラウザ向け WebSocket 9001）。1 台起動で fleet が無いときの初期値は `MAVLINK_URL=udp:127.0.0.1:14551` と HTTP `8080` で、環境変数で変えます。

## MQTT

アプリ心拍は 1 秒、テレメトリは 5 Hz。心拍トピックだけ retain します。GCS は心拍の `ts` が 3 秒より古い、または届かないとき未接続にします。

テレメトリの機体側フィールドは `lat` `lon` `alt` `relative_alt` `speed` `heading` `battery` `satellites` `mode` `armed` `mission_seq` `mission_count` `connected` `home_lat` `home_lon` `home_alt` です。`alt` と `home_alt` は AMSL（m）、`relative_alt` は対地高度（m）です。画面の高度には `relative_alt` を使います。速度は m/s、バッテリーは残量 % です。ホームは機体が決めるまで `null` で、決まったあとは 5 Hz のテレメトリに最新値を載せます。

`mission_seq` は機首・ジンバル・カメラのコマンドも含む MAVLink の項目番号です。進捗には `mission_phase`（`takeoff` `waypoint` `return`）、`waypoint_number`（向かっているウェイポイントの 1 始まりの番号。離陸中は 0、帰還中は総数）、`waypoint_count` を使います。機体上のミッションが分からないときは `mission_phase` と `waypoint_number` が `null`、`waypoint_count` が 0 です。

`control_active` はバーチャルコントローラーで介入中か、`control_connected` はスティック入力の WebSocket がつながっているかを表します。

これはプロセス生存の心拍です。フライトコントローラとの MAVLink HEARTBEAT は別で、ルーター経由の UDP 上に残します。

## HTTP

ブラウザの GCS（`http://127.0.0.1:5173`）から叩けるよう、応答に CORS を付けています。

ミッションファイルは JSON です。

```json
{
  "id": "verify-square",
  "name": "検証スクエア",
  "flight": { "headingMode": "course", "heading": 0 },
  "waypoints": [
    {
      "lat": 35.905181,
      "lon": 140.455399,
      "alt": 30,
      "hold_sec": 0,
      "heading": null,
      "gimbal": 0,
      "camera": { "action": "none", "interval": "distance", "intervalValue": 10 }
    }
  ]
}
```

`headingMode` は `course`（進行方向）か `fixed`（`heading` の方位を維持）です。ウェイポイントの `heading` があると、そちらを優先します。`gimbal` はピッチ（度、-90 から 30）。`camera.action` は `none` `photo` `interval-start` `interval-stop` `video-start` `video-stop` です。`interval` は `distance`（m）か `time`（秒）です。

`QGC WPL 110` も保存できます。JSON の場合、機体へ送るときに先頭へホームと TAKEOFF を足し、各ウェイポイントの前に機首・ジンバル・カメラのコマンドを置き、最後は RTL です。ウェイポイントの高度は相対高度です。

GCS がメモリ上のミッションを持っているときの手順:

1. `POST /missions/file` に JSON を置く（保存）
2. `POST /missions/upload` で保存済みファイルを機体へ送る。GCS のアップロードボタンは待機中だけ有効です
3. `POST /commands/mission/start` でアームして AUTO とミッション開始。GCS の「実行」はこの開始だけを送り、直前にアップロードしません。一時停止中の「実行」は resume です
4. 一時停止は `POST /commands/mission/pause`。GUIDED にして速度を 0 にし、押した瞬間の機首を維持します。高度は指定しないので、最後のウェイポイントからホームへ戻る途中でもその場で降りません。再開は `POST /commands/mission/resume` で AUTO に戻し、ミッションを続けます
5. 帰還は `POST /commands/rth`（RTL）。ミッション完了か RTL でホームに着陸してディスアームしたあとは、GUIDED にして待機します。空中でミッションが終わった場合は、その前に RTL で戻します。最後のウェイポイントからの帰還はミッション項目で、フライトモードは AUTO のままです
6. 緊急着陸は `POST /commands/land`。現在位置で LAND し、ホームには戻りません。ディスアームしたあとは GUIDED で待機します。

保存先を先に知るときは `GET /missions/location`。`upload_url` が書き込み先、`download_url` が保存済みファイルです。ファイル本体の取得は `GET /missions/file`。

GCS 側が URL を配るときは `POST /missions/fetch`。

```json
{ "location_url": "http://127.0.0.1:5173/api/missions/verify-square/location" }
```

`location_url` の JSON は `{ "url": "https://.../file", "sha256": "任意" }` です。`url` を直接渡すと、保存先の問い合わせを省いてその URL を GET します。`upload: true` を付けると保存のあと機体へ送ります。

その他:

| メソッド | パス | 役割 |
|---|---|---|
| GET | `/health` | リンク、トピック、`mqtt_ws_port` |
| GET | `/telemetry` | 最新値。本番の流れは MQTT |
| POST | `/commands/arm` `/commands/disarm` | アーム操作 |
| POST | `/commands/mode` | `{ "mode": "GUIDED" }` など |
| POST | `/commands/mission/pause` | 速度 0 でホバリングし、機首を維持 |
| POST | `/commands/mission/resume` | AUTO に戻してミッションを続ける |
| POST | `/commands/rth` | ホームへ戻って着陸 |
| POST | `/commands/land` | 現在位置で緊急着陸 |
| POST | `/commands/home` | 現在位置をホームにする |

機体リンクが無いコマンドは 409、ミッション拒否は 502 です。

## 遠隔操作

1. `POST /commands/control/start` で介入します。対地高度 1 m を超えて飛行中で、AUTO か一時停止中のときだけ受け付け、GUIDED にしてホバリングします。
2. 同じポートの WebSocket `/control` へ `{ "forward": 1, "right": 0, "up": 0, "yaw": 0 }` を 10 Hz で送ります。各値は -1 から 1 で、機首基準の前、右、上、右旋回が正です。接続できるのは 1 つだけで、最初に `{"type":"ready"}` か `{"type":"refused","error":"..."}` を返します。
3. `POST /commands/control/stop` で速度を 0 にして AUTO に戻します。戻せなかったときは介入を続けます。

入力が 0.5 秒途絶えるか WebSocket が切れると、速度 0 でホバリングします。3 秒入力が無い接続は閉じます。介入中に RTH、緊急着陸、外部からのモード変更、ディスアームがあると介入を終えます。介入中のミッション開始・一時停止・再開・アップロード・ホーム設定は受け付けません。

上限は環境変数 `CONTROL_SPEED_MPS`（水平、既定 5）、`CONTROL_CLIMB_MPS`（上下、既定 2）、`CONTROL_YAW_DPS`（旋回 °/s、既定 45）で変えます。対地高度 2 m 以下では下降しません。設定中の値は `GET /health` の `control` で読めます。

## 接続

`GET /health` の `telemetry_topic` と `heartbeat_topic`、`mqtt_ws_port` を使い、WebSocket URL は Companion URL のホストにポート `mqtt_ws_port` を付けます。例: Companion が `http://127.0.0.1:8080` なら `ws://127.0.0.1:9001`。
