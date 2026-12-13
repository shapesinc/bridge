"use strict";

const crypto = require("node:crypto");
const path = require("node:path");
const { stateDir, stateForDirectory } = require("./state");
const { createAccountRevocation, validToken } = require("./account-revocation");
const { createEmbeddedController, failure } = require("./embedded");
const { createEmbeddedProcess } = require("./embedded-process");
const { PERMISSIONS } = require("./permissions");

const INDEX = "embedded-accounts";
const identifier = value => typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
const validRoster = ids => Array.isArray(ids) && ids.length <= 16 && ids.every(identifier) && new Set(ids).size === ids.length;
const disconnected = () => ({ state: "disconnected", online: false,
  permissions: Object.fromEntries(PERMISSIONS.map(key => [key, "unknown"])) });

async function settleAll(operations) {
  const results = await Promise.allSettled(operations);
  const failed = results.find(result => result.status === "rejected");
  if (failed) throw failed.reason;
  return results.map(result => result.value);
}

// The desktop's private session verifier selects one foreground owner and a
// bounded set of signed-in accounts. Membership alone can neither create a
// device nor give a background account foreground authority.
function createEmbeddedAccounts({ directory = stateDir(), runtimeFor = dir => createEmbeddedProcess({ directory: dir }),
  revocationPollMs = 250, ...options } = {}) {
  const root = stateForDirectory(directory);
  const revocations = createAccountRevocation(root);
  const entries = new Map();
  let active = null, bound = null, generation = 0, closed = false, clearing = null, queue = Promise.resolve();
  const serial = operation => {
    const result = queue.then(operation);
    queue = result.catch(() => {});
    return result;
  };
  const all = operation => settleAll([...entries.values()].map(operation));
  // Existing installations keep their exact credential and job paths. A new
  // account never inherits that directory, even after the original signs out.
  const original = root.read("config");
  if (original && (original.mode !== "embedded" || !identifier(original.owner_user_id))) throw failure("invalid_request");
  const legacy = original?.owner_user_id;
  const index = root.read(INDEX, { maxBytes: 4096 });
  if (index && (index.version !== 1 || !validRoster(index.userIds))) throw failure("connection_failed");
  let roster = index?.userIds ?? (identifier(legacy) ? [legacy] : []);
  function open(userId) {
    if (entries.has(userId)) return entries.get(userId);
    const dir = userId === legacy || userId === null ? directory :
      path.join(directory, "account-" + crypto.createHash("sha256").update(userId).digest("hex"));
    const state = stateForDirectory(dir);
    const saved = state.read("config");
    if (saved && (saved.mode !== "embedded" || saved.owner_user_id !== userId)) throw failure("connection_failed");
    const controller = createEmbeddedController({ ...options, ...state, runtime: runtimeFor(dir),
      // Only the owner of the complete set may acknowledge logout. A clear
      // racing an individual startup/proof stops it and leaves the receipt pending.
      revocationPollMs: null, revocations: { read: revocations.read, consume: async () => { throw failure("account_changed"); } } });
    entries.set(userId, controller);
    return controller;
  }
  roster.forEach(open);
  // A pre-upgrade interrupted pairing may have no device or owner yet. It
  // belongs to no new account and is only ever opened for cancellation.
  if (!legacy && root.read("embedded-pairing")) open(null);
  function remember(ids) {
    if (ids.length === roster.length && ids.every(id => roster.includes(id))) return;
    root.write(INDEX, { version: 1, userIds: ids }, { durable: true });
    roster = ids;
  }
  async function clearAll() {
    active = null; bound = null;
    await all(controller => controller.revoke());
    remember([]);
  }
  function consume() {
    if (clearing) return clearing;
    clearing = revocations.consume(clearAll).finally(() => { clearing = null; });
    return clearing;
  }
  const monitor = setInterval(() => {
    if (closed || clearing) return;
    try {
      if (revocations.read().pending) void consume().catch(() => {});
    } catch {
      // A missing or corrupt receipt cannot leave a live daemon authorized.
      if (active || backgroundActive()) void clearAll().catch(() => {});
    }
  }, revocationPollMs);
  monitor.unref?.();
  const backgroundActive = () => [...entries.values()].some(controller => controller.backgroundActive());
  function check(token) {
    const receipt = revocations.read();
    if (closed || receipt.pending || receipt.revocationToken !== token) throw failure("account_changed");
  }
  async function resumeInBackground(controller, proof) {
    // A failed daemon start is local to this device. Never publish its status
    // as online. Selecting its owner will retry and surface any error directly.
    try { await controller.resumeSavedConnection(proof); }
    catch { check(proof?.revocationToken ?? revocations.read().revocationToken); }
  }
  function resumeSavedConnection() {
    return serial(async () => {
      const receipt = await consume();
      check(receipt.revocationToken);
      await settleAll(roster.map(id => resumeInBackground(open(id))));
      check(receipt.revocationToken);
    });
  }
  function updateAccount(params) {
    const { userId, verified, deviceIds, signedInUserIds, revocationToken = "none" } = params;
    const ids = signedInUserIds === undefined ? [userId] : signedInUserIds;
    if (typeof verified !== "boolean" || !validToken(revocationToken) ||
        !Array.isArray(deviceIds) || deviceIds.length > 500 || !deviceIds.every(identifier) ||
        (verified ? !identifier(userId) || !validRoster(ids) || !ids.includes(userId) :
          userId !== null || signedInUserIds !== undefined)) return Promise.reject(failure("invalid_request"));
    try {
      if (verified && revocations.read().revocationToken !== revocationToken) return Promise.reject(failure("account_changed"));
    } catch { return Promise.reject(failure("connection_failed")); }
    const revision = ++generation;
    // Invalidate the old caller before the first await. Same-owner refreshes
    // must still allow cancellation while a first heartbeat is outstanding.
    if (active && (!verified || entries.get(userId) !== active)) {
      const previous = active; active = null;
      void previous.releaseAccount().catch(() => {});
    }
    return serial(async () => {
      await consume();
      if (!verified) { await clearAll(); return disconnected(); }
      check(revocationToken);
      await settleAll([...entries].map(async ([id, controller]) => {
        if (!ids.includes(id)) {
          await controller.revoke();
          await controller.dispose();
          entries.delete(id);
        } else if (controller === bound && id !== userId) await controller.releaseAccount();
      }));
      check(revocationToken);
      ids.forEach(open);
      remember(ids);
      const next = entries.get(userId);
      bound = next;
      const results = await settleAll(ids.map(id => id === userId ? next.updateAccount(params) :
        resumeInBackground(entries.get(id), { userId: id, revocationToken })));
      check(revocationToken);
      if (revision === generation) active = next;
      return results[ids.indexOf(userId)];
    });
  }
  function detach() {
    generation++;
    const previous = active;
    active = null;
    if (previous) void previous.releaseAccount().catch(() => {});
    return serial(async () => {
      await bound?.releaseAccount();
      bound = null;
      return disconnected();
    });
  }
  function dispose() {
    closed = true; active = null; clearInterval(monitor);
    if (bound) void bound.releaseAccount().catch(() => {});
    return serial(async () => {
      try { await clearing; } finally { await all(controller => controller.dispose()); }
    });
  }
  const foreground = method => async params => {
    const owner = active;
    if (!owner || closed) throw failure("account_unverified");
    const result = await owner[method](params);
    if (owner !== active || closed) throw failure("account_changed");
    return result;
  };
  return { updateAccount, resumeSavedConnection, backgroundActive, detach, dispose,
    status: () => active?.status() ?? disconnected(),
    lifecycleStatus: () => serial(async () => ({ active: (await all(c => c.lifecycleStatus())).some(state => state.active) })),
    beginConnect: foreground("beginConnect"), completeConnect: foreground("completeConnect"),
    cancelConnect: foreground("cancelConnect"), disconnect: foreground("disconnect"),
    requestPermission: foreground("requestPermission"), listPersonalAgents: foreground("listPersonalAgents"),
    openAgentLogin: foreground("openAgentLogin"), cancelAgentLogin: foreground("cancelAgentLogin") };
}

module.exports = { createEmbeddedAccounts };
