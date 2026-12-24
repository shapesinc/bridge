"use strict";
// macOS-only runtime acceptance with the actual helper, Accessibility and an
// owned test app. Needs a logged-in desktop whose test runner has Accessibility
// and Screen Recording: CI's mac-runtime job has both. A skip is not proof.
//
//   xcrun swiftc -parse-as-library scripts/mac/computer.swift scripts/mac/cursor.swift -o /tmp/computer
//   SHAPES_TEST_COMPUTER_HELPER=/tmp/computer node --test test/mac-computer-native.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

const helper = process.env.SHAPES_TEST_COMPUTER_HELPER;
const skipped = process.platform !== "darwin" ? "requires the actual macOS desktop"
  : !helper ? "requires a compiled helper (SHAPES_TEST_COMPUTER_HELPER)" : false;
const BUNDLE = "inc.shapes.test.open-panel-fixture";
const CONTROLS_BUNDLE = "inc.shapes.test.controls-fixture";
const PASSWORD_BUNDLE = "inc.shapes.test.password-fixture";
const HOSTED = Boolean(process.env.GITHUB_ACTIONS);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function native(request) {
  const run = spawnSync(helper, [], { input: JSON.stringify(request), timeout: 15000 });
  return JSON.parse(run.stdout.toString() || "{}");
}
function expected(view) {
  return { mode: "app", pid: view.app.pid, window_id: view.window_id, bounds: view.bounds,
    width: view.width, height: view.height, element_identities: view.element_identities };
}
function buildFixture(dir, bundle = BUNDLE, source = "open-panel-fixture.swift") {
  const app = path.join(dir, "OpenPanelFixture.app", "Contents");
  fs.mkdirSync(path.join(app, "MacOS"), { recursive: true });
  fs.writeFileSync(path.join(app, "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>OpenPanelFixture</string>
<key>CFBundleIdentifier</key><string>${bundle}</string>
<key>CFBundleName</key><string>OpenPanelFixture</string>
<key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>`);
  const built = spawnSync("xcrun", ["swiftc", path.join(__dirname, "fixtures", "mac", source),
    "-o", path.join(app, "MacOS", "OpenPanelFixture")], { timeout: 120000 });
  assert.equal(built.status, 0, built.stderr.toString());
  return path.join(app, "MacOS", "OpenPanelFixture");
}

test("a file is chosen in an Open sheet while a same-size window of the app is in front", { skip: skipped || HOSTED && "hosted Macs never list the Open panel's contents; run on a real one", timeout: 180000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shapes-open-panel-"));
  const folder = path.join(dir, "files"), out = path.join(dir, "chosen.txt");
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "another-file.txt"), "other");
  fs.writeFileSync(path.join(folder, "picker-target-file.txt"), "target");
  const child = spawn(buildFixture(dir), [out, folder], { stdio: "ignore" });
  t.after(() => { child.kill(); fs.rmSync(dir, { recursive: true, force: true }); });

  let windows = {};
  for (let i = 0; i < 40 && !windows.Open; i++) {
    await pause(250);
    const apps = native({ operation: "apps" });
    assert.equal(apps.success, true, JSON.stringify(apps));
    const app = apps.result.apps.find((entry) => entry.bundle_id === BUNDLE);
    windows = Object.fromEntries((app?.windows || []).map((w) => [w.title, w.window_id]));
  }
  assert.ok(windows["Fixture Target"] && windows["Fixture Decoy"] && windows.Open, "fixture windows and its Open sheet are listed");
  await pause(1500); // the other window has moved in front by now

  const observe = (title) => {
    const reply = native({ operation: "observe", app: BUNDLE, window_id: windows[title] });
    assert.equal(reply.success, true, JSON.stringify({ ...reply, result: undefined }));
    return reply.result;
  };
  const labels = (view) => view.elements.map((e) => e.label).filter(Boolean);

  // Each window answers with its own controls, though both share one frame.
  assert.ok(labels(observe("Fixture Decoy")).includes("Decoy One"));
  const target = observe("Fixture Target");
  assert.ok(labels(target).includes("Target One") && !labels(target).includes("Decoy One"), "the observed window, not the one in front");
  // The sheet belongs to its window: observing either shows the panel's controls.
  for (const title of ["Fixture Target", "Open"]) {
    const view = observe(title);
    assert.ok(labels(view).includes("Open") && labels(view).includes("Cancel"), `${title} lists the panel's buttons`);
    assert.ok(view.elements.some((e) => e.value === "picker-target-file.txt"), `${title} lists the folder's files`);
  }

  // Clicking a file's name selects its row; Open then returns that file.
  let view = observe("Fixture Target");
  const name = view.elements.find((e) => e.value === "picker-target-file.txt");
  let reply = native({ operation: "click", element: name.index, expected: expected(view) });
  assert.equal(reply.success, true, JSON.stringify(reply));
  assert.equal(reply.result.method, "accessibility_select");
  await pause(800);
  view = observe("Fixture Target");
  const open = view.elements.find((e) => e.label === "Open" && e.role === "Button");
  assert.notEqual(open.enabled, false, "Open is enabled once a file is selected");
  reply = native({ operation: "click", element: open.index, expected: expected(view) });
  assert.equal(reply.success, true, JSON.stringify(reply));
  for (let i = 0; i < 40 && !fs.existsSync(out); i++) await pause(250);
  assert.equal(fs.realpathSync(fs.readFileSync(out, "utf8")), fs.realpathSync(path.join(folder, "picker-target-file.txt")));
});

test("a password field is named, never read and never filled", { skip: skipped, timeout: 120000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shapes-password-")), out = path.join(dir, "held.json");
  const child = spawn(buildFixture(dir, PASSWORD_BUNDLE, "password-fixture.swift"), [out, "password"], { stdio: "ignore" });
  t.after(() => { child.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  for (let i = 0; i < 40 && !fs.existsSync(out); i++) await pause(250);
  await pause(500);
  const observe = () => {
    const reply = native({ operation: "observe", app: PASSWORD_BUNDLE });
    assert.equal(reply.success, true, JSON.stringify({ ...reply, result: undefined }));
    return reply.result;
  };
  const view = observe();
  const field = (label) => view.elements.find((e) => e.label === label);
  assert.equal(field("Password")?.role, "SecureTextField", JSON.stringify(view.elements));
  assert.equal(field("Password").value, undefined);
  for (const input of [{ operation: "set_text", element: field("Password").index, text: "leak" },
    { operation: "type", text: "leak" }, { operation: "press_key", keys: ["A"] }]) {
    const reply = native({ ...input, expected: expected(observe()) });
    assert.equal(reply.error_type, "secure_input", `${input.operation}: ${JSON.stringify(reply)}`);
  }
  await pause(500);
  assert.equal(JSON.parse(fs.readFileSync(out)).password, "fixture-start");
  // The ordinary field beside it still takes text.
  assert.equal(native({ operation: "set_text", element: field("Name").index, text: "Ada", expected: expected(observe()) }).success, true);
  await pause(500);
  assert.equal(JSON.parse(fs.readFileSync(out)).name, "Ada");
});

test("hidden tabs, long scrolls and refused text are reported as they are", { skip: skipped, timeout: 120000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shapes-controls-")), out = path.join(dir, "held.json");
  const child = spawn(buildFixture(dir, CONTROLS_BUNDLE, "controls-fixture.swift"), [out], { stdio: "ignore" });
  t.after(() => { child.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  for (let i = 0; i < 40 && !fs.existsSync(out); i++) await pause(250);
  await pause(800);
  const held = () => JSON.parse(fs.readFileSync(out));
  const windows = Object.fromEntries(native({ operation: "apps" }).result.apps
    .find((entry) => entry.bundle_id === CONTROLS_BUNDLE).windows.map((w) => [w.title, w.window_id]));
  const observe = (title) => native({ operation: "observe", app: CONTROLS_BUNDLE, window_id: windows[title] });
  const front = () => { const r = observe("Front Tab"); assert.equal(r.success, true, r.error); return r.result; };

  await t.test("a hidden tab never lists or presses the showing tab's controls", (s) => {
    if (!windows["Hidden Tab"]) return s.skip("this macOS does not list the hidden tab as a window");
    const reply = observe("Hidden Tab");
    if (!reply.success) return assert.equal(reply.error_type, "window_unavailable");
    assert.equal(reply.result.controls_unavailable, true);
    assert.deepEqual(reply.result.elements, []);
    const typed = native({ operation: "type", text: "x", expected: expected(reply.result) });
    assert.equal(typed.error_type, "window_unavailable");
  });
  await t.test("plain text and a box's state are readable without the picture", () => {
    const view = front();
    assert.ok(view.text.includes("Total: 42 tickets"), JSON.stringify(view.text));
    assert.equal(view.elements.find((e) => e.label === "Agree").on, true);
    assert.equal(view.more_elements, false);
  });
  await t.test("a scroll moves about as far as asked, and says when it can't", async () => {
    const view = front(), at = [200 * view.width / view.bounds.width, 150 * view.height / view.bounds.height];
    const reply = native({ operation: "scroll", point: at, dx: 0, dy: -600, expected: expected(view) });
    assert.equal(reply.success, true, JSON.stringify(reply));
    assert.equal(reply.result.scrolled, true);
    await pause(400);
    assert.ok(Math.abs(held().top - 600) < 60, `asked for 600, moved ${held().top}`);
    const end = native({ operation: "scroll", point: at, dx: 0, dy: 2000, expected: expected(front()) });
    assert.equal(end.result.scrolled, true);
    const stuck = native({ operation: "scroll", point: at, dx: 0, dy: 2000, expected: expected(front()) });
    assert.equal(stuck.result.scrolled, false);
  });
  await t.test("text a field did not keep is not called applied", async () => {
    const set = (text) => { const view = front();
      return native({ operation: "set_text", element: view.elements.find((e) => e.label === "Letters").index, text, expected: expected(view) }); };
    assert.equal(set("Ada").result.text_applied, true);
    assert.equal(set("1234").result.text_applied, false);
    await pause(300);
    assert.equal(held().letters, "Ada");
  });
});

// Chrome is only driven on a throwaway hosted Mac, never a person's own browser.
test("a web page's controls are listed on the first look", { skip: skipped || (!process.env.GITHUB_ACTIONS && "drives Chrome on hosted runners only"), timeout: 90000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shapes-chrome-")), page = path.join(dir, "page.html");
  fs.writeFileSync(page, "<title>Fixture Page</title><button>Buy the ticket</button><label>Seat <input></label>");
  const child = spawn("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    [`--user-data-dir=${dir}/profile`, "--no-first-run", "--no-default-browser-check", `file://${page}`], { stdio: "ignore" });
  t.after(() => child.kill());
  await pause(8000);
  const reply = native({ operation: "observe", app: "com.google.Chrome" });
  assert.equal(reply.success, true, reply.error);
  const labels = reply.result.elements.map((e) => e.label);
  assert.ok(labels.includes("Buy the ticket"), JSON.stringify({ title: reply.result.window_title, labels }));
});
