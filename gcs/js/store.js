let vehicles = [];

function isVehicle(value) {
  if (!value || typeof value !== "object") return false;
  return (
    typeof value.id === "string" &&
    typeof value.name === "string" &&
    typeof value.model === "string" &&
    typeof value.companionUrl === "string" &&
    typeof value.note === "string" &&
    typeof value.createdAt === "string"
  );
}

export function getVehicles() {
  return vehicles;
}

export function getVehicle(id) {
  return vehicles.find((vehicle) => vehicle.id === id);
}

export async function loadVehicles() {
  const response = await fetch("/api/machines");
  if (!response.ok) throw new Error("機体を読めません");
  const data = await response.json();
  if (!Array.isArray(data)) throw new Error("機体を読めません");
  vehicles = data.filter(isVehicle);
  return vehicles;
}

export async function addVehicle(input) {
  const response = await fetch("/api/machines", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: input.name.trim(),
      model: input.model,
      companionUrl: input.companionUrl.trim(),
      note: input.note.trim(),
    }),
  });
  if (!response.ok) throw new Error("機体を保存できません");
  const vehicle = await response.json();
  if (!isVehicle(vehicle)) throw new Error("機体を保存できません");
  vehicles = [vehicle, ...vehicles.filter((item) => item.id !== vehicle.id)];
  return vehicle;
}

export async function updateVehicle(id, input) {
  const response = await fetch(`/api/machines/${encodeURIComponent(id)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: input.name.trim(),
      model: input.model,
      companionUrl: input.companionUrl.trim(),
      note: input.note.trim(),
    }),
  });
  if (!response.ok) throw new Error("機体を保存できません");
  const vehicle = await response.json();
  if (!isVehicle(vehicle)) throw new Error("機体を保存できません");
  vehicles = vehicles.map((item) => (item.id === id ? vehicle : item));
  return vehicle;
}

export async function deleteVehicle(id) {
  const response = await fetch(`/api/machines/${encodeURIComponent(id)}`, { method: "DELETE" });
  if (!response.ok) throw new Error("機体を削除できません");
  vehicles = vehicles.filter((vehicle) => vehicle.id !== id);
}
