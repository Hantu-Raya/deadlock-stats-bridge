import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

import {
  RANK_TITLE_PREFIX,
  buildChartSvg,
  groupPoints,
  monotonePath,
  buildHoverSvg,
  normalizeHistory,
  pointAt,
  pointDetails,
  normalizeRanks,
  parseRankQuery,
  runRankHistory,
} from "../src/rank-history.js";


class MemoryStorage {
  values = new Map();
  getItem(key) { return this.values.has(key) ? this.values.get(key) : null; }
  setItem(key, value) { this.values.set(key, String(value)); }
  removeItem(key) { this.values.delete(key); }
  key(index) { return [...this.values.keys()][index] ?? null; }
  get length() { return this.values.size; }
}

const RANK_ASSETS = Array.from({ length: 12 }, (_, tier) => ({
  tier,
  name: ["Obscurus", "Initiate", "Seeker", "Acolyte", "Sentinel", "Mystic", "Ritualist", "Emissary", "Oracle", "Phantom", "Ascendant", "Eternus"][tier],
  color: "#DDA326",
  images: { large_webp: `https://assets-bucket.deadlock-api.com/assets-api-res/images/ranks/rank${String(tier).padStart(2, "0")}_lg.webp` },
}));

function match(id, time, badge, mode = 4) {
  return { match_id: id, start_time: time, match_mode: mode, ranked_display_badge: badge, ranked_delta: 100 };
}

function query(overrides = {}) {
  return `?${new URLSearchParams({ protocol: "1", request: "q1", account_id: "487348881", group: "5", ...overrides })}`;
}

function jsonResponse(data, status = 200, headers = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: new Map(Object.entries({ "content-type": "application/json", ...headers })),
    text: async () => JSON.stringify(data),
  };
}

// Routes the two endpoints; `mh` is a body or a function returning a response, and `urls` records every call.
function router({ mh, urls = [] }) {
  const answer = (value) => (typeof value === "function" ? value() : jsonResponse(value));
  return async (url) => {
    urls.push(url);
    if (url.includes("/assets/ranks")) return jsonResponse(RANK_ASSETS);
    if (url.includes("/match-history")) return answer(mh);
    throw new Error(`unexpected url ${url}`);
  };
}

function page({ fetchImpl, search = query(), storage = new MemoryStorage(), now = () => 1_800_000_000_000 } = {}) {
  const documentRef = { title: "", body: { innerHTML: "" } };
  const locationRef = { search, hash: "" };
  const size = { width: 1000, height: 140 };
  const resizeTarget = new EventTarget();
  return {
    documentRef, locationRef, storage, size,
    resize(width, height) { Object.assign(size, { width, height }); resizeTarget.dispatchEvent(new Event("resize")); },
    run: (extra = {}) => runRankHistory({ documentRef, locationRef, fetchImpl, storage, now, viewport: () => ({ ...size }), resizeTarget, ...extra }),
    payload() {
      assert.ok(documentRef.title.startsWith(RANK_TITLE_PREFIX), documentRef.title);
      assert.equal(decodeURIComponent(locationRef.hash), documentRef.title, "fragment mirrors title");
      return JSON.parse(documentRef.title.slice(RANK_TITLE_PREFIX.length));
    },
  };
}

test("query parsing accepts only the four group sizes and canonical accounts", () => {
  assert.deepEqual(parseRankQuery(query()), { request: "q1", account: 487348881, group: 5, matches: false });
  for (const group of ["1", "10", "25"]) assert.equal(parseRankQuery(query({ group })).group, Number(group));
  for (const bad of [{ group: "3" }, { group: "" }, { account_id: "0" }, { account_id: "012" }, { account_id: "4294967296" }, { request: "a b" }, { protocol: "2" }]) {
    assert.equal(parseRankQuery(query(bad)), null, JSON.stringify(bad));
  }
});

test("history keeps ranked badged matches once, oldest first, as tier ordinals", () => {
  const points = normalizeHistory([
    match(3, 300, 115),
    match(1, 100, 96),
    match(2, 200, 0),
    match(4, 400, 121, 1),
    match(5, 500, 117),
    match(6, 600, 50),
    match(9, 900, 125),
    match(3, 300, 115),
    match(7, 700, 120),
    { match_id: "8", start_time: 800, match_mode: 4, ranked_display_badge: 113 },
  ]);
  assert.deepEqual(points.map((point) => point.slice(0, 2)), [[100, 54], [300, 65]], "badge 96 = Phantom 6 -> 54; 115 = Eternus 5 -> 65; invalid subranks, unranked and malformed rows are dropped");
  assert.throws(() => normalizeHistory({ not: "an array" }), /invalid/);
});

test("rank assets require tiers 1-11 with names, and icons come from the local thumbnails", () => {
  const ranks = normalizeRanks(RANK_ASSETS);
  assert.equal(ranks.length, 11);
  assert.deepEqual(ranks[8], { tier: 9, name: "Phantom", color: "#DDA326", icon: "./assets/ranks/tier09.webp" });
  assert.deepEqual(ranks.map((rank) => rank.icon), Array.from({ length: 11 }, (_, index) => `./assets/ranks/tier${String(index + 1).padStart(2, "0")}.webp`));
  assert.equal(normalizeRanks([{ tier: 9, name: "<b>", color: "red;}", images: { large_webp: "javascript:alert(1)" } }])[0].icon, "./assets/ranks/tier09.webp", "API image URLs are never used");
  assert.equal(normalizeRanks([{ tier: 9, name: "<b>", color: "red;}", images: {} }])[0].color, "");
  assert.equal(normalizeRanks([{ tier: 0, name: "Obscurus" }, { tier: 12, name: "Eternus" }]).length, 0, "tiers without a local file are dropped");
});

// Failure mode: the cheap endpoint drifts from the match list and the chart silently changes shape.
test("grouping averages ordinals in non-overlapping buckets and keeps the partial tail", () => {
  const points = [[1, 10], [2, 12], [3, 14], [4, 16], [5, 20]];
  assert.deepEqual(groupPoints(points, 1), points);
  assert.deepEqual(groupPoints(points, 2), [[2, 11], [4, 15], [5, 20]]);
  assert.deepEqual(groupPoints(points, 25), [[5, 14.4]]);
  assert.deepEqual(groupPoints([], 5), []);
});

test("monotone path never overshoots between neighbouring points", () => {
  const xs = [0, 10, 20, 30, 40];
  const ys = [50, 50, 10, 10, 30];
  const path = monotonePath(xs, ys);
  assert.match(path, /^M0,50 C/);
  const controls = [...path.matchAll(/(-?[\d.]+),(-?[\d.]+)/g)].map((m) => Number(m[2]));
  assert.ok(controls.every((y) => y >= 10 - 1e-9 && y <= 50 + 1e-9), "control points stay inside the data range");
});

test("svg escapes API text, labels each tier with its icon and keeps one marker per point", () => {
  const ranks = normalizeRanks(RANK_ASSETS.map((rank) => (rank.tier === 9 ? { ...rank, name: "<script>x</script>" } : rank)));
  const svg = buildChartSvg([[1_700_000_000, 50], [1_700_100_000, 54], [1_700_200_000, 56]], ranks, { width: 1000, height: 140 });
  assert.ok(!svg.includes("<script>"), "tier names are escaped");
  assert.equal((svg.match(/<circle [^>]*data-point/g) || []).length, 3, "short histories mark every point");
  assert.match(svg, /href="\.\/assets\/ranks\/tier09\.webp"/);
  assert.match(svg, /href="\.\/assets\/ranks\/tier10\.webp"/);
});

// Failure mode: a tier icon fetched from the CDN costs 50-90 KB each; a stale cache or API change must not bring it back.
test("the chart SVG references only local rank icons", () => {
  const points = [[1, 40], [2, 50], [3, 66]];
  const hrefs = (svg) => [...svg.matchAll(/href="([^"]*)"/g)].map((found) => found[1]);
  const fromApi = hrefs(buildChartSvg(points, normalizeRanks(RANK_ASSETS), { width: 1000, height: 140 }));
  assert.ok(fromApi.length >= 3, "icons are drawn");
  assert.ok(fromApi.every((href) => /^\.\/assets\/ranks\/tier(0[1-9]|1[01])\.webp$/.test(href)), fromApi.join());
  const stale = normalizeRanks(RANK_ASSETS).map((rank) => ({ ...rank, icon: RANK_ASSETS[rank.tier].images.large_webp }));
  assert.deepEqual(hrefs(buildChartSvg(points, stale, { width: 1000, height: 140 })), [], "a CDN icon in a rank entry is not rendered");
  assert.doesNotMatch(buildChartSvg(points, stale, { width: 1000, height: 140 }), /#ffffff|#c4c9d0|#3fbf7f/i, "the chart uses stock cream and green");
});

// Failure modes: the callout shows a group average instead of the latest real rank; long histories bury the
// line under hundreds of dots; a missing icon or name breaks the callout.
test("the current-rank callout names the latest match, and long histories mark only the latest point", () => {
  const ranks = normalizeRanks(RANK_ASSETS);
  const svg = buildChartSvg([[1, 50], [2, 53.4]], ranks, { width: 1000, height: 140, current: 56 });
  assert.match(svg, /data-current[^>]*>Ascendant 2</, "ordinal 56 is Ascendant 2, not the averaged 53.4 (Phantom 5)");
  const fallback = buildChartSvg([[1, 50], [2, 54]], ranks, { width: 1000, height: 140 });
  assert.match(fallback, /data-current[^>]*>Phantom 6</, "without a raw rank the callout uses the last point");
  const long = Array.from({ length: 120 }, (_, index) => [index, 50 + (index % 6)]);
  const dense = buildChartSvg(long, ranks, { width: 1000, height: 140 });
  assert.equal((dense.match(/<circle [^>]*data-point/g) || []).length, 1, "only the latest point is marked");
  const bare = buildChartSvg([[1, 50]], normalizeRanks([]), { width: 1000, height: 140, current: 50 });
  assert.match(bare, /data-current[^>]*>Rank 9 2</, "missing assets fall back to a tier number");
});

test("run fetches history and ranks once, renders, and reuses the cache for another group", async () => {
  const urls = [];
  const fetchImpl = router({
    urls,
    mh: RANKED,
  });
  const first = page({ fetchImpl });
  assert.deepEqual(await first.run(), { ok: true, points: 1 });
  assert.deepEqual(first.payload(), { v: 1, request: "q1", kind: "ready", points: 1 });
  assert.match(first.documentRef.body.innerHTML, /<svg /);
  assert.deepEqual(urls, [
    "https://api.deadlock-api.com/v1/assets/ranks",
    "https://api.deadlock-api.com/v1/players/487348881/match-history",
  ]);
  const second = page({ fetchImpl, storage: first.storage, search: query({ group: "1", request: "q2" }) });
  assert.deepEqual(await second.run(), { ok: true, points: 3 });
  assert.equal(urls.length, 2, "a group change inside the freshness window does not refetch");
  const later = page({ fetchImpl, storage: first.storage, now: () => 1_800_000_000_000 + 6 * 60 * 1000 });
  await later.run();
  assert.equal(urls.length, 3, "history older than five minutes is refetched; rank assets stay cached");
});

test("empty history and failures publish typed titles and visible text", async () => {
  const empty = page({ fetchImpl: async (url) => jsonResponse(url.includes("ranks") ? RANK_ASSETS : [match(1, 1, 0)]) });
  assert.deepEqual(await empty.run(), { ok: true, points: 0 });
  assert.deepEqual(empty.payload(), { v: 1, request: "q1", kind: "empty", points: 0 });
  assert.match(empty.documentRef.body.innerHTML, /No ranked matches/);
  for (const [fetchImpl, code] of [
    [async () => { throw new TypeError("offline"); }, "network_error"],
    [async () => jsonResponse({}, 429, { "retry-after": "30" }), "rate_limit"],
    [async () => jsonResponse({}, 500), "upstream_error"],
    [async (url) => jsonResponse(url.includes("ranks") ? RANK_ASSETS : { bad: true }), "invalid_payload"],
  ]) {
    const failed = page({ fetchImpl });
    assert.equal((await failed.run()).ok, false);
    assert.deepEqual(failed.payload(), { v: 1, request: "q1", kind: "error", code });
    assert.match(failed.documentRef.body.innerHTML, /Rank history unavailable/);
  }
  const invalid = page({ fetchImpl: async () => { throw new Error("must not fetch"); }, search: query({ group: "7" }) });
  await invalid.run();
  assert.deepEqual(invalid.payload(), { v: 1, request: "", kind: "error", code: "invalid_query" });
});

test("aborted page publishes nothing", async () => {
  const controller = new AbortController();
  const aborted = page({ fetchImpl: async () => { controller.abort(); const error = new Error("aborted"); error.name = "AbortError"; throw error; } });
  await aborted.run({ signal: controller.signal });
  assert.equal(aborted.documentRef.title, "");
});

// Failure modes: Panorama un-collapses the host in the same frame it loads the page, so the browser can
// start at 0x0 or a stale size; a cached page then renders before layout and stays mis-sized forever.
test("the chart redraws at the browser's current size and survives a zero-size start", async () => {
  const fetchImpl = async (url) => jsonResponse(url.includes("/assets/ranks") ? RANK_ASSETS : [match(1, 1_700_000_000, 96), match(2, 1_700_100_000, 101)]);
  const chart = page({ fetchImpl });
  chart.size.width = 0; chart.size.height = 0;
  await chart.run();
  assert.match(chart.documentRef.body.innerHTML, /<svg [^>]*width="1000" height="140"/, "a zero-size browser draws at the fallback size");
  const title = chart.documentRef.title;
  chart.resize(720, 166);
  assert.match(chart.documentRef.body.innerHTML, /<svg [^>]*width="720" height="166"/, "a resize redraws at the laid-out size");
  assert.equal(chart.documentRef.title, title, "a redraw does not republish the status");
  const failed = page({ fetchImpl: async () => jsonResponse({}, 500) });
  await failed.run();
  failed.resize(720, 166);
  assert.match(failed.documentRef.body.innerHTML, /Rank history unavailable/, "a resize never replaces the error text");
});

// Failure modes: the plot loses its 12% / 15% width insets at another size;
// an opaque surface rect survives and brightens the whole card under Panorama's screen blend.
test("the plot spans the shared 12% / 15% width insets and paints no opaque background", () => {
  const ranks = normalizeRanks(RANK_ASSETS);
  for (const [width, left, right] of [[1000, 120, 850], [1600, 192, 1360]]) {
    const svg = buildChartSvg([[1, 50], [2, 54]], ranks, { width, height: 132 });
    assert.match(svg, new RegExp(`<line data-baseline="1" x1="${left}" x2="${right}"`), `plot edges at ${width}px`);
    assert.doesNotMatch(svg, new RegExp(`<rect [^>]*width="${width}" height="132"`), "no full-size background rect");
  }
});

const RANKED = [match(1, 1_700_000_000, 96), match(2, 1_700_100_000, 101), match(3, 1_700_200_000, 104)];
const historyCalls = (urls) => urls.filter((url) => url.includes("-history")).map((url) => url.split("/").pop());

// Failure modes: an outage of the cheap endpoint blanks the tab; a retry on 429 doubles the load on a limited API.
// Failure mode: two sequential 20 s timeouts leave the Panorama tab waiting 40 s.

test("history comes only from match-history: a failure is reported without trying another endpoint", async () => {
  for (const [name, mh, code] of [
    ["not found", () => jsonResponse({}, 404), "upstream_error"],
    ["rate limited", () => jsonResponse({}, 429, { "retry-after": "30" }), "rate_limit"],
  ]) {
    const urls = [];
    const chart = page({ fetchImpl: router({ urls, mh }) });
    const result = await chart.run();
    assert.equal(result.ok, false, name);
    assert.equal(result.code, code, name);
    assert.deepEqual(historyCalls(urls), ["match-history"], name);
  }
});

test("the latest matches travel in the title only when the page is asked for them", async () => {
  const row = (id, extra) => ({ ...match(id, 1_700_000_000 + id, 96), hero_id: 7, match_duration_s: 1800, net_worth: 34567, player_team: 1, match_result: 1, player_match_outcome: 0, game_mode: 1, ...extra });
  const rows = [
    row(1, { match_result: 0 }), row(2, { match_mode: 1, ranked_display_badge: null }), row(3, { player_match_outcome: 5 }),
    row(4, { game_mode: 4, match_mode: 1 }), row(5, { hero_id: null }), ...[6, 7, 8, 9, 10, 11].map((id) => row(id)),
  ];
  const asked = page({ fetchImpl: router({ mh: rows }), search: query({ matches: "9" }) });
  assert.equal((await asked.run()).ok, true);
  assert.deepEqual(asked.payload().matches, [
    ...[11, 10, 9, 8, 7, 6].map((id) => [id, 7, 1_700_000_000 + id, 1800, 34567, 1, 4]),
    [4, 7, 1_700_000_004, 1800, 34567, 1, 9],
    [3, 7, 1_700_000_003, 1800, 34567, 2, 4],
    [2, 7, 1_700_000_002, 1800, 34567, 1, 1],
  ], "newest first, nine at most, unusable rows skipped");
  assert.ok(asked.documentRef.title.length <= 1024, `title is ${asked.documentRef.title.length} characters`);
  const cached = page({ fetchImpl: () => { throw new Error("cached"); }, storage: asked.storage, search: query({ group: "1", matches: "9" }) });
  await cached.run();
  assert.equal(cached.payload().matches.length, 9, "a group change keeps the matches without a request");
  const older = page({ fetchImpl: router({ mh: rows }) });
  await older.run();
  assert.equal("matches" in older.payload(), false, "released versions reject long titles, so they get none");
  const unranked = page({ fetchImpl: router({ mh: [row(2, { match_mode: 1, ranked_display_badge: null })] }), search: query({ matches: "9" }) });
  await unranked.run();
  assert.equal(unranked.payload().kind, "empty");
  assert.equal(unranked.payload().matches.length, 1, "a player without a rank still has a match history");
});

// The page's inline script asks for the history while the modules still load. How it could break: a second request for
// the same data, a request although fresh data is stored, or a malformed query reaching the API.
const EARLY = readFileSync(new URL("../rank-history.html", import.meta.url), "utf8").match(/<script>([\s\S]*?)<\/script>/)[1];
function early(search, stored = {}, now = 1_800_000_000_000) {
  const urls = [];
  const window = {};
  const localStorage = { getItem: (key) => stored[key] ?? null };
  const fetch = (url) => { urls.push(url); return Promise.resolve(jsonResponse(RANKED)); };
  runInNewContext(EARLY, { window, location: { search }, localStorage, fetch, URLSearchParams, JSON, Date: { now: () => now } });
  return { urls, window };
}

test("the early request is reused, so a page load still costs one history call", async () => {
  const started = early(query({ matches: "9" }));
  assert.deepEqual(started.urls, ["https://api.deadlock-api.com/v1/players/487348881/match-history"]);
  const urls = [];
  const chart = page({ fetchImpl: router({ urls, mh: () => { throw new Error("asked twice"); } }), search: query({ matches: "9" }) });
  assert.equal((await chart.run({ early: started.window.earlyHistory })).ok, true);
  assert.deepEqual(historyCalls(urls), []);
});

test("the early request respects stored data and rejects bad queries", () => {
  const key = "dlrh:history:v3:487348881";
  const now = 1_800_000_000_000;
  assert.equal(early(query(), { [key]: JSON.stringify({ t: now - 299_000, value: {} }) }, now).urls.length, 0, "fresh data needs no request");
  assert.equal(early(query(), { [key]: JSON.stringify({ t: now - 301_000, value: {} }) }, now).urls.length, 1, "old data is refreshed");
  for (const bad of [{ account_id: "1/../2" }, { account_id: "" }, { protocol: "2" }]) assert.equal(early(query(bad)).urls.length, 0, JSON.stringify(bad));
});

test("the page reports progress, with remembered matches at once, only to a host that asked for matches", async () => {
  const row = (id) => ({ ...match(id, 1_700_000_000 + id, 96), hero_id: 7, match_duration_s: 1800, net_worth: 1000, player_team: 1, match_result: 1, player_match_outcome: 0, game_mode: 1 });
  const titles = async (options) => {
    const seen = [];
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const chart = page({ ...options, fetchImpl: async (url) => { await gate; return router({ mh: [row(1), row(2)] })(url); } });
    const done = chart.run();
    await new Promise((resolve) => setImmediate(resolve));
    if (chart.documentRef.title) seen.push(chart.payload());
    release();
    await done;
    seen.push(chart.payload());
    return { seen, chart };
  };
  const first = await titles({ search: query({ matches: "9" }) });
  assert.deepEqual(first.seen[0], { v: 1, request: "q1", kind: "progress" });
  assert.equal(first.seen[1].kind, "ready");
  const later = await titles({ search: query({ matches: "9" }), storage: first.chart.storage, now: () => 1_800_000_000_000 + 60 * 60 * 1000 });
  assert.equal(later.seen[0].kind, "progress");
  assert.equal(later.seen[0].matches.length, 2, "matches from the last visit show while the new ones load");
  const older = await titles({});
  assert.equal(older.seen.length, 1, "a released version gets no progress titles");
});

test("the hover card describes one match, or a group of matches", () => {
  const ranks = normalizeRanks([]);
  const noon = Date.UTC(2026, 10, 3, 12) / 1000;
  const points = [[noon, 50, 1, 6, 12, 5, 8, 2040], [noon + 86400, 52, 0, 1, 3, 9, 4, 1800], [noon + 2 * 86400, 51, 1, 6, 6, 1, 3, 1500]];
  const single = buildHoverSvg(points, pointDetails(points, 1), ranks, 0);
  assert.match(single, />Win<\/tspan> as Abrams</);
  assert.match(single, />12 \/ 5 \/ 8 K \/ D \/ A, 34 min</);
  assert.match(single, />Nov 3, 2026</);
  assert.match(buildHoverSvg(points, pointDetails(points, 1), ranks, 1), />Loss<\/tspan> as Infernus</);
  const [group, rest] = pointDetails(points, 2);
  assert.deepEqual([group.matches, group.wins, group.losses, group.kda], [2, 1, 1, [7.5, 7, 6]]);
  assert.equal(rest.matches, 1, "the last group may be smaller");
  const grouped = buildHoverSvg([[noon + 86400, 51], [noon + 2 * 86400, 51]], [group, rest], ranks, 0);
  assert.match(grouped, /2 matches: .*1 won.*1 lost/);
  assert.match(grouped, />Nov 3 to Nov 4, 2026</);
});

test("the hover card follows the nearest point and stays inside the chart", () => {
  const points = Array.from({ length: 12 }, (_, index) => [1_700_000_000 + index * 86400, 50 + (index % 5)]);
  const details = pointDetails(points.map((point) => [...point, 1, 6, 1, 2, 3, 1200]), 1);
  const size = { width: 1000, height: 132 };
  assert.equal(pointAt(points, 136, 60, size), 0);
  assert.equal(pointAt(points, 840, 60, size), 11);
  assert.equal(pointAt(points, 40, 60, size), -1, "the rank names have no card");
  assert.equal(pointAt(points, 940, 60, size), -1, "the current rank has no card");
  points.forEach((_, index) => {
    const [, x, y, width, height] = /<rect x="([\d.]+)" y="([\d.]+)" width="(\d+)" height="(\d+)"/.exec(buildHoverSvg(points, details, [], index, size)).map(Number);
    assert.ok(x >= 0 && x + width <= 850 && y >= 0 && y + height <= 132, `card ${index} at ${x},${y}`);
  });
});
