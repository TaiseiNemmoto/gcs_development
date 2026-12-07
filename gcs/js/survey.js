const EARTH_M_PER_DEG = 111320;
const MAX_POINTS = 300;

function project(point, origin) {
  return {
    x: (point.lon - origin.lon) * origin.mPerDegLon,
    y: (point.lat - origin.lat) * EARTH_M_PER_DEG,
  };
}

function unproject(point, origin) {
  return {
    lat: origin.lat + point.y / EARTH_M_PER_DEG,
    lon: origin.lon + point.x / origin.mPerDegLon,
  };
}

function rotate(point, angle) {
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return { x: point.x * cos + point.y * sin, y: -point.x * sin + point.y * cos };
}

function unrotate(point, angle) {
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return { x: point.x * cos - point.y * sin, y: point.x * sin + point.y * cos };
}

function longestEdgeAngle(polygon) {
  let best = 0;
  let length = -1;
  for (let index = 0; index < polygon.length; index += 1) {
    const start = polygon[index];
    const end = polygon[(index + 1) % polygon.length];
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const span = dx * dx + dy * dy;
    if (span > length) {
      length = span;
      best = Math.atan2(dy, dx);
    }
  }
  return best;
}

function spansAt(polygon, y) {
  const xs = [];
  for (let index = 0; index < polygon.length; index += 1) {
    const start = polygon[index];
    const end = polygon[(index + 1) % polygon.length];
    if (Math.abs(start.y - end.y) < 1e-6) {
      if (Math.abs(start.y - y) < 1e-4) xs.push(start.x, end.x);
      continue;
    }
    const crosses = (start.y <= y && end.y > y) || (end.y <= y && start.y > y);
    if (!crosses) continue;
    const ratio = (y - start.y) / (end.y - start.y);
    xs.push(start.x + ratio * (end.x - start.x));
  }
  xs.sort((a, b) => a - b);
  const spans = [];
  for (let index = 0; index + 1 < xs.length; index += 2) {
    if (xs[index + 1] - xs[index] > 1) spans.push([xs[index], xs[index + 1]]);
  }
  return spans;
}

function distance(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function hullPoints(points) {
  if (points.length < 3) return points.map((point) => ({ x: point.x, y: point.y }));
  const ordered = points.map((point) => ({ x: point.x, y: point.y })).sort((a, b) => a.x - b.x || a.y - b.y);
  const lower = [];
  const upper = [];
  for (const point of ordered) {
    while (lower.length >= 2 && turn(lower[lower.length - 2], lower[lower.length - 1], point) <= 0) lower.pop();
    lower.push(point);
  }
  for (let index = ordered.length - 1; index >= 0; index -= 1) {
    const point = ordered[index];
    while (upper.length >= 2 && turn(upper[upper.length - 2], upper[upper.length - 1], point) <= 0) upper.pop();
    upper.push(point);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper).map((point) => ({ x: point.x, y: point.y }));
}

function expandByPhoto(polygon, along, across) {
  const summed = [];
  for (const point of polygon) {
    summed.push({ x: point.x - along, y: point.y - across });
    summed.push({ x: point.x + along, y: point.y - across });
    summed.push({ x: point.x + along, y: point.y + across });
    summed.push({ x: point.x - along, y: point.y + across });
  }
  return hullPoints(summed);
}

function turn(origin, a, b) {
  return (a.x - origin.x) * (b.y - origin.y) - (a.y - origin.y) * (b.x - origin.x);
}

export function convexHull(points) {
  if (!Array.isArray(points) || points.length === 0) return [];
  if (points.length < 3) return points.map((point) => ({ lat: point.lat, lon: point.lon }));
  const originLat = points.reduce((sum, point) => sum + point.lat, 0) / points.length;
  const originLon = points.reduce((sum, point) => sum + point.lon, 0) / points.length;
  const origin = {
    lat: originLat,
    lon: originLon,
    mPerDegLon: EARTH_M_PER_DEG * Math.cos((originLat * Math.PI) / 180),
  };
  const ordered = points
    .map((point, index) => ({ ...project(point, origin), index }))
    .sort((a, b) => a.x - b.x || a.y - b.y);
  const lower = [];
  const upper = [];
  for (const point of ordered) {
    while (lower.length >= 2 && turn(lower[lower.length - 2], lower[lower.length - 1], point) <= 0) lower.pop();
    lower.push(point);
  }
  for (let index = ordered.length - 1; index >= 0; index -= 1) {
    const point = ordered[index];
    while (upper.length >= 2 && turn(upper[upper.length - 2], upper[upper.length - 1], point) <= 0) upper.pop();
    upper.push(point);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper).map((point) => ({ lat: points[point.index].lat, lon: points[point.index].lon }));
}

const EDGE_OUTSIDE = { flight: 0, photo: -0.5, ortho: 1 };

export function surveyGrid({ polygon, altitude, overlap, hfov, vfov, home, edge }) {
  if (!Array.isArray(polygon) || polygon.length < 3) return null;
  const alt = Number(altitude);
  const lap = Number(overlap) / 100;
  const horizontal = (Number(hfov) * Math.PI) / 180;
  const vertical = (Number(vfov) * Math.PI) / 180;
  if (!(alt > 0) || !(lap > 0 && lap < 1) || !(horizontal > 0 && horizontal < Math.PI) || !(vertical > 0 && vertical < Math.PI)) {
    return null;
  }
  const groundWidth = 2 * alt * Math.tan(horizontal / 2);
  const groundHeight = 2 * alt * Math.tan(vertical / 2);
  const lineSpacing = groundWidth * (1 - lap);
  const photoSpacing = groundHeight * (1 - lap);
  if (!(lineSpacing > 0.5) || !(photoSpacing > 0.1)) return null;

  const originLat = polygon.reduce((sum, point) => sum + point.lat, 0) / polygon.length;
  const originLon = polygon.reduce((sum, point) => sum + point.lon, 0) / polygon.length;
  const origin = {
    lat: originLat,
    lon: originLon,
    mPerDegLon: EARTH_M_PER_DEG * Math.cos((originLat * Math.PI) / 180),
  };
  const resolvedEdge = EDGE_OUTSIDE[edge] === undefined ? "ortho" : edge;
  const outside = EDGE_OUTSIDE[resolvedEdge];
  const local = polygon.map((point) => project(point, origin));
  const angle = longestEdgeAngle(local);
  const rotated = local.map((point) => rotate(point, angle));
  // 飛行範囲はエリアの内側に切り、写真の端を合わせるときだけ半枚分内側へ寄せる。
  const padAlong = resolvedEdge === "flight" ? 0 : groundHeight / 2;
  const padAcross = resolvedEdge === "flight" ? 0 : groundWidth / 2;
  const expandAlong = resolvedEdge === "flight" ? 0 : groundHeight * (outside + 0.5);
  const expandAcross = resolvedEdge === "flight" ? 0 : groundWidth * (outside + 0.5);
  const coverage = expandAlong === 0 && expandAcross === 0 ? rotated : expandByPhoto(rotated, expandAlong, expandAcross);
  const ys = coverage.map((point) => point.y);
  const minY = Math.min(...ys) + padAcross;
  const maxY = Math.max(...ys) - padAcross;
  if (!(maxY > minY) || coverage.length < 3) return null;

  const lines = [];
  for (let y = minY; y <= maxY + 0.01 && lines.length < MAX_POINTS / 2; y += lineSpacing) {
    const spans = spansAt(coverage, y)
      .map(([start, end]) => [start + padAlong, end - padAlong])
      .filter(([start, end]) => end - start > 2);
    for (const span of spans) {
      if (lines.length >= MAX_POINTS / 2) break;
      lines.push([
        { x: span[0], y },
        { x: span[1], y },
      ]);
    }
  }
  if (lines.length > 0 && lines.length < MAX_POINTS / 2 && maxY - lines[lines.length - 1][0].y > 1) {
    const spans = spansAt(coverage, maxY)
      .map(([start, end]) => [start + padAlong, end - padAlong])
      .filter(([start, end]) => end - start > 2);
    for (const span of spans) lines.push([{ x: span[0], y: maxY }, { x: span[1], y: maxY }]);
  }
  if (lines.length === 0) return null;

  let homeLocal = null;
  if (home && Number.isFinite(home.lat) && Number.isFinite(home.lon)) {
    homeLocal = rotate(project(home, origin), angle);
  }
  const forwardFirst = lines[0][0];
  const reverseFirst = lines[0][1];
  const reverse =
    homeLocal !== null && distance(homeLocal, reverseFirst) + 0.01 < distance(homeLocal, forwardFirst);
  const path = [];
  lines.forEach((line, index) => {
    const backward = reverse ? index % 2 === 0 : index % 2 === 1;
    const ordered = backward ? [line[1], line[0]] : line;
    path.push(unproject(unrotate(ordered[0], angle), origin));
    path.push(unproject(unrotate(ordered[1], angle), origin));
  });
  return {
    path,
    lineSpacing,
    photoSpacing,
    lineCount: lines.length,
    clipped: lines.length >= MAX_POINTS / 2,
    edge: resolvedEdge,
    offsetAlong: groundHeight * outside,
    offsetAcross: groundWidth * outside,
  };
}
