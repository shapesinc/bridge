"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { spawnSync } = require("node:child_process");
const { commandShell, adminDeclined, adminPrompt, adminAvailable } = require("../src/command-shell");
const { lidAwake, sudoersRule, macApprovalScript, SUDOERS } = require("../src/lid-awake");
const { startServer } = require("../src/server");
const jobs = require("../src/command-jobs");

function withHome(run) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-admin-"));
    const previous = process.env.SHAPES_BRIDGE_HOME;
    process.env.SHAPES_BRIDGE_HOME = dir;
    try { await run(dir); }
    finally {
      if (previous === undefined) delete process.env.SHAPES_BRIDGE_HOME; else process.env.SHAPES_BRIDGE_HOME = previous;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

test("an administrator command is handed to the macOS prompt as text, never through a shell string", { skip: process.platform !== "darwin" }, () => {
  const cmd = "pmset -a disablesleep 1; echo \"it's $HOME\"";
  const transport = commandShell(cmd, "sh", { admin: true, cwd: "/tmp/it's here" });
  assert.equal(transport.executable, "/usr/bin/osascript");
  assert.equal(transport.admin, true);
  // The command and the prompt are argv items; AppleScript source is fixed.
  assert.deepEqual(transport.args.slice(0, 6), ["-e", "on run argv",
    "-e", "do shell script (item 1 of argv) with prompt (item 2 of argv) with administrator privileges without altering line endings", "-e", "end run"]);
  assert.equal(transport.args[6], `cd '/tmp/it'\\''s here' || exit 1\n${cmd}`);
  assert.equal(transport.args[7], adminPrompt(cmd));
  assert.ok(transport.args[7].includes(cmd), "the person reads the exact command");
  assert.equal(commandShell(cmd, "sh").executable, "/bin/sh", "an ordinary command is unchanged");
});

test("the prompt says when a long command is cut", () => {
  const prompt = adminPrompt("x".repeat(1000));
  assert.ok(prompt.includes("(600 more characters)"));
  assert.ok(prompt.length < 520);
});

test("closing the prompt is reported as declined, a failing command is not", () => {
  assert.equal(adminDeclined({ exit_code: 1, stderr: "0:108: execution error: User canceled. (-128)" }, "darwin"), true);
  assert.equal(adminDeclined({ exit_code: 1, stderr: "pmset: bad argument" }, "darwin"), false);
  assert.equal(adminDeclined({ exit_code: 0, stderr: "" }, "darwin"), false);
  assert.equal(adminDeclined({ exit_code: 126, stderr: "The administrator prompt was not approved." }, "win32"), true);
  assert.equal(adminDeclined({ exit_code: 1, stderr: "Access is denied." }, "win32"), false);
  assert.equal(adminAvailable({ platform: "darwin" }), true);
  assert.equal(adminAvailable({ platform: "win32" }), true);
  assert.equal(adminAvailable({ platform: "linux", exists: () => false }), false);
});

test("command start accepts admin only as a boolean and keys the receipt on it", withHome(async () => {
  const scope = "a".repeat(64);
  await assert.rejects(jobs.start({ cmd: "true", timeout: 5, scope, request_key: "b".repeat(64), admin: "yes" }), /optional cwd\/shell\/admin/);
  // The same request key cannot be replayed as an administrator command.
  const cmd = process.platform === "win32" ? "exit 0" : "true";
  const plain = await jobs.start({ cmd, timeout: 5, scope, request_key: "c".repeat(64) });
  await assert.rejects(jobs.start({ cmd, timeout: 5, scope, request_key: "c".repeat(64), admin: true }), (error) => error.errorType === "command_conflict");
  for (let i = 0; i < 100 && !jobs.TERMINAL.has(jobs.status(plain.job_id, scope).state); i++) await new Promise((done) => setTimeout(done, 100));
}));

function macFixture({ lid = true, sleepDisabled = false, sudo = false, state = {} } = {}) {
  const calls = [], prompts = [];
  let saved = { ...state };
  const run = (file, args) => {
    calls.push([file, ...args].join(" "));
    if (file.endsWith("ioreg")) return { status: 0, stdout: lid ? '"AppleClamshellState" = No' : "" };
    if (file.endsWith("pmset")) return { status: 0, stdout: ` SleepDisabled\t\t${sleepDisabled ? 1 : 0}\n` };
    if (file.endsWith("sudo")) { if (sudo) sleepDisabled = args[args.length - 1] === "1"; return { status: sudo ? 0 : 1, stdout: "" }; }
    return { status: 1, stdout: "" };
  };
  const spawnProcess = (file, args) => { const child = new EventEmitter(); child.kill = () => {}; prompts.push({ file, args, child }); return child; };
  const helper = lidAwake({ platform: "darwin", run, spawnProcess, uid: 501, read: () => saved, write: (value) => { saved = value; } });
  return { helper, calls, prompts, state: () => saved, approve: () => { sleepDisabled = true; sudo = true; prompts[prompts.length - 1].child.emit("exit", 0); } };
}

test("Mac without a lid, or with lid sleep already off, is left alone", () => {
  const desktop = macFixture({ lid: false });
  assert.equal(desktop.helper.start(), "unsupported");
  assert.equal(desktop.prompts.length, 0);
  const own = macFixture({ sleepDisabled: true });
  assert.equal(own.helper.start(), "enabled");
  own.helper.stop();
  assert.ok(!own.calls.some((call) => call.includes("sudo")), "a setting the person made is never switched back");
});

test("Mac asks once for approval, then turns lid sleep off and back on without asking", () => {
  const f = macFixture();
  assert.equal(f.helper.start(), "needs_approval");
  assert.equal(f.prompts.length, 1);
  const { file, args } = f.prompts[0];
  assert.equal(file, "/usr/bin/osascript");
  assert.equal(args[6], macApprovalScript(501));
  assert.ok(args[6].includes(SUDOERS) && args[6].includes("visudo -cf"));
  assert.ok(args[7].includes("lid is closed"));
  // A restart before the person answers does not stack a second dialog.
  assert.equal(f.helper.start(), "needs_approval");
  assert.equal(f.prompts.length, 1);
  f.approve();
  assert.equal(f.helper.status(), "enabled");
  assert.deepEqual(f.state(), { asked: true, ours: true });
  f.helper.stop();
  assert.ok(f.calls.includes("/usr/bin/sudo -n /usr/bin/pmset -a disablesleep 0"));
  assert.deepEqual(f.state(), { asked: true });
  // Approved earlier: the next connection needs no prompt.
  assert.equal(f.helper.start(), "enabled");
  assert.equal(f.prompts.length, 1);
});

test("a declined Mac approval is not repeated until it is asked for", () => {
  const f = macFixture();
  f.helper.start();
  f.prompts[0].child.emit("exit", 1);
  assert.equal(f.helper.start(), "needs_approval");
  assert.equal(f.prompts.length, 1);
  assert.equal(f.helper.request(), "needs_approval");
  assert.equal(f.prompts.length, 2, "an explicit request shows the approval again");
});

test("the sudoers rule allows exactly the two pmset commands", { skip: process.platform !== "darwin" }, () => {
  assert.equal(sudoersRule(501), "#501 ALL=(root) NOPASSWD: /usr/bin/pmset -a disablesleep 0, /usr/bin/pmset -a disablesleep 1");
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-sudoers-")), "rule");
  fs.writeFileSync(file, sudoersRule(501) + "\n");
  assert.equal(spawnSync("/usr/sbin/visudo", ["-cf", file]).status, 0, "visudo accepts the rule");
  fs.rmSync(path.dirname(file), { recursive: true, force: true });
});

function windowsFixture(start) {
  let power = { ...start }, saved = {};
  const calls = [];
  const run = (file, args) => {
    calls.push(args.join(" "));
    if (args[0] === "/query") return { status: 0, stdout: `Power Setting GUID: 5ca83367  (Lid close action)\n    Current AC Power Setting Index: 0x0000000${power.ac}\n    Current DC Power Setting Index: 0x0000000${power.dc}\n` };
    if (args[0] === "/setacvalueindex") power.ac = Number(args[4]);
    if (args[0] === "/setdcvalueindex") power.dc = Number(args[4]);
    return { status: 0, stdout: "" };
  };
  const make = () => lidAwake({ platform: "win32", run, read: () => saved, write: (value) => { saved = value; } });
  return { make, power: () => power, state: () => saved, calls };
}

test("Windows sets the lid action to do nothing and puts the person's values back", () => {
  const f = windowsFixture({ ac: 1, dc: 2 });
  const helper = f.make();
  assert.equal(helper.start(), "enabled");
  assert.deepEqual(f.power(), { ac: 0, dc: 0 });
  assert.deepEqual(f.state(), { ours: true, ac: 1, dc: 2 });
  // A crash leaves the change in place; the next run keeps the saved values.
  const next = f.make();
  assert.equal(next.start(), "enabled");
  assert.deepEqual(f.state(), { ours: true, ac: 1, dc: 2 });
  next.stop();
  assert.deepEqual(f.power(), { ac: 1, dc: 2 });
  assert.deepEqual(f.state(), {});
  const already = windowsFixture({ ac: 0, dc: 0 });
  const kept = already.make();
  kept.start(); kept.stop();
  assert.ok(!already.calls.some((call) => call.startsWith("/set")), "a lid action the person chose is untouched");
});

test("real Windows power plan: lid action is changed and restored", { skip: process.platform !== "win32" }, async (t) => withHome(async () => {
  const query = () => [...String(spawnSync("powercfg.exe", ["/query", "SCHEME_CURRENT", "SUB_BUTTONS", "LIDACTION"], { encoding: "utf8" }).stdout).matchAll(/0x([0-9a-fA-F]{8})\s*$/gm)].map((match) => Number.parseInt(match[1], 16)).slice(-2);
  const before = query();
  if (before.length !== 2) return t.skip("this machine's power plan has no lid setting");
  t.diagnostic(`lid action before: AC ${before[0]}, DC ${before[1]}`);
  // Start from a plan that does act on the lid, so the change is observable.
  for (const [flag, value] of [["/setacvalueindex", 1], ["/setdcvalueindex", 1]]) spawnSync("powercfg.exe", [flag, "SCHEME_CURRENT", "SUB_BUTTONS", "LIDACTION", String(value)]);
  try {
    assert.deepEqual(query(), [1, 1]);
    const helper = lidAwake();
    assert.equal(helper.start(), "enabled");
    assert.deepEqual(query(), [0, 0]);
    helper.stop();
    assert.deepEqual(query(), [1, 1]);
  } finally {
    spawnSync("powercfg.exe", ["/setacvalueindex", "SCHEME_CURRENT", "SUB_BUTTONS", "LIDACTION", String(before[0])]);
    spawnSync("powercfg.exe", ["/setdcvalueindex", "SCHEME_CURRENT", "SUB_BUTTONS", "LIDACTION", String(before[1])]);
  }
})());

test("real Windows elevation returns the elevated command's output and exit code", { skip: process.platform !== "win32" || process.env.SHAPES_TEST_WINDOWS_ADMIN !== "1" }, withHome(async () => {
  const transport = commandShell("Write-Output ([Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)); Write-Output 'héllo'; exit 7", "powershell", { admin: true });
  try {
    const result = spawnSync(transport.executable, transport.args, { encoding: "utf8", timeout: 60000 });
    assert.equal(result.status, 7, result.stderr);
    assert.match(result.stdout, /True/);
    assert.match(result.stdout, /héllo/);
  } finally { transport.cleanup(); }
}));

test("a refused computer action raises the missing permission's prompt once", { skip: process.platform !== "darwin" }, withHome(async () => {
  const asked = [];
  let error = "accessibility_denied";
  const computerControl = { available: () => true, appControlAvailable: () => true,
    execute: async () => ({ success: false, error_type: error, error: "denied" }) };
  const server = await startServer({ port: 0, token: "t", computerControl, requestPermission: (permission) => asked.push(permission) });
  const call = async () => (await fetch(`http://127.0.0.1:${server.address().port}/computer`, { method: "POST",
    headers: { "x-token": "t", "content-type": "application/json" }, body: JSON.stringify({ operation: "observe", app: "Finder" }) })).json();
  try {
    const first = await call();
    assert.equal(first.permission, "accessibility");
    assert.equal(first.permission_prompt, "shown");
    assert.equal((await call()).permission_prompt, "shown");
    assert.deepEqual(asked, ["accessibility"], "a retry does not stack a second prompt");
    error = "screen_recording_denied";
    assert.equal((await call()).permission, "screen_recording");
    error = "stale_observation";
    assert.equal((await call()).permission_prompt, undefined);
    assert.deepEqual(asked, ["accessibility", "screen_recording"]);
    const features = (await (await fetch(`http://127.0.0.1:${server.address().port}/capabilities`)).json()).features;
    assert.equal(features.admin_commands, true);
    assert.equal(features.permission_prompts, true);
  } finally { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
}));
