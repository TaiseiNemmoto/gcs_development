export function companionBase(url) {
  return url.trim().replace(/\/+$/, "");
}

export async function companionPost(base, path, body) {
  const url = `${companionBase(base)}${path}`;
  const init = {
    method: "POST",
    headers: { "Content-Type": "application/json" },
  };
  // 空の {} を送ると、本文を読まない経路の次の要求が {}GET になって失敗する。
  if (body !== undefined && body !== null && Object.keys(body).length > 0) {
    init.body = JSON.stringify(body);
  }
  let response;
  try {
    response = await fetch(url, init);
  } catch {
    try {
      response = await fetch(url, init);
    } catch {
      const error = new Error("通信できません");
      error.status = 0;
      throw error;
    }
  }
  let payload = {};
  try {
    payload = await response.json();
  } catch {
    payload = {};
  }
  if (!response.ok || payload.ok === false) {
    const error = new Error(typeof payload.error === "string" ? payload.error : "");
    error.status = response.status;
    throw error;
  }
  return payload;
}

export function formatCommandError(error) {
  const status = error.status ? `HTTP ${error.status}` : "通信失敗";
  return error.message ? `${status}  ${error.message}` : status;
}
