import { openMqtt } from "./mqtt-ws.js";

const FRESH_SEC = 3;
const watchers = new Map();

export function syncVehicles(vehicles) {
  const wanted = new Map();
  for (const vehicle of vehicles) {
    const url = (vehicle.companionUrl || "").trim();
    if (url) wanted.set(vehicle.id, url);
  }
  for (const [id, watcher] of watchers) {
    if (wanted.get(id) !== watcher.url) stopWatcher(id);
  }
  for (const [id, url] of wanted) {
    if (!watchers.has(id)) startWatcher(id, url);
  }
}

export function linkLabel(vehicleId) {
  const watcher = watchers.get(vehicleId);
  if (!watcher || typeof watcher.heartbeatTs !== "number") return "未接続";
  if (Date.now() / 1000 - watcher.heartbeatTs > FRESH_SEC) return "未接続";
  return "接続中";
}

export function telemetryOf(vehicleId) {
  return watchers.get(vehicleId)?.telemetry ?? null;
}

export function missionInfo(vehicleId) {
  return watchers.get(vehicleId)?.mission ?? null;
}

export function controlLimits(vehicleId) {
  return watchers.get(vehicleId)?.control ?? null;
}

function startWatcher(id, url) {
  const watcher = {
    url,
    stopped: false,
    heartbeatTs: null,
    telemetry: null,
    mission: null,
    control: null,
    topicsKey: "",
    socket: null,
    timer: 0,
  };
  watchers.set(id, watcher);

  const refresh = async () => {
    if (watcher.stopped) return;
    try {
      const healthUrl = new URL("/health", url.endsWith("/") ? url : `${url}/`);
      const response = await fetch(healthUrl);
      if (!response.ok) throw new Error("health");
      const info = await response.json();
      const port = Number(info.mqtt_ws_port);
      const telemetryTopic = String(info.telemetry_topic || "");
      const heartbeatTopic = String(info.heartbeat_topic || "");
      if (!Number.isInteger(port) || port <= 0 || !telemetryTopic || !heartbeatTopic) {
        throw new Error("health fields");
      }
      watcher.control = info.control && typeof info.control === "object" ? info.control : null;
      const mission = info.mission;
      watcher.mission =
        mission && typeof mission === "object"
          ? {
              stored: Boolean(mission.stored),
              name: typeof mission.name === "string" ? mission.name : "",
            }
          : { stored: false, name: "" };
      const base = new URL(url);
      const scheme = base.protocol === "https:" ? "wss:" : "ws:";
      const wsUrl = `${scheme}//${base.hostname}:${port}/mqtt`;
      const key = `${wsUrl}|${telemetryTopic}|${heartbeatTopic}`;
      if (key === watcher.topicsKey && watcher.socket) return;
      watcher.socket?.close();
      watcher.topicsKey = key;
      let socket;
      socket = openMqtt(
        wsUrl,
        [telemetryTopic, heartbeatTopic],
        (topic, text) => {
          if (watcher.stopped) return;
          let message;
          try {
            message = JSON.parse(text);
          } catch {
            return;
          }
          if (topic === heartbeatTopic && typeof message.ts === "number") watcher.heartbeatTs = message.ts;
          if (topic === telemetryTopic) watcher.telemetry = message;
        },
        () => {
          if (watcher.socket === socket) {
            watcher.socket = null;
            watcher.topicsKey = "";
          }
        },
      );
      watcher.socket = socket;
    } catch {
      watcher.heartbeatTs = null;
      watcher.mission = null;
      watcher.socket?.close();
      watcher.socket = null;
      watcher.topicsKey = "";
    }
  };

  void refresh();
  watcher.timer = window.setInterval(() => {
    void refresh();
  }, 5000);
}

function stopWatcher(id) {
  const watcher = watchers.get(id);
  if (!watcher) return;
  watcher.stopped = true;
  window.clearInterval(watcher.timer);
  watcher.socket?.close();
  watchers.delete(id);
}
