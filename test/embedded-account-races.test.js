"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createEmbeddedAccounts } = require("../src/embedded-accounts");
const { stateForDirectory } = require("../src/state");

const api = "http://127.0.0.1:8080";
const device = "11111111-1111-4111-8111-111111111111";
const attemptId = "resume-attempt";

// A real profile on disk with a simulated daemon. Hold the first heartbeat
// until cancellation so the refresh/removal races do not depend on timing.
function fixture(t, { paused = true, orphan = false } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-account-race-"));
  const state = stateForDirectory(directory);
  const cancelled = [], starts = [];
  let waiting;
  const started = new Promise(resolve => { waiting = resolve; });
  if (orphan) {
    state.write("embedded-pairing", { pairing_id: "unfinished", device_code: "synthetic", expiresAt: Date.now() + 60000 });
  } else {
    state.write("config", { mode: "embedded", api, owner_user_id: "alpha", device_id: device,
      device_token: `sbd_${device}.${"x".repeat(43)}`, paused, resume_on_startup: true });
  }
  const accounts = createEmbeddedAccounts({
    directory, api,
    cancel: async receipt => { cancelled.push(receipt); },
    runtimeFor(dir) {
      let running = false;
      return {
        async start() { running = true; starts.push(dir); },
        async stop() { running = false; },
        running: () => running, pid: () => running ? 1001 : null,
      };
    },
    sleep: (_ms, signal) => new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error("Cancellation did not reach the daemon")), 3000);
      signal.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(Object.assign(new Error("Cancelled"), { code: "pairing_cancelled" }));
      }, { once: true });
      waiting();
    }),
  });
  t.after(async () => {
    try { await accounts.dispose(); } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });
  const verify = (userId, signedInUserIds = ["alpha", "beta"]) =>
    accounts.updateAccount({ userId, verified: true, signedInUserIds, deviceIds: userId === "alpha" ? [device] : [] });
  async function pendingResume() {
    assert.equal((await verify("alpha")).state, "paused");
    await accounts.beginConnect({ expectedUserId: "alpha", attemptId });
    const outcome = accounts.completeConnect({ attemptId }).then(result => result.state, error => error.code);
    assert.equal(await Promise.race([started, outcome]), undefined, "resume should reach its heartbeat wait");
    assert.equal(accounts.backgroundActive(), true);
    return { outcome };
  }
  return { accounts, state, starts, cancelled, verify, pendingResume };
}

test("switching hides the old device before the first await and fences stale actions", async t => {
  const { accounts, verify, state } = fixture(t, { paused: false });
  assert.equal((await verify("alpha")).deviceId, device);
  const switching = verify("beta");
  assert.equal(accounts.status().deviceId, undefined);
  await assert.rejects(accounts.disconnect(), { code: "account_unverified" });
  assert.equal((await switching).deviceId, undefined);
  assert.equal(accounts.backgroundActive(), true);
  assert.equal(state.read("config").paused, false);
});

test("a same-account verification waiting for the first heartbeat still permits cancellation", async t => {
  const { accounts, verify, pendingResume, state } = fixture(t);
  const { outcome } = await pendingResume();
  const refresh = verify("alpha");
  await new Promise(resolve => setImmediate(resolve));
  await accounts.cancelConnect({ attemptId });
  assert.equal(await outcome, "pairing_cancelled");
  await refresh;
  assert.equal(accounts.backgroundActive(), false);
  assert.equal(state.read("config").paused, true);
  assert.equal(accounts.status().state, "paused");
});

test("removing an account during a paused-device retry preserves the pause when re-added", async t => {
  const { accounts, verify, pendingResume, state, starts } = fixture(t);
  const { outcome } = await pendingResume();
  await verify("beta", ["beta"]);
  assert.equal(await outcome, "pairing_cancelled");
  assert.equal(accounts.backgroundActive(), false);
  assert.equal(state.read("config").paused, true);
  await verify("beta", ["beta", "alpha"]);
  assert.equal(accounts.backgroundActive(), false);
  assert.equal((await verify("alpha")).state, "paused");
  assert.equal(starts.length, 1);
});

test("an ownerless pre-upgrade pairing is cancelled exactly once and never adopted", async t => {
  const { accounts, verify, state, starts, cancelled } = fixture(t, { orphan: true });
  await accounts.resumeSavedConnection();
  assert.equal((await verify("beta")).deviceId, undefined);
  assert.equal((await verify("alpha")).deviceId, undefined);
  assert.deepEqual(cancelled, [{ api, pairing_id: "unfinished", device_code: "synthetic" }]);
  assert.equal(state.read("embedded-pairing"), null);
  assert.equal(state.read("config"), null);
  assert.equal(starts.length, 0);
});
