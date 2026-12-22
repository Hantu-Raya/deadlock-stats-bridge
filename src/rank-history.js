// Display page for the ShowRank "Rank History" profile tab.
// Panorama reads only the status title. The mouse reaches the page for the hover card on the chart.
import { ApiError, fetchEnvelope } from "./api.js?v=20261222-3";
import { heroName } from "./heroes.js?v=20261222-3";
import { readCache, writeCache } from "./page-cache.js?v=20261222-3";
import { createStatus, errorCode, escapeText, startPage } from "./page-status.js?v=20261222-3";

export const RANK_TITLE_PREFIX = "DLRANKH1:";
export const RANK_PROTOCOL = 1;
const { publish, showMessage } = createStatus(RANK_TITLE_PREFIX, RANK_PROTOCOL);
export const GROUP_SIZES = Object.freeze([1, 5, 10, 25]);
export const HISTORY_TTL_MS = 5 * 60 * 1000;
// Matches older than HISTORY_TTL_MS may show while the new ones load.
const REMEMBERED_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const RANKS_TTL_MS = 60 * 60 * 1000;
const API_ORIGIN = "https://api.deadlock-api.com";
const HISTORY_PREFIX = "dlrh:history:v3:";
export const MATCH_ROWS = 9;
const RANKS_KEY = "dlrh:ranks:v2";
const MAX_HISTORY_ENTRIES = 8;
const REQUEST_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const ACCOUNT_PATTERN = /^[1-9][0-9]{0,9}$/;
const MAX_ACCOUNT = 4294967295;
const RANKED_MATCH_MODE = 4;
const MAX_TIER = 11;
const SUBRANKS = 6;
const ICON_DIR = "./assets/ranks/";
const ICON_PATTERN = /^\.\/assets\/ranks\/tier(0[1-9]|1[01])\.webp$/;

const invalidPayload = () => new ApiError("Deadlock API payload is invalid", { code: "invalid_payload" });

export function parseRankQuery(search) {
  let params;
  try { params = new URLSearchParams(typeof search === "string" ? search : ""); } catch { return null; }
  if (params.get("protocol") !== String(RANK_PROTOCOL)) return null;
  const request = params.get("request");
  const accountText = params.get("account_id");
  const group = Number(params.get("group"));
  if (typeof request !== "string" || !REQUEST_PATTERN.test(request)) return null;
  if (typeof accountText !== "string" || !ACCOUNT_PATTERN.test(accountText) || Number(accountText) > MAX_ACCOUNT) return null;
  if (!GROUP_SIZES.includes(group) || params.get("group") !== String(group)) return null;
  return { request, account: Number(accountText), group, matches: params.get("matches") === String(MATCH_ROWS) };
}

/** Badge 96 is tier 9 subrank 6. Returns the continuous ordinal (tier - 1) * 6 + subrank, or 0 when invalid. */
export function badgeOrdinal(badge) {
  if (!Number.isSafeInteger(badge)) return 0;
  const tier = Math.floor(badge / 10);
  const subrank = badge % 10;
  if (tier < 1 || tier > MAX_TIER || subrank < 1 || subrank > SUBRANKS) return 0;
  return (tier - 1) * SUBRANKS + subrank;
}

const NOT_SCORED = 5;
const count = (value) => Number.isSafeInteger(value) && value >= 0;
const matchResult = (row) => (row.player_match_outcome === NOT_SCORED ? 2 : row.match_result === row.player_team ? 1 : 0);
const DETAIL_FIELDS = ["hero_id", "player_kills", "player_deaths", "player_assists", "match_duration_s"];

/**
 * Ranked matches with a valid badge, deduplicated by match id, oldest first, as
 * [startTime, ordinal, result, heroId, kills, deaths, assists, duration_s]. result: 0 loss, 1 win, 2 not scored.
 */
export function normalizeHistory(data) {
  if (!Array.isArray(data)) throw invalidPayload();
  const byMatch = new Map();
  for (const row of data) {
    if (!row || typeof row !== "object" || row.match_mode !== RANKED_MATCH_MODE) continue;
    if (!Number.isSafeInteger(row.match_id) || !Number.isSafeInteger(row.start_time) || row.start_time <= 0) continue;
    const ordinal = badgeOrdinal(row.ranked_display_badge);
    if (ordinal && !byMatch.has(row.match_id)) byMatch.set(row.match_id, { id: row.match_id, point: [row.start_time, ordinal, matchResult(row), ...DETAIL_FIELDS.map((field) => (count(row[field]) ? row[field] : 0))] });
  }
  return [...byMatch.values()]
    .sort((a, b) => a.point[0] - b.point[0] || a.id - b.id)
    .map(({ point }) => point);
}

const STREET_BRAWL_GAME_MODE = 4;
const STREET_BRAWL = 9;

/**
 * The newest matches for the native match blocks, as
 * [match_id, hero_id, start_time, duration_s, net_worth, result, mode].
 * result: 0 loss, 1 win, 2 not scored. mode: the API match_mode, or 9 for Street Brawl.
 */
export function latestMatches(data) {
  if (!Array.isArray(data)) throw invalidPayload();
  return data
    .filter((row) => row && row.match_id > 0 && row.hero_id > 0 && row.start_time > 0 &&
      [row.match_id, row.hero_id, row.start_time, row.match_duration_s, row.net_worth, row.match_mode].every(count))
    .sort((a, b) => b.start_time - a.start_time || b.match_id - a.match_id)
    .slice(0, MATCH_ROWS)
    .map((row) => [
      row.match_id, row.hero_id, row.start_time, row.match_duration_s, row.net_worth,
      matchResult(row),
      row.game_mode === STREET_BRAWL_GAME_MODE ? STREET_BRAWL : row.match_mode,
    ]);
}

// Tier icons are 64 px thumbnails shipped with the page (tools/make-rank-thumbnails.mjs); the CDN has no small variant.
function tierIcon(tier) {
  return `${ICON_DIR}tier${String(tier).padStart(2, "0")}.webp`;
}

function localIcon(value) {
  return typeof value === "string" && ICON_PATTERN.test(value) ? value : "";
}

function safeColor(value) {
  return typeof value === "string" && /^#[0-9A-Fa-f]{6}$/.test(value) ? value : "";
}

export function normalizeRanks(data) {
  if (!Array.isArray(data)) throw invalidPayload();
  const ranks = [];
  for (const rank of data) {
    if (!rank || !Number.isSafeInteger(rank.tier) || rank.tier < 1 || rank.tier > MAX_TIER) continue;
    if (typeof rank.name !== "string" || !rank.name) continue;
    ranks.push({ tier: rank.tier, name: rank.name.slice(0, 32), color: safeColor(rank.color), icon: tierIcon(rank.tier) });
  }
  return ranks.sort((a, b) => a.tier - b.tier);
}

/** Non-overlapping buckets of `size` points, oldest first; each point sits at its bucket's last date. */
export function groupPoints(points, size) {
  if (size <= 1) return points.map(([time, ordinal]) => [time, ordinal]);
  const grouped = [];
  for (let start = 0; start < points.length; start += size) {
    const bucket = points.slice(start, start + size);
    const mean = bucket.reduce((sum, [, ordinal]) => sum + ordinal, 0) / bucket.length;
    grouped.push([bucket[bucket.length - 1][0], Math.round(mean * 100) / 100]);
  }
  return grouped;
}

/** What the hover card says about each point of groupPoints(points, size). */
export function pointDetails(points, size) {
  const details = [];
  for (let start = 0; start < points.length; start += size) {
    const bucket = points.slice(start, start + size);
    const mean = (index) => bucket.reduce((sum, point) => sum + point[index], 0) / bucket.length;
    details.push({
      matches: bucket.length,
      wins: bucket.filter((point) => point[2] === 1).length,
      losses: bucket.filter((point) => point[2] === 0).length,
      from: bucket[0][0],
      to: bucket.at(-1)[0],
      hero: bucket.length === 1 ? bucket[0][3] : 0,
      kda: [mean(4), mean(5), mean(6)],
      minutes: Math.round(mean(7) / 60),
    });
  }
  return details;
}

const round = (value) => Math.round(value * 100) / 100;

/** Fritsch-Carlson monotone cubic through strictly increasing xs; no overshoot between neighbours. */
export function monotonePath(xs, ys) {
  const n = xs.length;
  if (!n) return "";
  if (n === 1) return `M${round(xs[0])},${round(ys[0])}`;
  const slopes = [];
  for (let i = 0; i < n - 1; i += 1) slopes.push((ys[i + 1] - ys[i]) / (xs[i + 1] - xs[i]));
  const tangents = [slopes[0]];
  for (let i = 1; i < n - 1; i += 1) {
    tangents.push(slopes[i - 1] * slopes[i] <= 0 ? 0 : (slopes[i - 1] + slopes[i]) / 2);
  }
  tangents.push(slopes[n - 2]);
  for (let i = 0; i < n - 1; i += 1) {
    if (slopes[i] === 0) {
      tangents[i] = 0;
      tangents[i + 1] = 0;
      continue;
    }
    const a = tangents[i] / slopes[i];
    const b = tangents[i + 1] / slopes[i];
    const h = a * a + b * b;
    if (h > 9) {
      const t = 3 / Math.sqrt(h);
      tangents[i] = t * a * slopes[i];
      tangents[i + 1] = t * b * slopes[i];
    }
  }
  let path = `M${round(xs[0])},${round(ys[0])}`;
  for (let i = 0; i < n - 1; i += 1) {
    const dx = (xs[i + 1] - xs[i]) / 3;
    path += ` C${round(xs[i] + dx)},${round(ys[i] + tangents[i] * dx)} ${round(xs[i + 1] - dx)},${round(ys[i + 1] - tangents[i + 1] * dx)} ${round(xs[i + 1])},${round(ys[i + 1])}`;
  }
  return path;
}

function formatDate(seconds, withYear = false) {
  try {
    return new Date(seconds * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", ...(withYear ? { year: "numeric" } : {}) });
  } catch {
    return "";
  }
}

// Panorama screen-blends this page, so black is transparent. Plot edges are shares of the width so the
// gutters keep their proportions at any UI scale.
export const PLOT_LEFT_SHARE = 0.12;
export const PLOT_RIGHT_SHARE = 0.15;
// A deeper green than the UI accent: the user wants the line and fill to contrast with the bright text.
const ACCENT = "#69e799";
const INK = "#ffefd7";
const MUTED = "#c9bda9";
const MAX_MARKED_POINTS = 40;

// Mixes an API rank colour 35% toward cream so dim tiers (Phantom grey) stay readable over the scene.
function lift(color) {
  const match = /^#([0-9a-f]{6})$/i.exec(color || "");
  if (!match) return INK;
  const value = parseInt(match[1], 16);
  const ink = parseInt(INK.slice(1), 16);
  return `#${[16, 8, 0].map((shift) => Math.round(((value >> shift) & 255) * 0.65 + ((ink >> shift) & 255) * 0.35).toString(16).padStart(2, "0")).join("")}`;
}

function rankLabel(ordinal, ranks) {
  const rounded = Math.min(MAX_TIER * SUBRANKS, Math.max(1, Math.round(ordinal)));
  const tier = Math.floor((rounded - 1) / SUBRANKS) + 1;
  const rank = ranks.find((entry) => entry.tier === tier);
  return { rank, text: `${rank?.name || `Rank ${tier}`} ${rounded - (tier - 1) * SUBRANKS}` };
}

function chartLayout(points, width, height) {
  const w = Math.max(320, Math.round(width));
  const h = Math.max(90, Math.round(height));
  const left = Math.round(w * PLOT_LEFT_SHARE);
  const right = Math.round(w * PLOT_RIGHT_SHARE);
  const top = 12;
  const bottom = 24;
  const ordinals = points.map(([, ordinal]) => ordinal);
  const lowTier = Math.max(1, Math.floor((Math.min(...ordinals) - 1) / SUBRANKS) + 1);
  const highTier = Math.min(MAX_TIER, Math.floor((Math.max(...ordinals) - 1) / SUBRANKS) + 1);
  const lo = (lowTier - 1) * SUBRANKS + 0.5;
  const hi = highTier * SUBRANKS + 0.5;
  const plotW = w - left - right;
  const plotH = h - top - bottom;
  const plotBottom = top + plotH;
  const y = (ordinal) => top + plotH - ((ordinal - lo) / (hi - lo)) * plotH;
  const pad = 16;
  const xs = points.map((_, index) => (points.length === 1 ? left + plotW / 2 : left + pad + (index / (points.length - 1)) * (plotW - 2 * pad)));
  const ys = points.map(([, ordinal]) => y(ordinal));
  const bandH = plotH / (highTier - lowTier + 1);
  return { w, h, left, top, plotW, plotH, plotBottom, lowTier, highTier, bandH, ordinals, xs, ys, y };
}

// Layout: tier icons and names in the left gutter, tier bands behind a green line and area, and the latest
// real rank (not a group average) as a callout in the right gutter.
export function buildChartSvg(points, ranks, { width = 1000, height = 140, current } = {}) {
  const { w, h, left, top, plotW, plotH, plotBottom, lowTier, highTier, bandH, ordinals, xs, ys, y } = chartLayout(points, width, height);
  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" font-family="Radiance, Segoe UI, sans-serif">`,
    `<defs><linearGradient id="area" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${ACCENT}" stop-opacity="0.22"/><stop offset="1" stop-color="${ACCENT}" stop-opacity="0"/></linearGradient></defs>`,
  ];
  for (let tier = lowTier; tier <= highTier; tier += 1) {
    const rank = ranks.find((entry) => entry.tier === tier);
    const bandTop = y(tier * SUBRANKS + 0.5);
    const center = bandTop + bandH / 2;
    if ((tier - lowTier) % 2 === 0) {
      parts.push(`<rect x="${left}" y="${round(bandTop)}" width="${plotW}" height="${round(bandH)}" fill="${INK}" fill-opacity="0.035"/>`);
    }
    if (tier > lowTier) {
      parts.push(`<line x1="${left}" x2="${left + plotW}" y1="${round(bandTop + bandH)}" y2="${round(bandTop + bandH)}" stroke="${INK}" stroke-opacity="0.14"/>`);
    }
    const size = Math.min(24, bandH - 2);
    const icon = localIcon(rank?.icon);
    if (icon && size >= 10) {
      parts.push(`<image href="${icon}" x="10" y="${round(center - size / 2)}" width="${round(size)}" height="${round(size)}"/>`);
    }
    if (bandH >= 13) {
      parts.push(`<text x="40" y="${round(center + 4.5)}" fill="${lift(rank?.color)}" font-size="12" font-weight="800" letter-spacing="1">${escapeText((rank?.name || `Rank ${tier}`).toUpperCase())}</text>`);
    }
  }
  parts.push(`<line data-baseline="1" x1="${left}" x2="${left + plotW}" y1="${plotBottom}" y2="${plotBottom}" stroke="${INK}" stroke-opacity="0.22"/>`);
  const line = monotonePath(xs, ys);
  if (points.length > 1) {
    parts.push(`<path d="${line} L${round(xs.at(-1))},${plotBottom} L${round(xs[0])},${plotBottom} Z" fill="url(#area)"/>`);
  }
  parts.push(`<path d="${line}" fill="none" stroke="${ACCENT}" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/>`);
  const last = points.length - 1;
  points.forEach((_, index) => {
    if (index !== last && points.length > MAX_MARKED_POINTS) return;
    if (index === last) {
      parts.push(`<circle cx="${round(xs[index])}" cy="${round(ys[index])}" r="9" fill="${ACCENT}" fill-opacity="0.18"/>`);
      parts.push(`<circle data-point="${index}" cx="${round(xs[index])}" cy="${round(ys[index])}" r="5" fill="${ACCENT}"/>`);
    } else {
      parts.push(`<circle data-point="${index}" cx="${round(xs[index])}" cy="${round(ys[index])}" r="2.5" fill="#000000" stroke="${ACCENT}" stroke-width="1.5"/>`);
    }
  });
  const labelIndexes = new Set([0, last]);
  if (points.length >= 4) [1 / 3, 2 / 3].forEach((share) => labelIndexes.add(Math.round(last * share)));
  for (const index of [...labelIndexes].sort((a, b) => a - b)) {
    const anchor = points.length === 1 ? "middle" : index === 0 ? "start" : index === last ? "end" : "middle";
    parts.push(`<text x="${round(xs[index])}" y="${h - 7}" fill="${MUTED}" font-size="12" font-weight="700" text-anchor="${anchor}">${escapeText(formatDate(points[index][0]))}</text>`);
  }
  const callout = rankLabel(Number.isFinite(current) ? current : ordinals.at(-1), ranks);
  const cx = left + plotW + 16;
  const cy = top + plotH / 2;
    parts.push(`<text x="${cx}" y="${round(cy - 16)}" fill="${MUTED}" font-size="11" font-weight="800" letter-spacing="1.5">CURRENT</text>`);
  const calloutIcon = localIcon(callout.rank?.icon);
  if (calloutIcon) {
    parts.push(`<image href="${calloutIcon}" x="${cx}" y="${round(cy - 8)}" width="30" height="30"/>`);
  }
  parts.push(`<text data-current="1" x="${calloutIcon ? cx + 36 : cx}" y="${round(cy + 13)}" fill="${lift(callout.rank?.color)}" font-size="17" font-weight="800">${escapeText(callout.text)}</text>`);
  parts.push("</svg>");
  return parts.join("");
}

const CARD_WIDTH = 216;
const CARD_HEIGHT = 86;
const CARD_FILL = "#1c2622";
const LOSS = "#ee5945";

function detailLines(detail) {
  const kda = detail.kda.map((value) => (detail.matches === 1 ? String(value) : value.toFixed(1))).join(" / ");
  if (detail.matches === 1) {
    const result = [["Loss", LOSS], ["Win", ACCENT], ["Not scored", INK]][detail.wins ? 1 : detail.losses ? 0 : 2];
    const hero = heroName(detail.hero);
    return [
      `<tspan fill="${result[1]}">${result[0]}</tspan>${hero ? ` as ${escapeText(hero)}` : ""}`,
      `${kda} K / D / A, ${detail.minutes} min`,
      formatDate(detail.to, true),
    ];
  }
  const from = formatDate(detail.from);
  const to = formatDate(detail.to, true);
  return [
    `${detail.matches} matches: <tspan fill="${ACCENT}">${detail.wins} won</tspan>, <tspan fill="${LOSS}">${detail.losses} lost</tspan>`,
    `${kda} average K / D / A`,
    from === formatDate(detail.to) ? to : `${from} to ${to}`,
  ];
}

/** Index of the point nearest to x, or -1 when (x, y) is outside the plot. */
export function pointAt(points, x, y, { width = 1000, height = 140 } = {}) {
  const { h, left, plotW, xs } = chartLayout(points, width, height);
  if (!(x >= left && x <= left + plotW && y >= 0 && y <= h)) return -1;
  let nearest = 0;
  xs.forEach((value, index) => { if (Math.abs(value - x) < Math.abs(xs[nearest] - x)) nearest = index; });
  return nearest;
}

// The card is solid inside the page, so the line does not run through its text; the scene still shines through.
export function buildHoverSvg(points, details, ranks, index, { width = 1000, height = 140 } = {}) {
  const { w, h, left, top, plotW, plotBottom, xs, ys } = chartLayout(points, width, height);
  const x = xs[index];
  const y = ys[index];
  const cardX = x + 14 + CARD_WIDTH <= left + plotW ? x + 14 : Math.max(0, x - 14 - CARD_WIDTH);
  const cardY = Math.max(0, Math.min(h - CARD_HEIGHT, y - CARD_HEIGHT / 2));
  const { rank, text } = rankLabel(points[index][1], ranks);
  const icon = localIcon(rank?.icon);
  const title = details[index].matches === 1 ? text : `${text} average`;
  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" data-hover="${index}" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" font-family="Radiance, Segoe UI, sans-serif" style="position:absolute;left:0;top:0;pointer-events:none">`,
    `<line x1="${round(x)}" x2="${round(x)}" y1="${top}" y2="${plotBottom}" stroke="${INK}" stroke-opacity="0.4"/>`,
    `<circle cx="${round(x)}" cy="${round(y)}" r="6" fill="${INK}"/>`,
    `<rect x="${round(cardX)}" y="${round(cardY)}" width="${CARD_WIDTH}" height="${CARD_HEIGHT}" rx="3" fill="${CARD_FILL}"/>`,
  ];
  if (icon) parts.push(`<image href="${icon}" x="${round(cardX + 10)}" y="${round(cardY + 6)}" width="22" height="22"/>`);
  parts.push(`<text x="${round(cardX + (icon ? 38 : 10))}" y="${round(cardY + 22)}" fill="${lift(rank?.color)}" font-size="15" font-weight="800">${escapeText(title)}</text>`);
  detailLines(details[index]).forEach((line, row) => {
    parts.push(`<text x="${round(cardX + 10)}" y="${round(cardY + 42 + row * 17)}" fill="${row === 2 ? MUTED : INK}" font-size="13" font-weight="600">${line}</text>`);
  });
  parts.push("</svg>");
  return parts.join("");
}

async function loadRanks(deps) {
  const cached = readCache(deps.storage, RANKS_KEY, RANKS_TTL_MS, deps.now());
  if (cached) return cached;
  const { data } = await fetchEnvelope(`${API_ORIGIN}/v1/assets/ranks`, deps.fetchImpl, deps.signal);
  const ranks = normalizeRanks(data);
  writeCache(deps.storage, RANKS_KEY, ranks, deps.now());
  return ranks;
}

// match-history is the only endpoint with ranked badges; the lighter mmr-history was removed from the API.
async function loadHistory(account, deps, onWait) {
  const key = `${HISTORY_PREFIX}${account}`;
  const cached = readCache(deps.storage, key, HISTORY_TTL_MS, deps.now());
  if (cached) return cached;
  onWait(readCache(deps.storage, key, REMEMBERED_TTL_MS, deps.now()));
  const { data } = await fetchEnvelope(`${API_ORIGIN}/v1/players/${account}/match-history`, deps.fetchImpl, deps.signal);
  const history = { points: normalizeHistory(data), matches: latestMatches(data) };
  writeCache(deps.storage, key, history, deps.now(), { prefix: HISTORY_PREFIX, max: MAX_HISTORY_ENTRIES });
  return history;
}

export async function runRankHistory({
  documentRef = globalThis.document ?? null,
  locationRef = globalThis.location ?? null,
  fetchImpl = globalThis.fetch,
  storage = (() => { try { return globalThis.localStorage ?? null; } catch { return null; } })(),
  now = () => Date.now(),
  viewport = () => ({ width: globalThis.innerWidth, height: globalThis.innerHeight }),
  resizeTarget = globalThis.window ?? null,
  early = globalThis.window?.earlyHistory ?? null,
  signal,
} = {}) {
  const query = parseRankQuery(locationRef?.search ?? "");
  if (!query) {
    showMessage(documentRef, "Rank history unavailable.");
    publish({ request: "", kind: "error", code: "invalid_query" }, documentRef, locationRef);
    return { ok: false, code: "invalid_query" };
  }
  // The page's inline script may already have asked for the history; that response is used once.
  let pending = early;
  const reuseEarly = (url, options) => {
    if (pending?.url !== url) return fetchImpl(url, options);
    const { response } = pending;
    pending = null;
    return response;
  };
  const deps = { fetchImpl: reuseEarly, storage, now, signal };
  const onWait = (remembered) => {
    if (!query.matches) return;
    const matches = remembered?.matches?.length ? { matches: remembered.matches } : {};
    publish({ request: query.request, kind: "progress", ...matches }, documentRef, locationRef);
  };
  let ranks;
  let points;
  let matches;
  try {
    [ranks, { points, matches }] = await Promise.all([loadRanks(deps), loadHistory(query.account, deps, onWait)]);
  } catch (error) {
    if (signal?.aborted || error?.name === "AbortError") return { ok: false, code: "aborted" };
    const code = errorCode(error);
    showMessage(documentRef, code === "rate_limit" ? "Rank history unavailable: the stats service is busy." : "Rank history unavailable.");
    publish({ request: query.request, kind: "error", code }, documentRef, locationRef);
    return { ok: false, code };
  }
  if (signal?.aborted) return { ok: false, code: "aborted" };
  const extra = query.matches ? { matches } : {};
  const grouped = groupPoints(points, query.group);
  if (!grouped.length) {
    showMessage(documentRef, "No ranked matches with a rank yet.");
    publish({ request: query.request, kind: "empty", points: 0, ...extra }, documentRef, locationRef);
    return { ok: true, points: 0 };
  }
  const details = pointDetails(points, query.group);
  const measure = () => {
    const size = viewport();
    return { width: size.width || 1000, height: size.height || 140 };
  };
  let chart = "";
  let hovered = -1;
  const hover = (index, size = measure()) => {
    if (index === hovered) return;
    hovered = index;
    documentRef.body.innerHTML = chart + (index < 0 ? "" : buildHoverSvg(grouped, details, ranks, index, size));
  };
  // Panorama can load the page before laying out its panel, so draw at the current size and redraw on resize.
  const draw = () => {
    try {
      chart = buildChartSvg(grouped, ranks, { ...measure(), current: points.at(-1)[1] });
      hovered = -1;
      documentRef.body.innerHTML = chart;
    } catch {
      /* page is unloading */
    }
  };
  draw();
  resizeTarget?.addEventListener?.("resize", draw);
  documentRef.addEventListener?.("mousemove", (event) => {
    const size = measure();
    hover(pointAt(grouped, event.clientX, event.clientY, size), size);
  });
  documentRef.documentElement?.addEventListener?.("mouseleave", () => hover(-1));
  publish({ request: query.request, kind: "ready", points: grouped.length, ...extra }, documentRef, locationRef);
  return { ok: true, points: grouped.length };
}

startPage((signal) => runRankHistory({ signal }));
