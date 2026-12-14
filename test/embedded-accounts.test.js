"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { randomUUID } = require("node:crypto");
const { createEmbeddedAccounts } = require("../src/embedded-accounts");
const { createAccountRevocation } = require("../src/account-revocation");
const { stateForDirectory } = require("../src/state");

const ids = ["one", "two", "three"];
const devices = new Map(ids.map(id => [id, randomUUID()]));
const api = "http://127.0.0.1:18000";
const config = owner => ({ mode: "embedded", api, owner_user_id: owner, device_id: devices.get(owner),
  device_token: "sbd_" + devices.get(owner) + "." + "a".repeat(43), resume_on_startup: true, paused: false });
const proof = (userId, signedInUserIds = ids) => ({ userId, signedInUserIds, verified: true, deviceIds: [devices.get(userId)] });

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-accounts-"));
  const root = stateForDirectory(directory);
  root.write("config", config("one"));
  const live = new Map(), controllers = [], failed = new Set();
  let processId = 0;
  function launch() {
    const controller = createEmbeddedAccounts({ directory, api, revocationPollMs: 25,
      runtimeFor(dir) {
        const store = stateForDirectory(dir);
        let pid = null;
        return { running: () => !!pid, pid: () => pid, async stop() { if (pid) live.delete(pid); pid = null; },
          async start() {
            const saved = store.read("config");
            if (failed.has(saved.owner_user_id)) throw new Error("daemon unavailable");
            pid = ++processId;
            live.set(pid, { owner: saved.owner_user_id, dir, store });
            const now = new Date().toISOString();
            store.write("status", { pid, device_id: saved.device_id, connection: "connected", updated_at: now, last_heartbeat: now });
          } };
      },
      async begin() { return { pairing_id: "fixture", device_code: "a".repeat(43), user_code: "TEST-1234" }; },
      async poll() { return { status: "approved", ...config("two") }; },
      async cancel() {},
    });
    controllers.push(controller);
    return controller;
  }
  t.after(async () => {
    for (const controller of controllers) await controller.dispose();
    assert.equal(live.size, 0);
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { launch, root, live, failed, revocations: createAccountRevocation(root) };
}
async function pairSecond(controller) {
  await controller.updateAccount({ ...proof("two"), deviceIds: [] });
  const params = { expectedUserId: "two", attemptId: "attempt" };
  assert.equal((await controller.beginConnect(params)).userCode, "TEST-1234");
  await controller.updateAccount(proof("two"));
  assert.equal((await controller.completeConnect(params)).online, true);
}

test("switch, pause, remove and reopen isolate the original owner, paired owner and unpaired account", async t => {
  const f = fixture(t), host = f.launch();
  await host.resumeSavedConnection();
  assert.equal(host.status().deviceId, undefined);
  await pairSecond(host);
  const running = [...f.live.keys()];
  assert.equal(running.length, 2);
  assert.equal(new Set([...f.live.values()].map(r => r.dir)).size, 2);
  for (const id of ["one", "two", "three", "one"]) {
    const status = await host.updateAccount(proof(id));
    assert.equal(status.online, id !== "three");
    assert.equal(status.deviceId, id === "three" ? undefined : devices.get(id));
    assert.deepEqual([...f.live.keys()], running);
  }
  await assert.rejects(host.beginConnect({ expectedUserId: "two", attemptId: "foreign" }), { code: "account_changed" });
  await host.requestPermission({ permission: "accessibility" });
  assert.equal(f.root.read("permission-request").permission, "accessibility");
  assert.equal(f.live.get(running[1]).store.read("permission-request"), null);
  await host.detach();
  assert.deepEqual(await host.lifecycleStatus(), { active: true });
  assert.equal(host.status().deviceId, undefined);
  await assert.rejects(host.disconnect(), { code: "account_unverified" });
  await host.updateAccount(proof("two"));
  await host.disconnect();
  assert.deepEqual([...f.live.keys()], running.slice(0, 1));
  await host.updateAccount(proof("three", ["two", "three"]));
  assert.equal(f.live.size, 0);
  await host.dispose();
  const next = f.launch();
  await next.resumeSavedConnection();
  assert.equal(f.live.size, 0);
  await next.updateAccount(proof("three"));
  assert.deepEqual([...f.live.values()].map(entry => entry.owner), ["one"]);
  assert.equal((await next.updateAccount(proof("two"))).state, "paused");
  assert.equal(f.root.read("config").device_id, devices.get("one"));
});

test("logout while running or stopped must disable every device before ack and fence stale proofs", async t => {
  const f = fixture(t), host = f.launch();
  await pairSecond(host);
  const stores = [...f.live.values()].map(entry => entry.store);
  assert.equal(stores.length, 2);
  const receipt = f.revocations.record();
  for (let i = 0; i < 150 && f.revocations.read().pending; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(f.revocations.read().pending, false);
  assert.equal(f.live.size, 0);
  for (const store of stores) assert.equal(store.read("config").resume_on_startup, false);
  await assert.rejects(host.updateAccount(proof("one")), { code: "account_changed" });
  await host.updateAccount({ ...proof("one"), ...receipt });
  assert.equal(f.live.size, 2);
  await host.dispose();
  f.revocations.record();
  const next = f.launch();
  await next.resumeSavedConnection();
  assert.equal(f.live.size, 0);
  assert.equal(f.revocations.read().pending, false);
  for (const store of stores) assert.equal(store.read("config").resume_on_startup, false);
});

test("foreign, duplicate and malformed lists reject. No list keeps the single-owner contract", async t => {
  const f = fixture(t), host = f.launch();
  await host.updateAccount(proof("one"));
  for (const list of [[], ["two"], ["one", "one"], ["one", "../"], null, ["one", ...Array.from({ length: 16 }, (_, i) => String(i))]]) {
    await assert.rejects(host.updateAccount(proof("one", list)), { code: "invalid_request" });
  }
  assert.equal(f.live.size, 1);
  await host.updateAccount({ userId: "two", verified: true, deviceIds: [] });
  assert.equal(f.live.size, 0);
  assert.equal(host.status().deviceId, undefined);
});

test("a failed background daemon never blocks another owner and retries on the next proof", async t => {
  const f = fixture(t), host = f.launch();
  await pairSecond(host);
  await host.dispose();
  f.failed.add("two");
  const next = f.launch();
  await next.resumeSavedConnection();
  assert.equal((await next.updateAccount(proof("one"))).online, true);
  assert.equal(f.live.size, 1);
  await assert.rejects(next.updateAccount(proof("two")), /daemon unavailable/);
  assert.equal(next.status().deviceId, undefined);
  f.failed.clear();
  assert.equal((await next.updateAccount(proof("two"))).online, true);
  assert.equal(f.live.size, 2);
});
