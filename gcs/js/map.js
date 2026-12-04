const TILE = 256;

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
  root.append(tiles, svg, credit, locate, zoomBox);

  let zoom = 15;
  let center = { lon: 140.455399, lat: 35.905181 };
  let points = [];
  let craft = null;
  let home = null;
  let fleet = null;
  let hoveredFleetId = null;
  let drag = null;
  let pointDrag = null;
  let selectedIndex = -1;
  let planner = null;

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
      return;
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
  }

  function syncControls() {
    locate.disabled = fleet ? fleetCoords(fleet).length === 0 : !craft;
    zoomIn.disabled = zoom >= 18;
    zoomOut.disabled = zoom <= 12;
  }

  function render() {
    syncControls();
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

  function hitWaypoint(clientX, clientY) {
    const rect = root.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    let found = -1;
    points.forEach((point, index) => {
      const screen = toScreen(point.lon, point.lat);
      if (Math.hypot(screen.x - x, screen.y - y) <= 14) found = index;
    });
    return found;
  }

  root.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    const index = planner ? hitWaypoint(event.clientX, event.clientY) : -1;
    if (index >= 0) {
      pointDrag = { index, x: event.clientX, y: event.clientY, moved: false };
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
      const point = points[pointDrag.index];
      if (!point) return;
      point.lon = next.lon;
      point.lat = next.lat;
      renderOverlay();
      planner?.onMove?.(pointDrag.index, next.lon, next.lat);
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
    if (drag && !drag.moved && planner) {
      const next = clientToLonLat(event.clientX, event.clientY);
      planner.onClick?.(next.lon, next.lat);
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
