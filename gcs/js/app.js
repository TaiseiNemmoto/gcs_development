import { companionPost, formatCommandError } from "./companion.js";
import { createController } from "./controller.js";
import { measurePath, pointAt } from "./geo.js";
import { convexHull, surveyGrid } from "./survey.js";
import { controlLimits, linkLabel, missionInfo, syncVehicles, telemetryOf } from "./links.js";
import { createMap } from "./map.js";
import { deleteMission, findMission, getMissions, loadMissions, saveMission } from "./missions.js";
import { addVehicle, deleteVehicle, getVehicle, getVehicles, loadVehicles, updateVehicle } from "./store.js";

const SPEED_MPS = 8;
const TICK_MS = 100;
const MODELS = ["ArduCopter", "ArduPlane", "ArduRover", "その他"];
const PHASE_LABEL = {
  idle: "待機",
  uploading: "アップロード中",
  uploaded: "アップロード完了",
  running: "実行中",
  paused: "一時停止",
  rth: "RTH",
  done: "完了",
};

const viewVehicles = document.querySelector("#view-vehicles");
const viewMission = document.querySelector("#view-mission");
const viewFleet = document.querySelector("#view-fleet");
const fleetList = document.querySelector("#fleet-list");
const fleetMap = createMap(document.querySelector("#fleet-map"), { locateLabel: "全体表示" });
const FLEET_COLORS = ["#1f4e79", "#c4471a", "#1d6b45", "#7a3e9d", "#0e7490", "#a16207", "#be185d", "#3f6212"];
let fleetFitted = false;
let fleetFitCount = 0;
const vehicleSelect = document.querySelector("#vehicle-select");
const missionSelect = document.querySelector("#mission-select");
const missionNameInput = document.querySelector("#mission-name");
const waypointList = document.querySelector("#waypoint-list");
const vehicleHint = document.querySelector("#vehicle-hint");
const map = createMap(document.querySelector("#map"));
let detailMap = null;
let detailShownMission = "";
let detailCenterOnCraft = false;
let editingMissionId = "";
let missionHomeCentered = "";
let draftPoints = [];
let draftFlight = defaultFlight();
let planMode = "waypoint";
let areaPolygon = [];
let areaOverlap = 70;
let areaHfov = 70;
let areaVfov = 50;
let areaEdge = "ortho";
let selectedWp = -1;
let wpView = "list";
let missionTab = "flight";
const flights = new Map();
let shownDetailId = "";
let vehicleSort = "";
let vehicleSortDir = "asc";
const vehicleNameCollator = new Intl.Collator("ja");
let fileOrigin = "";

vehicleSelect.addEventListener("change", () => {
  sessionStorage.setItem("gcs.selectedVehicle", vehicleSelect.value);
  missionHomeCentered = "";
  paintVehicleHint();
  focusMissionHome();
  if (planMode === "area") rebuildArea();
});
missionSelect.addEventListener("change", () => {
  const mission = findMission(missionSelect.value);
  editingMissionId = mission?.id || "";
  if (mission) {
    missionNameInput.value = mission.name;
    loadDraft(mission);
  }
  paintMission();
});
missionNameInput.addEventListener("input", () => {
  const mission = findMission(editingMissionId);
  if (!mission || missionNameInput.value !== mission.name) {
    editingMissionId = "";
    missionSelect.value = "";
  }
  paintMissionMode();
});
document.querySelector("#mission-save").addEventListener("click", () => {
  void saveCurrentMission();
});
document.querySelector("#tab-flight").addEventListener("click", () => showMissionTab("flight"));
document.querySelector("#tab-wp").addEventListener("click", () => showMissionTab("wp"));
document.querySelectorAll(".help").forEach((help) => {
  const note = help.querySelector(".help-note");
  if (!note) return;
  let hideTimer = 0;
  const place = () => {
    const mark = help.getBoundingClientRect();
    note.style.left = `${mark.left}px`;
    note.style.top = `${mark.bottom + 4}px`;
    if (!note.matches(":popover-open")) note.showPopover();
    const box = note.getBoundingClientRect();
    const margin = 8;
    let left = mark.left;
    let top = mark.bottom + 4;
    if (left + box.width > window.innerWidth - margin) left = window.innerWidth - margin - box.width;
    if (left < margin) left = margin;
    if (top + box.height > window.innerHeight - margin) top = mark.top - 4 - box.height;
    if (top < margin) top = margin;
    note.style.left = `${Math.round(left)}px`;
    note.style.top = `${Math.round(top)}px`;
  };
  const hide = () => {
    hideTimer = 0;
    if (note.matches(":popover-open")) note.hidePopover();
  };
  const scheduleHide = () => {
    window.clearTimeout(hideTimer);
    hideTimer = window.setTimeout(hide, 120);
  };
  const show = () => {
    window.clearTimeout(hideTimer);
    place();
  };
  help.addEventListener("mouseenter", show);
  help.addEventListener("mouseleave", scheduleHide);
  help.addEventListener("focus", show);
  help.addEventListener("blur", scheduleHide);
  note.addEventListener("mouseenter", () => window.clearTimeout(hideTimer));
  note.addEventListener("mouseleave", scheduleHide);
});
document.querySelector("#flight-alt").addEventListener("input", () => {
  const value = Number(document.querySelector("#flight-alt").value);
  if (value > 0) {
    draftFlight.altitude = value;
    if (planMode === "area") rebuildArea();
  }
});
document.querySelector("#flight-speed").addEventListener("input", () => {
  const value = Number(document.querySelector("#flight-speed").value);
  if (value > 0) {
    draftFlight.speed = value;
    paintFlightStats();
  }
});
document.querySelector("#flight-rth-alt").addEventListener("input", () => {
  const value = Number(document.querySelector("#flight-rth-alt").value);
  if (value > 0) draftFlight.rthAltitude = value;
});
document.querySelector("#flight-rth-speed").addEventListener("input", () => {
  const value = Number(document.querySelector("#flight-rth-speed").value);
  if (value > 0) draftFlight.rthSpeed = value;
});
document.querySelectorAll('input[name="plan-mode"]').forEach((input) => {
  input.addEventListener("change", () => {
    if (!input.checked) return;
    planMode = input.value === "area" ? "area" : "waypoint";
    syncPlanForm();
    if (planMode === "area") rebuildArea();
    else paintMission();
  });
});
document.querySelector("#area-overlap").addEventListener("input", () => {
  const value = Number(document.querySelector("#area-overlap").value);
  if (value >= 10 && value <= 90) {
    areaOverlap = value;
    rebuildArea();
  }
});
document.querySelector("#area-hfov").addEventListener("input", () => {
  const value = Number(document.querySelector("#area-hfov").value);
  if (value >= 10 && value <= 140) {
    areaHfov = value;
    rebuildArea();
  }
});
document.querySelector("#area-vfov").addEventListener("input", () => {
  const value = Number(document.querySelector("#area-vfov").value);
  if (value >= 10 && value <= 120) {
    areaVfov = value;
    rebuildArea();
  }
});
document.querySelectorAll('input[name="area-edge"]').forEach((input) => {
  input.addEventListener("change", () => {
    if (!input.checked) return;
    areaEdge = input.value;
    rebuildArea();
  });
});
document.querySelector("#area-undo").addEventListener("click", () => {
  areaPolygon.pop();
  rebuildArea();
});
document.querySelectorAll('input[name="heading-mode"]').forEach((input) => {
  input.addEventListener("change", () => {
    if (!input.checked) return;
    draftFlight.headingMode = input.value;
    document.querySelector("#flight-heading-field").classList.toggle("hidden", input.value !== "fixed");
  });
});
const setFlightHeadingDial = bindCompass(document.querySelector("#flight-compass"), document.querySelector("#flight-heading"), (value) => {
  if (value !== null) draftFlight.heading = value;
}, false);
const setWpHeadingDial = bindCompass(document.querySelector("#wp-compass"), document.querySelector("#wp-heading"), (value) => {
  const point = draftPoints[selectedWp];
  if (point) point.heading = value;
}, true);
document.querySelector("#wp-heading-clear").addEventListener("click", () => {
  if (planMode === "area") return;
  const point = draftPoints[selectedWp];
  if (!point) return;
  point.heading = null;
  setWpHeadingDial(null);
});
document.querySelector("#wp-picker").addEventListener("change", () => {
  const value = document.querySelector("#wp-picker").value;
  if (value === "list") {
    showWpList();
    return;
  }
  openWaypoint(Number(value));
});
waypointList.addEventListener("click", (event) => {
  const button = event.target.closest("[data-index]");
  if (!button) return;
  openWaypoint(Number(button.dataset.index));
});
document.querySelector("#wp-delete").addEventListener("click", () => {
  if (planMode === "area" || selectedWp < 0) return;
  draftPoints.splice(selectedWp, 1);
  selectedWp = Math.min(selectedWp, draftPoints.length - 1);
  wpView = draftPoints.length ? String(selectedWp) : "list";
  paintMission();
});
document.querySelector("#wp-prev").addEventListener("click", () => stepWaypoint(-1));
document.querySelector("#wp-next").addEventListener("click", () => stepWaypoint(1));
document.querySelector("#wp-lat").addEventListener("change", () => {
  updateSelectedPoint("lat", Number(document.querySelector("#wp-lat").value));
});
document.querySelector("#wp-lon").addEventListener("change", () => {
  updateSelectedPoint("lon", Number(document.querySelector("#wp-lon").value));
});
document.querySelector("#wp-alt").addEventListener("input", () => {
  updateSelectedPoint("alt", Number(document.querySelector("#wp-alt").value));
});
document.querySelector("#wp-gimbal").addEventListener("input", () => {
  const value = Number(document.querySelector("#wp-gimbal").value);
  if (value >= -90 && value <= 30) updateSelectedPoint("gimbal", value);
});
document.querySelector("#wp-camera").addEventListener("change", () => {
  if (planMode === "area") return;
  const point = draftPoints[selectedWp];
  if (!point) return;
  point.camera.action = document.querySelector("#wp-camera").value;
  paintIntervalFields(point);
});
document.querySelectorAll('input[name="interval-kind"]').forEach((input) => {
  input.addEventListener("change", () => {
    if (planMode === "area") return;
    const point = draftPoints[selectedWp];
    if (!point || !input.checked) return;
    point.camera.interval = input.value;
    paintIntervalFields(point);
  });
});
document.querySelector("#wp-interval-value").addEventListener("input", () => {
  if (planMode === "area") return;
  const point = draftPoints[selectedWp];
  const value = Number(document.querySelector("#wp-interval-value").value);
  if (point && value > 0) point.camera.intervalValue = value;
});
map.setPlanner({
  onClick(lon, lat) {
    if (viewMission.classList.contains("hidden")) return;
    if (planMode === "area") {
      areaPolygon.push({ lat, lon });
      rebuildArea();
      return;
    }
    const alt = draftPoints.at(-1)?.alt ?? draftFlight.altitude;
    draftPoints.push(makePoint(lat, lon, alt));
    selectedWp = draftPoints.length - 1;
    if (wpView !== "list") wpView = String(selectedWp);
    paintMission();
  },
  onSelect(index) {
    openWaypoint(index);
  },
  onMove(index, lon, lat) {
    if (planMode === "area") return;
    const point = draftPoints[index];
    if (!point) return;
    point.lon = lon;
    point.lat = lat;
    refreshPointRow(index);
    if (index === selectedWp && wpView !== "list") {
      const latInput = document.querySelector("#wp-lat");
      const lonInput = document.querySelector("#wp-lon");
      if (document.activeElement !== latInput) latInput.value = lat.toFixed(6);
      if (document.activeElement !== lonInput) lonInput.value = lon.toFixed(6);
    }
    paintFlightStats();
  },
  onPolygonMove() {
    rebuildArea();
  },
});
const viewController = document.querySelector("#view-controller");
const controller = createController(viewController, {
  vehicles: () =>
    getVehicles()
      .filter(usesCompanion)
      .sort((a, b) => vehicleNameCollator.compare(a.name, b.name)),
  read: controllerState,
  rth: (id) => onRth(getVehicle(id)),
  land: (id) => onLand(getVehicle(id)),
  // rth と land は成功時に "rth" / "land"、失敗時にエラー文、取り消したときは undefined を返す。
  changed(id, phase) {
    const flight = flightOf(id);
    clearCommandMessage(flight);
    if (phase) flight.phase = "running";
  },
});

window.setInterval(() => {
  controller.paint();
  if (shownDetailId) {
    const link = document.querySelector("#link-state");
    const vehicle = getVehicle(shownDetailId);
    if (link && vehicle) link.textContent = vehicleLinkText(vehicle);
  }
  if (!viewMission.classList.contains("hidden")) focusMissionHome();
  if (!viewFleet.classList.contains("hidden")) paintFleet(true);
  refreshVehicleList();
  if (document.querySelector("#detail-screen")) paintDetailLive();
}, 500);

let renderToken = 0;

window.addEventListener("hashchange", () => {
  void render();
});
void render();

async function render() {
  const token = ++renderToken;
  const route = parseRoute(location.hash);
  try {
    await Promise.all([loadVehicles(), loadMissions()]);
  } catch {
    if (token !== renderToken) return;
    showLoadError();
    return;
  }
  if (token !== renderToken) return;
  syncVehicles(getVehicles());
  const onVehicles = route.name === "list" || route.name === "new" || route.name === "edit" || route.name === "detail";
  document.querySelector("#nav-vehicles").classList.toggle("active", onVehicles);
  document.querySelector("#nav-missions").classList.toggle("active", route.name === "missions");
  document.querySelector("#nav-mission").classList.toggle("active", route.name === "mission");
  document.querySelector("#nav-fleet").classList.toggle("active", route.name === "fleet");
  document.querySelector("#nav-controller").classList.toggle("active", route.name === "controller");
  viewVehicles.classList.toggle("hidden", !onVehicles && route.name !== "missions");
  viewMission.classList.toggle("hidden", route.name !== "mission");
  viewFleet.classList.toggle("hidden", route.name !== "fleet");
  viewController.classList.toggle("hidden", route.name !== "controller");
  if (route.name !== "controller") controller.hide();
  if (route.name !== "fleet") {
    fleetFitted = false;
    fleetFitCount = 0;
  }
  if (route.name !== "mission") showWpList();

  if (route.name === "mission") {
    fillVehicleSelect(route.vehicleId, route.missionId);
    paintMission();
    focusMissionHome();
    requestAnimationFrame(() => map.redraw({ fit: false }));
    return;
  }
  if (route.name === "fleet") {
    paintFleet(false);
    requestAnimationFrame(() => paintFleet(true));
    return;
  }
  if (route.name === "controller") {
    controller.show();
    return;
  }
  if (route.name === "missions") paintMissions();
  else if (route.name === "list") paintList();
  else if (route.name === "new") paintForm(null);
  else if (route.name === "edit") paintForm(getVehicle(route.id));
  else paintDetail(getVehicle(route.id));
}

function parseRoute(hash) {
  const raw = hash.replace(/^#/, "") || "/vehicles";
  const [path, query = ""] = raw.split("?");
  const parts = path.split("/").filter(Boolean);
  if (parts[0] === "missions") return { name: "missions" };
  if (parts[0] === "fleet") return { name: "fleet" };
  if (parts[0] === "controller") return { name: "controller" };
  if (parts[0] === "mission") {
    const params = new URLSearchParams(query);
    return { name: "mission", vehicleId: params.get("vehicle"), missionId: params.get("mission") };
  }
  if (parts[0] !== "vehicles") return { name: "list" };
  if (!parts[1]) return { name: "list" };
  if (parts[1] === "new") return { name: "new" };
  if (parts[2] === "edit") return { name: "edit", id: decodeURIComponent(parts[1]) };
  return { name: "detail", id: decodeURIComponent(parts[1]) };
}

function showLoadError() {
  viewVehicles.classList.remove("hidden");
  viewMission.classList.add("hidden");
  viewFleet.classList.add("hidden");
  viewController.classList.add("hidden");
  controller.hide();
  viewVehicles.innerHTML = `
    <main class="page">
      <h1>データを読めません</h1>
      <p class="lede">start.ps1 で GCS を起動してから、このページを開き直してください。</p>
    </main>`;
}

fleetList.addEventListener("click", (event) => {
  if (event.target.closest("a")) return;
  const card = event.target.closest("[data-vehicle]");
  if (!card) return;
  const vehicle = getVehicle(card.dataset.vehicle);
  if (!vehicle) return;
  const tel = shownTelemetry(vehicle, flightOf(vehicle.id));
  const home = homePoint(vehicle);
  const point = tel.lat !== null && tel.lon !== null ? tel : home;
  if (point) fleetMap.centerOn(point);
});

viewVehicles.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-delete-mission]");
  if (!button) return;
  const mission = findMission(button.dataset.deleteMission);
  if (!mission) return;
  if (!window.confirm(`「${mission.name}」を削除しますか？`)) return;
  try {
    await deleteMission(mission.id);
    paintMissions();
  } catch {
    window.alert("ミッションを削除できませんでした");
  }
});

viewVehicles.addEventListener("click", (event) => {
  const button = event.target.closest("[data-sort]");
  if (!button) return;
  const key = button.dataset.sort;
  if (vehicleSort === key) vehicleSortDir = vehicleSortDir === "asc" ? "desc" : "asc";
  else {
    vehicleSort = key;
    vehicleSortDir = "asc";
  }
  paintList();
});

function underControl(vehicle) {
  if (!usesCompanion(vehicle)) return false;
  const raw = telemetryOf(vehicle.id);
  return raw?.control_active === true && raw.armed === true;
}

function controllerState(id) {
  const vehicle = getVehicle(id);
  if (!usesCompanion(vehicle)) return null;
  releaseFinishedFlight(vehicle);
  const flight = flightOf(id);
  const raw = telemetryOf(id);
  const tel = shownTelemetry(vehicle, flight);
  const online = vehicleOnline(vehicle);
  const activity = flightActivity(vehicle, flight, tel);
  const mode = String(raw?.mode || "").toUpperCase().split(".")[0];
  const mission = heldMission(vehicle);
  // companion の _control_start と同じ条件。
  const flying = mode === "AUTO" || mode === "LOITER" || mode === "BRAKE" || (mode === "GUIDED" && raw?.mission_count > 0);
  return {
    url: vehicle.companionUrl,
    limits: controlLimits(id),
    online,
    activity,
    tel,
    progress: missionProgressText(vehicle, flight),
    home: homePoint(vehicle),
    mission,
    targetIndex: highlightIndex(vehicle, flight, mission),
    canStart: online && activity !== "manual" && tel.armed && tel.alt > 1 && flying,
    canRth: online && ["running", "paused", "manual", "land"].includes(activity),
    canLand: online && canEmergencyLand(vehicle, flight, tel),
    busy: flight.busy || flight.uploading,
    error: flight.error,
  };
}

function fleetColor(vehicleId) {
  const ids = getVehicles()
    .map((vehicle) => vehicle.id)
    .sort();
  const index = Math.max(0, ids.indexOf(vehicleId));
  return FLEET_COLORS[index % FLEET_COLORS.length];
}

function heldMission(vehicle) {
  return missionByName(uploadedMissionName(vehicle));
}

function fleetTrack(vehicle) {
  const flight = flightOf(vehicle.id);
  const tel = shownTelemetry(vehicle, flight);
  const mission = heldMission(vehicle);
  return {
    id: vehicle.id,
    name: vehicle.name,
    color: fleetColor(vehicle.id),
    craft: tel.lat !== null && tel.lon !== null ? { lat: tel.lat, lon: tel.lon, heading: tel.heading } : null,
    home: homePoint(vehicle),
    points: mission?.waypoints ?? [],
  };
}

function paintFleetList() {
  const vehicles = [...getVehicles()].sort((a, b) => vehicleNameCollator.compare(a.name, b.name));
  const signature = vehicles.map((vehicle) => vehicle.id).join("|");
  if (fleetList.dataset.ids !== signature) {
    fleetList.dataset.ids = signature;
    fleetList.innerHTML = vehicles.length
      ? vehicles
          .map((vehicle) => {
            const color = fleetColor(vehicle.id);
            return `
              <article class="fleet-card" data-vehicle="${escapeHtml(vehicle.id)}" style="border-left-color:${color}">
                <div class="fleet-card-head">
                  <span class="fleet-swatch" style="background:${color}"></span>
                  <a href="#/vehicles/${encodeURIComponent(vehicle.id)}">${escapeHtml(vehicle.name)}</a>
                  <span class="fleet-link" data-fleet="link"></span>
                </div>
                <p class="fleet-meta" data-fleet="meta"></p>
              </article>`;
          })
          .join("")
      : `<p class="fleet-empty hint">機体はまだありません</p>`;
  }
  for (const card of fleetList.querySelectorAll("[data-vehicle]")) {
    const vehicle = getVehicle(card.dataset.vehicle);
    if (!vehicle) continue;
    const link = card.querySelector("[data-fleet='link']");
    const meta = card.querySelector("[data-fleet='meta']");
    const online = vehicleLinkText(vehicle);
    if (link.textContent !== online) link.textContent = online;
    link.classList.toggle("is-online", online === "オンライン");
    link.classList.toggle("is-offline", online === "オフライン");
    const held = heldMission(vehicle);
    const progress = missionProgressText(vehicle, flightOf(vehicle.id));
    const text = `${vehicleModeText(vehicle)} · ${held ? held.name : "保持なし"}${progress && progress !== "—" ? ` · ${progress}` : ""}`;
    if (meta.textContent !== text) meta.textContent = text;
  }
}

function paintFleet(fit) {
  paintFleetList();
  const tracks = getVehicles().filter(vehicleOnline).map(fleetTrack);
  fleetMap.setFleet(tracks);
  if (!fit) return;
  const coords = tracks.flatMap((track) => [
    ...(track.craft ? [track.craft] : []),
    ...(track.home ? [track.home] : []),
    ...track.points,
  ]);
  if (coords.length === 0 || (fleetFitted && coords.length <= fleetFitCount)) return;
  if (fleetMap.fitView(coords)) {
    fleetFitted = true;
    fleetFitCount = coords.length;
  }
}

function compareVehicles(a, b) {
  const dir = vehicleSortDir === "desc" ? -1 : 1;
  if (vehicleSort === "link") {
    const online = Number(vehicleOnline(b)) - Number(vehicleOnline(a));
    if (online) return online * dir;
  }
  if (vehicleSort === "name" || vehicleSort === "link") return vehicleNameCollator.compare(a.name, b.name) * dir;
  return 0;
}

function sortHeader(key, label) {
  const active = vehicleSort === key;
  const mark = active ? (vehicleSortDir === "desc" ? "▼" : "▲") : "";
  const aria = active ? (vehicleSortDir === "desc" ? "descending" : "ascending") : "none";
  return `<th aria-sort="${aria}"><button type="button" class="sort-header${active ? " current" : ""}" data-sort="${key}">${label}<span class="sort-mark" aria-hidden="true">${mark}</span></button></th>`;
}

function orderedVehicles() {
  const vehicles = getVehicles();
  if (!vehicleSort) return vehicles;
  return [...vehicles].sort(compareVehicles);
}

function paintList() {
  const vehicles = orderedVehicles();
  if (vehicles.length === 0) {
    viewVehicles.innerHTML = `
      <main class="page">
        <div class="page-head">
          <div>
            <h1>機体一覧</h1>
            <p class="lede">登録内容は machine フォルダの JSON に保存します。</p>
          </div>
          <a class="button primary" href="#/vehicles/new">機体を登録</a>
        </div>
        <section class="empty">
          <h2>機体はまだありません</h2>
          <p>名前と Companion の URL を登録すると、ミッション実行画面から選べます。</p>
          <a class="button primary" href="#/vehicles/new">最初の機体を登録</a>
        </section>
      </main>`;
    return;
  }
  const rows = vehicles
    .map((vehicle) => {
      const id = escapeHtml(vehicle.id);
      return `
        <tr>
          <td><a href="#/vehicles/${encodeURIComponent(vehicle.id)}">${escapeHtml(vehicle.name)}</a></td>
          <td class="status-cell" data-vehicle="${id}" data-kind="link">${escapeHtml(vehicleLinkText(vehicle))}</td>
          <td class="status-cell" data-vehicle="${id}" data-kind="mission">${escapeHtml(vehicleMissionText(vehicle))}</td>
          <td class="status-cell" data-vehicle="${id}" data-kind="mode">${escapeHtml(vehicleModeText(vehicle))}</td>
          <td>${escapeHtml(vehicle.model)}</td>
          <td>${escapeHtml(hostOf(vehicle.companionUrl))}</td>
          <td>${escapeHtml(new Date(vehicle.createdAt).toLocaleDateString("ja-JP"))}</td>
        </tr>`;
    })
    .join("");
  viewVehicles.innerHTML = `
    <main class="page">
      <div class="page-head">
        <div>
          <h1>機体一覧</h1>
          <p class="lede">登録内容は machine フォルダの JSON に保存します。</p>
        </div>
        <a class="button primary" href="#/vehicles/new">機体を登録</a>
      </div>
      <table class="vehicle-table" id="vehicle-list">
        <thead><tr>${sortHeader("name", "機体名")}${sortHeader("link", "接続")}<th>ミッション</th><th>フライトモード</th><th>機種</th><th>Companion</th><th>登録日</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </main>`;
  refreshVehicleList();
}

function detailMissionId(vehicleId) {
  const stored = sessionStorage.getItem(`gcs.detailMission.${vehicleId}`) || "";
  if (getMissions().some((mission) => mission.id === stored)) return stored;
  return "";
}

function detailMission() {
  return findMission(detailMissionId(shownDetailId));
}

function missionByName(name) {
  if (!name || name === "なし") return undefined;
  return getMissions().find((mission) => mission.name === name);
}

function uploadedMissionName(vehicle) {
  const flight = flightOf(vehicle.id);
  const stored = missionInfo(vehicle.id);
  const count = telemetryOf(vehicle.id)?.mission_count;
  if (flight.missionName && (flight.phase === "uploading" || flight.uploading)) return flight.missionName;
  if (usesCompanion(vehicle) && vehicleOnline(vehicle) && typeof count === "number" && count > 0) {
    return flight.missionName || (stored?.stored ? stored.name : "") || "なし";
  }
  if (flight.missionName && flight.phase !== "idle") return flight.missionName;
  if (stored?.stored && stored.name && typeof count === "number" && count > 0) return stored.name;
  return "なし";
}

function detailUploadStatus(vehicle) {
  const flight = flightOf(vehicle.id);
  releaseFinishedFlight(vehicle);
  if (flight.uploading || flight.phase === "uploading") return "アップロード中";
  const tel = telemetryOf(vehicle.id);
  const mode = String(tel?.mode || "").toUpperCase();
  const family = mode.split(".")[0];
  const ended = companionFlightEnded(vehicle);
  if (!ended && (flight.phase === "land" || family === "LAND")) return "緊急着陸";
  if (underControl(vehicle)) return "遠隔操作中";
  if (!ended && (flight.phase === "running" || (usesCompanion(vehicle) && vehicleOnline(vehicle) && family === "AUTO"))) {
    return "ミッション実行中";
  }
  const count = tel?.mission_count;
  const onVehicle = typeof count === "number" && count > 0;
  const kept = flight.phase === "uploaded" || flight.phase === "paused" || flight.phase === "rth" || flight.phase === "done";
  if ((usesCompanion(vehicle) && vehicleOnline(vehicle) && onVehicle) || kept) return "アップロード済";
  return "アップロード無";
}

function waypointItems(mission, current) {
  return (mission?.waypoints ?? [])
    .map(
      (point, index) => `
        <li class="${index === current ? "current" : ""}">
          <span>WP${index + 1}</span>
          <span>${point.lat.toFixed(5)}, ${point.lon.toFixed(5)}</span>
          <span>${point.alt.toFixed(0)} m</span>
        </li>`,
    )
    .join("");
}

function paintDetailLive(resetRoute = false) {
  const vehicle = getVehicle(shownDetailId);
  if (!document.querySelector("#detail-screen") || !vehicle) return;
  const picked = detailMission();
  const mission = picked || missionByName(uploadedMissionName(vehicle));
  const flight = flightOf(vehicle.id);
  const tel = shownTelemetry(vehicle, flight);
  const missionText = detailUploadStatus(vehicle);
  const status = document.querySelector("#detail-mission-status");
  status.textContent = missionText;
  status.className = "status";
  if (missionText === "アップロード中") status.classList.add("status-uploading");
  else if (missionText === "ミッション実行中" || missionText === "遠隔操作中") status.classList.add("status-running");
  else if (missionText === "緊急着陸") status.classList.add("status-rth");
  else if (missionText === "アップロード済") status.classList.add("status-uploaded");
  const progress = document.querySelector("#detail-mission-progress");
  if (progress) progress.textContent = missionProgressText(vehicle, flight);
  const uploadedName = document.querySelector("#detail-uploaded-name");
  if (uploadedName) uploadedName.textContent = uploadedMissionName(vehicle);
  const pickedName = document.querySelector("#detail-picked");
  if (pickedName) pickedName.textContent = picked?.name || "未選択";
  const link = document.querySelector("#link-state");
  if (link) link.textContent = vehicleLinkText(vehicle);
  detailText("lat", tel.lat === null ? "—" : tel.lat.toFixed(6));
  detailText("lon", tel.lon === null ? "—" : tel.lon.toFixed(6));
  detailText("alt", tel.alt === null ? "—" : `${tel.alt.toFixed(1)} m`);
  detailText("speed", tel.speed === null ? "—" : `${tel.speed.toFixed(1)} m/s`);
  detailText("heading", tel.heading === null ? "—" : `${tel.heading.toFixed(0)} °`);
  detailText("battery", tel.battery === null ? "—" : `${tel.battery.toFixed(0)} %`);
  detailText("sats", tel.satellites === null ? "—" : String(tel.satellites));
  detailText("mode", tel.mode);
  const current = highlightIndex(vehicle, flight, mission);
  const list = document.querySelector("#detail-waypoints");
  const missionId = mission?.id || "";
  if (resetRoute || detailShownMission !== missionId) {
    detailShownMission = missionId;
    list.innerHTML = waypointItems(mission, current);
    detailMap?.setRoute(mission?.waypoints ?? [], { fit: false });
  } else {
    list.querySelectorAll("li").forEach((item, index) => {
      item.classList.toggle("current", index === current);
    });
  }
  detailMap?.setSelected(current);
  if (tel.lat !== null && tel.lon !== null) {
    detailMap?.setCraft({ lat: tel.lat, lon: tel.lon, heading: tel.heading });
    if (detailCenterOnCraft) {
      detailMap?.centerOnCraft();
      detailCenterOnCraft = false;
    }
  } else detailMap?.setCraft(null);
  const home = homePoint(vehicle);
  const homeText = document.querySelector("#detail-home");
  if (homeText) homeText.textContent = home ? `${home.lat.toFixed(6)}, ${home.lon.toFixed(6)}` : "—";
  detailMap?.setHome(home);
  const companion = usesCompanion(vehicle);
  const busy = flight.busy || flight.uploading;
  const activity = flightActivity(vehicle, flight, tel);
  document.querySelector("#detail-run").disabled = busy || (activity !== "idle" && activity !== "paused");
  document.querySelector("#detail-pause").disabled = busy || activity !== "running";
  document.querySelector("#detail-rth").disabled = busy || !["running", "paused", "manual", "land"].includes(activity);
  document.querySelector("#detail-land").disabled = !canEmergencyLand(vehicle, flight, tel);
  document.querySelector("#detail-home-set").disabled = !companion || !vehicleOnline(vehicle) || busy || activity !== "idle";
  const uploadBusy = busy || flight.phase === "uploading";
  document.querySelector("#detail-upload").disabled = !picked || uploadBusy || activity !== "idle";
  document.querySelector("#detail-pick").disabled = uploadBusy;
  const message = document.querySelector("#detail-command-error");
  message.textContent = flight.error || flight.notice || "";
  message.classList.toggle("ok", !flight.error && Boolean(flight.notice));
}

function detailText(name, value) {
  const node = document.querySelector(`#detail-tel-${name}`);
  if (node) node.textContent = value;
}

function openMissionPopup(vehicleId) {
  const list = document.querySelector("#detail-mission-choices");
  const missions = getMissions();
  const current = detailMissionId(vehicleId);
  list.innerHTML = missions.length
    ? missions
        .map(
          (mission) => `
            <li>
              <button type="button" class="mission-choice ${mission.id === current ? "current" : ""}" data-mission="${escapeHtml(mission.id)}">${escapeHtml(mission.name)}</button>
            </li>`,
        )
        .join("")
    : `<li class="hint">ミッションはまだありません</li>`;
  list.querySelectorAll("[data-mission]").forEach((button) => {
    button.addEventListener("click", () => {
      sessionStorage.setItem(`gcs.detailMission.${vehicleId}`, button.dataset.mission);
      closeMissionPopup();
      paintDetailLive(true);
    });
  });
  document.querySelector("#detail-mission-modal").classList.remove("hidden");
}

function closeMissionPopup() {
  document.querySelector("#detail-mission-modal")?.classList.add("hidden");
}

async function onUpload(vehicle, mission) {
  const flight = flightOf(flightKey(vehicle));
  if (!vehicle || !mission || flight.busy || flight.uploading) return;
  if (flightActivity(vehicle, flight, shownTelemetry(vehicle, flight)) !== "idle") return;
  clearCommandMessage(flight);
  if (!usesCompanion(vehicle)) {
    flight.error = "Companion URL が未設定です";
    if (document.querySelector("#detail-screen")) paintDetailLive();
    return;
  }
  flight.busy = true;
  flight.uploading = true;
  const id = vehicle.id;
  if (document.querySelector("#detail-screen")) paintDetailLive();
  try {
    await companionPost(vehicle.companionUrl, "/missions/file", mission);
    await companionPost(vehicle.companionUrl, "/missions/upload", {});
    flight.missionName = mission.name;
    if (flight.phase === "idle") flight.phase = "uploaded";
    flight.notice = "アップロードしました";
  } catch (error) {
    flight.error = formatCommandError(error);
  } finally {
    flight.busy = false;
    flight.uploading = false;
    if (flightKey(selectedVehicle()) === id) syncFlightControls();
    if (shownDetailId === id && document.querySelector("#detail-screen")) paintDetailLive();
  }
}

function paintDetail(vehicle) {
  detailMap = null;
  detailShownMission = "";
  detailCenterOnCraft = true;
  if (!vehicle) {
    shownDetailId = "";
    viewVehicles.innerHTML = `<main class="page"><h1>機体が見つかりません</h1><a class="button" href="#/vehicles">機体一覧に戻る</a></main>`;
    return;
  }
  shownDetailId = vehicle.id;
  viewVehicles.innerHTML = `
    <section class="detail-screen" id="detail-screen">
      <header class="detail-head">
        <div class="detail-title">
          <a class="button" href="#/vehicles">機体一覧に戻る</a>
          <h1>${escapeHtml(vehicle.name)}</h1>
        </div>
        <div class="row-actions">
          <a class="button" href="#/vehicles/${encodeURIComponent(vehicle.id)}/edit">編集</a>
          <button id="delete-vehicle" class="button danger" type="button">削除</button>
        </div>
      </header>
      <dl class="detail-info">
        <div><dt>機種</dt><dd>${escapeHtml(vehicle.model)}</dd></div>
        <div><dt>接続</dt><dd id="link-state">${escapeHtml(vehicleLinkText(vehicle))}</dd></div>
        <div><dt>ホームポイント</dt><dd id="detail-home">—</dd></div>
        <div><dt>Companion</dt><dd>${escapeHtml(vehicle.companionUrl || "未設定")}</dd></div>
        <div><dt>メモ</dt><dd>${escapeHtml(vehicle.note || "—")}</dd></div>
        <div><dt>登録日</dt><dd>${escapeHtml(new Date(vehicle.createdAt).toLocaleDateString("ja-JP"))}</dd></div>
      </dl>
      <div class="detail-body">
        <aside class="detail-side">
          <section class="panel detail-mission-panel">
            <h2>保持ミッション</h2>
            <p id="detail-uploaded-name" class="detail-fixed">なし</p>
            <h2>ミッション選択</h2>
            <p id="detail-picked" class="detail-fixed">未選択</p>
            <div class="detail-mission-actions">
              <button id="detail-pick" class="button" type="button">ミッションを選択</button>
              <button id="detail-upload" class="button primary" type="button">アップロード</button>
            </div>
            <h2>ミッションステータス</h2>
            <p id="detail-mission-status" class="status">アップロード無</p>
            <p id="detail-mission-progress" class="detail-progress">—</p>
            <p id="detail-command-error" class="command-error"></p>
          </section>
          <section class="panel command-panel">
            <h2>操作</h2>
            <button id="detail-run" class="button primary" type="button">実行</button>
            <button id="detail-pause" class="button" type="button">一時停止</button>
            <button id="detail-rth" class="button danger" type="button">RTH</button>
            <button id="detail-home-set" class="button" type="button">ホーム設定</button>
            <button id="detail-land" class="button danger" type="button">緊急着陸</button>
          </section>
          <section class="panel mission-body">
            <h2>ミッション内容</h2>
            <ol id="detail-waypoints"></ol>
          </section>
        </aside>
        <section class="map-frame" id="detail-map" aria-label="マップとミッションルート"></section>
        <aside class="detail-rail">
          <section class="panel camera-panel">
            <h2>カメラ映像</h2>
            <div class="camera-view" role="img" aria-label="カメラ未接続">
              <div class="horizon"></div>
              <div class="crosshair"></div>
              <p>Gazebo カメラ未接続</p>
            </div>
          </section>
          <section class="panel telemetry-panel">
            <h2>テレメトリ</h2>
            <dl>
              <div><dt>緯度</dt><dd id="detail-tel-lat">—</dd></div>
              <div><dt>経度</dt><dd id="detail-tel-lon">—</dd></div>
              <div><dt>対地高度</dt><dd id="detail-tel-alt">—</dd></div>
              <div><dt>速度</dt><dd id="detail-tel-speed">—</dd></div>
              <div><dt>方位</dt><dd id="detail-tel-heading">—</dd></div>
              <div><dt>バッテリー</dt><dd id="detail-tel-battery">—</dd></div>
              <div><dt>衛星数</dt><dd id="detail-tel-sats">—</dd></div>
              <div><dt>モード</dt><dd id="detail-tel-mode">—</dd></div>
            </dl>
          </section>
        </aside>
      </div>
      <div id="detail-mission-modal" class="mission-modal hidden" role="dialog" aria-modal="true" aria-label="ミッション一覧">
        <div class="mission-modal-card">
          <h2>ミッション一覧</h2>
          <ul id="detail-mission-choices"></ul>
          <button id="detail-mission-close" class="button" type="button">閉じる</button>
        </div>
      </div>
    </section>`;
  detailMap = createMap(document.querySelector("#detail-map"));
  document.querySelector("#detail-pick").addEventListener("click", () => openMissionPopup(vehicle.id));
  document.querySelector("#detail-mission-close").addEventListener("click", closeMissionPopup);
  document.querySelector("#detail-mission-modal").addEventListener("click", (event) => {
    if (event.target.id === "detail-mission-modal") closeMissionPopup();
  });
  document.querySelector("#detail-upload").addEventListener("click", () => {
    void onUpload(vehicle, detailMission());
  });
  document.querySelector("#detail-run").addEventListener("click", () => {
    void onExecute(vehicle, detailMission() || missionByName(uploadedMissionName(vehicle)));
  });
  document.querySelector("#detail-pause").addEventListener("click", () => {
    void onPause(vehicle);
  });
  document.querySelector("#detail-rth").addEventListener("click", () => {
    void onRth(vehicle);
  });
  document.querySelector("#detail-land").addEventListener("click", () => {
    void onLand(vehicle);
  });
  document.querySelector("#detail-home-set").addEventListener("click", () => {
    void onSetHome(vehicle);
  });
  document.querySelector("#delete-vehicle").addEventListener("click", async () => {
    if (!window.confirm(`「${vehicle.name}」を削除しますか？`)) return;
    try {
      await deleteVehicle(vehicle.id);
    } catch {
      window.alert("機体を削除できませんでした");
      return;
    }
    if (vehicleSelect.value === vehicle.id) vehicleSelect.value = "";
    location.hash = "#/vehicles";
  });
  paintDetailLive(true);
  requestAnimationFrame(() => detailMap?.redraw({ fit: false }));
}

function paintForm(existing) {
  if (location.hash.includes("/edit") && !existing) {
    viewVehicles.innerHTML = `<main class="page"><h1>機体が見つかりません</h1><a class="button" href="#/vehicles">機体一覧に戻る</a></main>`;
    return;
  }
  const modelOptions = MODELS.map(
    (model) => `<option value="${model}" ${existing?.model === model ? "selected" : ""}>${model}</option>`,
  ).join("");
  viewVehicles.innerHTML = `
    <main class="page">
      <div class="page-head">
        <div>
          <h1>${existing ? "機体を編集" : "機体を登録"}</h1>
          <p class="lede">Companion は機側の Python です。GCS はここへ HTTP でコマンドを送ります。</p>
        </div>
      </div>
      <form id="vehicle-form" class="form">
        <label>機体名<input name="name" value="${escapeHtml(existing?.name ?? "")}" autofocus /></label>
        <label>機種<select name="model">${modelOptions}</select></label>
        <label>Companion URL<input name="companionUrl" value="${escapeHtml(existing?.companionUrl ?? "")}" placeholder="http://192.168.42.1:8080" /></label>
        <label>メモ<textarea name="note" rows="4">${escapeHtml(existing?.note ?? "")}</textarea></label>
        <p id="form-error" class="form-error" hidden></p>
        <div class="form-actions">
          <button class="button primary" type="submit">${existing ? "保存" : "登録"}</button>
          <a class="button" href="${existing ? `#/vehicles/${encodeURIComponent(existing.id)}` : "#/vehicles"}">キャンセル</a>
        </div>
      </form>
    </main>`;
  document.querySelector("#vehicle-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const input = {
      name: String(data.get("name") ?? ""),
      model: String(data.get("model") ?? MODELS[0]),
      companionUrl: String(data.get("companionUrl") ?? ""),
      note: String(data.get("note") ?? ""),
    };
    const error = document.querySelector("#form-error");
    if (!input.name.trim()) {
      error.hidden = false;
      error.textContent = "機体名を入力してください";
      return;
    }
    if (input.companionUrl.trim() && !/^https?:\/\/.+/i.test(input.companionUrl.trim())) {
      error.hidden = false;
      error.textContent = "Companion URL は http:// または https:// から始めてください";
      return;
    }
    try {
      if (existing) {
        await updateVehicle(existing.id, input);
        location.hash = `#/vehicles/${encodeURIComponent(existing.id)}`;
        return;
      }
      const created = await addVehicle(input);
      location.hash = `#/vehicles/${encodeURIComponent(created.id)}`;
    } catch {
      error.hidden = false;
      error.textContent = "保存できませんでした。start.ps1 で起動しているか確認してください。";
    }
  });
}

function fillVehicleSelect(preferredId, preferredMissionId) {
  const vehicles = getVehicles();
  const missions = getMissions();
  const stored = preferredId || sessionStorage.getItem("gcs.selectedVehicle") || "";
  vehicleSelect.innerHTML =
    `<option value="">未選択</option>` +
    vehicles
      .map((vehicle) => `<option value="${escapeHtml(vehicle.id)}">${escapeHtml(vehicle.name)}</option>`)
      .join("");
  if (vehicles.some((vehicle) => vehicle.id === stored)) vehicleSelect.value = stored;
  else vehicleSelect.value = "";
  missionSelect.innerHTML =
    `<option value="">既存のミッション</option>` +
    missions
      .map((mission) => `<option value="${escapeHtml(mission.id)}">${escapeHtml(mission.name)}</option>`)
      .join("");
  const mission = findMission(preferredMissionId || "");
  editingMissionId = mission?.id || "";
  missionSelect.value = editingMissionId;
  missionNameInput.value = mission?.name || "";
  if (mission) loadDraft(mission);
  else resetDraft();
  showMissionTab("flight");
  showWpList();
  missionHomeCentered = "";
  paintVehicleHint();
}

async function saveCurrentMission() {
  const note = document.querySelector("#mission-save-note");
  const button = document.querySelector("#mission-save");
  const name = missionNameInput.value.trim();
  note.classList.remove("ok");
  if (!name) {
    note.textContent = "ミッション名を入力してください";
    return;
  }
  if (planMode === "area" && convexHull(areaPolygon).length < 3) {
    note.textContent = areaPolygon.length < 3 ? "範囲を3点以上で囲んでください" : "点を囲むように置いてください";
    return;
  }
  if (draftPoints.length === 0) {
    note.textContent = planMode === "area" ? "ルートを計算できません" : "ウェイポイントを追加してください";
    return;
  }
  button.disabled = true;
  note.textContent = "";
  try {
    const saved = await saveMission({
      id: editingMissionId,
      name,
      flight: { ...draftFlight },
      survey: surveyPayload(),
      waypoints: draftPoints.map((point) => ({
        lat: point.lat,
        lon: point.lon,
        alt: point.alt,
        heading: point.heading,
        gimbal: point.gimbal,
        camera: { ...point.camera },
      })),
    });
    editingMissionId = saved.id;
    missionSelect.innerHTML =
      `<option value="">既存のミッション</option>` +
      getMissions()
        .map((mission) => `<option value="${escapeHtml(mission.id)}">${escapeHtml(mission.name)}</option>`)
        .join("");
    missionSelect.value = saved.id;
    missionNameInput.value = saved.name;
    note.textContent = "保存しました";
    note.classList.add("ok");
    paintMissionMode();
  } catch {
    note.textContent = "保存できませんでした";
  } finally {
    button.disabled = false;
  }
}

function compassMarkup() {
  const ticks = [];
  for (let deg = 0; deg < 360; deg += 30) {
    const major = deg % 90 === 0;
    const inner = major ? 38 : 44;
    const outer = 50;
    const rad = (deg * Math.PI) / 180;
    const x1 = 60 + inner * Math.sin(rad);
    const y1 = 60 - inner * Math.cos(rad);
    const x2 = 60 + outer * Math.sin(rad);
    const y2 = 60 - outer * Math.cos(rad);
    ticks.push(
      `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" class="${major ? "major" : ""}" />`,
    );
  }
  return `
    <svg viewBox="0 0 120 120" class="compass-svg">
      <circle cx="60" cy="60" r="52" class="compass-face" />
      <g class="compass-ticks">${ticks.join("")}</g>
      <text x="60" y="16" text-anchor="middle" class="compass-north">N</text>
      <text x="108" y="64" text-anchor="middle">E</text>
      <text x="60" y="114" text-anchor="middle">S</text>
      <text x="12" y="64" text-anchor="middle">W</text>
      <g class="compass-needle"><polygon points="60,16 66,60 60,52 54,60" /></g>
      <circle cx="60" cy="60" r="3.5" class="compass-hub" />
    </svg>`;
}

function bindCompass(dial, input, onChange, nullable) {
  dial.innerHTML = compassMarkup();
  const needle = dial.querySelector(".compass-needle");
  function paint(value) {
    const shown = value === null ? 0 : value;
    needle.setAttribute("transform", `rotate(${shown} 60 60)`);
    dial.classList.toggle("compass-unset", value === null);
    if (document.activeElement !== input) input.value = value === null ? "" : String(value);
  }
  function apply(value) {
    onChange(value);
    paint(value);
  }
  function angleFrom(event) {
    const rect = dial.getBoundingClientRect();
    const dx = event.clientX - (rect.left + rect.width / 2);
    const dy = event.clientY - (rect.top + rect.height / 2);
    return (Math.round((Math.atan2(dx, -dy) * 180) / Math.PI) + 360) % 360;
  }
  dial.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || dial.closest(".is-locked")) return;
    dial.setPointerCapture(event.pointerId);
    apply(angleFrom(event));
  });
  dial.addEventListener("pointermove", (event) => {
    if (!dial.hasPointerCapture(event.pointerId)) return;
    apply(angleFrom(event));
  });
  input.addEventListener("input", () => {
    const raw = input.value.trim();
    if (raw === "" && nullable) {
      apply(null);
      return;
    }
    const value = Number(raw);
    if (value >= 0 && value < 360) apply(value);
  });
  return paint;
}

function defaultFlight() {
  return { altitude: 30, speed: 5, rthAltitude: 30, rthSpeed: 5, headingMode: "course", heading: 0 };
}

function defaultCamera() {
  return { action: "none", interval: "distance", intervalValue: 10 };
}

function makePoint(lat, lon, alt) {
  return { lat, lon, alt, heading: null, gimbal: 0, camera: defaultCamera() };
}

function resetDraft() {
  draftFlight = defaultFlight();
  draftPoints = [];
  planMode = "waypoint";
  areaPolygon = [];
  areaOverlap = 70;
  areaHfov = 70;
  areaVfov = 50;
  areaEdge = "ortho";
  selectedWp = -1;
  syncFlightForm();
  syncPlanForm();
  showWpList();
}

function loadDraft(mission) {
  const flight = mission.flight || {};
  draftFlight = {
    altitude: flight.altitude > 0 ? flight.altitude : 30,
    speed: flight.speed > 0 ? flight.speed : 5,
    rthAltitude: flight.rthAltitude > 0 ? flight.rthAltitude : 30,
    rthSpeed: flight.rthSpeed > 0 ? flight.rthSpeed : 5,
    headingMode: flight.headingMode === "fixed" ? "fixed" : "course",
    heading: flight.heading >= 0 && flight.heading < 360 ? flight.heading : 0,
  };
  draftPoints = mission.waypoints.map((point) => ({
    lat: point.lat,
    lon: point.lon,
    alt: point.alt,
    heading: typeof point.heading === "number" ? point.heading : null,
    gimbal: typeof point.gimbal === "number" ? point.gimbal : 0,
    camera: {
      action: ["none", "photo", "interval-start", "interval-stop", "video-start", "video-stop"].includes(point.camera?.action)
        ? point.camera.action
        : "none",
      interval: point.camera?.interval === "time" ? "time" : "distance",
      intervalValue: point.camera?.intervalValue > 0 ? point.camera.intervalValue : 10,
    },
  }));
  selectedWp = draftPoints.length ? 0 : -1;
  const survey = mission.survey;
  if (survey && Array.isArray(survey.polygon) && survey.polygon.length >= 3) {
    planMode = "area";
    areaOverlap = survey.overlap >= 10 && survey.overlap <= 90 ? survey.overlap : 70;
    areaHfov = survey.hfov >= 10 && survey.hfov <= 140 ? survey.hfov : 70;
    areaVfov = survey.vfov >= 10 && survey.vfov <= 120 ? survey.vfov : 50;
    areaEdge = ["flight", "photo", "ortho"].includes(survey.edge) ? survey.edge : "ortho";
    areaPolygon = survey.polygon.map((point) => ({ lat: Number(point.lat), lon: Number(point.lon) }));
  } else {
    planMode = "waypoint";
    areaPolygon = [];
    areaEdge = "ortho";
  }
  syncFlightForm();
  syncPlanForm();
  if (planMode === "area") rebuildArea();
  else showWpList();
}

function syncFlightForm() {
  document.querySelector("#flight-alt").value = String(draftFlight.altitude);
  document.querySelector("#flight-speed").value = String(draftFlight.speed);
  document.querySelector("#flight-rth-alt").value = String(draftFlight.rthAltitude);
  document.querySelector("#flight-rth-speed").value = String(draftFlight.rthSpeed);
  setFlightHeadingDial(draftFlight.heading);
  document.querySelectorAll('input[name="heading-mode"]').forEach((input) => {
    input.checked = input.value === draftFlight.headingMode;
  });
  document.querySelector("#flight-heading-field").classList.toggle("hidden", draftFlight.headingMode !== "fixed");
}

function syncPlanForm() {
  document.querySelectorAll('input[name="plan-mode"]').forEach((input) => {
    input.checked = input.value === planMode;
  });
  document.querySelector("#area-fields")?.classList.toggle("hidden", planMode !== "area");
  const overlap = document.querySelector("#area-overlap");
  const hfov = document.querySelector("#area-hfov");
  const vfov = document.querySelector("#area-vfov");
  if (overlap) overlap.value = String(areaOverlap);
  if (hfov) hfov.value = String(areaHfov);
  if (vfov) vfov.value = String(areaVfov);
  document.querySelectorAll('input[name="area-edge"]').forEach((input) => {
    input.checked = input.value === areaEdge;
  });
}

function surveyPayload() {
  if (planMode !== "area" || areaPolygon.length < 3) return null;
  return {
    overlap: areaOverlap,
    hfov: areaHfov,
    vfov: areaVfov,
    edge: areaEdge,
    polygon: areaPolygon.map((point) => ({ lat: point.lat, lon: point.lon })),
  };
}

function rebuildArea() {
  const note = document.querySelector("#area-note");
  if (planMode !== "area") {
    paintMission();
    return;
  }
  const hull = convexHull(areaPolygon);
  if (hull.length < 3) {
    draftPoints = [];
    selectedWp = -1;
    if (note) {
      if (areaPolygon.length === 0) note.textContent = "";
      else if (areaPolygon.length < 3) note.textContent = "3点以上で範囲を囲んでください";
      else note.textContent = "点を囲むように置いてください";
    }
    paintMission();
    return;
  }
  const grid = surveyGrid({
    polygon: hull,
    altitude: draftFlight.altitude,
    overlap: areaOverlap,
    hfov: areaHfov,
    vfov: areaVfov,
    edge: areaEdge,
    home: homePoint(selectedVehicle()),
  });
  if (!grid) {
    draftPoints = [];
    selectedWp = -1;
    if (note) note.textContent = "この範囲ではルートを計算できません";
    paintMission();
    return;
  }
  draftPoints = grid.path.map((point, index) => {
    const made = makePoint(point.lat, point.lon, draftFlight.altitude);
    made.gimbal = -90;
    made.camera = {
      action: index % 2 === 0 ? "interval-start" : "interval-stop",
      interval: "distance",
      intervalValue: Math.round(grid.photoSpacing * 10) / 10,
    };
    return made;
  });
  selectedWp = -1;
  wpView = "list";
  if (note) {
    const limit = grid.clipped ? " 測線数の上限に達しました。" : "";
    const along = Math.abs(grid.offsetAlong).toFixed(0);
    const across = Math.abs(grid.offsetAcross).toFixed(0);
    let edgeText = "経路は外周上";
    if (grid.offsetAlong > 0.5 || grid.offsetAcross > 0.5) edgeText = `経路は外周の外側 進行 ${along} m・直角 ${across} m`;
    else if (grid.offsetAlong < -0.5 || grid.offsetAcross < -0.5) edgeText = `経路は外周の内側 進行 ${along} m・直角 ${across} m`;
    note.textContent = `測線 ${grid.lineCount} 本 / 間隔 ${grid.lineSpacing.toFixed(1)} m / 撮影 ${grid.photoSpacing.toFixed(1)} m\n${edgeText}${limit}`;
  }
  paintMission();
}

function showMissionTab(name) {
  missionTab = name;
  document.querySelector("#tab-flight").classList.toggle("active", name === "flight");
  document.querySelector("#tab-wp").classList.toggle("active", name === "wp");
  document.querySelector("#tab-flight").setAttribute("aria-selected", String(name === "flight"));
  document.querySelector("#tab-wp").setAttribute("aria-selected", String(name === "wp"));
  document.querySelector("#flight-tab").classList.toggle("hidden", name !== "flight");
  document.querySelector("#wp-tab").classList.toggle("hidden", name !== "wp");
}

function openWaypoint(index) {
  if (!draftPoints[index]) return;
  selectedWp = index;
  wpView = String(index);
  showMissionTab("wp");
  paintMission();
}

function waypointCursor() {
  if (wpView !== "list") {
    const index = Number(wpView);
    return draftPoints[index] ? index : -1;
  }
  return draftPoints[selectedWp] ? selectedWp : -1;
}

function stepWaypoint(delta) {
  const count = draftPoints.length;
  if (!count) return;
  const current = waypointCursor();
  const next = current < 0 ? (delta > 0 ? 0 : count - 1) : current + delta;
  if (next < 0 || next >= count) return;
  openWaypoint(next);
}

function paintWpNav() {
  const index = waypointCursor();
  const count = draftPoints.length;
  document.querySelector("#wp-prev").disabled = count === 0 || index <= 0;
  document.querySelector("#wp-next").disabled = count === 0 || index === count - 1;
}

function paintWpLock() {
  const locked = planMode === "area";
  document.querySelector("#wp-tab").classList.toggle("is-locked", locked);
  document.querySelector("#wp-lock-note").classList.toggle("hidden", !locked);
  ["wp-lat", "wp-lon", "wp-alt", "wp-heading", "wp-heading-clear", "wp-gimbal", "wp-camera", "wp-interval-value", "wp-delete"].forEach((id) => {
    document.querySelector(`#${id}`).disabled = locked;
  });
  document.querySelectorAll('#wp-tab input[name="interval-kind"]').forEach((input) => {
    input.disabled = locked;
  });
}

function showWpList() {
  wpView = "list";
  const select = document.querySelector("#wp-picker");
  if (select && select.value !== "list") select.value = "list";
  document.querySelector("#wp-list-view")?.classList.remove("hidden");
  document.querySelector("#wp-detail")?.classList.add("hidden");
}

function paintWpPicker() {
  const select = document.querySelector("#wp-picker");
  if (!select) return;
  if (wpView !== "list" && !draftPoints[Number(wpView)]) wpView = "list";
  select.innerHTML =
    `<option value="list">リスト</option>` +
    draftPoints.map((_, index) => `<option value="${index}">WP${index + 1}</option>`).join("");
  select.value = wpView;
  const showingList = wpView === "list";
  document.querySelector("#wp-list-view").classList.toggle("hidden", !showingList);
  document.querySelector("#wp-detail").classList.toggle("hidden", showingList);
  if (!showingList) fillWaypointForm();
  paintWpNav();
}

function updateSelectedPoint(key, value) {
  if (planMode === "area") return;
  const point = draftPoints[selectedWp];
  if (!point || !Number.isFinite(value)) return;
  if ((key === "lat" && (value < -90 || value > 90)) || (key === "lon" && (value < -180 || value > 180))) return;
  point[key] = value;
  refreshPointRow(selectedWp);
  map.setRoute(draftPoints, { fit: false });
  paintFlightStats();
}

function refreshPointRow(index) {
  const point = draftPoints[index];
  const row = waypointList.children[index];
  if (!point || !row) return;
  row.querySelector(".wp-coord").textContent = `${point.lat.toFixed(5)}, ${point.lon.toFixed(5)}`;
  row.querySelector(".wp-alt").textContent = `${point.alt.toFixed(0)} m`;
}

function fillWaypointForm() {
  const index = wpView === "list" ? selectedWp : Number(wpView);
  const point = draftPoints[index];
  if (!point) return;
  selectedWp = index;
  document.querySelector("#wp-lat").value = point.lat.toFixed(6);
  document.querySelector("#wp-lon").value = point.lon.toFixed(6);
  document.querySelector("#wp-alt").value = String(point.alt);
  setWpHeadingDial(point.heading);
  document.querySelector("#wp-gimbal").value = String(point.gimbal);
  document.querySelector("#wp-camera").value = point.camera.action;
  document.querySelectorAll('input[name="interval-kind"]').forEach((input) => {
    input.checked = input.value === point.camera.interval;
  });
  document.querySelector("#wp-interval-value").value = String(point.camera.intervalValue);
  paintIntervalFields(point);
}

function paintIntervalFields(point) {
  const box = document.querySelector("#wp-interval");
  box.classList.toggle("hidden", point.camera.action !== "interval-start");
  document.querySelector("#wp-interval-label").textContent = point.camera.interval === "time" ? "時間 (秒)" : "距離 (m)";
}

function formatDistance(meters) {
  if (meters >= 1000) return `${(meters / 1000).toFixed(2)} km`;
  return `${Math.round(meters)} m`;
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "—";
  const total = Math.round(seconds);
  const minutes = Math.floor(total / 60);
  const remain = total % 60;
  if (minutes >= 60) {
    return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}:${String(remain).padStart(2, "0")}`;
  }
  return `${minutes}:${String(remain).padStart(2, "0")}`;
}

function paintFlightStats() {
  const distance = measurePath(draftPoints).total;
  const distanceNode = document.querySelector("#flight-distance");
  if (!distanceNode) return;
  distanceNode.textContent = formatDistance(distance);
  document.querySelector("#flight-time").textContent = formatDuration(distance / draftFlight.speed);
  document.querySelector("#flight-count").textContent = String(draftPoints.length);
}

function paintMissions() {
  const missions = getMissions();
  if (missions.length === 0) {
    viewVehicles.innerHTML = `
      <main class="page">
        <div class="page-head">
          <div>
            <h1>ミッション一覧</h1>
            <p class="lede">misstion フォルダの JSON を読みます。</p>
          </div>
        </div>
        <section class="empty">
          <h2>ミッションはまだありません</h2>
          <p>misstion フォルダに JSON を置くと、ここに出ます。</p>
        </section>
      </main>`;
    return;
  }
  const rows = missions
    .map((mission) => {
      const distance = measurePath(mission.waypoints).total;
      const href = `#/mission?mission=${encodeURIComponent(mission.id)}`;
      return `
        <tr>
          <td><a href="${href}">${escapeHtml(mission.name)}</a></td>
          <td>${mission.waypoints.length}</td>
          <td>${distance.toFixed(0)} m</td>
          <td class="row-end">
            <button type="button" class="icon-button" data-delete-mission="${escapeHtml(mission.id)}" aria-label="削除">
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" d="M4 7h16M9 7V5h6v2M8 7l1 12h6l1-12" />
              </svg>
            </button>
          </td>
        </tr>`;
    })
    .join("");
  viewVehicles.innerHTML = `
    <main class="page">
      <div class="page-head">
        <div>
          <h1>ミッション一覧</h1>
          <p class="lede">misstion フォルダの JSON を読みます。</p>
        </div>
      </div>
      <table class="vehicle-table">
        <thead><tr><th>ミッション名</th><th>ウェイポイント</th><th>距離</th><th class="row-end"><span class="sr-only">削除</span></th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </main>`;
}

function paintVehicleHint() {
  const vehicle = selectedVehicle();
  if (!vehicle) {
    vehicleHint.textContent = "";
    return;
  }
  const home = homePoint(vehicle);
  vehicleHint.textContent = home ? `${home.lat.toFixed(6)}, ${home.lon.toFixed(6)}` : "ホームポイントはまだありません";
}

function paintMissionMode() {
  const node = document.querySelector("#mission-mode");
  if (!node) return;
  const mission = findMission(editingMissionId);
  node.textContent = mission && missionNameInput.value === mission.name ? "編集" : "新規ミッション";
}

function paintMission() {
  waypointList.innerHTML = draftPoints
    .map(
      (point, index) => `
        <li class="${index === selectedWp ? "current" : ""}">
          <button type="button" class="wp-row" data-index="${index}">
            <span>WP${index + 1}</span>
            <span class="wp-coord">${point.lat.toFixed(5)}, ${point.lon.toFixed(5)}</span>
            <span class="wp-alt">${point.alt.toFixed(0)} m</span>
          </button>
        </li>`,
    )
    .join("");
  document.querySelector("#waypoint-empty").classList.toggle("hidden", draftPoints.length > 0);
  const hint = document.querySelector("#map-hint");
  if (planMode === "area" && draftPoints.length === 0) {
    hint.textContent = "地図をクリックして範囲を囲む";
    hint.classList.remove("hidden");
  } else {
    hint.textContent = "地図をクリックしてウェイポイントを追加";
    hint.classList.toggle("hidden", draftPoints.length > 0);
  }
  paintWpPicker();
  map.setSelected(selectedWp);
  map.setPolygon(planMode === "area" ? areaPolygon : [], {
    edit: planMode === "area",
    outline: planMode === "area" ? convexHull(areaPolygon) : [],
  });
  map.setRoute(draftPoints, { fit: false });
  paintFlightStats();
  paintMissionMode();
  paintWpLock();
}

function focusMissionHome() {
  const vehicle = selectedVehicle();
  if (!vehicle) {
    map.setHome(null);
    map.setCraft(null);
    return;
  }
  const home = homePoint(vehicle);
  const tel = shownTelemetry(vehicle, selectedFlight());
  map.setHome(home);
  if (tel.lat !== null && tel.lon !== null) map.setCraft({ lat: tel.lat, lon: tel.lon, heading: tel.heading });
  else map.setCraft(null);
  if (!home || missionHomeCentered === vehicle.id) return;
  map.centerOn(home);
  missionHomeCentered = vehicle.id;
  paintVehicleHint();
}

function syncFlightControls() {
  if (document.querySelector("#detail-screen")) paintDetailLive();
}

async function onExecute(vehicle = selectedVehicle(), mission = findMission(missionSelect.value)) {
  const flight = flightOf(flightKey(vehicle));
  if (flight.busy || flight.uploading) return;
  const activity = flightActivity(vehicle, flight, shownTelemetry(vehicle, flight));
  if (activity !== "idle" && activity !== "paused") return;
  if (usesCompanion(vehicle)) {
    await executeCompanion(vehicle, flight, activity);
    return;
  }
  if (!mission) return;
  const id = flightKey(vehicle);
  flight.missionId = mission.id;
  flight.missionName = mission.name;
  if (activity === "paused") {
    flight.phase = "running";
    flight.telemetry.mode = "AUTO";
    flight.telemetry.speed = SPEED_MPS;
    startLoop(id);
    syncFlightControls();
    return;
  }
  clearTimers(flight);
  flight.progress = 0;
  flight.battery = 100;
  flight.targetIndex = 0;
  flight.telemetry = { ...blankTelemetry(), battery: 100, satellites: 16, mode: "AUTO", speed: SPEED_MPS };
  flight.phase = "running";
  startLoop(id);
  syncFlightControls();
}

async function executeCompanion(vehicle, flight, activity) {
  clearCommandMessage(flight);
  flight.busy = true;
  const id = vehicle.id;
  syncFlightControls();
  try {
    if (activity === "paused") {
      await companionPost(vehicle.companionUrl, "/commands/mission/resume", {});
    } else {
      await companionPost(vehicle.companionUrl, "/commands/mission/start", {});
    }
    flight.phase = "running";
  } catch (error) {
    flight.error = formatCommandError(error);
  } finally {
    flight.busy = false;
    if (flightKey(selectedVehicle()) === id) syncFlightControls();
  }
}

async function onPause(vehicle = selectedVehicle()) {
  const flight = flightOf(flightKey(vehicle));
  if (flight.busy) return;
  if (flightActivity(vehicle, flight, shownTelemetry(vehicle, flight)) !== "running") return;
  if (usesCompanion(vehicle)) {
    await sendCompanionCommand(vehicle, flight, "/commands/mission/pause", "paused");
    return;
  }
  stopLoop(flight);
  flight.phase = "paused";
  flight.telemetry.mode = "LOITER";
  flight.telemetry.speed = 0;
  syncFlightControls();
}

async function onSetHome(vehicle) {
  const flight = flightOf(flightKey(vehicle));
  if (!usesCompanion(vehicle) || !vehicleOnline(vehicle) || flight.busy) return;
  if (flightActivity(vehicle, flight, shownTelemetry(vehicle, flight)) !== "idle") return;
  clearCommandMessage(flight);
  flight.busy = true;
  const id = vehicle.id;
  if (document.querySelector("#detail-screen")) paintDetailLive();
  try {
    await companionPost(vehicle.companionUrl, "/commands/home", {});
    flight.notice = "ホームを設定しました";
  } catch (error) {
    flight.error = formatCommandError(error);
  } finally {
    flight.busy = false;
    if (flightKey(selectedVehicle()) === id) syncFlightControls();
    if (shownDetailId === id && document.querySelector("#detail-screen")) paintDetailLive();
  }
}

async function onLand(vehicle = selectedVehicle()) {
  const flight = flightOf(flightKey(vehicle));
  if (!canEmergencyLand(vehicle, flight, shownTelemetry(vehicle, flight)) || flight.busy) return;
  if (!window.confirm("現在位置で緊急着陸しますか？ホームには戻りません。")) return;
  if (usesCompanion(vehicle)) {
    return sendCompanionCommand(vehicle, flight, "/commands/land", "land");
  }
  stopLoop(flight);
  flight.phase = "land";
  flight.telemetry.mode = "LAND";
  flight.telemetry.speed = 0;
  syncFlightControls();
}

async function onRth(vehicle = selectedVehicle()) {
  const flight = flightOf(flightKey(vehicle));
  if (flight.busy) return;
  const activity = flightActivity(vehicle, flight, shownTelemetry(vehicle, flight));
  if (!["running", "paused", "manual", "land"].includes(activity)) return;
  if (usesCompanion(vehicle)) {
    return sendCompanionCommand(vehicle, flight, "/commands/rth", "rth");
  }
  flight.phase = "rth";
  flight.telemetry.mode = "RTL";
  flight.telemetry.speed = SPEED_MPS;
  startLoop(flightKey(vehicle));
  syncFlightControls();
}

async function onDeliver(vehicle = selectedVehicle(), mission = findMission(missionSelect.value)) {
  const flight = flightOf(flightKey(vehicle));
  if (!usesCompanion(vehicle) || !mission || flight.busy) return;
  clearCommandMessage(flight);
  flight.busy = true;
  const id = vehicle.id;
  syncFlightControls();
  try {
    const locationUrl = `${await missionFileOrigin()}/api/missions/${encodeURIComponent(mission.id)}/location`;
    await companionPost(vehicle.companionUrl, "/missions/fetch", { location_url: locationUrl });
    flight.notice = "配信しました";
  } catch (error) {
    flight.error = formatCommandError(error);
  } finally {
    flight.busy = false;
    if (flightKey(selectedVehicle()) === id) syncFlightControls();
  }
}

async function sendCompanionCommand(vehicle, flight, path, nextPhase) {
  clearCommandMessage(flight);
  flight.busy = true;
  const id = vehicle.id;
  syncFlightControls();
  try {
    await companionPost(vehicle.companionUrl, path, {});
    flight.phase = nextPhase;
    return nextPhase;
  } catch (error) {
    flight.error = formatCommandError(error);
    return flight.error;
  } finally {
    flight.busy = false;
    if (flightKey(selectedVehicle()) === id) syncFlightControls();
  }
}

function startLoop(id) {
  const flight = flightOf(id);
  stopLoop(flight);
  if (usesCompanion(getVehicle(id))) return;
  flight.timer = window.setInterval(() => {
    if (usesCompanion(getVehicle(id))) {
      stopLoop(flight);
      return;
    }
    const mission = findMission(flight.missionId) || findMission(missionSelect.value);
    const waypoints = mission?.waypoints ?? [];
    const metric = measurePath(waypoints);
    if (waypoints.length < 2 || metric.total === 0) return;
    const step = (SPEED_MPS * TICK_MS) / 1000 / metric.total;
    flight.progress =
      flight.phase === "rth" ? Math.max(0, flight.progress - step) : Math.min(1, flight.progress + step);
    flight.battery = Math.max(20, flight.battery - 0.02);
    const point = pointAt(waypoints, metric, flight.progress);
    flight.targetIndex = point.targetIndex;
    flight.telemetry = {
      lat: point.lat,
      lon: point.lon,
      alt: point.alt,
      speed: SPEED_MPS,
      heading: point.heading,
      battery: flight.battery,
      satellites: 16,
      mode: flight.phase === "rth" ? "RTL" : "AUTO",
    };
    const finished =
      (flight.phase === "running" && flight.progress >= 1) || (flight.phase === "rth" && flight.progress <= 0);
    if (finished) {
      flight.telemetry.speed = 0;
      flight.phase = "done";
      stopLoop(flight);
    }
    if (flightKey(selectedVehicle()) === id) syncFlightControls();
  }, TICK_MS);
}

function resetFlight(id) {
  const flight = flightOf(id);
  clearTimers(flight);
  stopLoop(flight);
  flight.phase = "idle";
  flight.progress = 0;
  flight.battery = 100;
  flight.targetIndex = 0;
  flight.telemetry = blankTelemetry();
  flight.uploading = false;
  clearCommandMessage(flight);
  if (flightKey(selectedVehicle()) === id) {
    map.setCraft(null);
    syncFlightControls();
  }
}

function stopLoop(flight) {
  if (flight.timer) window.clearInterval(flight.timer);
  flight.timer = 0;
}

function clearTimers(flight) {
  for (const timer of flight.timeouts) window.clearTimeout(timer);
  flight.timeouts = [];
}

function selectedVehicle() {
  return getVehicle(vehicleSelect.value);
}

function flightKey(vehicle) {
  return vehicle?.id || "_";
}

function selectedFlight() {
  return flightOf(flightKey(selectedVehicle()));
}

function flightOf(id) {
  let flight = flights.get(id);
  if (!flight) {
    flight = {
      phase: "idle",
      progress: 0,
      battery: 100,
      targetIndex: 0,
      timer: 0,
      timeouts: [],
      telemetry: blankTelemetry(),
      error: "",
      notice: "",
      busy: false,
      uploading: false,
      missionName: "",
    };
    flights.set(id, flight);
  }
  return flight;
}

function usesCompanion(vehicle) {
  return Boolean(vehicle?.companionUrl);
}

function homePoint(vehicle) {
  if (!usesCompanion(vehicle)) return null;
  const raw = telemetryOf(vehicle.id);
  const lat = numberOrNull(raw?.home_lat);
  const lon = numberOrNull(raw?.home_lon);
  if (lat === null || lon === null) return null;
  return { lat, lon };
}

function vehicleOnline(vehicle) {
  return Boolean(vehicle?.companionUrl) && linkLabel(vehicle.id) === "接続中";
}

function vehicleLinkText(vehicle) {
  return vehicleOnline(vehicle) ? "オンライン" : "オフライン";
}

function vehicleMissionText(vehicle) {
  const flight = flightOf(vehicle.id);
  if (!usesCompanion(vehicle)) return localMissionText(flight);
  releaseFinishedFlight(vehicle);
  if (flight.phase === "uploading") return "ミッションアップロード中";
  if (!vehicleOnline(vehicle)) return "ミッションアップロード無";
  const tel = telemetryOf(vehicle.id);
  const mode = String(tel?.mode || "").toUpperCase();
  if (underControl(vehicle)) {
    const progress = missionProgressText(vehicle, flight);
    return progress !== "—" ? `遠隔操作中 ${progress}` : "遠隔操作中";
  }
  if (!companionFlightEnded(vehicle) && (mode === "AUTO" || flight.phase === "running" || mode.startsWith("LAND") || flight.phase === "land")) {
    const progress = missionProgressText(vehicle, flight);
    const label = mode.startsWith("LAND") || flight.phase === "land" ? "緊急着陸" : "ミッション実行中";
    return progress && progress !== "—" ? `${label} ${progress}` : label;
  }
  const count = typeof tel?.mission_count === "number" ? tel.mission_count : 0;
  const kept = flight.phase === "uploaded" || flight.phase === "paused" || flight.phase === "rth" || flight.phase === "done";
  if (count <= 0 && !kept) return "ミッションアップロード無";
  const stored = missionInfo(vehicle.id);
  const name = flight.missionName || (stored?.stored ? stored.name : "");
  return name ? `ミッションアップロード済 ${name}` : "ミッションアップロード済";
}

function localMissionText(flight) {
  if (flight.phase === "uploading") return "ミッションアップロード中";
  if (flight.phase === "running") return "ミッション実行中";
  if (flight.phase === "uploaded" || flight.phase === "paused" || flight.phase === "rth" || flight.phase === "done") {
    return flight.missionName ? `ミッションアップロード済 ${flight.missionName}` : "ミッションアップロード済";
  }
  return "ミッションアップロード無";
}

function vehicleModeText(vehicle) {
  if (usesCompanion(vehicle)) {
    if (!vehicleOnline(vehicle)) return "—";
    return telemetryOf(vehicle.id)?.mode || "—";
  }
  const flight = flightOf(vehicle.id);
  if (flight.phase === "idle") return "—";
  return flight.telemetry.mode || "—";
}

function refreshVehicleList() {
  const table = document.querySelector("#vehicle-list");
  if (!table) return;
  for (const cell of table.querySelectorAll("[data-kind]")) {
    const vehicle = getVehicle(cell.dataset.vehicle);
    if (!vehicle) continue;
    const text =
      cell.dataset.kind === "link"
        ? vehicleLinkText(vehicle)
        : cell.dataset.kind === "mission"
          ? vehicleMissionText(vehicle)
          : vehicleModeText(vehicle);
    if (cell.textContent !== text) cell.textContent = text;
    cell.classList.toggle("is-online", text === "オンライン");
    cell.classList.toggle("is-offline", text === "オフライン");
    cell.classList.toggle(
      "is-running",
      text.startsWith("ミッション実行中") || text.startsWith("緊急着陸") || text.startsWith("遠隔操作中"),
    );
    cell.classList.toggle("is-uploading", text === "ミッションアップロード中");
  }
  if (!vehicleSort) return;
  const tbody = table.tBodies[0];
  const rows = [...tbody.rows].sort((a, b) => {
    const left = getVehicle(a.querySelector("[data-vehicle]")?.dataset.vehicle || "");
    const right = getVehicle(b.querySelector("[data-vehicle]")?.dataset.vehicle || "");
    if (!left || !right) return 0;
    return compareVehicles(left, right);
  });
  for (const row of rows) tbody.append(row);
}

function shownTelemetry(vehicle, flight) {
  if (!usesCompanion(vehicle)) return flight.telemetry;
  const raw = telemetryOf(vehicle.id);
  if (!raw) return blankTelemetry();
  return {
    lat: numberOrNull(raw.lat),
    lon: numberOrNull(raw.lon),
    alt: numberOrNull(raw.relative_alt),
    speed: numberOrNull(raw.speed),
    heading: numberOrNull(raw.heading),
    battery: numberOrNull(raw.battery),
    satellites: numberOrNull(raw.satellites),
    mode: raw.mode || "—",
    armed: raw.armed === true,
  };
}

function companionFlightEnded(vehicle) {
  if (!usesCompanion(vehicle)) return false;
  const raw = telemetryOf(vehicle.id);
  return Boolean(raw) && raw.armed === false;
}

function releaseFinishedFlight(vehicle) {
  if (!companionFlightEnded(vehicle)) return;
  const flight = flightOf(vehicle.id);
  if (flight.phase === "running" || flight.phase === "paused" || flight.phase === "rth" || flight.phase === "land") {
    flight.phase = "done";
  }
}

function highlightIndex(vehicle, flight, shown) {
  if (usesCompanion(vehicle)) {
    if (!missionInProgress(vehicle, flight)) return -1;
    const held = heldMission(vehicle);
    if (!held || held.id !== shown?.id) return -1;
    const progress = companionProgress(vehicle, held);
    if (progress?.phase !== "waypoint" || progress.number > held.waypoints.length) return -1;
    return progress.number - 1;
  }
  if (flight.phase === "idle") return -1;
  return flight.targetIndex;
}

function missionInProgress(vehicle, flight) {
  if (companionFlightEnded(vehicle)) return false;
  const activity = flightActivity(vehicle, flight, shownTelemetry(vehicle, flight));
  return activity === "running" || activity === "paused" || activity === "manual";
}

// 向かっているウェイポイントを返す。number は 1 始まり。
function companionProgress(vehicle, mission) {
  const raw = telemetryOf(vehicle.id);
  if (!raw) return null;
  if (raw.mission_phase && typeof raw.waypoint_number === "number" && raw.waypoint_count > 0) {
    return { phase: raw.mission_phase, number: raw.waypoint_number, total: raw.waypoint_count };
  }
  const seq = raw.mission_seq;
  const waypoints = mission?.waypoints ?? [];
  if (typeof seq !== "number" || waypoints.length === 0) return null;
  const total = waypoints.length;
  if (seq <= 1) return { phase: "takeoff", number: 0, total };
  const seqs = waypointSeqs(mission);
  const index = seqs.findIndex((waypointSeq) => seq <= waypointSeq);
  if (index < 0) return { phase: "return", number: total, total };
  return { phase: "waypoint", number: index + 1, total };
}

// 対応表を送らない companion 向け。companion/vehicle.py の _items_for と同じ並びで数える。
function waypointSeqs(mission) {
  const isAngle = (value) => value !== null && value !== undefined;
  const waypoints = mission.waypoints;
  const lockYaw = mission.flight?.headingMode === "fixed" || waypoints.some((point) => isAngle(point.heading));
  const cameraItems = { photo: 1, "interval-start": 1, "interval-stop": 2, "video-start": 1, "video-stop": 1 };
  let seq = 1;
  return waypoints.map((point) => {
    seq += 1 + (lockYaw ? 1 : 0) + (isAngle(point.gimbal) ? 1 : 0) + (cameraItems[point.camera?.action] || 0);
    return seq;
  });
}

function flightActivity(vehicle, flight, tel) {
  if (companionFlightEnded(vehicle)) return "idle";
  const mode = String(tel?.mode || "").toUpperCase().split(".")[0];
  if (mode === "LAND") return "land";
  if (mode === "RTL") return "rth";
  if (underControl(vehicle)) return "manual";
  if (mode === "AUTO") return "running";
  if (mode === "LOITER" || mode === "BRAKE") return "paused";
  if (mode === "GUIDED" && Number(tel?.alt) > 1) return "paused";
  if (flight.phase === "land") return "land";
  if (flight.phase === "rth") return "rth";
  if (flight.phase === "running") return "running";
  if (flight.phase === "paused") return "paused";
  return "idle";
}

function canEmergencyLand(vehicle, flight, tel) {
  if (flight.busy || flight.uploading) return false;
  const activity = flightActivity(vehicle, flight, tel);
  return ["running", "paused", "manual", "rth", "land"].includes(activity);
}

function missionProgressText(vehicle, flight) {
  const mission = missionByName(uploadedMissionName(vehicle));
  const total = mission?.waypoints?.length || 0;
  const mode = String((usesCompanion(vehicle) ? telemetryOf(vehicle.id)?.mode : flight.telemetry.mode) || "").toUpperCase();
  const family = mode.split(".")[0];
  if (companionFlightEnded(vehicle)) return "—";
  if (family === "LAND" || flight.phase === "land") return "着陸中";
  if (family === "RTL" || flight.phase === "rth") return "RTH";
  if (!usesCompanion(vehicle)) {
    const running = family === "AUTO" || flight.phase === "running" || flight.phase === "paused";
    if (!running || !total) return "—";
    return `WP ${Math.min(total, flight.targetIndex + 1)} / ${total}`;
  }
  if (!missionInProgress(vehicle, flight)) return "—";
  const progress = companionProgress(vehicle, mission);
  if (!progress) return total ? `WP — / ${total}` : "—";
  if (progress.phase === "takeoff") return `離陸 · 0 / ${progress.total}`;
  if (progress.phase === "return") return `RTH · ${progress.total} / ${progress.total}`;
  return `WP ${progress.number} / ${progress.total}`;
}

function paintCommandMessage(flight) {
  const el = document.querySelector("#command-error");
  if (!el) return;
  el.textContent = flight.error || flight.notice || "";
  el.classList.toggle("ok", !flight.error && Boolean(flight.notice));
}

async function missionFileOrigin() {
  if (fileOrigin) return fileOrigin;
  try {
    const response = await fetch("/api/self");
    const data = await response.json();
    fileOrigin = data.origin || location.origin;
  } catch {
    fileOrigin = location.origin;
  }
  return fileOrigin;
}

function clearCommandMessage(flight) {
  flight.error = "";
  flight.notice = "";
}

function numberOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function blankTelemetry() {
  return { lat: null, lon: null, alt: null, speed: null, heading: null, battery: null, satellites: null, mode: "—" };
}

function hostOf(url) {
  if (!url) return "未設定";
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function text(selector, value) {
  document.querySelector(selector).textContent = value;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
