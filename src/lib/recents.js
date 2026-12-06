const STORAGE_KEY = "meridian.recents";
export const MAX_RECENTS = 5;

function storageOf(storage) {
  try {
    return storage ?? globalThis.localStorage;
  } catch {
    return null;
  }
}

function isRecent(item) {
  if (!item || typeof item !== "object") return false;
  if (item.kind === "airport") return Boolean(item.id && item.code);
  if (item.kind === "flight") return Boolean(item.id && item.callsign);
  return false;
}

function normalizeRecent(item) {
  if (item.kind === "airport") {
    return {
      kind: "airport",
      id: String(item.id),
      code: String(item.code),
      name: item.name ? String(item.name) : "",
    };
  }
  return {
    kind: "flight",
    id: String(item.id).toLowerCase(),
    callsign: String(item.callsign),
    airline: item.airline ? String(item.airline) : "",
    country: item.country ? String(item.country) : "",
  };
}

function sameRecent(left, right) {
  return left.kind === right.kind && left.id === right.id;
}

export function readRecents(storage) {
  try {
    const parsed = JSON.parse(storageOf(storage)?.getItem(STORAGE_KEY) || "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isRecent).map(normalizeRecent).slice(0, MAX_RECENTS);
  } catch {
    return [];
  }
}

export function rememberRecent(entry, storage) {
  if (!isRecent(entry)) return readRecents(storage);
  const next = [normalizeRecent(entry), ...readRecents(storage).filter((item) => !sameRecent(item, entry))].slice(
    0,
    MAX_RECENTS,
  );
  try {
    storageOf(storage)?.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore quota / private-mode failures.
  }
  return next;
}

export function recentsToResults(recents) {
  if (!recents.length) return [];
  return [{ kind: "heading", text: "Recent" }, ...recents];
}
