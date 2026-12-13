"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createEmbeddedProcess, createLidCoordinator } = require("../src/embedded-process");
const { stateDir, stateForDirectory } = require("../src/state");

test("profile stores retain independent bounded reads, durable writes and removal", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-profiles-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = stateDir(), a = stateForDirectory(root), b = stateForDirectory(path.join(root, "another"));
  const { write, read, remove } = b;
  a.write("config", { owner: "a" }, { durable: true });
  assert.equal(read("config"), null);
  write("config", { owner: "b" }, { durable: true });
  assert.throws(() => read("config", { maxBytes: 2 }), /Invalid private state/);
  assert.deepEqual(read("config", { maxBytes: 256 }), { owner: "b" });
  assert.throws(() => read("../config"), /Invalid state key/);
  assert.throws(() => stateForDirectory("relative"), /absolute/);
  if (process.platform !== "win32") {
    const linked = path.join(root, "linked");
    fs.symlinkSync(root, linked);
    assert.throws(() => stateForDirectory(linked).read("config"), /Invalid state directory/);
    fs.symlinkSync(path.join(root, "config.json"), path.join(root, "another", "alias.json"));
    assert.throws(() => read("alias"), /Invalid private state/);
  }
  remove("config");
  assert.equal(read("config"), null);
  assert.deepEqual(a.read("config"), { owner: "a" });
  assert.equal(stateDir(), home);
});

// Fake only spawn, process signals and the OS power primitive. Both transports
// still deliver the same messages as the signed embedded daemon.
for (const platform of ["darwin", "win32"]) {
  test(platform + " isolates daemon homes while sharing one lid approval until the last exit", async () => {
    const home = stateDir(), calls = [], children = [];
    const coordinateLid = createLidCoordinator({
      start() { calls.push("start"); }, request() { calls.push("request"); }, stop() { calls.push("stop"); },
    });
    const spawn = (file, args, { env }) => {
      const child = Object.assign(new EventEmitter(), {
        pid: 1000 + children.length, env, exitCode: null, signalCode: null,
        connected: platform === "darwin", send() { this.backup = true; },
        stdin: new EventEmitter(), stdout: new EventEmitter(),
      });
      children.push(child);
      child.finish = () => {
        if (child.exitCode !== null) return;
        child.exitCode = 0; child.emit("exit", 0);
      };
      child.stdin.end = child.finish;
      queueMicrotask(() => {
        child.emit("spawn");
        if (platform === "win32") child.stdout.emit("data", JSON.stringify({ pid: child.pid + 1, keepAwake: true }) + "\n");
        else child.emit("message", "lid-start");
      });
      return child;
    };
    const make = (name) => createEmbeddedProcess({
      platform, directory: path.join(os.tmpdir(), name), coordinateLid,
      spawnProcess: spawn, ownedSpawn: spawn, groups: () => [],
      kill: pid => children.find(child => child.pid === -pid).finish(),
    });
    const a = make("account-a"), b = make("account-b");
    await Promise.all([a.start(), b.start()]);
    assert.deepEqual(children.map(child => child.env.SHAPES_BRIDGE_HOME),
      ["account-a", "account-b"].map(name => path.join(os.tmpdir(), name)));
    assert.equal(stateDir(), home);
    assert.deepEqual(calls, ["start"]);
    if (platform === "darwin") assert.deepEqual(children.map(child => !!child.backup), [true, false]);
    await a.stop();
    assert.equal(b.running(), true);
    assert.deepEqual(calls, ["start"]);
    if (platform === "darwin") {
      assert.equal(children[1].backup, true);
      children[0].emit("message", "lid-request");
      children[1].emit("message", "lid-start");
      children[1].emit("message", "lid-request");
      assert.deepEqual(calls, ["start", "request"]);
    }
    children[1].finish(); // e.g. a lost device credential
    assert.equal(calls.at(-1), "stop");
    await a.start(); await a.stop(); await b.stop();
    assert.deepEqual(calls.slice(-3), ["stop", "start", "stop"]);
  });
}

test("private IPC loss restores only the host lid setting from the selected backup daemon", { skip: process.platform === "win32", timeout: 8000 }, async t => {
  const { spawn } = require("node:child_process");
  const { once } = require("node:events");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-lid-"));
  const home = process.env.SHAPES_BRIDGE_HOME;
  process.env.SHAPES_BRIDGE_HOME = root;
  const profile = path.join(root, "profile");
  let child;
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const stopped = once(child, "exit");
      child.kill("SIGKILL"); await stopped;
    }
    if (home === undefined) delete process.env.SHAPES_BRIDGE_HOME; else process.env.SHAPES_BRIDGE_HOME = home;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const state = stateForDirectory(root), account = stateForDirectory(profile);
  state.write("lid-awake", { ours: true });
  account.write("config", { mode: "embedded" });
  // Use the real entry point, IPC, parent lifetime and JSON stores. Stub both
  // power and networking before the daemon loads, even on actual laptops.
  const fixture = `
    require("./src/lid-awake").lidAwake = ({ read, write }) => ({ stop() { if (read().ours) write({ restored: true }); } });
    require("./src/runtime").runDaemon = async ({ lidFactory, signal }) => {
      const lid = lidFactory(); lid.start();
      process.once("message", () => lid.request());
      await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    };
    require("./bin/embedded-daemon");
  `;
  let ready;
  const backedUp = new Promise(resolve => { ready = resolve; });
  const runtime = createEmbeddedProcess({ directory: profile,
    coordinateLid: createLidCoordinator({ start() {}, request: ready, stop() {} }),
    spawnProcess: (file, _args, options) => child = spawn(file, ["-e", fixture], { ...options, cwd: path.join(__dirname, "..") }),
  });
  await runtime.start();
  const stopped = once(child, "exit");
  assert.equal(await Promise.race([backedUp.then(() => true), stopped.then(() => false)]), true, "daemon exited before IPC confirmation");
  child.disconnect();
  await stopped;
  assert.deepEqual(state.read("lid-awake"), { restored: true });
  assert.equal(account.read("lid-awake"), null);
});
