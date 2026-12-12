"use strict";

// Keep a laptop reachable with its lid closed while the computer connection is
// on. Idle sleep is handled by awake.js; closing a lid is a separate trigger
// that an idle assertion does not cover.
//
// macOS: lid-close sleep is switched off with `pmset -a disablesleep 1`, which
// needs administrator rights. The person approves once in the macOS
// authentication dialog; that approval installs a sudoers rule limited to the
// two pmset commands below, so later starts and stops need no prompt.
// Windows: the current power plan's "when I close the lid" action is set to
// "do nothing" and the previous values are restored when the connection stops.
// Whatever was already set by the person is left alone and never "restored".
const { spawn, spawnSync } = require("node:child_process");
const os = require("node:os");
const { readState, writeState } = require("./state");

const PMSET = "/usr/bin/pmset";
const SUDOERS = "/private/etc/sudoers.d/shapes-inc-lid-awake";
const MAC_PROMPT = "shapes.inc keeps this Mac online for your shapes when the lid is closed.";

function sudoersRule(uid) {
  return `#${uid} ALL=(root) NOPASSWD: ${PMSET} -a disablesleep 0, ${PMSET} -a disablesleep 1`;
}

// Runs as root after the person approves. The rule is checked by visudo before
// it is moved into place, so a bad file can never break sudo.
function macApprovalScript(uid) {
  return ["set -e", "/bin/mkdir -p /private/etc/sudoers.d",
    "t=$(/usr/bin/mktemp /private/etc/sudoers.d/.shapes-inc-lid-awake.XXXXXX)",
    `/usr/bin/printf '%s\\n' '${sudoersRule(uid)}' > "$t"`,
    '/bin/chmod 0440 "$t"', '/usr/sbin/visudo -cf "$t" >/dev/null',
    `/bin/mv -f "$t" ${SUDOERS}`, `${PMSET} -a disablesleep 1`].join("\n");
}

function lidAwake({ platform = process.platform, run = spawnSync, spawnProcess = spawn,
  read = () => readState("lid-awake") || {}, write = (value) => writeState("lid-awake", value),
  uid = typeof process.getuid === "function" ? process.getuid() : null } = {}) {
  let current = "disabled", prompt = null;
  const text = (file, args) => {
    try { const result = run(file, args, { encoding: "utf8", timeout: 10000, windowsHide: true }); return result.status === 0 ? String(result.stdout || "") : null; }
    catch { return null; }
  };
  const ok = (file, args) => text(file, args) !== null;

  const mac = {
    hasLid: () => /AppleClamshellState/.test(text("/usr/sbin/ioreg", ["-r", "-k", "AppleClamshellState", "-d", "1"]) || ""),
    off: () => /SleepDisabled\s+1/.test(text(PMSET, ["-g"]) || ""),
    set: (value) => ok("/usr/bin/sudo", ["-n", PMSET, "-a", "disablesleep", value]),
    start({ ask }) {
      if (!mac.hasLid()) return "unsupported";
      const saved = read();
      if (mac.off()) return "enabled"; // Ours from an earlier run, or the person's own setting.
      if (mac.set("1")) { write({ ...saved, ours: true }); return "enabled"; }
      if (ask && !saved.asked) mac.ask();
      return "needs_approval";
    },
    ask() {
      if (prompt || uid === null) return;
      write({ ...read(), asked: true });
      try {
        prompt = spawnProcess("/usr/bin/osascript", ["-e", "on run argv",
          "-e", "do shell script (item 1 of argv) with prompt (item 2 of argv) with administrator privileges",
          "-e", "end run", macApprovalScript(uid), MAC_PROMPT], { stdio: "ignore" });
        prompt.once("error", () => { prompt = null; });
        prompt.once("exit", (code) => {
          prompt = null;
          if (code === 0) { write({ ...read(), ours: true }); current = "enabled"; }
        });
      } catch { prompt = null; }
    },
    stop() {
      const saved = read();
      if (saved.ours && mac.set("0")) write({ asked: saved.asked });
    },
  };

  const windows = {
    // AC then DC, as the last two hexadecimal values powercfg prints. The
    // labels are translated on non-English Windows; the order is not.
    query() {
      const values = [...(text("powercfg.exe", ["/query", "SCHEME_CURRENT", "SUB_BUTTONS", "LIDACTION"]) || "").matchAll(/0x([0-9a-fA-F]{8})\s*$/gm)].map((match) => Number.parseInt(match[1], 16));
      return values.length >= 2 ? { ac: values[values.length - 2], dc: values[values.length - 1] } : null;
    },
    apply: ({ ac, dc }) => ok("powercfg.exe", ["/setacvalueindex", "SCHEME_CURRENT", "SUB_BUTTONS", "LIDACTION", String(ac)])
      && ok("powercfg.exe", ["/setdcvalueindex", "SCHEME_CURRENT", "SUB_BUTTONS", "LIDACTION", String(dc)])
      && ok("powercfg.exe", ["/setactive", "SCHEME_CURRENT"]),
    start() {
      const now = windows.query();
      if (!now) return "unsupported";
      if (now.ac === 0 && now.dc === 0) return "enabled";
      const saved = read();
      // A crash can leave our change in place; never overwrite the person's saved values.
      if (!saved.ours) write({ ...saved, ours: true, ac: now.ac, dc: now.dc });
      return windows.apply({ ac: 0, dc: 0 }) ? "enabled" : "disabled";
    },
    stop() {
      const saved = read();
      if (saved.ours && Number.isInteger(saved.ac) && Number.isInteger(saved.dc) && windows.apply(saved)) write({});
    },
  };

  const target = platform === "darwin" ? mac : platform === "win32" ? windows : null;
  return {
    status: () => current,
    // `ask` raises the one-time macOS approval if it has never been shown.
    start({ ask = true } = {}) { current = target ? target.start({ ask }) : "unsupported"; return current; },
    // Explicit request (the person or their shape asked): show the approval again.
    request() { if (platform === "darwin" && current === "needs_approval") mac.ask(); return current; },
    stop() { try { prompt?.kill(); } catch { /* already gone */ } prompt = null; try { target?.stop(); } catch { /* best effort */ } current = "disabled"; },
  };
}

module.exports = { lidAwake, sudoersRule, macApprovalScript, SUDOERS };
