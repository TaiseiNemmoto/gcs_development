import { haversine } from "./geo.js";

const TILE = 256;

function formatMeters(meters) {
  if (!(meters > 0)) return "0 m";
  if (meters >= 1000) {
    const km = meters / 1000;
    const digits = km >= 10 ? 0 : 1;
    return `${km.toFixed(digits)} km`;
  }
  if (meters >= 100) return `${Math.round(meters)} m`;
  return `${meters.toFixed(1)} m`;
}

function niceDistance(meters) {
  const power = 10 ** Math.floor(Math.log10(Math.max(meters, 1)));
  const fraction = meters / power;
  const nice = fraction >= 5 ? 5 : fraction >= 2 ? 2 : 1;
  return nice * power;
}

function project(lon, lat, zoom) {
  const sin = Math.sin((lat * Math.PI) / 180);
  const scale = TILE * 2 ** zoom;
  return {
    x: ((lon + 180) / 360) * scale,
    y: (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * scale,
  };
}

function unproject(x, y, zoom) {
  const scale = TILE * 2 ** zoom;
  const lon = (x / scale) * 360 - 180;
  const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / scale))) * 180) / Math.PI;
  return { lon, lat };
}

export function createMap(root, options = {}) {
  const tiles = document.createElement("div");
  tiles.className = "tile-layer";
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.classList.add("map-overlay");
  const credit = document.createElement("p");
  credit.className = "map-credit";
  credit.textContent = "© OpenStreetMap";
  const locate = document.createElement("button");
  locate.type = "button";
  locate.className = "map-locate";
  locate.textContent = options.locateLabel || "ドローン位置";
  locate.setAttribute("aria-label", options.locateLabel || "ドローンの位置へ移動");
  const zoomBox = document.createElement("div");
  zoomBox.className = "map-zoom";
  const zoomIn = document.createElement("button");
  zoomIn.type = "button";
  zoomIn.textContent = "＋";
  zoomIn.setAttribute("aria-label", "拡大");
  const zoomOut = document.createElement("button");
  zoomOut.type = "button";
  zoomOut.textContent = "－";
  zoomOut.setAttribute("aria-label", "縮小");
  zoomBox.append(zoomIn, zoomOut);
  const tools = document.createElement("div");
  tools.className = "map-tools";
  const measureButton = document.createElement("button");
  measureButton.type = "button";
  measureButton.className = "map-measure";
  measureButton.textContent = "2点間の距離を計測";
  measureButton.setAttribute("aria-pressed", "false");
  const clearPins = document.createElement("button");
  clearPins.type = "button";
  clearPins.className = "map-pin-clear";
  clearPins.textContent = "ピン削除";
  clearPins.disabled = true;
  const distanceReadout = document.createElement("p");
  distanceReadout.className = "map-distance";
  distanceReadout.hidden = true;
  const scale = document.createElement("div");
  scale.className = "map-scale";
  const scaleLabel = document.createElement("span");
  scaleLabel.className = "map-scale-label";
  const scaleBar = document.createElement("span");
  scaleBar.className = "map-scale-bar";
  scale.append(scaleLabel, scaleBar);
  tools.append(measureButton, clearPins, distanceReadout);
  root.append(tiles, svg, credit, locate, zoomBox, scale, tools);

  let zoom = 15;
  let center = { lon: 140.455399, lat: 35.905181 };
  let points = [];
  let polygon = [];
  let outline = [];
  let editPolygon = false;
  let craft = null;
  let home = null;
  let fleet = null;
  let hoveredFleetId = null;
  let drag = null;
  let pointDrag = null;
  let selectedIndex = -1;
  let planner = null;
  let measuring = false;
  let measurePins = [];

  function size() {
    return { width: root.clientWidth, height: root.clientHeight };
  }

  function toScreen(lon, lat) {
    const { width, height } = size();
    const origin = project(center.lon, center.lat, zoom);
    const point = project(lon, lat, zoom);
    return { x: point.x - origin.x + width / 2, y: point.y - origin.y + height / 2 };
  }

  function renderTiles() {
    const { width, height } = size();
    const origin = project(center.lon, center.lat, zoom);
    const left = origin.x - width / 2;
    const top = origin.y - height / 2;
    const limit = 2 ** zoom;
    const x0 = Math.floor(left / TILE);
    const y0 = Math.floor(top / TILE);
    const x1 = Math.floor((left + width) / TILE);
    const y1 = Math.floor((top + height) / TILE);
    tiles.replaceChildren();
    for (let x = x0; x <= x1; x += 1) {
      for (let y = y0; y <= y1; y += 1) {
        if (y < 0 || y >= limit) continue;
        const img = document.createElement("img");
        img.alt = "";
        img.draggable = false;
        const wrapped = ((x % limit) + limit) % limit;
        img.src = `https://tile.openstreetmap.org/${zoom}/${wrapped}/${y}.png`;
        img.style.left = `${x * TILE - left}px`;
        img.style.top = `${y * TILE - top}px`;
        tiles.append(img);
      }
    }
  }

  function fleetCoords(tracks) {
    const coords = [];
    for (const track of tracks) {
      if (track.craft) coords.push(track.craft);
      if (track.home) coords.push(track.home);
      for (const point of track.points || []) coords.push(point);
    }
    return coords;
  }

  function paintLine(x1, y1, x2, y2, className, color) {
    const line = document.createElementNS(svg.namespaceURI, "line");
    line.setAttribute("x1", String(x1));
    line.setAttribute("y1", String(y1));
    line.setAttribute("x2", String(x2));
    line.setAttribute("y2", String(y2));
    line.setAttribute("class", className);
    line.style.stroke = color;
    return line;
  }

  function renderFleet() {
    for (const track of fleet) {
      const route = track.points || [];
      if (track.home && route.length > 0) {
        const from = toScreen(track.home.lon, track.home.lat);
        const to = toScreen(route[0].lon, route[0].lat);
        svg.append(paintLine(from.x, from.y, to.x, to.y, "fleet-approach", track.color));
        const last = route[route.length - 1];
        if (last.lat !== route[0].lat || last.lon !== route[0].lon) {
          const back = toScreen(last.lon, last.lat);
          svg.append(paintLine(back.x, back.y, from.x, from.y, "fleet-approach", track.color));
        }
      }
      if (route.length > 1) {
        const line = document.createElementNS(svg.namespaceURI, "polyline");
        line.setAttribute(
          "points",
          route
            .map((point) => {
              const screen = toScreen(point.lon, point.lat);
              return `${screen.x},${screen.y}`;
            })
            .join(" "),
        );
        line.setAttribute("class", "fleet-route");
        line.style.stroke = track.color;
        svg.append(line);
      }
    }
    for (const track of fleet) {
      (track.points || []).forEach((point, index) => {
        const screen = toScreen(point.lon, point.lat);
        const dot = document.createElementNS(svg.namespaceURI, "circle");
        dot.setAttribute("cx", String(screen.x));
        dot.setAttribute("cy", String(screen.y));
        dot.setAttribute("r", "9");
        dot.setAttribute("class", "fleet-wp");
        dot.style.fill = track.color;
        svg.append(dot);
        const label = document.createElementNS(svg.namespaceURI, "text");
        label.textContent = String(index + 1);
        label.setAttribute("x", String(screen.x));
        label.setAttribute("y", String(screen.y + 4));
        label.setAttribute("text-anchor", "middle");
        label.setAttribute("class", "fleet-label");
        svg.append(label);
      });
      if (track.home) {
        const screen = toScreen(track.home.lon, track.home.lat);
        const mark = document.createElementNS(svg.namespaceURI, "polygon");
        const x = screen.x;
        const y = screen.y;
        const markSize = 8;
        mark.setAttribute("points", `${x},${y - markSize} ${x + markSize},${y} ${x},${y + markSize} ${x - markSize},${y}`);
        mark.setAttribute("class", "fleet-home");
        mark.style.fill = track.color;
        svg.append(mark);
      }
    }
    for (const track of fleet) {
      if (!track.craft) continue;
      const screen = toScreen(track.craft.lon, track.craft.lat);
      const group = document.createElementNS(svg.namespaceURI, "g");
      group.setAttribute("transform", `translate(${screen.x} ${screen.y})`);
      if (Number.isFinite(track.craft.heading)) {
        const nose = document.createElementNS(svg.namespaceURI, "polygon");
        nose.setAttribute("points", "0,-22 8,-8 0,-11 -8,-8");
        nose.setAttribute("class", "fleet-nose");
        nose.style.fill = track.color;
        nose.setAttribute("transform", `rotate(${track.craft.heading})`);
        group.append(nose);
      }
      const dot = document.createElementNS(svg.namespaceURI, "circle");
      dot.setAttribute("r", "7");
      dot.setAttribute("class", "fleet-craft");
      dot.style.fill = track.color;
      group.append(dot);
      if (track.name && track.id === hoveredFleetId) {
        const name = document.createElementNS(svg.namespaceURI, "text");
        name.textContent = track.name;
        name.setAttribute("x", "12");
        name.setAttribute("y", "4");
        name.setAttribute("class", "fleet-craft-name");
        name.style.fill = track.color;
        group.append(name);
      }
      svg.append(group);
    }
  }

  function renderOverlay() {
    const { width, height } = size();
    svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
    svg.replaceChildren();
    if (fleet) {
      renderFleet();
      drawMeasure();
      return;
    }
    if (polygon.length > 0) {
      const ring = outline.length >= 3 ? [...outline, outline[0]] : outline;
      if (ring.length >= 2) {
        const shape = document.createElementNS(svg.namespaceURI, "polyline");
        shape.setAttribute(
          "points",
          ring
            .map((point) => {
              const screen = toScreen(point.lon, point.lat);
              return `${screen.x},${screen.y}`;
            })
            .join(" "),
        );
        shape.setAttribute("class", "area-line");
        svg.append(shape);
      }
      polygon.forEach((point) => {
        const screen = toScreen(point.lon, point.lat);
        const dot = document.createElementNS(svg.namespaceURI, "circle");
        dot.setAttribute("cx", String(screen.x));
        dot.setAttribute("cy", String(screen.y));
        dot.setAttribute("r", "8");
        dot.setAttribute("class", "area-vertex");
        svg.append(dot);
      });
    }
    if (home && points.length > 0) {
      const from = toScreen(home.lon, home.lat);
      const to = toScreen(points[0].lon, points[0].lat);
      const approach = document.createElementNS(svg.namespaceURI, "line");
      approach.setAttribute("x1", String(from.x));
      approach.setAttribute("y1", String(from.y));
      approach.setAttribute("x2", String(to.x));
      approach.setAttribute("y2", String(to.y));
      approach.setAttribute("class", "approach-line");
      svg.append(approach);
      const last = points[points.length - 1];
      if (last.lat !== points[0].lat || last.lon !== points[0].lon) {
        const back = toScreen(last.lon, last.lat);
        const returnLine = document.createElementNS(svg.namespaceURI, "line");
        returnLine.setAttribute("x1", String(back.x));
        returnLine.setAttribute("y1", String(back.y));
        returnLine.setAttribute("x2", String(from.x));
        returnLine.setAttribute("y2", String(from.y));
        returnLine.setAttribute("class", "approach-line");
        svg.append(returnLine);
      }
    }
    if (points.length > 1) {
      const line = document.createElementNS(svg.namespaceURI, "polyline");
      line.setAttribute(
        "points",
        points
          .map((point) => {
            const screen = toScreen(point.lon, point.lat);
            return `${screen.x},${screen.y}`;
          })
          .join(" "),
      );
      line.setAttribute("class", "route-line");
      svg.append(line);
    }
    points.forEach((point, index) => {
      const screen = toScreen(point.lon, point.lat);
      const dot = document.createElementNS(svg.namespaceURI, "circle");
      const selected = index === selectedIndex;
      dot.setAttribute("cx", String(screen.x));
      dot.setAttribute("cy", String(screen.y));
      dot.setAttribute("r", selected ? "12" : "10");
      dot.setAttribute("class", selected ? "wp wp-selected" : "wp");
      svg.append(dot);
      const label = document.createElementNS(svg.namespaceURI, "text");
      label.textContent = String(index + 1);
      label.setAttribute("x", String(screen.x));
      label.setAttribute("y", String(screen.y + 4));
      label.setAttribute("text-anchor", "middle");
      label.setAttribute("class", "wp-label");
      svg.append(label);
    });
    if (home) {
      const screen = toScreen(home.lon, home.lat);
      const mark = document.createElementNS(svg.namespaceURI, "polygon");
      const x = screen.x;
      const y = screen.y;
      const size = 8;
      mark.setAttribute("points", `${x},${y - size} ${x + size},${y} ${x},${y + size} ${x - size},${y}`);
      mark.setAttribute("class", "home-mark");
      svg.append(mark);
    }
    if (craft) {
      const screen = toScreen(craft.lon, craft.lat);
      const group = document.createElementNS(svg.namespaceURI, "g");
      group.setAttribute("transform", `translate(${screen.x} ${screen.y})`);
      if (Number.isFinite(craft.heading)) {
        const nose = document.createElementNS(svg.namespaceURI, "polygon");
        nose.setAttribute("points", "0,-22 8,-8 0,-11 -8,-8");
        nose.setAttribute("class", "craft-nose");
        nose.setAttribute("transform", `rotate(${craft.heading})`);
        group.append(nose);
      }
      const dot = document.createElementNS(svg.namespaceURI, "circle");
      dot.setAttribute("r", "7");
      dot.setAttribute("class", "craft");
      group.append(dot);
      svg.append(group);
    }
    drawMeasure();
  }

  function drawMeasure() {
    if (measurePins.length === 0) return;
    if (measurePins.length === 2) {
      const from = toScreen(measurePins[0].lon, measurePins[0].lat);
      const to = toScreen(measurePins[1].lon, measurePins[1].lat);
      const line = document.createElementNS(svg.namespaceURI, "line");
      line.setAttribute("x1", String(from.x));
      line.setAttribute("y1", String(from.y));
      line.setAttribute("x2", String(to.x));
      line.setAttribute("y2", String(to.y));
      line.setAttribute("class", "measure-line");
      svg.append(line);
      const label = document.createElementNS(svg.namespaceURI, "text");
      label.textContent = formatMeters(haversine(measurePins[0], measurePins[1]));
      label.setAttribute("x", String((from.x + to.x) / 2));
      label.setAttribute("y", String((from.y + to.y) / 2 - 8));
      label.setAttribute("text-anchor", "middle");
      label.setAttribute("class", "measure-label");
      svg.append(label);
    }
    measurePins.forEach((point) => {
      const screen = toScreen(point.lon, point.lat);
      const pin = document.createElementNS(svg.namespaceURI, "circle");
      pin.setAttribute("cx", String(screen.x));
      pin.setAttribute("cy", String(screen.y));
      pin.setAttribute("r", "8");
      pin.setAttribute("class", "measure-pin");
      svg.append(pin);
    });
  }

  function syncMeasure() {
    clearPins.disabled = measurePins.length === 0;
    if (measurePins.length === 2) {
      distanceReadout.hidden = false;
      distanceReadout.textContent = formatMeters(haversine(measurePins[0], measurePins[1]));
      return;
    }
    distanceReadout.hidden = true;
    distanceReadout.textContent = "";
  }

  function updateScale() {
    const scaleFactor = TILE * 2 ** zoom;
    const metersPerDegLon = 111320 * Math.cos((center.lat * Math.PI) / 180);
    const metersPerPixel = metersPerDegLon / (scaleFactor / 360);
    const length = niceDistance(metersPerPixel * 100);
    const width = Math.max(24, Math.min(160, length / metersPerPixel));
    scaleLabel.textContent = formatMeters(length);
    scaleBar.style.width = `${width}px`;
  }

  function syncControls() {
    locate.disabled = fleet ? fleetCoords(fleet).length === 0 : !craft;
    zoomIn.disabled = zoom >= 18;
    zoomOut.disabled = zoom <= 12;
  }

  function render() {
    syncControls();
    updateScale();
    if (size().width < 8) return;
    renderTiles();
    renderOverlay();
  }

  function changeZoom(delta) {
    const next = Math.min(18, Math.max(12, zoom + delta));
    if (next === zoom) return;
    zoom = next;
    render();
  }

  function fitView(nextPoints) {
    const { width, height } = size();
    if (width < 8 || height < 8) return false;
    if (nextPoints.length === 0) {
      zoom = 15;
      center = { lon: 140.455399, lat: 35.905181 };
      render();
      return;
    }
    const pad = 48;
    let chosen = 12;
    for (let level = 17; level >= 12; level -= 1) {
      const projected = nextPoints.map((point) => project(point.lon, point.lat, level));
      const minX = Math.min(...projected.map((point) => point.x));
      const maxX = Math.max(...projected.map((point) => point.x));
      const minY = Math.min(...projected.map((point) => point.y));
      const maxY = Math.max(...projected.map((point) => point.y));
      chosen = level;
      if (maxX - minX <= width - pad * 2 && maxY - minY <= height - pad * 2) break;
    }
    zoom = chosen;
    const projected = nextPoints.map((point) => project(point.lon, point.lat, zoom));
    const cx = (Math.min(...projected.map((point) => point.x)) + Math.max(...projected.map((point) => point.x))) / 2;
    const cy = (Math.min(...projected.map((point) => point.y)) + Math.max(...projected.map((point) => point.y))) / 2;
    center = unproject(cx, cy, zoom);
    render();
    return true;
  }

  function fit(nextPoints) {
    points = nextPoints;
    fitView(nextPoints);
  }

  function keepMapStill(event) {
    event.stopPropagation();
  }

  locate.addEventListener("pointerdown", keepMapStill);
  zoomBox.addEventListener("pointerdown", keepMapStill);
  locate.addEventListener("click", () => {
    if (fleet) {
      fitView(fleetCoords(fleet));
      return;
    }
    if (!craft) return;
    center = { lon: craft.lon, lat: craft.lat };
    render();
  });
  zoomIn.addEventListener("click", () => changeZoom(1));
  zoomOut.addEventListener("click", () => changeZoom(-1));

  root.addEventListener(
    "wheel",
    (event) => {
      event.preventDefault();
      changeZoom(event.deltaY < 0 ? 1 : -1);
    },
    { passive: false },
  );

  function clientToLonLat(clientX, clientY) {
    const rect = root.getBoundingClientRect();
    const origin = project(center.lon, center.lat, zoom);
    return unproject(
      origin.x - size().width / 2 + (clientX - rect.left),
      origin.y - size().height / 2 + (clientY - rect.top),
      zoom,
    );
  }

  function hitCraft(clientX, clientY) {
    if (!fleet) return null;
    const rect = root.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    let found = null;
    for (const track of fleet) {
      if (!track.craft) continue;
      const screen = toScreen(track.craft.lon, track.craft.lat);
      if (Math.hypot(screen.x - x, screen.y - y) <= 18) found = track.id;
    }
    return found;
  }

  function updateFleetHover(event) {
    if (!fleet) {
      hoveredFleetId = null;
      root.style.cursor = "";
      return;
    }
    const next = hitCraft(event.clientX, event.clientY);
    root.style.cursor = next ? "pointer" : "";
    if (next === hoveredFleetId) return;
    hoveredFleetId = next;
    renderOverlay();
  }

  function hitPointList(list, clientX, clientY, radius) {
    const rect = root.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    let found = -1;
    list.forEach((point, index) => {
      const screen = toScreen(point.lon, point.lat);
      if (Math.hypot(screen.x - x, screen.y - y) <= radius) found = index;
    });
    return found;
  }

  function hitWaypoint(clientX, clientY) {
    return hitPointList(points, clientX, clientY, 14);
  }

  function setMeasuring(next) {
    measuring = next;
    measureButton.classList.toggle("is-on", measuring);
    measureButton.setAttribute("aria-pressed", String(measuring));
    root.classList.toggle("is-measuring", measuring);
  }

  measureButton.addEventListener("click", () => {
    setMeasuring(!measuring);
  });
  clearPins.addEventListener("click", () => {
    measurePins = [];
    syncMeasure();
    renderOverlay();
  });

  root.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    if (event.target.closest("button, .map-tools, .map-scale")) return;
    const polygonIndex = editPolygon && !measuring ? hitPointList(polygon, event.clientX, event.clientY, 12) : -1;
    if (polygonIndex >= 0) {
      pointDrag = { kind: "polygon", index: polygonIndex, x: event.clientX, y: event.clientY, moved: false };
      root.setPointerCapture(event.pointerId);
      return;
    }
    const index = planner && !editPolygon && !measuring ? hitWaypoint(event.clientX, event.clientY) : -1;
    if (index >= 0) {
      pointDrag = { kind: "route", index, x: event.clientX, y: event.clientY, moved: false };
      root.setPointerCapture(event.pointerId);
      return;
    }
    drag = { x: event.clientX, y: event.clientY, lon: center.lon, lat: center.lat, moved: false };
    root.setPointerCapture(event.pointerId);
  });
  root.addEventListener("pointermove", (event) => {
    updateFleetHover(event);
    if (pointDrag) {
      if (Math.hypot(event.clientX - pointDrag.x, event.clientY - pointDrag.y) > 4) pointDrag.moved = true;
      if (!pointDrag.moved) return;
      const next = clientToLonLat(event.clientX, event.clientY);
      const list = pointDrag.kind === "polygon" ? polygon : points;
      const point = list[pointDrag.index];
      if (!point) return;
      point.lon = next.lon;
      point.lat = next.lat;
      renderOverlay();
      if (pointDrag.kind === "polygon") planner?.onPolygonMove?.(pointDrag.index, next.lon, next.lat);
      else planner?.onMove?.(pointDrag.index, next.lon, next.lat);
      return;
    }
    if (!drag) return;
    if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) > 4) drag.moved = true;
    const start = project(drag.lon, drag.lat, zoom);
    center = unproject(start.x - (event.clientX - drag.x), start.y - (event.clientY - drag.y), zoom);
    render();
  });
  root.addEventListener("pointerup", (event) => {
    if (pointDrag) {
      const index = pointDrag.index;
      const moved = pointDrag.moved;
      pointDrag = null;
      if (!moved) planner?.onSelect?.(index);
      return;
    }
    if (drag && !drag.moved) {
      const next = clientToLonLat(event.clientX, event.clientY);
      if (measuring) {
        if (measurePins.length >= 2) measurePins = [];
        measurePins.push({ lat: next.lat, lon: next.lon });
        syncMeasure();
        renderOverlay();
        if (measurePins.length >= 2) setMeasuring(false);
      } else planner?.onClick?.(next.lon, next.lat);
    }
    drag = null;
  });
  root.addEventListener("pointerleave", () => {
    if (!hoveredFleetId) return;
    hoveredFleetId = null;
    root.style.cursor = "";
    if (fleet) renderOverlay();
  });
  root.addEventListener("pointercancel", () => {
    drag = null;
    pointDrag = null;
  });

  syncControls();
  new ResizeObserver(() => {
    if (points.length === 0) render();
  }).observe(root);

  function centerOnCraft() {
    if (!craft) return;
    center = { lon: craft.lon, lat: craft.lat };
    render();
  }

  return {
    setRoute(nextPoints, options = {}) {
      points = nextPoints;
      if (selectedIndex >= points.length) selectedIndex = points.length - 1;
      if (options.fit === false) {
        render();
        return;
      }
      fit(nextPoints);
    },
    setSelected(index) {
      selectedIndex = index;
      renderOverlay();
    },
    setPlanner(next) {
      planner = next;
    },
    setPolygon(next, options = {}) {
      polygon = next || [];
      outline = options.outline || [];
      editPolygon = Boolean(options.edit);
      render();
    },
    setCraft(nextCraft) {
      craft = nextCraft;
      syncControls();
      renderOverlay();
    },
    setHome(nextHome) {
      home = nextHome;
      renderOverlay();
    },
    setFleet(tracks) {
      fleet = tracks;
      syncControls();
      renderOverlay();
    },
    fitView,
    centerOn(point) {
      if (!point) return;
      center = { lon: point.lon, lat: point.lat };
      render();
    },
    centerOnCraft,
    redraw(options = {}) {
      if (options.fit === false) render();
      else fit(points);
    },
  };
}
