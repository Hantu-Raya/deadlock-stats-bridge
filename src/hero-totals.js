// Data page for the profile's hero list bars and All Time Stats. It draws nothing: Panorama reads the status title.
// Without `hero` it sends every hero's totals and the id of the most played one. With `hero` it sends that hero's healing, which the totals do not have.
import { ApiError, fetchEnvelope } from "./api.js?v=20261222-4";
import { HEROES, heroClass } from "./heroes.js?v=20261222-4";
import { readCache, writeCache } from "./page-cache.js?v=20261222-4";
import { createStatus, errorCode, startPage } from "./page-status.js?v=20261222-4";

export const TOTALS_TITLE_PREFIX = "DLHEROT1:";
export const TOTALS_PROTOCOL = 1;
// Hosts reject longer titles. The rest of the title needs up to 128 characters.
export const TOTALS_TITLE_LIMIT = 2048;
const MAX_ENCODED = TOTALS_TITLE_LIMIT - 128;
const { publish } = createStatus(TOTALS_TITLE_PREFIX, TOTALS_PROTOCOL);
const TTL_MS = 10 * 60 * 1000;
const CACHE_PREFIX = "dlht:v1:";
const MAX_CACHED = 24;
const ANALYTICS = "https://api.deadlock-api.com/v1/analytics";
const REQUEST_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const ACCOUNT_PATTERN = /^[1-9][0-9]{0,9}$/;
const MAX_ACCOUNT = 4294967295;
const ALL_HEROES = "all";
/** Order of the numbers in a title row, after the hero class. */
export const TOTAL_FIELDS = Object.freeze([
  "matches", "wins", "total_kills", "total_assists", "total_last_hits", "total_denies",
  "total_net_worth", "total_player_damage", "total_boss_damage",
]);

const invalidPayload = () => new ApiError("Deadlock API payload is invalid", { code: "invalid_payload" });
const count = (value) => Number.isSafeInteger(value) && value >= 0;

const heroIdOf = (name) => Number(Object.keys(HEROES).find((id) => heroClass(id) === name) ?? 0);

export function parseTotalsQuery(search) {
  const params = new URLSearchParams(typeof search === "string" ? search : "");
  const request = params.get("request") ?? "";
  const account = params.get("account_id") ?? "";
  const hero = params.get("hero");
  if (params.get("protocol") !== String(TOTALS_PROTOCOL) || !REQUEST_PATTERN.test(request)) return null;
  if (!ACCOUNT_PATTERN.test(account) || Number(account) > MAX_ACCOUNT) return null;
  if (hero === null || hero === ALL_HEROES) return { request, account, hero, heroId: 0 };
  const heroId = heroIdOf(hero);
  return heroId ? { request, account, hero, heroId } : null;
}

/** [hero class, ...TOTAL_FIELDS] per hero with a match, most played first. Unknown heroes are left out. */
export function normalizeTotals(data) {
  if (!Array.isArray(data)) throw invalidPayload();
  return data
    .filter((row) => row && heroClass(row.hero_id) && row.matches > 0 && TOTAL_FIELDS.every((field) => count(row[field])))
    .map((row) => [heroClass(row.hero_id), ...TOTAL_FIELDS.map((field) => row[field])])
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
}

/** "atlas.a.6.24,ghost.2.2.6" in base 36. Past the limit, which needs very many matches on every hero, the least played go. */
export function encodeTotals(rows) {
  const encoded = rows.map(([hero, ...numbers]) => [hero, ...numbers.map((value) => value.toString(36))].join("."));
  while (encoded.join(",").length > MAX_ENCODED) encoded.pop();
  return encoded.join(",");
}

async function loadCached(key, url, normalize, deps) {
  const cached = readCache(deps.storage, CACHE_PREFIX + key, TTL_MS, deps.now());
  if (cached !== null) return cached;
  const { data } = await fetchEnvelope(url, deps.fetchImpl, deps.signal);
  const value = normalize(data);
  writeCache(deps.storage, CACHE_PREFIX + key, value, deps.now(), { prefix: CACHE_PREFIX, max: MAX_CACHED });
  return value;
}

function averageHealing(data) {
  const average = data?.player_healing?.avg;
  if (!Number.isFinite(average) || average < 0) throw invalidPayload();
  return average;
}

export async function runHeroTotals({
  documentRef = globalThis.document ?? null,
  locationRef = globalThis.location ?? null,
  fetchImpl = globalThis.fetch,
  storage = (() => { try { return globalThis.localStorage ?? null; } catch { return null; } })(),
  now = () => Date.now(),
  signal,
} = {}) {
  const query = parseTotalsQuery(locationRef?.search ?? "");
  if (!query) {
    publish({ request: "", kind: "error", code: "invalid_query" }, documentRef, locationRef);
    return { ok: false, code: "invalid_query" };
  }
  const deps = { fetchImpl, storage, now, signal };
  const { request, account, hero, heroId } = query;
  try {
    const rows = await loadCached(account, `${ANALYTICS}/hero-stats?account_ids=${account}&min_unix_timestamp=0`, normalizeTotals, deps);
    if (hero === null) {
      publish({ request, kind: rows.length ? "ready" : "empty", favorite: rows.length ? heroIdOf(rows[0][0]) : 0, heroes: encodeTotals(rows) }, documentRef, locationRef);
      return { ok: true, heroes: rows.length };
    }
    const matches = rows.filter((row) => hero === ALL_HEROES || row[0] === hero).reduce((sum, row) => sum + row[1], 0);
    // The API gives the average per match over the same matches, so average times matches is the total.
    const average = matches === 0 ? 0 : await loadCached(
      `${account}:${hero}`,
      `${ANALYTICS}/player-stats/metrics?account_ids=${account}${heroId ? `&hero_ids=${heroId}` : ""}&min_unix_timestamp=0`,
      averageHealing,
      deps,
    );
    publish({ request, kind: "ready", hero, healing: Math.round(average * matches) }, documentRef, locationRef);
    return { ok: true };
  } catch (error) {
    if (signal?.aborted || error?.name === "AbortError") return { ok: false, code: "aborted" };
    const code = errorCode(error);
    publish({ request, kind: "error", code }, documentRef, locationRef);
    return { ok: false, code };
  }
}

startPage((signal) => runHeroTotals({ signal }));
