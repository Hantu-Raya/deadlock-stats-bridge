import test from "node:test";
import assert from "node:assert/strict";
import { TOTAL_FIELDS, TOTALS_TITLE_LIMIT, TOTALS_TITLE_PREFIX, encodeTotals, normalizeTotals, parseTotalsQuery, runHeroTotals } from "../src/hero-totals.js";
import { HEROES } from "../src/heroes.js";

const row = (hero_id, matches, value = 40) => ({ hero_id, ...Object.fromEntries(TOTAL_FIELDS.map((field) => [field, value])), matches });
const response = (data) => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => data, text: async () => JSON.stringify(data) });

function page(search, data) {
  const calls = [];
  const stored = new Map();
  const storage = {
    get length() { return stored.size; }, key: (index) => [...stored.keys()][index] ?? null,
    getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value), removeItem: (key) => stored.delete(key),
  };
  const documentRef = { title: "" };
  const run = (query = search) => runHeroTotals({
    documentRef, locationRef: { search: query, hash: "" }, storage, now: () => 1_800_000_000_000,
    fetchImpl: async (url) => { calls.push(String(url)); return response(String(url).includes("/metrics") ? data.metrics : data.heroes); },
  });
  return { run, calls, payload: () => JSON.parse(documentRef.title.slice(TOTALS_TITLE_PREFIX.length)) };
}
const QUERY = "?protocol=1&request=r1&account_id=294822";

test("queries accept a known hero, all heroes or none", () => {
  assert.deepEqual(parseTotalsQuery(QUERY), { request: "r1", account: "294822", hero: null, heroId: 0 });
  assert.equal(parseTotalsQuery(`${QUERY}&hero=atlas`).heroId, 6);
  assert.equal(parseTotalsQuery(`${QUERY}&hero=all`).heroId, 0);
  for (const bad of ["", "?protocol=2&request=r&account_id=1", "?protocol=1&request=r&account_id=0", "?protocol=1&request=r&account_id=4294967296", `${QUERY}&hero=nobody`]) {
    assert.equal(parseTotalsQuery(bad), null, bad);
  }
});

test("totals drop unknown heroes and malformed rows, most played first", () => {
  const rows = normalizeTotals([row(6, 3), row(1, 9), row(999999, 5), { ...row(2, 4), wins: -1 }, null, row(3, 0)]);
  assert.deepEqual(rows.map((entry) => entry.slice(0, 2)), [["inferno", 9], ["atlas", 3]]);
  assert.equal(encodeTotals(rows.slice(1)), "atlas.3.14.14.14.14.14.14.14.14");
  assert.throws(() => normalizeTotals({}), /invalid/);
});

test("thousands of matches over every hero fit in one title, and more never exceed it", () => {
  const title = (scale) => {
    const total = { matches: 100, wins: 50, total_kills: 800, total_assists: 1100, total_last_hits: 18000, total_denies: 500, total_net_worth: 4000000, total_player_damage: 1600000, total_boss_damage: 400000 };
    const heroes = encodeTotals(normalizeTotals(Object.keys(HEROES).map((id) => ({ hero_id: Number(id), ...Object.fromEntries(Object.entries(total).map(([field, value]) => [field, value * scale])) }))));
    return { heroes: heroes.split(",").length, length: (TOTALS_TITLE_PREFIX + JSON.stringify({ v: 1, request: "z".repeat(16), kind: "ready", favorite: 99, heroes })).length };
  };
  assert.equal(title(1).heroes, Object.keys(HEROES).length);
  assert.ok(title(1).length <= TOTALS_TITLE_LIMIT && title(1000).length <= TOTALS_TITLE_LIMIT, JSON.stringify([title(1), title(1000)]));
});

test("one request serves the totals, and one more the healing of a chosen hero", async () => {
  const host = page(QUERY, { heroes: [row(6, 10), row(1, 30)], metrics: { player_healing: { avg: 1234.56 } } });
  await host.run();
  assert.deepEqual([host.payload().kind, host.payload().heroes.split(",").length, host.payload().favorite], ["ready", 2, 1]);
  await host.run(`${QUERY}&hero=atlas`);
  assert.deepEqual([host.payload().hero, host.payload().healing], ["atlas", 12346]);
  assert.equal(host.calls.length, 2, "the stored totals are used again");
  assert.match(host.calls[1], /hero_ids=6&min_unix_timestamp=0$/);
  await host.run(`${QUERY}&hero=all`);
  assert.equal(host.payload().healing, Math.round(1234.56 * 40));
  assert.doesNotMatch(host.calls[2], /hero_ids/);
});

test("no matches is empty, and a broken answer is an error", async () => {
  const none = page(QUERY, { heroes: [] });
  await none.run();
  assert.equal(none.payload().kind, "empty");
  const broken = page(QUERY, { heroes: { error: true } });
  await broken.run();
  assert.deepEqual([broken.payload().kind, broken.payload().code], ["error", "invalid_payload"]);
});
