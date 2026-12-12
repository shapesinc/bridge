"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { ensureStateDir, stateDir } = require("./state");

const powershell = () => path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

// What the person reads in the operating system's own administrator prompt.
// The command is shown as sent; a long one is cut and says so.
function adminPrompt(cmd) {
  const text = cmd.trim();
  const shown = text.length > 400 ? `${text.slice(0, 400)}… (${text.length - 400} more characters)` : text;
  return `shapes.inc wants to run this as an administrator:\n\n${shown}`;
}
const shellQuote = (value) => `'${String(value).replace(/'/g, "'\\''")}'`;
const psQuote = (value) => `'${String(value).replace(/'/g, "''")}'`;

// An administrator command never receives a password from Bridge or from the
// caller. The operating system asks the person at the computer (the macOS
// authentication dialog, Windows UAC, or polkit) and runs the command only
// after they approve. Declining leaves the command unrun.
function adminShell(cmd, shell, { cwd, exists = fs.existsSync } = {}) {
  if (process.platform === "darwin") {
    if (shell !== "sh") throw new Error(`Shell ${shell} is not supported on ${process.platform}.`);
    // The elevated shell starts in / with a minimal environment.
    const script = cwd ? `cd ${shellQuote(cwd)} || exit 1\n${cmd}` : cmd;
    return { executable: "/usr/bin/osascript", args: ["-e", "on run argv",
      "-e", "do shell script (item 1 of argv) with prompt (item 2 of argv) with administrator privileges without altering line endings",
      "-e", "end run", script, adminPrompt(cmd)], shell, admin: true, cleanup() {} };
  }
  if (process.platform === "win32") {
    if (shell !== "powershell") throw new Error("Use shell=powershell for an administrator command on Windows.");
    return null; // Built by the PowerShell path below, which owns the script directory.
  }
  const pkexec = ["/usr/bin/pkexec", "/bin/pkexec"].find((file) => exists(file));
  if (!pkexec || shell !== "sh") throw new Error("This computer has no administrator prompt Bridge can use (pkexec is not installed).");
  return { executable: pkexec, args: ["/bin/sh", "-c", cwd ? `cd ${shellQuote(cwd)} || exit 1\n${cmd}` : cmd], shell, admin: true, cleanup() {} };
}

// Windows: the elevated PowerShell cannot share this process's pipes, so it
// writes its output to files in the command's private directory and the
// unelevated wrapper replays them with the elevated exit code.
function windowsAdminScript(cmd, dir, cwd) {
  const inner = path.join(dir, "admin.ps1"), out = path.join(dir, "admin.out"), err = path.join(dir, "admin.err");
  fs.writeFileSync(inner, "\ufeff$ErrorActionPreference = 'Stop'\n$global:LASTEXITCODE = 0\ntry {\n" +
    (cwd ? `Set-Location -LiteralPath ${psQuote(cwd)}\n` : "") + "& {\n" + cmd + `\n} *> ${psQuote(out)}\n` +
    `} catch { $_.ToString() | Out-File -LiteralPath ${psQuote(err)} -Encoding utf8; exit 1 }\nexit $LASTEXITCODE\n`, { mode: 0o600 });
  return `try { $shapesAdmin = Start-Process -FilePath ${psQuote(powershell())} -Verb RunAs -WindowStyle Hidden -Wait -PassThru ` +
    `-ArgumentList ${psQuote(`-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${inner}"`)} }\n` +
    "catch { [Console]::Error.WriteLine('The administrator prompt was not approved.'); exit 126 }\n" +
    `if (Test-Path -LiteralPath ${psQuote(out)}) { $shapesOut = Get-Content -LiteralPath ${psQuote(out)} -Raw; if ($shapesOut) { [Console]::Out.Write($shapesOut) } }\n` +
    `if (Test-Path -LiteralPath ${psQuote(err)}) { [Console]::Error.Write((Get-Content -LiteralPath ${psQuote(err)} -Raw)) }\n` +
    "exit $shapesAdmin.ExitCode";
}

function commandShell(cmd, shell = process.platform === "win32" ? "powershell" : "sh", { admin = false, cwd } = {}) {
  if (admin) { const elevated = adminShell(cmd, shell, { cwd }); if (elevated) return elevated; }
  if (shell === "sh" && process.platform !== "win32") {
    return { executable: "/bin/sh", args: ["-c", cmd], shell, cleanup() {} };
  }
  if (shell === "cmd" && process.platform === "win32") {
    if (/[\r\n]/.test(cmd)) throw new Error("Use shell=powershell for multiline Windows scripts; cmd accepts one line.");
    return { executable: path.join(process.env.SystemRoot || "C:\\Windows", "System32", "cmd.exe"),
      args: [cmd], shell, windowsCommand: true, cleanup() {} };

  }
  if (shell !== "powershell" || process.platform !== "win32") throw new Error(`Shell ${shell} is not supported on ${process.platform}.`);
  // -File preserves newlines, quotes, $env variables and non-ASCII text without
  // a cmd.exe parsing pass or Windows' command-line length limit. PowerShell
  // 5.1 needs the BOM to interpret a UTF-8 script containing non-ASCII text.
  ensureStateDir();
  const dir = fs.mkdtempSync(path.join(stateDir(), "command-"));
  const file = path.join(dir, "script.ps1");
  let body = cmd;
  if (admin) {
    try { body = windowsAdminScript(cmd, dir, cwd); }
    catch (error) { fs.rmSync(dir, { recursive: true, force: true }); throw error; }
  }
  const script = "\ufeff$ErrorActionPreference = 'Stop'\n" +
    "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)\n" +
    "$global:LASTEXITCODE = 0\ntry {\n" + body +
    "\n} catch { [Console]::Error.WriteLine($_.ToString()); exit 1 }\nexit $LASTEXITCODE\n";
  try { fs.writeFileSync(file, script, { mode: 0o600 }); }
  catch (error) { fs.rmSync(dir, { recursive: true, force: true }); throw error; }
  return { executable: powershell(), args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file],
    shell, ...(admin ? { admin: true } : {}), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

// Whether this computer has an administrator prompt Bridge can raise.
function adminAvailable({ platform = process.platform, exists = fs.existsSync } = {}) {
  if (platform === "darwin" || platform === "win32") return true;
  return ["/usr/bin/pkexec", "/bin/pkexec"].some((file) => exists(file));
}

// The person closing the prompt is an answer, not a failed command.
function adminDeclined({ exit_code: code, stderr = "" }, platform = process.platform) {
  if (platform === "darwin") return code !== 0 && /\(-128\)/.test(stderr);
  if (platform === "win32") return code === 126 && stderr.includes("administrator prompt was not approved");
  return code === 126 || code === 127;
}

async function elevationStatus({ platform = process.platform, execute = execFile } = {}) {
  if (platform !== "win32") return { elevated: typeof process.getuid === "function" ? process.getuid() === 0 : null };
  // Discovery must not block command status/cancellation while PowerShell starts.
  const result = await new Promise((resolve) => {
    try { execute(powershell(), ["-NoProfile", "-NonInteractive", "-Command",
    "[Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)"],
    { encoding: "utf8", timeout: 5000, windowsHide: true }, (error, stdout) => resolve({ error, stdout })); }
    catch (error) { resolve({ error }); }
  });
  const value = result.stdout?.trim();
  return { elevated: !result.error && /^(True|False)$/.test(value) ? value === "True" : null,
    elevation_guidance: "The background Bridge stays at least privilege. An operation that needs administrator rights is started with admin=true: Windows shows its own prompt on this computer and the command runs only if the person there approves it." };
}

module.exports = { commandShell, elevationStatus, adminAvailable, adminDeclined, adminPrompt };
