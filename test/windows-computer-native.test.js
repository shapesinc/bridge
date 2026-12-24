"use strict";
// Windows-only runtime acceptance with actual pixels/events and an owned test
// window. Skips on other hosts are not proof of Windows release readiness.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { createComputerControl } = require("../src/computer");

const helper = process.env.SHAPES_TEST_COMPUTER_HELPER;
const fixture = process.env.SHAPES_TEST_COMPUTER_FIXTURE;
const skipped = process.platform !== "win32" ? "requires the actual Windows desktop"
  : !helper || !fixture ? "requires compiled helper and owned fixture paths" : false;
const pause = () => new Promise(resolve => setTimeout(resolve, 80));
async function until(read, check, message, timeoutMs = 7000) {
  const deadline = Date.now() + timeoutMs;
  let value, error, reads = 0;
  do { try { value = await read(); reads++; error = undefined; if (check(value)) return value; } catch (caught) { error = caught; } await pause(); } while (Date.now() < deadline);
  // Say what was last seen, so a failure tells input that never arrived from a stale or unreadable status file.
  const { targets: _targets, ...seen } = value || {};
  assert.fail(`${message}; no matching state before deadline (${reads} reads; last ${JSON.stringify(seen)}${error ? `; last read error ${error.code || error.message}` : ""})`);
}
function native(request) {
  return new Promise((resolve, reject) => {
    const child = spawn(helper, [], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    const chunks = []; let bytes = 0;
    const timer = setTimeout(() => { child.kill(); reject(new Error("native helper exceeded deadline")); }, 15000);
    child.on("error", error => { clearTimeout(timer); reject(error); });
    child.stdout.on("data", chunk => { bytes += chunk.length; if (bytes > 4100000) { child.kill(); reject(new Error("oversized native reply")); } else chunks.push(chunk); });
    child.on("close", () => { clearTimeout(timer); try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch (error) { reject(error); } });
    child.stdin.end(JSON.stringify(request));
  });
}

test("Windows actual screenshot and one-use mouse/Unicode/key actions affect only the owned fixture", { skip: skipped, timeout: 60000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "shapes-computer-native-"));
  const statusPath = path.join(directory, "status.json");
  const child = spawn(fixture, [statusPath], { stdio: "ignore", windowsHide: false });
  child.on("error", () => {});
  const exited = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null) child.kill();
    await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 3000))]);
    assert.ok(child.exitCode !== null || child.signalCode !== null, "the owned native fixture exited");
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const state = () => JSON.parse(fs.readFileSync(statusPath, "utf8"));
  // The fixture writes its first status once its window is shown. On a cold CI
  // runner a freshly compiled WinForms executable can take longer than an input
  // takes to land (seen as "0 reads; ENOENT" at 7 s), so opening gets its own wait.
  await until(state, value => value.pid === child.pid, "fixture opened", 30000);
  const controller = createComputerControl({ platform: "win32", binary: helper });
  const scope = "a".repeat(64);
  const run = control => controller.execute({ scope, control });
  const observe = async () => {
    const reply = await run({ operation: "observe" });
    assert.equal(reply.success, true, `${reply.error_type || ""}: ${reply.error || ""}`);
    assert.equal(reply.result.frontmost.pid, child.pid, "the owned fixture is frontmost; never target another app");
    return reply.result;
  };
  const coordinate = (observation, target) => {
    const point = state().targets[target];
    return [(point[0] - observation.bounds.x) * observation.width / observation.bounds.width,
      (point[1] - observation.bounds.y) * observation.height / observation.bounds.height];
  };
  const action = async (operation, args = {}, target) => {
    const observation = await observe();
    const request = { operation, observation_id: observation.observation_id, ...args };
    if (target) request.point = coordinate(observation, target);
    if (operation === "drag") request.to = [request.point[0] + 40, request.point[1] + 20];
    const reply = await run(request);
    assert.equal(reply.success, true, `${reply.error_type || ""}: ${reply.error || ""}`);
    assert.equal(reply.result.dispatched, true); assert.equal(reply.result.delivery_verified, false);
    assert.equal((await run(request)).error_type, "stale_observation");
    // The release is sent on its own; Windows must not have dropped it.
    assert.equal(reply.result.button_release_repeated, undefined, `${operation}: Windows dropped the button release`);
    return reply;
  };
  const initial = await observe();
  assert.deepEqual(Buffer.from(initial.image_base64, "base64").subarray(0, 2), Buffer.from([0xff, 0xd8]));
  assert.ok(initial.width > 0 && initial.width <= 1600 && initial.height > 0 && initial.height <= 1600);
  assert.match(initial.frontmost.window_id, /^[1-9][0-9]*$/);
  assert.match(initial.scroll_delta_unit, /120/);
  await action("type", { text: "shapesSI π 😀" });
  await until(state, value => value.text === "shapesSI π 😀", "Unicode typing persisted in fixture");
  await action("press_key", { keys: ["CTRL", "A"] });
  await action("type", { text: "replacement" });
  await until(state, value => value.text === "replacement", "keyboard chord selected old text");
  await action("click", { click_count: 2 }, "button");
  await until(state, value => value.clicks >= 2, "native clicks reached fixture");
  await action("move", {}, "area");
  await action("drag", {}, "area");
  await until(state, value => value.drags > 0 && value.moves > 0, "native drag reached fixture");
  await action("scroll", { dx: 0, dy: 120 }, "area");
  await until(state, value => value.wheels === 120, "wheel delta reached fixture");
  const observed = await observe();
  const expected = { pid: observed.frontmost.pid, window_id: observed.frontmost.window_id,
    process_started: observed.frontmost.process_started, display_id: observed.display_id,
    display_device: observed.display_device, bounds: observed.bounds, width: observed.width, height: observed.height };
  for (const changed of [{ window_id: "999999999" }, { process_started: "1" }, { display_device: "\\\\.\\DISPLAY999" }, { bounds: { ...expected.bounds, width: expected.bounds.width + 1 } }]) {
    const denied = await native({ operation: "type", text: "must-not-type", expected: { ...expected, ...changed } });
    assert.equal(denied.success, false); assert.equal(denied.error_type, "desktop_changed"); assert.equal(denied.dispatched, false);
  }
  assert.equal(state().text, "replacement");
  await action("click", {}, "password");
  const password = await observe();
  const denied = await run({ operation: "type", text: "must-not-type", observation_id: password.observation_id });
  assert.equal(denied.error_type, "secure_input"); assert.equal(denied.dispatched, false);
  await pause(); assert.equal(state().passwordLength, 0);
});

test("Windows native parser rejects an unsupported request without input", { skip: skipped }, async () => {
  const reply = await native({ operation: "shell", command: "must-not-run" });
  assert.equal(reply.success, false); assert.equal(reply.dispatched, false); assert.equal(reply.error_type, "invalid_arguments");
});

test("Windows works in one covered window without taking the front or the pointer", { skip: skipped, timeout: 90000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "shapes-app-native-"));
  const open = async name => {
    const file = path.join(directory, `${name}.json`), child = spawn(fixture, [file], { stdio: "ignore", windowsHide: false });
    t.after(() => child.kill());
    await until(() => JSON.parse(fs.readFileSync(file, "utf8")), value => value.pid === child.pid, `${name} opened`, 30000);
    return { child, state: () => JSON.parse(fs.readFileSync(file, "utf8")) };
  };
  t.after(() => new Promise(resolve => setTimeout(resolve, 500)).then(() => fs.rmSync(directory, { recursive: true, force: true })));
  const fixtures = [await open("one"), await open("two")]; // same size and place: one fully covers the other
  await pause();
  const controller = createComputerControl({ platform: "win32", binary: helper }), scope = "a".repeat(64);
  const run = control => controller.execute({ scope, control });
  const apps = await run({ operation: "apps" });
  assert.equal(apps.success, true, apps.error);
  const app = apps.result.apps.filter(entry => entry.bundle_id === "computerfixture.exe");
  assert.equal(app.length, 2, JSON.stringify(apps.result.apps));
  // Listed front to back: the last one is covered by the other.
  const target = app[1], order = JSON.stringify(app);
  const first = await run({ operation: "observe", app: "ComputerFixture", window_id: target.windows[0].window_id });
  assert.equal(first.success, true, `${first.error_type}: ${first.error}`);
  const behind = fixtures.find(f => f.child.pid === first.result.app.pid), front = fixtures.find(f => f !== behind);
  assert.ok(behind, "the owned fixture was observed; never another app");
  const observe = async () => {
    const reply = await run({ operation: "observe", app: "ComputerFixture", window_id: target.windows[0].window_id });
    assert.equal(reply.success, true, `${reply.error_type}: ${reply.error}`);
    assert.equal(reply.result.app.pid, behind.child.pid);
    return reply.result;
  };
  const act = async (operation, pick, extra = {}) => {
    const view = await observe(), element = pick && view.elements.find(pick);
    if (pick) assert.ok(element, JSON.stringify(view.elements.slice(0, 20)));
    const at = element && operation === "scroll" ? { point: [element.frame[0] + 20, element.frame[1] + 20] } : element ? { element: element.index } : {};
    return run({ operation, observation_id: view.observation_id, ...at, ...extra });
  };
  const activations = behind.state().activations, others = front.state();
  const view = await observe();
  assert.deepEqual(Buffer.from(view.image_base64, "base64").subarray(0, 2), Buffer.from([0xff, 0xd8]));
  const password = view.elements.find(e => e.role === "SecureTextField");
  assert.ok(password && password.value === undefined, JSON.stringify(view.elements.slice(0, 10)));

  assert.ok(view.text.includes("Total: 42 tickets"), JSON.stringify(view.text));
  assert.equal(view.elements.find(e => e.label === "Agree").on, false);
  assert.equal(typeof view.more_elements, "boolean");

  let reply = await act("click", e => e.label === "Count");
  assert.equal(reply.success, true, reply.error);
  await until(behind.state, value => value.clicks === 1, "the covered button was pressed once");
  reply = await act("click", e => e.label === "Agree");
  assert.equal(reply.success, true, reply.error);
  await until(behind.state, value => value.checked === true, "the covered box was ticked");
  assert.equal((await observe()).elements.find(e => e.label === "Agree").on, true);
  reply = await act("set_text", e => /^Text(Field|Area)$/.test(e.role), { text: "one \u03c0 \ud83d\ude00\r\ntwo" });
  assert.equal(reply.success, true, reply.error); assert.equal(reply.result.text_applied, true);
  await until(behind.state, value => value.text === "one \u03c0 \ud83d\ude00\r\ntwo", "the covered field took the text");
  reply = await act("scroll", e => e.label === "row 0", { dx: 0, dy: -400 });
  assert.equal(reply.success, true, reply.error); assert.equal(reply.result.scrolled, true);
  await until(behind.state, value => value.topRow > 5 && value.topRow < 80, "the covered list scrolled about as far as asked");

  // What only real input can do is refused, with nothing sent anywhere.
  for (const [operation, pick, extra] of [["type", null, { text: "leak" }], ["press_key", null, { keys: ["A"] }],
    ["click", e => e.label === "Count", { button: "right" }], ["menu", null, { path: ["File"] }]]) {
    reply = await act(operation, pick, extra);
    assert.equal(reply.error_type, "background_unavailable", `${operation}: ${JSON.stringify(reply)}`);
    assert.equal(reply.dispatched, false);
  }
  assert.equal((await act("set_text", e => e.role === "SecureTextField", { text: "leak" })).error_type, "secure_input");
  await pause(); await pause();
  assert.equal(behind.state().passwordLength, 0);
  assert.equal(behind.state().activations, activations, "the covered window never came forward");
  assert.equal(front.state().text, others.text); assert.equal(front.state().clicks, others.clicks);
  const after = (await run({ operation: "apps" })).result.apps.filter(entry => entry.bundle_id === "computerfixture.exe");
  assert.equal(JSON.stringify(after), order, "the windows kept their order and focus");
});
