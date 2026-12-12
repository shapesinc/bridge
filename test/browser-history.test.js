"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { PassThrough } = require("node:stream");
const { createBrowserHistory, chromeFolder, scrub } = require("../src/browser-history");
const { createEmbeddedController } = require("../src/embedded");
const { parseRequest, serveEmbeddedProtocol } = require("../src/embedded-protocol");
const { makeSample } = require("./fixtures/sample-chrome");

// Bridge itself runs on Node 18; the apps bundle Node 22, which has SQLite.
const sqlite = (() => { try { return require("node:sqlite"); } catch { return null; } })();
const reads = { skip: !sqlite && "reading history needs Node 22.13 or newer" };
// Late enough in the day that the sample's noon visits are all in the past.
const NOW = new Date(2026, 5, 20, 18).getTime();
const REPLY_LIMIT = 64 * 1024;

function sample(t, options) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-history-test-"));
  const chrome = path.join(folder, "Chrome"), temporary = path.join(folder, "tmp");
  fs.mkdirSync(temporary);
  if (sqlite) makeSample(chrome, { now: NOW, ...options });
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  return { chrome, temporary, create: (more) => createBrowserHistory({ chrome, temporary, now: () => NOW, ...more }) };
}
function controllerWith(history) {
  const state = new Map();
  return createEmbeddedController({ read: (key) => state.get(key) || null, write: (key, value) => state.set(key, structuredClone(value)),
    remove: (key) => state.delete(key), runtime: { running: () => false, pid: () => null, start: async () => {}, stop: async () => {} }, history });
}
const account = (controller, userId = "owner-a", verified = true) => controller.updateAccount({ userId, deviceIds: [], verified });
const guesses = (...sites) => sites.map((site) => ({ sites: [site], phrases: [] }));
const rejectsCode = (promise, code) => assert.rejects(promise, (error) => error.code === code);
const bodyBytes = (value) => Buffer.byteLength(JSON.stringify(value).replaceAll("/", "\\/"));

test("Chrome's folder on each system", () => {
  assert.equal(chromeFolder({ platform: "darwin", home: "/Users/maya" }), path.join("/Users/maya", "Library", "Application Support", "Google", "Chrome"));
  assert.equal(chromeFolder({ platform: "win32", home: "C:\\Users\\maya", env: { LOCALAPPDATA: "C:\\Users\\maya\\AppData\\Local" } }),
    path.join("C:\\Users\\maya\\AppData\\Local", "Google", "Chrome", "User Data"));
});

test("no Chrome on this computer is an empty list, not an error", () => {
  assert.deepEqual(createBrowserHistory({ chrome: path.join(os.tmpdir(), "no-such-chrome") }).profiles(), []);
});

test("only profiles with history are listed, by name and address", reads, (t) => {
  assert.deepEqual(sample(t).create().profiles().sort((a, b) => a.id.localeCompare(b.id)), [
    { id: "Default", name: "Maya Torres", email: "maya@example.com" },
    { id: "Profile 1", name: "Sam Torres", email: "sam@example.com" },
  ]);
});

test("reads one profile's last 90 days and counts by separate days", reads, (t) => {
  const history = sample(t).create(), result = history.read("Default");
  assert.deepEqual(Object.keys(result).sort(), ["days", "from", "perDay", "summary", "to", "visits", "withheld"]);
  assert.equal(result.perDay.reduce((sum, [, pages]) => sum + pages, 0), result.visits);
  assert.equal(result.perDay.length, result.days);
  assert.equal(result.to, "Jun 20");
  assert.deepEqual(result.perDay.at(-1)[0], "Jun 20");
  const counted = history.count([...guesses("strava.com", "zillow.com", "oldhobby.example", "espn.com"), { sites: [], phrases: ["renew your passport"] }, { sites: [], phrases: ["pass"] }]);
  assert.equal(counted.active, result.days);
  assert.deepEqual(counted.counts.map((count) => count.days), [43, 1, 0, 0, 4, 0], "one busy day is one day, old pages and other profiles do not count, and a phrase matches whole words");
  assert.equal(counted.counts[0].recent, 15, "the last 30 days");
  assert.deepEqual(counted.counts[0].samples, ["Training Log | Strava"]);
  assert.match(result.summary, /flights to lisbon \(14 days\)/);
});

test("private sites, inboxes and addresses never leave the helper", reads, (t) => {
  const history = sample(t).create(), { summary, withheld } = history.read("Default");
  for (const secret of ["mail.google", "slack.com", "chase.com", "firstvalleybank", "cityhealth", "test results", "Messaging", "maya@example.com", "localhost", "Private project", "espn", "oldhobby", "doctor's note"]) {
    assert.ok(!summary.includes(secret), secret);
  }
  assert.match(summary, /linkedin\.com/, "the rest of a site with an inbox is still read");
  assert.equal(withheld, 70 * 5 + 55 * 5 + 11 * 2 + 6 + 2 + 5);
  assert.deepEqual(history.count(guesses("chase.com", "mail.google.com", "slack.com", "firstvalleybank.com")).counts.map((count) => count.days), [0, 0, 0, 0]);
  assert.equal(scrub("(3) Order 1234567 for maya@example.com at https://shop.example/a - "), "Order for at");
});

test("only a listed profile can be read, and every copy is deleted", reads, (t) => {
  const { create, chrome, temporary } = sample(t), history = create();
  for (const id of ["../Profile 1", "..", "/etc", "Profile 9", "Profile 2", ""]) assert.throws(() => history.read(id), id);
  fs.mkdirSync(path.join(temporary, "shapes-inc-history-crashed"));
  history.read("Default");
  assert.deepEqual(fs.readdirSync(temporary), []);
  fs.writeFileSync(path.join(chrome, "Profile 1", "History"), Buffer.alloc(200_000, 1));
  assert.throws(() => history.read("Profile 1"));
  assert.deepEqual(fs.readdirSync(temporary), []);
  assert.equal(history.count(guesses("figma.com")), null, "a failed read keeps nothing");
});

test("rows are dropped when nobody has asked for a while", reads, async (t) => {
  const history = sample(t).create({ idleMs: 40 });
  history.read("Default");
  assert.ok(history.count(guesses("figma.com")));
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(history.count(guesses("figma.com")), null);
});

test("the heaviest history still fits in one reply", reads, (t) => {
  const everyDay = Array.from({ length: 90 }, (_, day) => day), title = (seed) => `${seed}/${"漢/字🙂\"".repeat(40)}`;
  const heavy = Array.from({ length: 400 }, (_, index) => [`https://site-${index}.${"long-name.".repeat(5)}example/`, title(index), everyDay, 1, `${title(index)} search`]);
  const history = sample(t, { maya: heavy }).create(), result = history.read("Default");
  assert.ok(bodyBytes(result) < REPLY_LIMIT - 4096, `${bodyBytes(result)} bytes`);
  assert.ok(result.summary.length > 8000, "the limit is used, not just avoided");
  assert.equal(result.summary, result.summary.toWellFormed());
  const counted = history.count(Array.from({ length: 40 }, () => ({ sites: ["example"], phrases: ["search"] })));
  assert.ok(bodyBytes(counted) < REPLY_LIMIT - 1024, `${bodyBytes(counted)} bytes`);
});

test("the app's three questions need the verified account, not a connected computer", reads, async (t) => {
  const controller = controllerWith(sample(t).create());
  t.after(() => controller.dispose());
  const ask = { expectedUserId: "owner-a" };
  await rejectsCode(controller.listBrowserProfiles(ask), "account_unverified");
  await rejectsCode(controller.readBrowserHistory({ ...ask, profileId: "Default" }), "account_unverified");
  await account(controller);
  await rejectsCode(controller.listBrowserProfiles({ expectedUserId: "owner-b" }), "account_changed");
  assert.equal((await controller.listBrowserProfiles(ask)).profiles.length, 2);
  await rejectsCode(controller.countBrowserDays({ ...ask, guesses: guesses("figma.com") }), "browser_history_unavailable");
  await rejectsCode(controller.readBrowserHistory({ ...ask, profileId: "Profile 9" }), "browser_history_unavailable");
  await rejectsCode(controller.readBrowserHistory({ ...ask, profileId: 1 }), "invalid_request");
  await controller.readBrowserHistory({ ...ask, profileId: "Default" });
  const { active, counts } = await controller.countBrowserDays({ ...ask, guesses: [{ sites: ["figma.com"] }, { phrases: ["flights to lisbon"] }, {}] });
  assert.equal(active, 72);
  assert.deepEqual(counts.map((count) => count.days), [58, 14, 0], "answers come back in the same order");
  for (const bad of [null, "figma.com", [{ sites: "figma.com" }], [{ phrases: [1] }], Array(41).fill({})]) {
    await rejectsCode(controller.countBrowserDays({ ...ask, guesses: bad }), "invalid_request");
  }
});

test("what was read is dropped when the page, account or app goes away", reads, async (t) => {
  const history = sample(t).create(), controller = controllerWith(history);
  const ask = { expectedUserId: "owner-a" }, read = () => controller.readBrowserHistory({ ...ask, profileId: "Default" });
  await account(controller); await read();
  await account(controller);
  assert.ok(history.count([]), "checking the same account again keeps it");
  await controller.forgetBrowserHistory();
  assert.equal(history.count([]), null);
  await read(); await controller.detach();
  assert.equal(history.count([]), null);
  await read(); await account(controller, "owner-b");
  assert.equal(history.count([]), null);
  await account(controller); await read(); await account(controller, null, false);
  assert.equal(history.count([]), null);
  await account(controller); await read(); await controller.dispose();
  assert.equal(history.count([]), null);
});

test("the private protocol takes exactly these fields", () => {
  const request = (operation, params) => () => parseRequest(JSON.stringify({ version: 1, id: "request-1", operation, params }));
  for (const [operation, params] of [["listBrowserProfiles", { expectedUserId: "a" }], ["readBrowserHistory", { expectedUserId: "a", profileId: "Default" }],
    ["countBrowserDays", { expectedUserId: "a", guesses: [] }], ["forgetBrowserHistory", {}]]) {
    assert.doesNotThrow(request(operation, params));
    assert.throws(request(operation, { ...params, path: "/Users/maya" }), { code: "invalid_request" });
  }
  assert.throws(request("readBrowserHistory", { expectedUserId: "a" }), { code: "invalid_request" });
});

test("errors name no file, site or person", async () => {
  const input = new PassThrough(), output = new PassThrough(); let text = "";
  output.on("data", (part) => { text += part; });
  const controller = controllerWith({ profiles: () => [], clear() {}, read() { throw new Error("/Users/maya/History chase.com"); } });
  await account(controller);
  const protocol = serveEmbeddedProtocol({ input, output, controller });
  input.write(JSON.stringify({ version: 1, id: "r", operation: "readBrowserHistory", params: { expectedUserId: "owner-a", profileId: "Default" } }) + "\n");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(JSON.parse(text).error, { code: "browser_history_unavailable", message: "Could not read Chrome history on this computer." });
  await protocol.close();
});
