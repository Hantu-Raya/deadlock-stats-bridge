// Remembers ShowRank's settings in the game's browser storage, which survives a restart. The profile page and the match
// HUD are separate Panorama windows, so each opens this page; `storage` events tell one what the other changed.
import { createStatus, startPage } from "./page-status.js?v=20261222-4";

export const SETTINGS_TITLE_PREFIX = "DLSET1:";
export const SETTINGS_PROTOCOL = 1;
const { publish } = createStatus(SETTINGS_TITLE_PREFIX, SETTINGS_PROTOCOL);
const REQUEST_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
export const TOPBAR_KEY = "dlsr:topbar-ranks";
const VALUES = ["on", "off"];

export function parseSettingsQuery(search) {
  const params = new URLSearchParams(typeof search === "string" ? search : "");
  const request = params.get("request") ?? "";
  const topbar = params.get("topbar");
  if (params.get("protocol") !== String(SETTINGS_PROTOCOL) || !REQUEST_PATTERN.test(request)) return null;
  if (topbar !== null && !VALUES.includes(topbar)) return null;
  return { request, topbar };
}

export function runSettings({
  documentRef = globalThis.document ?? null,
  locationRef = globalThis.location ?? null,
  storage = (() => { try { return globalThis.localStorage ?? null; } catch { return null; } })(),
  events = globalThis.window ?? null,
  signal,
} = {}) {
  const query = parseSettingsQuery(locationRef?.search ?? "");
  if (!query) {
    publish({ request: "", kind: "error", code: "invalid_query" }, documentRef, locationRef);
    return false;
  }
  const { request } = query;
  let change = 0;
  const report = () => {
    try {
      // Icons are on until someone turns them off.
      const topbar = storage.getItem(TOPBAR_KEY) === "off" ? "off" : "on";
      if (query.topbar !== null && change === 0 && topbar !== query.topbar) throw new Error("not stored");
      publish({ request, kind: "ready", topbar, change }, documentRef, locationRef);
      return true;
    } catch {
      publish({ request, kind: "error", code: "storage" }, documentRef, locationRef);
      return false;
    }
  };
  try {
    if (query.topbar !== null) storage.setItem(TOPBAR_KEY, query.topbar);
  } catch {
    /* report() finds that nothing was stored */
  }
  const stored = report();
  const changed = (event) => {
    if (event.key !== null && event.key !== TOPBAR_KEY) return;
    change += 1;
    report();
  };
  events?.addEventListener?.("storage", changed);
  signal?.addEventListener?.("abort", () => events?.removeEventListener?.("storage", changed), { once: true });
  return stored;
}

startPage((signal) => runSettings({ signal }));
