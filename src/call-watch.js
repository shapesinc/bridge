"use strict";

// Phone calls on this computer, as events for the account's computer hooks.
//
// shapesSI asks for this in the heartbeat answer (`watch: ["calls"]`) only while the
// account has a hook that wants calls; otherwise nothing here runs. On macOS a phone
// call from a paired iPhone (Calls on Other Devices) rings through the system call
// service, which writes one line when a call comes in and one when calls disconnect.
// We read only those two lines from the system log and never see who is calling:
// the log redacts the caller, and the event carries a kind, a random call id, a time
// and a direction. Other platforms have no watcher yet.
//
// Events: { kind: "call_started" | "call_ended", id, created_at, direction }.

const { spawn: spawnProcess } = require("node:child_process");
const crypto = require("node:crypto");

const LOG = "/usr/bin/log";
const INCOMING = "Handle incoming IncomingCall message";
const ENDED = "Handling call changed for disconnected calls";
const PREDICATE = `process == "callservicesd" AND (eventMessage BEGINSWITH "${INCOMING}" OR eventMessage BEGINSWITH "${ENDED}")`;
// A call that never reports its end is forgotten after this long, so the next one starts fresh.
const STALE_CALL_MS = 4 * 60 * 60 * 1000;
const RESTART_MS = 5000;

function classify(line) {
  let entry;
  try { entry = JSON.parse(line); } catch { return null; }
  const message = typeof entry?.eventMessage === "string" ? entry.eventMessage : "";
  if (message.startsWith(INCOMING)) return "incoming";
  if (message.startsWith(ENDED)) return "ended";
  return null;
}

// Turns classified log lines into call events. Pure: tests drive it directly.
function callTracker({ now = () => Date.now(), newId = () => `call-${crypto.randomUUID()}` } = {}) {
  let active = null;
  const track = (signal) => {
    const at = now();
    if (active && at - active.started > STALE_CALL_MS) active = null;
    if (signal === "incoming") {
      // A second ring during a call (call waiting) is part of the same call for this purpose.
      if (active) return null;
      active = { id: newId(), started: at, direction: "incoming" };
      return { kind: "call_started", id: active.id, created_at: new Date(at).toISOString(), direction: active.direction };
    }
    if (signal === "ended") {
      if (!active) return null;
      const ended = active;
      active = null;
      return { kind: "call_ended", id: ended.id, created_at: new Date(at).toISOString(), direction: ended.direction };
    }
    return null;
  };
  // Lines missed while the log was not being read (stopped, restarting) may include a call's end. Without
  // this, a call in progress then would swallow every ring for the next four hours as "call waiting".
  track.reset = () => { active = null; };
  return track;
}

function callWatcher({ onEvent, log = () => {}, platform = process.platform, spawn = spawnProcess,
  now, newId, restartMs = RESTART_MS } = {}) {
  let child = null, running = false, timer = null;
  const track = callTracker({ now, newId });
  const supported = platform === "darwin";

  const launch = () => {
    timer = null;
    if (!running) return;
    track.reset();
    let buffer = "";
    try {
      child = spawn(LOG, ["stream", "--style", "ndjson", "--level", "default", "--predicate", PREDICATE],
        { stdio: ["ignore", "pipe", "ignore"] });
    } catch (error) {
      log(`Call watch unavailable: ${error.message}`);
      return;
    }
    const current = child;
    current.stdout.setEncoding("utf8");
    current.stdout.on("data", (chunk) => {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines) {
        const event = track(classify(line));
        if (event) {
          try { onEvent(event); } catch (error) { log(`Call event not sent: ${error.message}`); }
        }
      }
      if (buffer.length > 65536) buffer = "";
    });
    const restart = () => {
      if (child !== current) return;
      child = null;
      // The system log can restart (sleep, updates); keep watching while asked to.
      if (running && !timer) timer = setTimeout(launch, restartMs);
    };
    current.once("exit", restart);
    current.once("error", restart);
  };

  return {
    supported,
    get running() { return running; },
    start() {
      if (!supported || running) return;
      running = true;
      log("Watching for phone calls on this computer.");
      launch();
    },
    stop() {
      if (!running) return;
      running = false;
      if (timer) clearTimeout(timer);
      timer = null;
      const current = child;
      child = null;
      try { current?.kill(); } catch { /* already gone */ }
      log("Stopped watching for phone calls.");
    },
  };
}

module.exports = { callWatcher, callTracker, classify, PREDICATE };
