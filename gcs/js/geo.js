const EARTH_RADIUS_M = 6371000;

export function haversine(a, b) {
  const φ1 = (a.lat * Math.PI) / 180;
  const φ2 = (b.lat * Math.PI) / 180;
  const Δφ = ((b.lat - a.lat) * Math.PI) / 180;
  const Δλ = ((b.lon - a.lon) * Math.PI) / 180;
  const h =
    Math.sin(Δφ / 2) ** 2 +
    Math.cos(φ1) * Math.cos(φ2) * Math.sin(Δλ / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function bearing(a, b) {
  const φ1 = (a.lat * Math.PI) / 180;
  const φ2 = (b.lat * Math.PI) / 180;
  const Δλ = ((b.lon - a.lon) * Math.PI) / 180;
  const y = Math.sin(Δλ) * Math.cos(φ2);
  const x =
    Math.cos(φ1) * Math.sin(φ2) -
    Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

export function measurePath(waypoints) {
  const cumulative = [0];
  for (let i = 1; i < waypoints.length; i += 1) {
    cumulative.push(cumulative[i - 1] + haversine(waypoints[i - 1], waypoints[i]));
  }
  return { total: cumulative[cumulative.length - 1] ?? 0, cumulative };
}

export function pointAt(waypoints, metric, progress) {
  const clamped = Math.min(1, Math.max(0, progress));
  if (waypoints.length === 0) {
    return { lat: 0, lon: 0, alt: 0, heading: 0, targetIndex: 0 };
  }
  if (waypoints.length === 1 || metric.total === 0) {
    const only = waypoints[0];
    return { lat: only.lat, lon: only.lon, alt: only.alt, heading: 0, targetIndex: 0 };
  }
  const distance = clamped * metric.total;
  let index = 1;
  while (index < metric.cumulative.length - 1 && metric.cumulative[index] < distance) {
    index += 1;
  }
  const start = waypoints[index - 1];
  const end = waypoints[index];
  const span = metric.cumulative[index] - metric.cumulative[index - 1];
  const ratio = span === 0 ? 0 : (distance - metric.cumulative[index - 1]) / span;
  return {
    lat: start.lat + (end.lat - start.lat) * ratio,
    lon: start.lon + (end.lon - start.lon) * ratio,
    alt: start.alt + (end.alt - start.alt) * ratio,
    heading: bearing(start, end),
    targetIndex: index,
  };
}
