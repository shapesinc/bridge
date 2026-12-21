"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");

const { callWatcher, callTracker, classify, PREDICATE } = require("../src/call-watch");

// Synthetic system log lines in the shape `log stream --style ndjson` prints.
const line = (eventMessage) => JSON.stringify({
  timestamp: "2026-01-01 21:00:00.000000-0800", processImagePath: "/System/Library/callservicesd",
  subsystem: "com.apple.calls.callservicesd", category: "Default", eventMessage,
});
const RING = line("Handle incoming IncomingCall message: <private>");
const END = line("Handling call changed for disconnected calls: <private>");

test("only the ring and disconnect lines count", () => {
  assert.equal(classify(RING), "incoming");
  assert.equal(classify(END), "ended");
  assert.equal(classify(line("Call status changed for call: <private>")), null);
  assert.equal(classify("not json"), null);
  assert.equal(classify(JSON.stringify({ eventMessage: 7 })), null);
  assert.match(PREDICATE, /^process == "callservicesd"/);
});

test("a call is one start and one end with the same id", () => {
  let clock = Date.parse("2026-01-01T05:00:00Z"), n = 0;
  const track = callTracker({ now: () => clock, newId: () => `call-${++n}` });
  assert.equal(track("ended"), null, "an end with no call in progress is ignored");
  assert.deepEqual(track("incoming"), { kind: "call_started", id: "call-1", created_at: "2026-01-01T05:00:00.000Z", direction: "incoming" });
  clock += 1000;
  assert.equal(track("incoming"), null, "call waiting is part of the same call");
  clock += 30000;
  assert.deepEqual(track("ended"), { kind: "call_ended", id: "call-1", created_at: "2026-01-01T05:00:31.000Z", direction: "incoming" });
  assert.equal(track("ended"), null);
  assert.equal(track("incoming").id, "call-2");
  clock += 5 * 60 * 60 * 1000;
  assert.equal(track("incoming").id, "call-3", "a call that never ended is forgotten after four hours");
});

function fakeSpawn() {
  const children = [];
  const spawn = (file, args) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.file = file; child.args = args; child.killed = false;
    child.kill = () => { child.killed = true; child.emit("exit", null, "SIGTERM"); };
    children.push(child);
    return child;
  };
  return { spawn, children };
}

test("the watcher reads the system log only while asked, and only on macOS", async () => {
  const events = [];
  const { spawn, children } = fakeSpawn();
  const watcher = callWatcher({ platform: "darwin", spawn, onEvent: (event) => events.push(event), restartMs: 10,
    newId: () => "call-a" });
  watcher.start();
  watcher.start();
  assert.equal(children.length, 1);
  assert.equal(children[0].file, "/usr/bin/log");
  assert.deepEqual(children[0].args.slice(0, 5), ["stream", "--style", "ndjson", "--level", "default"]);
  // Lines can arrive split across chunks.
  children[0].stdout.write(RING.slice(0, 20));
  children[0].stdout.write(RING.slice(20) + "\n" + line("unrelated") + "\n");
  children[0].stdout.write(END + "\n");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events.map((e) => [e.kind, e.id]), [["call_started", "call-a"], ["call_ended", "call-a"]]);

  // The log process restarting (sleep, updates) is followed while still asked.
  children[0].stdout.write(RING + "\n");
  await new Promise((resolve) => setImmediate(resolve));
  children[0].emit("exit", 0);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(children.length, 2);
  // The end of the call that rang before the restart was never read: the next ring is a new call, not call waiting.
  children[1].stdout.write(RING + "\n");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events.map((e) => e.kind), ["call_started", "call_ended", "call_started", "call_started"]);
  watcher.stop();
  assert.equal(children[1].killed, true);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(children.length, 2, "nothing restarts after stop");

  const other = callWatcher({ platform: "linux", spawn, onEvent() {} });
  other.start();
  assert.equal(other.supported, false);
  assert.equal(children.length, 2);
});

test("the daemon starts and stops the watcher from the heartbeat answer and sends its events", async (t) => {
  const os = require("node:os"), fs = require("node:fs"), path = require("node:path");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-call-watch-"));
  const previous = process.env.SHAPES_BRIDGE_HOME;
  process.env.SHAPES_BRIDGE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.SHAPES_BRIDGE_HOME; else process.env.SHAPES_BRIDGE_HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const { writeState } = require("../src/state");
  writeState("config", { api: "https://api.example.test", device_id: "d1", device_token: "sbd_test", name: "Test" });
  const { runDaemon } = require("../src/runtime");

  const controller = new AbortController();
  const calls = [];
  let watcher;
  // Asked, asked again, a lookup blip (no `watch`), then told to stop.
  const answers = [{ watch: ["calls"] }, { watch: ["calls"] }, {}, { watch: [] }];
  const order = [];
  const request = async (api, route, body) => {
    calls.push([route, body]);
    if (route === "/devices/heartbeat") {
      order.push(watcher?.running ? "running" : "idle");
      const answer = answers.shift() ?? {};
      if (!answers.length) setImmediate(() => controller.abort());
      return { success: true, ...answer };
    }
    return { success: true, accepted: body.events.length };
  };
  const server = new EventEmitter();
  Object.assign(server, { address: () => ({ port: 1 }), close() {}, closeAllConnections() {} });
  const tunnelChild = new EventEmitter();
  tunnelChild.kill = () => {};
  await runDaemon({
    request, signal: controller.signal, heartbeatMs: 5, retryMs: 1,
    serve: async () => server,
    tunnelFactory: async () => ({ url: "https://tunnel.example.test", child: tunnelChild }),
    permissions: async () => ({}), awakeFactory: () => ({ status: () => "disabled", stop() {} }),
    lidFactory: () => ({ start() {}, stop() {}, request() {} }), disableStartup() {},
    callWatcherFactory: ({ onEvent }) => {
      watcher = { started: 0, stopped: 0, running: false,
        start() { if (!this.running) { this.running = true; this.started++; onEvent({ kind: "call_started", id: "call-x", created_at: "2026-01-01T00:00:00.000Z", direction: "incoming" }); } },
        stop() { if (this.running) { this.running = false; this.stopped++; } } };
      return watcher;
    },
  });
  assert.equal(watcher.started, 1, "asked twice, started once");
  assert.equal(watcher.stopped, 1, "only a list without calls stops it");
  assert.deepEqual(order, ["idle", "running", "running", "running"], "an answer without watch keeps it running");
  const sent = calls.filter(([route]) => route === "/devices/events");
  assert.deepEqual(sent.map(([, body]) => body.events.map((e) => e.kind)), [["call_started"]]);
});
