const API_BASE = import.meta.env.VITE_API_BASE || "http://localhost:3101";

export function normalizeNick(nick) {
  return String(nick || "")
    .trim()
    .toLowerCase();
}

export async function getSipSettings(nick) {
  const res = await fetch(`${API_BASE}/api/users/${encodeURIComponent(nick)}/sip`);
  if (res.status === 404) {
    return null;
  }
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `Ошибка API ${res.status}`);
  }
  const data = await res.json();
  return data.sip;
}

export async function saveSipSettings(nick, sip) {
  const res = await fetch(`${API_BASE}/api/users/${encodeURIComponent(nick)}/sip`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(sip),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `Ошибка API ${res.status}`);
  }
  return res.json();
}
