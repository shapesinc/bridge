"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { startServer } = require("./server");
const { startTunnel } = require("./tunnel");
const { apiRequest } = require("./account");
const { stateDir, readState, writeState, removeState } = require("./state");
const { keepAwake } = require("./awake");
const { lidAwake } = require("./lid-awake");
const { getPermissions, requestPermissions } = require("./permissions");
const { disableStartup: disableStartupService } = require("./service");

const INITIAL_TUNNEL_WARMUP_MS = 30 * 60 * 1000;
const EXTENDED_TUNNEL_WARMUP_MS = 60 * 60 * 1000;

function enablePrivateLog() {
  const file = path.join(stateDir(), "service.log");
  const write = (chunk, encoding, callback) => {
    try {
      if (fs.existsSync(file) && fs.statSync(file).size > 2 * 1024 * 1024) {
        fs.renameSync(file, `${file}.previous`);
      }
      fs.appendFileSync(file, chunk, { mode: 0o600 });
    } catch { /* A full disk must not crash the connection. */ }
    if (typeof encoding === "function") encoding();
    if (typeof callback === "function") callback();
    return true;
  };
  process.stdout.write = write;
  process.stderr.write = write;
}

async function runDaemon({ serve = startServer, tunnelFactory = startTunnel, request = apiRequest,
  permissions = getPermissions, requestNativePermissions = requestPermissions, awakeFactory = keepAwake,
  // A caller that replaces keep-awake (tests, fixtures) must not change this computer's power settings either.
  lidFactory = awakeFactory === keepAwake ? lidAwake : () => ({ status: () => "disabled", start() {}, request() {}, stop() {} }),
  disableStartup = disableStartupService, signal, heartbeatMs = 30000, retryMs = 1000,
  monotonicNow = () => performance.now() } = {}) {
  const config = readState("config");
  if (!config?.device_token) throw new Error("Run shapes-bridge install to connect this computer.");
  let stopping = false, server, tunnel, awake, lid, permissionBusy = false;
  let permissionState = {}, connection = "starting", lastHeartbeat = null, lastError = null, registeredEndpoint = null;
  let wake;
  const sleep = (ms) => new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    wake = () => { clearTimeout(timer); resolve(); };
  });
  const status = () => writeState("status", {
    pid: process.pid, device_id: config.device_id, name: config.name,
    local_port: server?.address()?.port || null,
    connection, last_heartbeat: lastHeartbeat, updated_at: new Date().toISOString(),
    permissions: permissionState, error: lastError,
  });
  const log = (message) => process.stdout.write(`[${new Date().toISOString()}] ${message}\n`);
  const shutdown = () => { stopping = true; wake?.(); tunnel?.child.kill(); server?.closeAllConnections?.(); server?.close(); awake?.stop(); lid?.stop(); };
  if (signal?.aborted) stopping = true;
  signal?.addEventListener("abort", shutdown, { once: true });
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  const refreshPermissions = async () => {
    if (permissionBusy) return;
    permissionBusy = true;
    try {
      const requested = readState("permission-request");
      if (requested) {
        removeState("permission-request");
        // { probe: true } only refreshes the state (the installer polls while
        // the person grants access); anything else asks the OS.
        // The lid-closed approval is Bridge's own setting, not an OS privacy grant.
        if (requested.permission === "lid_closed") lid?.request();
        else if (!requested.probe) await requestNativePermissions(requested);
      }
      permissionState = { ...await permissions(), background_service: "enabled", keep_awake: awake?.status() || "disabled" };
      status();
    } catch (error) { log(`Permission check unavailable: ${error.message}`); }
    finally { permissionBusy = false; }
  };

  try {
    if (stopping) return;
    if (config.paused || config.revoked) {
      // Pause and revocation both remove automatic startup; a stray launch
      // records its state and exits instead of idling in the background.
      connection = config.revoked ? "revoked" : "paused";
      status();
      if (config.revoked) { try { disableStartup(); } catch { /* best effort */ } }
      return;
    }
    // A fresh per-process secret revokes any old tunnel immediately after restart.
    const token = crypto.randomBytes(32).toString("base64url");
    server = await serve({ port: 0, token });
    awake = awakeFactory({ enabled: config.keep_awake !== false });
    // Staying awake includes a closed laptop lid. Turning keep-awake off puts
    // back whatever Bridge changed earlier.
    lid = lidFactory();
    try { if (config.keep_awake !== false) lid.start(); else lid.stop(); }
    catch (error) { log(`Lid-closed setting unavailable: ${error.message}`); }
    await refreshPermissions();
    const permissionTimer = setInterval(() => {
      if (fs.existsSync(path.join(stateDir(), "permission-request.json"))) void refreshPermissions();
    }, 1000);
    permissionTimer.unref();
    let attempts = 0, warmupMs = INITIAL_TUNNEL_WARMUP_MS;
    try {
      while (!stopping) {
        try {
          connection = "connecting"; status();
          tunnel = await tunnelFactory({ port: server.address().port, log });
          let tunnelExited = tunnel.child.exitCode !== null && tunnel.child.exitCode !== undefined;
          tunnel.child.once("exit", () => { tunnelExited = true; wake?.(); });
          tunnel.child.once("error", () => { tunnelExited = true; wake?.(); });
          // A new URL can take longer to become reachable than the first
          // three probes (0, 1 and 3 seconds). Keep probing this tunnel
          // during warmup instead of starting over with another new URL.
          const warmupUntil = monotonicNow() + warmupMs;
          let verified = false, heartbeatFailures = 0, endpointFailures = 0;
          while (!stopping && !tunnelExited) {
            let nextHeartbeatMs = heartbeatMs;
            try {
              await refreshPermissions();
              if (stopping || tunnelExited) break;
              await request(config.api, "/devices/heartbeat", { bridge_url: tunnel.url, token, permissions: permissionState }, config.device_token);
              registeredEndpoint = { bridge_url: tunnel.url, token };
              warmupMs = INITIAL_TUNNEL_WARMUP_MS;
              if (stopping || tunnelExited) break;
              verified = true;
              heartbeatFailures = 0;
              endpointFailures = 0;
              connection = "connected"; lastHeartbeat = new Date().toISOString(); lastError = null; attempts = 0; status();
            } catch (error) {
              if (error.status === 401) {
                writeState("config", { ...config, revoked: true });
                connection = "revoked"; lastError = "This computer was removed from shapes.inc. Run install to reconnect."; status();
                log(lastError);
                tunnel.child.kill(); server.closeAllConnections?.(); server.close(); awake.stop(); lid?.stop();
                // Stop relaunching at sign-in: the account must pair this computer again.
                try { disableStartup(); } catch { /* best effort */ }
                return;
              }
              if (stopping) break;
              // 409 means the API authenticated this device but could not
              // reach its endpoint. API outages (5xx) must not churn tunnels.
              endpointFailures = error.status === 409 ? endpointFailures + 1 : 0;
              if (endpointFailures >= 3 && (verified || monotonicNow() >= warmupUntil)) {
                // Only a live tunnel that never verified used up its warmup.
                // Give subsequent addresses more time until one verifies.
                if (!verified && !tunnelExited) warmupMs = EXTENDED_TUNNEL_WARMUP_MS;
                throw new Error("The public computer endpoint stayed unreachable; replacing the secure tunnel.");
              }
              connection = "reconnecting"; lastError = error.message; status();
              log("Waiting for shapes.inc; retrying automatically.");
              // The tunnel URL can exist before its public endpoint is ready.
              // Retry startup and recovery promptly, then back off to the
              // regular cadence during a sustained outage. Success resets it.
              nextHeartbeatMs = Math.min(heartbeatMs, retryMs * 2 ** Math.min(heartbeatFailures++, 6));
            }
            if (!stopping && !tunnelExited) await sleep(nextHeartbeatMs);
          }
          if (!stopping) throw new Error("The secure tunnel closed; reconnecting automatically.");
        } catch (error) {
          if (stopping) break;
          connection = "reconnecting"; lastError = error.message; status(); log(lastError);
          await sleep(Math.min(60000, retryMs * 2 ** Math.min(attempts++, 6)) + Math.floor(Math.random() * retryMs));
        } finally { tunnel?.child.kill(); tunnel = null; }
      }
    } finally { clearInterval(permissionTimer); }
  } finally {
    shutdown();
    if (registeredEndpoint && connection !== "revoked") {
      try { await request(config.api, "/devices/offline", registeredEndpoint, config.device_token, "POST", 2500); }
      catch { /* The heartbeat expires if the network is already unavailable. */ }
    }
    if (connection !== "revoked") { connection = "offline"; status(); }
    process.removeListener("SIGINT", shutdown);
    process.removeListener("SIGTERM", shutdown);
    signal?.removeEventListener("abort", shutdown);
  }
}

module.exports = { runDaemon, enablePrivateLog };
