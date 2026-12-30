import { companionBase, companionPost, formatCommandError } from "./companion.js";
import { createMap } from "./map.js";

const SEND_MS = 100;
const RETRY_MS = 1500;
const STORE_KEY = "gcs.controlVehicle";

const LOG_LIMIT = 30;
const DEFAULT_LIMITS = { speed_mps: 5, climb_mps: 2, yaw_dps: 45, min_alt_m: 2, start_alt_m: 1, input_timeout_sec: 0.5 };

// forward は前、right は右、up は上、yaw は右旋回が正。
const KEYS = {
  KeyW: { axis: "up", sign: 1, cap: "W", label: "上昇", group: "left", slot: "top" },
  KeyS: { axis: "up", sign: -1, cap: "S", label: "下降", group: "left", slot: "bottom" },
  KeyA: { axis: "yaw", sign: -1, cap: "A", label: "左旋回", group: "left", slot: "left" },
  KeyD: { axis: "yaw", sign: 1, cap: "D", label: "右旋回", group: "left", slot: "right" },
  ArrowUp: { axis: "forward", sign: 1, cap: "↑", label: "前進", group: "right", slot: "top" },
  ArrowDown: { axis: "forward", sign: -1, cap: "↓", label: "後退", group: "right", slot: "bottom" },
  ArrowLeft: { axis: "right", sign: -1, cap: "←", label: "左移動", group: "right", slot: "left" },
  ArrowRight: { axis: "right", sign: 1, cap: "→", label: "右移動", group: "right", slot: "right" },
};
const AXIS_LIMIT = { forward: ["speed_mps", "m/s"], right: ["speed_mps", "m/s"], up: ["climb_mps", "m/s"], yaw: ["yaw_dps", "°/s"] };

function amount(value, unit) {
  const shown = Number(value.toFixed(1));
  return unit.startsWith("°") ? `${shown}${unit}` : `${shown} ${unit}`;
}

// companion/vehicle.py の control_velocity と同じ計算で、送っている指示を言葉にする。
function describeStick(stick, limits, altitude) {
  const length = Math.max(1, Math.hypot(stick.forward, stick.right));
  return Object.values(KEYS)
    .filter((key) => stick[key.axis] * key.sign > 0)
    .map((key) => {
      const [name, unit] = AXIS_LIMIT[key.axis];
      let value = limits[name];
      if (key.axis === "forward" || key.axis === "right") value /= length;
      if (key.axis === "up" && key.sign < 0) {
        const margin = typeof altitude === "number" ? altitude - limits.min_alt_m : 0;
        if (margin <= 0) return { label: key.label, value: "下限のため停止" };
        value = Math.min(value, Math.max(0.2, margin * 0.5));
      }
      return { label: key.label, value: amount(value, unit) };
    });
}

const STATUS = {
  offline: ["オフライン", "機体に接続していません", ""],
  idle: ["待機中", "自律飛行中か一時停止中に介入できます", ""],
  running: ["自律飛行中", "介入すると、その場でホバリングして操作を受け付けます", "status-running"],
  paused: ["一時停止中", "介入すると、キーボードで操作できます", ""],
  rth: ["RTH中", "ホームへ戻っています", "status-rth"],
  land: ["緊急着陸中", "その場で着陸しています", "status-rth"],
};

function stickUrl(base) {
  const url = new URL(`${companionBase(base)}/control`);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.href;
}

function isTyping(target) {
  return target instanceof HTMLElement && (target.isContentEditable || target.matches("input, select, textarea"));
}

function fixed(value, digits, unit) {
  if (typeof value !== "number") return "—";
  const shown = value.toFixed(digits);
  return `${Number(shown) === 0 ? (0).toFixed(digits) : shown} ${unit}`;
}

/**
 * host: {
 *   vehicles(): [{ id, name }],
 *   read(id): { url, limits, online, activity, tel, progress, home, mission, targetIndex, canStart, canRth, canLand, busy, error },
 *   rth(id), land(id), changed(id, phase)
 * }
 */
export function createController(root, host) {
  const find = (selector) => root.querySelector(selector);
  const select = find("#control-vehicle");
  const status = find("#control-status");
  const hint = find("#control-hint");
  const message = find("#control-message");
  const sticks = find("#control-sticks");
  const startButton = find("#control-start");
  const stopButton = find("#control-stop");
  const rthButton = find("#control-rth");
  const landButton = find("#control-land");
  const leftKnob = find('[data-stick="left"]');
  const rightKnob = find('[data-stick="right"]');
  const live = find("#control-live");
  const liveDetail = find("#control-live-detail");
  const logList = find("#control-log");
  const guideKeys = find("#control-guide-keys");
  const map = createMap(find("#control-map"));
  let limits = DEFAULT_LIMITS;
  let altitude = null;
  let guideKey = "";
  let logged = "";

  for (const [code, key] of Object.entries(KEYS)) {
    const cell = document.createElement("div");
    cell.className = `stick-key slot-${key.slot}`;
    cell.dataset.key = code;
    const cap = document.createElement("kbd");
    cap.textContent = key.cap;
    const label = document.createElement("span");
    label.textContent = key.label;
    cell.append(cap, label);
    find(`[data-group="${key.group}"] .stick-cross`).append(cell);
  }

  const pressed = new Set();
  let visible = false;
  let vehicleId = sessionStorage.getItem(STORE_KEY) || "";
  let busy = false;
  let note = "";
  let noteOk = false;
  let socket = null;
  let link = "closed"; // closed | connecting | ready | refused | lost
  let refusal = "";
  let retryAt = 0;
  let sendTimer = 0;
  let routeKey = "";
  let fitted = false;
  let followActive = true;

  function axes() {
    const out = { forward: 0, right: 0, up: 0, yaw: 0 };
    for (const code of pressed) {
      out[KEYS[code].axis] += KEYS[code].sign;
    }
    return out;
  }

  function addLog(input, result, failed = false) {
    logList.querySelector(".control-log-empty")?.remove();
    const item = document.createElement("li");
    if (failed) item.className = "failed";
    const time = document.createElement("time");
    time.textContent = new Date().toLocaleTimeString("ja-JP", { hour12: false });
    const source = document.createElement("span");
    source.className = "control-log-input";
    source.textContent = input;
    const outcome = document.createElement("span");
    outcome.textContent = result;
    item.append(time, source, outcome);
    logList.prepend(item);
    while (logList.children.length > LOG_LIMIT) logList.lastElementChild.remove();
  }

  function clearLog() {
    logged = "";
    const item = document.createElement("li");
    item.className = "control-log-empty";
    item.textContent = "まだ入力はありません";
    logList.replaceChildren(item);
  }

  function logStick(reason = "") {
    const caps = Object.keys(KEYS)
      .filter((code) => pressed.has(code))
      .map((code) => KEYS[code].cap)
      .join(" + ");
    if (caps === logged) return;
    logged = caps;
    if (!caps) {
      addLog(reason || "キーを離す", "停止（ホバリング）");
      return;
    }
    const commands = describeStick(axes(), limits, altitude);
    addLog(caps, commands.length ? commands.map((c) => `${c.label} ${c.value}`).join(" + ") : "打ち消しで停止");
  }

  function paintGuide() {
    const key = JSON.stringify(limits);
    if (key === guideKey) return;
    guideKey = key;
    guideKeys.replaceChildren(
      ...Object.entries(KEYS).map(([code, entry]) => {
        const [name, unit] = AXIS_LIMIT[entry.axis];
        const row = document.createElement("tr");
        row.dataset.key = code;
        const cap = document.createElement("kbd");
        cap.textContent = entry.cap;
        row.insertCell().append(cap);
        row.insertCell().textContent = entry.label;
        row.insertCell().textContent = amount(limits[name], unit);
        return row;
      }),
    );
    for (const node of root.querySelectorAll("[data-limit]")) node.textContent = String(limits[node.dataset.limit]);
  }

  function send() {
    if (link === "ready" && socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(axes()));
  }

  function paintSticks() {
    const stick = axes();
    const { forward, right, up, yaw } = stick;
    const place = (knob, x, y) => {
      knob.style.transform = `translate(calc(-50% + ${x * 18}px), calc(-50% + ${-y * 18}px))`;
    };
    place(leftKnob, yaw, up);
    place(rightKnob, right, forward);
    for (const key of root.querySelectorAll("[data-key]")) key.classList.toggle("on", pressed.has(key.dataset.key));
    sticks.classList.toggle("is-live", link === "ready");
    let title = "受け付けていません";
    let detail = "介入するとキー入力を受け付けます";
    if (link === "ready") {
      const commands = describeStick(stick, limits, altitude);
      title = commands.length ? commands.map((c) => c.label).join(" + ") : "停止（ホバリング）";
      if (commands.length === 1) detail = commands[0].value;
      else if (commands.length) detail = commands.map((c) => `${c.label} ${c.value}`).join(" / ");
      else detail = pressed.size ? "反対方向のキーが打ち消し合っています" : "キーを押している間だけ動きます";
    } else if (link !== "closed") {
      detail = "操作の接続がありません";
    }
    setText(live, title);
    setText(liveDetail, detail);
    live.parentElement.classList.toggle("is-moving", link === "ready" && pressed.size > 0);
  }

  function release(reason = "入力解除") {
    if (pressed.size === 0) return;
    pressed.clear();
    send();
    logStick(reason);
    paintSticks();
  }

  function disconnect(next = "closed") {
    pressed.clear();
    logStick("接続終了");
    send();
    window.clearInterval(sendTimer);
    sendTimer = 0;
    const old = socket;
    socket = null;
    link = next;
    if (old) {
      old.onmessage = old.onclose = old.onerror = null;
      old.close();
    }
    paintSticks();
  }

  function connect(base) {
    let ws;
    try {
      ws = new WebSocket(stickUrl(base));
    } catch {
      link = "lost";
      retryAt = Date.now() + RETRY_MS;
      return;
    }
    socket = ws;
    if (link === "closed") link = "connecting";
    ws.onmessage = (event) => {
      let body;
      try {
        body = JSON.parse(event.data);
      } catch {
        return;
      }
      if (body.type === "ready") {
        link = "ready";
        refusal = "";
        pressed.clear();
        send();
        sendTimer = window.setInterval(send, SEND_MS);
        paintSticks();
      } else if (body.type === "refused") {
        refusal = body.error || "";
        retryAt = Date.now() + RETRY_MS;
        disconnect("refused");
      } else if (body.type === "ended") {
        retryAt = Date.now() + RETRY_MS;
        disconnect();
      }
      paint();
    };
    ws.onclose = () => {
      retryAt = Date.now() + RETRY_MS;
      disconnect("lost");
      paint();
    };
  }

  function syncLink(state) {
    if (!visible || state?.activity !== "manual") {
      if (socket || link !== "closed") disconnect();
      retryAt = 0;
      return;
    }
    if (!state.online) {
      if (link !== "lost") disconnect("lost");
      return;
    }
    if (!socket && Date.now() >= retryAt) connect(state.url);
  }

  function statusOf(state) {
    if (!state) return ["—", "機体を選んでください", ""];
    if (state.activity !== "manual") return STATUS[state.online ? state.activity : "offline"] || STATUS.idle;
    if (link === "ready") return ["介入中", "キーを押している間だけ動きます。離すとその場で止まります", "status-uploaded"];
    if (link === "refused") return ["操作できません", refusal || "操作を受け付けられませんでした", "status-rth"];
    if (link === "lost") return ["通信切断", "機体はその場でホバリングします。再接続を待っています", "status-rth"];
    return ["接続中", "操作の接続を準備しています", ""];
  }

  function setText(node, value) {
    if (node.textContent !== value) node.textContent = value;
  }

  function paint() {
    if (!visible) return;
    let state = vehicleId ? host.read(vehicleId) : null;
    // 再読み込み直後はテレメトリが遅れて届くので、介入中の機体が見つかった時点で選ぶ。
    if (followActive && !busy) {
      const active = state?.activity === "manual" ? null : findActive();
      if (active) {
        choose(active.id);
        select.value = vehicleId;
        state = host.read(vehicleId);
      }
      if (state?.activity === "manual") followActive = false;
    }
    limits = { ...DEFAULT_LIMITS, ...(state?.limits || {}) };
    altitude = state?.tel?.alt ?? null;
    paintGuide();
    syncLink(state);
    paintSticks();
    const manual = state?.activity === "manual";
    const [label, help, tone] = statusOf(state);
    setText(status, label);
    status.className = `status ${tone}`.trim();
    setText(hint, help);
    const locked = busy || Boolean(state?.busy);
    select.disabled = manual || locked;
    startButton.disabled = locked || !state?.canStart;
    stopButton.disabled = locked || !manual || !state.online;
    rthButton.disabled = locked || !state?.canRth;
    landButton.disabled = locked || !state?.canLand;
    const error = state?.error || "";
    setText(message, error || note);
    message.classList.toggle("ok", !error && noteOk);

    const tel = state?.online ? state.tel : {};
    const values = {
      mode: tel.mode || "—",
      progress: state?.online ? state.progress : "—",
      alt: fixed(tel.alt, 1, "m"),
      speed: fixed(tel.speed, 1, "m/s"),
      heading: fixed(tel.heading, 0, "°"),
      battery: fixed(tel.battery, 0, "%"),
    };
    for (const node of root.querySelectorAll("[data-control]")) setText(node, values[node.dataset.control]);
    paintMap(state);
  }

  function paintMap(state) {
    const mission = state?.mission;
    const points = mission?.waypoints ?? [];
    const key = `${vehicleId}|${mission?.id || ""}|${points.length}`;
    if (key !== routeKey) {
      routeKey = key;
      fitted = false;
      map.setRoute(points, { fit: false });
    }
    const tel = state?.online ? state.tel : null;
    const craft = tel && tel.lat !== null && tel.lon !== null ? { lat: tel.lat, lon: tel.lon, heading: tel.heading } : null;
    const home = state?.online ? state.home : null;
    map.setHome(home);
    map.setCraft(craft);
    map.setSelected(state?.targetIndex ?? -1);
    if (fitted || !craft) return;
    if (map.fitView([craft, ...(home ? [home] : []), ...points])) fitted = true;
  }

  function choose(id) {
    if (id === vehicleId) return;
    disconnect();
    clearLog();
    vehicleId = id;
    note = "";
    sessionStorage.setItem(STORE_KEY, id);
  }

  function findActive() {
    return host.vehicles().find((vehicle) => host.read(vehicle.id)?.activity === "manual");
  }

  function fillSelect() {
    const vehicles = host.vehicles();
    if (!vehicles.some((vehicle) => vehicle.id === vehicleId)) choose(vehicles[0]?.id || "");
    followActive = true;
    select.replaceChildren(
      ...(vehicles.length
        ? vehicles.map((vehicle) => new Option(vehicle.name, vehicle.id))
        : [new Option("機体がありません", "")]),
    );
    select.value = vehicleId;
  }

  async function command(path, phase, done, input, result) {
    const id = vehicleId;
    const state = host.read(id);
    if (!state || busy) return;
    busy = true;
    note = "";
    noteOk = false;
    host.changed(id, null);
    release();
    paint();
    try {
      await companionPost(state.url, path, {});
      host.changed(id, phase);
      addLog(input, result);
      note = done;
      noteOk = true;
      window.setTimeout(() => {
        if (noteOk && note === done) note = "";
      }, 4000);
    } catch (error) {
      note = formatCommandError(error);
      addLog(input, `失敗: ${note}`, true);
    } finally {
      busy = false;
      paint();
    }
  }

  function onClick(button, action) {
    button.addEventListener("click", async () => {
      button.blur();
      await action();
      paint();
    });
  }

  async function emergency(action, input, result, phase) {
    const id = vehicleId;
    note = "";
    release();
    const outcome = await host[action](id);
    if (outcome === phase) addLog(input, result);
    else if (outcome) addLog(input, `失敗: ${outcome}`, true);
  }

  onClick(startButton, () =>
    command("/commands/control/start", "manual", "介入しました", "介入", "GUIDED に切り替えてホバリング"),
  );
  onClick(stopButton, () =>
    command("/commands/control/stop", "running", "AUTOに戻しました", "終了", "AUTO に戻してミッション再開"),
  );
  onClick(rthButton, () => emergency("rth", "RTH", "RTL に切り替えて帰還", "rth"));
  onClick(landButton, () => emergency("land", "緊急着陸", "LAND に切り替えて着陸", "land"));
  select.addEventListener("change", () => {
    followActive = false;
    choose(select.value);
    select.blur();
    paint();
  });

  window.addEventListener("keydown", (event) => {
    if (!visible || link !== "ready") return;
    if (event.ctrlKey || event.altKey || event.metaKey) {
      release("修飾キー");
      return;
    }
    if (!Object.hasOwn(KEYS, event.code) || isTyping(event.target)) return;
    event.preventDefault();
    // 操作を始める前から押し続けているキーでは動かさない。
    if (event.repeat || pressed.has(event.code)) return;
    pressed.add(event.code);
    send();
    logStick();
    paintSticks();
  });
  window.addEventListener("keyup", (event) => {
    if (!pressed.delete(event.code)) return;
    event.preventDefault();
    send();
    logStick();
    paintSticks();
  });
  window.addEventListener("blur", () => release("フォーカス外れ"));
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) release("画面が非表示");
  });
  window.addEventListener("pagehide", () => disconnect());

  clearLog();
  paintGuide();
  paintSticks();
  return {
    show() {
      visible = true;
      fitted = false;
      routeKey = "";
      fillSelect();
      paint();
      requestAnimationFrame(() => {
        map.redraw({ fit: false });
        paint();
      });
    },
    hide() {
      if (!visible) return;
      visible = false;
      note = "";
      disconnect();
    },
    paint,
  };
}
