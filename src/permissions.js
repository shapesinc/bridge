"use strict";

// Run these checks from the installed service. Running them from the installer
// can inspect Terminal's TCC identity instead of the background runner's.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFile, spawn } = require("node:child_process");
const { promisify } = require("node:util");

const execFileAsync = promisify(execFile);
const PANELS = {
  accessibility: "Privacy_Accessibility",
  screen_recording: "Privacy_ScreenCapture",
  full_disk_access: "Privacy_AllFiles",
  automation: "Privacy_Automation",
  // Its own line: Automation for the Messages app only, so a person can let
  // shapes text from their Messages without giving any other app control.
  messages: "Privacy_Automation",
};
const PERMISSIONS = Object.keys(PANELS);
// Asked for when first used, never in the guided setup pass: texting people is
// something a person turns on, not something every computer needs.
const OPTIONAL_PERMISSIONS = ["messages"];
const SETUP_PERMISSIONS = PERMISSIONS.filter((key) => !OPTIONAL_PERMISSIONS.includes(key));
const MESSAGES_BUNDLE = "com.apple.MobileSMS";
// Apps a shape controls most often; asking for them up front means no surprise
// prompt in the middle of a task. Finder is always running; System Events is
// launched on demand by the first event.
const AUTOMATION_TARGETS = ["com.apple.finder", "com.apple.systemevents"];
const LABELS = { accessibility: "Keyboard & mouse", screen_recording: "Screen recording", full_disk_access: "Protected files", automation: "App control", messages: "Messages" };

function probeSource(request = false) {
  const requestAccessibility = request === true || request === "accessibility";
  const requestScreen = request === true || request === "screen_recording";
  return `
ObjC.import('ApplicationServices');
ObjC.import('CoreGraphics');
ObjC.import('CoreServices');
ObjC.import('Foundation');
var result = {};
try {
  result.accessibility = ${requestAccessibility
    ? "$.AXIsProcessTrustedWithOptions($({AXTrustedCheckOptionPrompt: true}))"
    : "$.AXIsProcessTrusted()"} ? 'granted' : 'denied';
} catch (_) { result.accessibility = 'unknown'; }
try {
  ObjC.bindFunction('CGPreflightScreenCaptureAccess', ['bool', []]);
  ${requestScreen ? "ObjC.bindFunction('CGRequestScreenCaptureAccess', ['bool', []]);" : ""}
  result.screen_recording = ${requestScreen
    ? "($.CGPreflightScreenCaptureAccess() || $.CGRequestScreenCaptureAccess())"
    : "$.CGPreflightScreenCaptureAccess()"} ? 'granted' : 'denied';
} catch (_) { result.screen_recording = 'unknown'; }
try {
  // Automation is decided per target app. Ask nothing here: 0 = allowed,
  // -1743 = declined, -1744 = not asked yet, -600 = target not running.
  ObjC.bindFunction('AEDeterminePermissionToAutomateTarget', ['int', ['void *', 'unsigned int', 'unsigned int', 'bool']]);
  result.automation_targets = ${JSON.stringify(AUTOMATION_TARGETS)}.map(function (bundle) {
    var target = $.NSAppleEventDescriptor.descriptorWithBundleIdentifier(bundle);
    return $.AEDeterminePermissionToAutomateTarget(target.aeDesc, 0x2A2A2A2A, 0x2A2A2A2A, false);
  });
} catch (_) { result.automation_targets = null; }
try {
  var messages = $.NSAppleEventDescriptor.descriptorWithBundleIdentifier(${JSON.stringify(MESSAGES_BUNDLE)});
  result.messages_target = $.AEDeterminePermissionToAutomateTarget(messages.aeDesc, 0x2A2A2A2A, 0x2A2A2A2A, false);
} catch (_) { result.messages_target = null; }
JSON.stringify(result);
`;
}

// One app's Automation verdict. Messages that isn't running (-600) can't be
// asked without launching it, so its line stays unknown until it runs.
function messagesState(code) {
  if (code === 0) return "granted";
  if (code === -1743 || code === -1744) return "denied";
  return "unknown";
}

function automationState(codes) {
  if (!Array.isArray(codes)) return "unknown";
  const decided = codes.filter((code) => code !== -600);
  if (!decided.length) return "unknown";
  if (decided.some((code) => code === -1743 || code === -1744)) return "denied";
  return decided.every((code) => code === 0) ? "granted" : "unknown";
}

// Full Disk Access has no API. The TCC database exists for every account and
// is readable only with that grant; touching it also lists the app in the
// Full Disk Access pane so the person only has to turn it on.
function fullDiskAccessState({ home = os.homedir(), open = fs.openSync, close = fs.closeSync } = {}) {
  try { close(open(path.join(home, "Library", "Application Support", "com.apple.TCC", "TCC.db"), "r")); return "granted"; }
  catch (error) { return error?.code === "EPERM" || error?.code === "EACCES" ? "denied" : "unknown"; }
}

async function macPermissions({ request = false, execute = execFileAsync } = {}) {
  try {
    const { stdout } = await execute("/usr/bin/osascript", ["-l", "JavaScript", "-e", probeSource(request)], {
      timeout: request ? 30000 : 10000,
      maxBuffer: 16384,
      windowsHide: true,
    });
    const parsed = JSON.parse(stdout.trim());
    const state = (value) => ["granted", "denied", "unknown"].includes(value) ? value : "unknown";
    return { accessibility: state(parsed.accessibility), screen_recording: state(parsed.screen_recording), automation: automationState(parsed.automation_targets),
      messages: messagesState(parsed.messages_target) };
  } catch {
    // A failed probe is not a granted permission, and no raw native diagnostic
    // (which can contain machine paths) belongs in account status.
    return { accessibility: "unknown", screen_recording: "unknown", automation: "unknown", messages: "unknown" };
  }
}

async function getPermissions({ platform = process.platform, execute = execFileAsync, fullDisk = fullDiskAccessState } = {}) {
  if (platform === "darwin") {
    return { ...await macPermissions({ execute }), full_disk_access: fullDisk() };
  }
  return {
    // Windows/Linux don't have macOS TCC grants. Desktop access still depends
    // on an interactive session, elevation, and the display server (Wayland).
    accessibility: "unsupported",
    screen_recording: "unsupported",
    full_disk_access: "unsupported",
    automation: "unsupported",
    // Messages is a Mac app; other computers can't text from it.
    messages: "unsupported",
  };
}

// The Automation prompt blocks until the person answers, so it runs detached:
// the daemon's heartbeat must not stall behind a dialog.
// macOS asks about an app only while it runs, so Messages is opened hidden and
// in the background first (it may not be open), then asked about.
function requestAutomation({ spawnProcess = spawn, targets = AUTOMATION_TARGETS, launch = false } = {}) {
  const source = `
ObjC.import('AppKit'); ObjC.import('CoreServices'); ObjC.import('Foundation');
ObjC.bindFunction('AEDeterminePermissionToAutomateTarget', ['int', ['void *', 'unsigned int', 'unsigned int', 'bool']]);
${JSON.stringify(targets)}.forEach(function (bundle) {
  try { $.NSWorkspace; } catch (_) {}
  ${launch ? `var running = function () { return $.NSRunningApplication.runningApplicationsWithBundleIdentifier(bundle).count > 0; };
  if (!running()) {
    // NSWorkspaceLaunchAndHide | NSWorkspaceLaunchWithoutActivation: the person's front app stays in front.
    $.NSWorkspace.sharedWorkspace.launchAppWithBundleIdentifierOptionsAdditionalEventParamDescriptorLaunchIdentifier(bundle, 0x00100000 | 0x00000200, $(), $());
    for (var i = 0; i < 40 && !running(); i++) delay(0.25);
  }` : ""}
  var target = $.NSAppleEventDescriptor.descriptorWithBundleIdentifier(bundle);
  $.AEDeterminePermissionToAutomateTarget(target.aeDesc, 0x2A2A2A2A, 0x2A2A2A2A, true);
});
`;
  try {
    const child = spawnProcess("/usr/bin/osascript", ["-l", "JavaScript", "-e", source], { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
  } catch { /* best effort */ }
}

async function requestPermissions({ permission, platform = process.platform, release = os.release(), execute = execFileAsync, spawnProcess = spawn, fullDisk = fullDiskAccessState } = {}) {
  if (permission !== undefined && !Object.hasOwn(PANELS, permission)) {
    throw new Error("Choose accessibility, screen_recording, full_disk_access, automation, or messages.");
  }
  if (platform !== "darwin") return getPermissions({ platform, execute });
  // Ventura (Darwin 22) replaced the Security preference pane with a Settings
  // extension. The old URL can leave Settings on its previously selected page.
  const settings = Number.parseInt(release, 10) >= 22
    ? "com.apple.settings.PrivacySecurity.extension" : "com.apple.preference.security";
  const panelURL = (name) => `x-apple.systempreferences:${settings}?${PANELS[name]}`;
  const all = !permission;
  if (all || permission === "accessibility" || permission === "screen_recording") {
    await macPermissions({ request: permission || true, execute });
  }
  if (all || permission === "automation") requestAutomation({ spawnProcess });
  if (permission === "messages") {
    // Already declined: macOS won't ask again, so the Automation pane opens
    // below, where the Messages switch under shapesSI turns it on.
    requestAutomation({ spawnProcess, targets: [MESSAGES_BUNDLE], launch: true });
  }
  if (all || permission === "full_disk_access") {
    // Touch protected data first so the app is already listed in the pane.
    if (fullDisk() !== "granted") await execute("/usr/bin/open", [panelURL("full_disk_access")], { timeout: 10000, maxBuffer: 16384 });
  } else if (permission) {
    // macOS does not show an Automation prompt again after a denial. The
    // explicit per-permission action must still open its recovery pane.
    await execute("/usr/bin/open", [panelURL(permission)], { timeout: 10000, maxBuffer: 16384 });
  }
  return getPermissions({ platform, execute, fullDisk });
}

module.exports = { PERMISSIONS, OPTIONAL_PERMISSIONS, SETUP_PERMISSIONS, LABELS, AUTOMATION_TARGETS, MESSAGES_BUNDLE,
  automationState, messagesState, fullDiskAccessState, getPermissions, requestPermissions };
