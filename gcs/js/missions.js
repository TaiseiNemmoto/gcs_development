let missions = [];

function isWaypoint(value) {
  return (
    value &&
    typeof value === "object" &&
    typeof value.lat === "number" &&
    typeof value.lon === "number" &&
    typeof value.alt === "number"
  );
}

function isMission(value) {
  return (
    value &&
    typeof value === "object" &&
    typeof value.id === "string" &&
    typeof value.name === "string" &&
    Array.isArray(value.waypoints) &&
    value.waypoints.every(isWaypoint)
  );
}

export function getMissions() {
  return missions;
}

export function findMission(id) {
  return missions.find((mission) => mission.id === id);
}

export async function saveMission(mission) {
  const creating = !mission.id;
  const response = await fetch(creating ? "/api/missions" : `/api/missions/${encodeURIComponent(mission.id)}`, {
    method: creating ? "POST" : "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: mission.name.trim(),
      flight: mission.flight,
      survey: mission.survey ?? null,
      waypoints: mission.waypoints,
    }),
  });
  if (!response.ok) throw new Error("ミッションを保存できません");
  const saved = await response.json();
  if (!isMission(saved)) throw new Error("ミッションを保存できません");
  missions = [...missions.filter((item) => item.id !== saved.id), saved].sort((a, b) =>
    a.name.localeCompare(b.name, "ja"),
  );
  return saved;
}

export async function deleteMission(id) {
  const response = await fetch(`/api/missions/${encodeURIComponent(id)}`, { method: "DELETE" });
  if (!response.ok) throw new Error("ミッションを削除できません");
  missions = missions.filter((mission) => mission.id !== id);
}

export async function loadMissions() {
  const response = await fetch("/api/missions");
  if (!response.ok) throw new Error("ミッションを読めません");
  const data = await response.json();
  if (!Array.isArray(data)) throw new Error("ミッションを読めません");
  missions = data.filter(isMission);
  return missions;
}
