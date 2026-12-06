"use strict";
// macOS-only runtime acceptance with the actual helper, Accessibility and an
// owned test app. Needs a logged-in desktop whose test runner has Accessibility
// and Screen Recording, so CI skips it; a skip is not proof.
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
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function native(request) {
  const run = spawnSync(helper, [], { input: JSON.stringify(request), timeout: 15000 });
  return JSON.parse(run.stdout.toString() || "{}");
}
function expected(view) {
  return { mode: "app", pid: view.app.pid, window_id: view.window_id, bounds: view.bounds,
    width: view.width, height: view.height, element_identities: view.element_identities };
}
function buildFixture(dir) {
  const app = path.join(dir, "OpenPanelFixture.app", "Contents");
  fs.mkdirSync(path.join(app, "MacOS"), { recursive: true });
  fs.writeFileSync(path.join(app, "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>OpenPanelFixture</string>
<key>CFBundleIdentifier</key><string>${BUNDLE}</string>
<key>CFBundleName</key><string>OpenPanelFixture</string>
<key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>`);
  const built = spawnSync("xcrun", ["swiftc", path.join(__dirname, "fixtures", "mac", "open-panel-fixture.swift"),
    "-o", path.join(app, "MacOS", "OpenPanelFixture")], { timeout: 120000 });
  assert.equal(built.status, 0, built.stderr.toString());
  return path.join(app, "MacOS", "OpenPanelFixture");
}

test("a file is chosen in an Open sheet while a same-size window of the app is in front", { skip: skipped, timeout: 180000 }, async (t) => {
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
