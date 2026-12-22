import test from "node:test";
import assert from "node:assert/strict";
import { SETTINGS_TITLE_PREFIX, TOPBAR_KEY, parseSettingsQuery, runSettings } from "../src/settings.js";

// Two windows over one storage, like the profile page and the match HUD.
function windows({ broken = false } = {}) {
  const stored = new Map();
  const pages = [];
  const open = (search) => {
    const page = { document: { title: "" }, handler: null };
    const storage = {
      getItem: (key) => stored.get(key) ?? null,
      setItem: (key, value) => {
        if (broken) throw new Error("QuotaExceededError");
        stored.set(key, value);
        pages.forEach((other) => { if (other !== page) other.handler?.({ key }); });
      },
    };
    pages.push(page);
    page.stored = runSettings({ documentRef: page.document, locationRef: { search, hash: "" }, storage, events: { addEventListener: (_, handler) => { page.handler = handler; }, removeEventListener() {} } });
    page.payload = () => JSON.parse(page.document.title.slice(SETTINGS_TITLE_PREFIX.length));
    return page;
  };
  return { open, stored };
}
const query = (request, topbar) => `?protocol=1&request=${request}${topbar ? `&topbar=${topbar}` : ""}`;

test("only known values are accepted", () => {
  assert.deepEqual(parseSettingsQuery(query("a", "off")), { request: "a", topbar: "off" });
  for (const bad of ["", "?protocol=1&request=", "?protocol=2&request=a", query("a", "maybe")]) assert.equal(parseSettingsQuery(bad), null, bad);
});

test("icons are on until turned off, and the choice stays for the next start", () => {
  const { open, stored } = windows();
  assert.equal(open(query("a")).payload().topbar, "on");
  assert.equal(open(query("b", "off")).payload().topbar, "off");
  assert.equal(stored.get(TOPBAR_KEY), "off");
  assert.equal(open(query("c")).payload().topbar, "off");
});

test("a change in one window reaches the other, also back and forth", () => {
  const { open } = windows();
  const hud = open(query("hud"));
  open(query("p1", "off"));
  assert.deepEqual([hud.payload().topbar, hud.payload().request, hud.payload().change], ["off", "hud", 1]);
  open(query("p2", "on"));
  assert.deepEqual([hud.payload().topbar, hud.payload().change], ["on", 2], "each change gives a new title");
});

test("a choice that cannot be stored is reported", () => {
  const page = windows({ broken: true }).open(query("a", "off"));
  assert.equal(page.stored, false);
  assert.deepEqual([page.payload().kind, page.payload().code], ["error", "storage"]);
});
